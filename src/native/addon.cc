#include <napi.h>
#include <rtc/rtc.hpp>
#include <algorithm>
#include <charconv>
#include <cstdlib>
#include <cstring>
#include <exception>
#include <mutex>
#include <stdexcept>
#include <string>
#include <system_error>
#include <thread>

#include "environment.hpp"
#include "module_pin.hpp"
#include "peer_binding.hpp"

namespace {

Napi::Object CertificateMaterialToObject(Napi::Env env,
                                         const webrtc_node::CertificateMaterial &material) {
	Napi::Object result = Napi::Object::New(env);
	result.Set("certificatePem", material.certificatePem);
	result.Set("keyPem", material.keyPem);
	result.Set("expires", material.expires);
	Napi::Array fingerprints = Napi::Array::New(env, 1);
	Napi::Object fingerprint = Napi::Object::New(env);
	fingerprint.Set("algorithm", "sha-256");
	fingerprint.Set("value", material.fingerprint);
	fingerprints.Set(uint32_t{0}, fingerprint);
	result.Set("fingerprints", fingerprints);
	return result;
}

Napi::Value GenerateCertificate(const Napi::CallbackInfo &info) {
	Napi::Env env = info.Env();
	try {
		if (info.Length() == 0 || !info[0].IsObject())
			throw std::invalid_argument("generateCertificate requires an options object");
		Napi::Object options = info[0].As<Napi::Object>();
		std::string algorithm = options.Get("algorithm").ToString().Utf8Value();
		uint32_t modulusLength = options.Has("modulusLength")
		                             ? options.Get("modulusLength").ToNumber().Uint32Value()
		                             : 2048;
		double expiresMs =
		    options.Has("expiresMs") ? options.Get("expiresMs").ToNumber().DoubleValue()
		                             : 30.0 * 24.0 * 60.0 * 60.0 * 1000.0;

		return CertificateMaterialToObject(
		    env, webrtc_node::GenerateCertificateMaterial(algorithm, modulusLength, expiresMs));
	} catch (const std::exception &e) {
		Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
		return env.Undefined();
	}
}

// A peer connection without configured certificates takes a pre-generated one.
Napi::Value TakeDefaultCertificate(const Napi::CallbackInfo &info) {
	Napi::Env env = info.Env();
	try {
		return CertificateMaterialToObject(
		    env, env.GetInstanceData<EnvironmentState>()->certificatePool.Take());
	} catch (const std::exception &e) {
		Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
		return env.Undefined();
	}
}

Napi::Value ImportCertificate(const Napi::CallbackInfo &info) {
	Napi::Env env = info.Env();
	try {
		if (info.Length() == 0 || !info[0].IsObject())
			throw std::invalid_argument("importCertificate requires an options object");
		Napi::Object options = info[0].As<Napi::Object>();
		if (!options.Has("certificatePem") || !options.Get("certificatePem").IsString())
			throw std::invalid_argument("certificatePem must be a string");
		if (!options.Has("keyPem") || !options.Get("keyPem").IsString())
			throw std::invalid_argument("keyPem must be a string");

		auto material = webrtc_node::ImportCertificateMaterial(
		    options.Get("certificatePem").ToString().Utf8Value(),
		    options.Get("keyPem").ToString().Utf8Value());
		Napi::Object result = Napi::Object::New(env);
		result.Set("certificatePem", material.certificatePem);
		result.Set("keyPem", material.keyPem);
		result.Set("expires", material.expires);
		Napi::Array fingerprints = Napi::Array::New(env, 1);
		Napi::Object fingerprint = Napi::Object::New(env);
		fingerprint.Set("algorithm", "sha-256");
		fingerprint.Set("value", material.fingerprint);
		fingerprints.Set(uint32_t{0}, fingerprint);
		result.Set("fingerprints", fingerprints);
		return result;
	} catch (const std::exception &e) {
		Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
		return env.Undefined();
	}
}

void ConfigureLibDataChannelLogging() {
	const char *value = std::getenv("WEBRTC_NODE_LIBDATACHANNEL_LOG");
	if (!value)
		return;

	std::string level(value);
	if (level == "verbose")
		rtc::InitLogger(rtc::LogLevel::Verbose);
	else if (level == "debug")
		rtc::InitLogger(rtc::LogLevel::Debug);
	else if (level == "info")
		rtc::InitLogger(rtc::LogLevel::Info);
	else if (level == "warning")
		rtc::InitLogger(rtc::LogLevel::Warning);
	else if (level == "error")
		rtc::InitLogger(rtc::LogLevel::Error);
}

bool ConfigureLibDataChannelThreadLimit(Napi::Env env) {
	const char *value = std::getenv("WEBRTC_NODE_LIBDATACHANNEL_THREAD_LIMIT");
	if (!value)
		return true;
	const char *end = value + std::strlen(value);
	unsigned int limit = 0;
	const auto result = std::from_chars(value, end, limit);
	if (result.ec != std::errc() || result.ptr != end || limit < 2) {
		Napi::RangeError::New(
		    env, "WEBRTC_NODE_LIBDATACHANNEL_THREAD_LIMIT must be an integer from 2 to 4294967295")
		    .ThrowAsJavaScriptException();
		return false;
	}

	const auto automatic = std::max(2u, std::thread::hardware_concurrency());
	rtc::SetThreadPoolSize(std::min(limit, automatic));
	return true;
}

// SCTP gives up on a peer after too many unanswered retransmissions in a row.
// libdatachannel allows 5, which ends a busy connection after about 12 seconds without
// network. The RFC 9260 default of 10 leaves that decision to ICE consent, which takes
// 30 seconds whether or not data is in flight.
void ConfigureSctp() {
	rtc::SctpSettings settings;
	settings.maxRetransmitAttempts = 10;
	// The default of 1 MiB limits a connection to 1 MiB per round trip
	settings.recvBufferSize = 4 * 1024 * 1024;
	settings.congestionControlModule = 4; // CUBIC, as TCP uses on most systems
	rtc::SetSctpSettings(std::move(settings));
}

Napi::Object InitAll(Napi::Env env, Napi::Object exports) {
	std::lock_guard lock(environmentMutex);
	static bool configured = false;
	if (!configured) {
		webrtc_node::PinModule();
		if (!ConfigureLibDataChannelThreadLimit(env))
			return Napi::Object();
		ConfigureLibDataChannelLogging();
		ConfigureSctp();
		configured = true;
	}
	auto *state = new EnvironmentState();
	env.SetInstanceData(state);
	NativeDataChannel::Init(env, exports);
	NativeIceUdpMuxListener::Init(env, exports);
	NativePeerConnection::Init(env, exports);
	exports.Set("generateCertificate", Napi::Function::New(env, GenerateCertificate));
	exports.Set("takeDefaultCertificate", Napi::Function::New(env, TakeDefaultCertificate));
	exports.Set("stopCertificatePool", Napi::Function::New(env, [](const Napi::CallbackInfo &info) {
		            info.Env().GetInstanceData<EnvironmentState>()->certificatePool.Stop();
		            return info.Env().Undefined();
	            }));
	exports.Set("importCertificate", Napi::Function::New(env, ImportCertificate));
	++environmentCount;
	state->cleanupHook = env.AddCleanupHook(CleanupEnvironment, state);
	exports.Set("cleanup", Napi::Function::New(env, [](const Napi::CallbackInfo &info) {
		            CleanupNative(info.Env().GetInstanceData<EnvironmentState>());
		            return info.Env().Undefined();
	            }));
	return exports;
}

} // namespace

NODE_API_MODULE(webrtc_node, InitAll)
