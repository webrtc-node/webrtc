#pragma once

#include <napi.h>
#include <rtc/rtc.hpp>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <exception>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

#include "certificate.hpp"
#include "channel_binding.hpp"
#include "ice_udp_mux.hpp"
#include "peer_teardown.hpp"

namespace {

std::string ToString(rtc::PeerConnection::State state) {
	switch (state) {
	case rtc::PeerConnection::State::New:
		return "new";
	case rtc::PeerConnection::State::Connecting:
		return "connecting";
	case rtc::PeerConnection::State::Connected:
		return "connected";
	case rtc::PeerConnection::State::Disconnected:
		return "disconnected";
	case rtc::PeerConnection::State::Failed:
		return "failed";
	case rtc::PeerConnection::State::Closed:
		return "closed";
	}
	return "closed";
}

std::string ToString(rtc::PeerConnection::IceState state) {
	switch (state) {
	case rtc::PeerConnection::IceState::New:
		return "new";
	case rtc::PeerConnection::IceState::Checking:
		return "checking";
	case rtc::PeerConnection::IceState::Connected:
		return "connected";
	case rtc::PeerConnection::IceState::Completed:
		return "completed";
	case rtc::PeerConnection::IceState::Failed:
		return "failed";
	case rtc::PeerConnection::IceState::Disconnected:
		return "disconnected";
	case rtc::PeerConnection::IceState::Closed:
		return "closed";
	}
	return "closed";
}

std::string ToString(rtc::PeerConnection::GatheringState state) {
	switch (state) {
	case rtc::PeerConnection::GatheringState::New:
		return "new";
	case rtc::PeerConnection::GatheringState::InProgress:
		return "gathering";
	case rtc::PeerConnection::GatheringState::Complete:
		return "complete";
	}
	return "complete";
}

std::string ToString(rtc::PeerConnection::SignalingState state) {
	switch (state) {
	case rtc::PeerConnection::SignalingState::Stable:
		return "stable";
	case rtc::PeerConnection::SignalingState::HaveLocalOffer:
		return "have-local-offer";
	case rtc::PeerConnection::SignalingState::HaveRemoteOffer:
		return "have-remote-offer";
	case rtc::PeerConnection::SignalingState::HaveLocalPranswer:
		return "have-local-pranswer";
	case rtc::PeerConnection::SignalingState::HaveRemotePranswer:
		return "have-remote-pranswer";
	}
	return "stable";
}

rtc::Description::Type ParseDescriptionType(const std::string &type) {
	if (type.empty())
		return rtc::Description::Type::Unspec;
	return rtc::Description::stringToType(type);
}

Napi::Object DescriptionToObject(Napi::Env env, const rtc::Description &description) {
	Napi::Object result = Napi::Object::New(env);
	result.Set("type", description.typeString());
	result.Set("sdp", std::string(description));
	return result;
}

rtc::LocalDescriptionInit ParseLocalDescriptionInit(const Napi::Value &value) {
	rtc::LocalDescriptionInit init;
	if (!value.IsObject())
		return init;

	Napi::Object object = value.As<Napi::Object>();
	if (object.Has("iceUfrag") && !object.Get("iceUfrag").IsNull() &&
	    !object.Get("iceUfrag").IsUndefined())
		init.iceUfrag = object.Get("iceUfrag").ToString().Utf8Value();
	if (object.Has("icePwd") && !object.Get("icePwd").IsNull() &&
	    !object.Get("icePwd").IsUndefined())
		init.icePwd = object.Get("icePwd").ToString().Utf8Value();
	return init;
}

void AppendIceServer(rtc::Configuration &config, const Napi::Object &server,
                     const Napi::Value &urlValue) {
	if (!urlValue.IsString())
		return;

	rtc::IceServer iceServer(urlValue.ToString().Utf8Value());
	if (iceServer.type == rtc::IceServer::Type::Turn) {
		if (server.Has("username") && server.Get("username").IsString())
			iceServer.username = server.Get("username").ToString().Utf8Value();
		if (server.Has("credential") && server.Get("credential").IsString())
			iceServer.password = server.Get("credential").ToString().Utf8Value();
	}
	config.iceServers.push_back(std::move(iceServer));
}

rtc::Configuration ParseConfiguration(const Napi::CallbackInfo &info) {
	rtc::Configuration config;
	config.disableAutoNegotiation = true;
	config.disableAutoGathering = true;

	if (info.Length() == 0 || !info[0].IsObject())
		return config;

	Napi::Object input = info[0].As<Napi::Object>();
	if (input.Has("iceTransportPolicy")) {
		std::string policy = input.Get("iceTransportPolicy").ToString().Utf8Value();
		if (policy == "relay")
			config.iceTransportPolicy = rtc::TransportPolicy::Relay;
	}
	if (input.Has("enableIceUdpMux") && input.Get("enableIceUdpMux").IsBoolean())
		config.enableIceUdpMux = input.Get("enableIceUdpMux").ToBoolean().Value();
	if (input.Has("bindAddress") && input.Get("bindAddress").IsString())
		config.bindAddress = input.Get("bindAddress").As<Napi::String>().Utf8Value();

	// An explicit range takes precedence over the implicit listener selection.
	if (input.Has("portRange") && input.Get("portRange").IsObject()) {
		auto range = input.Get("portRange").As<Napi::Object>();
		auto min = range.Get("min").As<Napi::Number>().DoubleValue();
		auto max = range.Get("max").As<Napi::Number>().DoubleValue();
		if (!(min >= 1 && min <= max && max <= 65535) || min != std::floor(min) ||
		    max != std::floor(max))
			throw std::invalid_argument("Invalid ICE port range");
		config.portRangeBegin = static_cast<uint16_t>(min);
		config.portRangeEnd = static_cast<uint16_t>(max);
	} else if (config.enableIceUdpMux) {
		std::optional<uint16_t> port;
		if (input.Has("iceUdpMuxPort") && input.Get("iceUdpMuxPort").IsNumber())
			port = static_cast<uint16_t>(input.Get("iceUdpMuxPort").ToNumber().Uint32Value());
		else
			port = ActiveIceUdpMuxPort(info.Env());
		if (port) {
			config.portRangeBegin = *port;
			config.portRangeEnd = *port;
		}
	}
	if (input.Has("disableFingerprintVerification") &&
	    input.Get("disableFingerprintVerification").IsBoolean())
		config.disableFingerprintVerification =
		    input.Get("disableFingerprintVerification").ToBoolean().Value();
	if (input.Has("maxMessageSize") && !input.Get("maxMessageSize").IsUndefined() &&
	    !input.Get("maxMessageSize").IsNull()) {
		double value = input.Get("maxMessageSize").ToNumber().DoubleValue();
		if (!std::isfinite(value) || value < 0 || std::floor(value) != value ||
		    value > static_cast<double>(std::numeric_limits<size_t>::max()))
			throw std::invalid_argument("maxMessageSize must be a non-negative integer");
		config.maxMessageSize = static_cast<size_t>(value);
	}
	if (input.Has("iceServers") && input.Get("iceServers").IsArray()) {
		Napi::Array servers = input.Get("iceServers").As<Napi::Array>();
		for (uint32_t i = 0; i < servers.Length(); ++i) {
			Napi::Value value = servers.Get(i);
			if (!value.IsObject())
				continue;
			Napi::Object server = value.As<Napi::Object>();
			if (!server.Has("urls"))
				continue;
			Napi::Value urls = server.Get("urls");
			if (urls.IsArray()) {
				Napi::Array urlArray = urls.As<Napi::Array>();
				for (uint32_t j = 0; j < urlArray.Length(); ++j) {
					AppendIceServer(config, server, urlArray.Get(j));
				}
			} else if (urls.IsString()) {
				AppendIceServer(config, server, urls);
			}
		}
	}
	if (input.Has("certificatePem") && input.Has("keyPem") &&
	    input.Get("certificatePem").IsString() && input.Get("keyPem").IsString()) {
		config.certificatePemFile = input.Get("certificatePem").ToString().Utf8Value();
		config.keyPemFile = input.Get("keyPem").ToString().Utf8Value();
	} else if (input.Has("certificates") && input.Get("certificates").IsArray()) {
		Napi::Array certificates = input.Get("certificates").As<Napi::Array>();
		if (certificates.Length() > 0 && certificates.Get(uint32_t{0}).IsObject()) {
			Napi::Object certificate = certificates.Get(uint32_t{0}).As<Napi::Object>();
			if (certificate.Has("_certificatePem") && certificate.Has("_keyPem") &&
			    certificate.Get("_certificatePem").IsString() &&
			    certificate.Get("_keyPem").IsString()) {
				config.certificatePemFile = certificate.Get("_certificatePem").ToString().Utf8Value();
				config.keyPemFile = certificate.Get("_keyPem").ToString().Utf8Value();
			}
		}
	}

	return config;
}

ChannelOptions ParseChannelOptions(const Napi::Value &value) {
	ChannelOptions options;
	if (!value.IsObject())
		return options;

	Napi::Object input = value.As<Napi::Object>();
	if (input.Has("ordered") && input.Get("ordered").IsBoolean())
		options.ordered = input.Get("ordered").ToBoolean().Value();
	if (input.Has("negotiated") && input.Get("negotiated").IsBoolean())
		options.negotiated = input.Get("negotiated").ToBoolean().Value();
	if (input.Has("protocol") && !input.Get("protocol").IsUndefined() &&
	    !input.Get("protocol").IsNull())
		options.protocol = input.Get("protocol").ToString().Utf8Value();
	if (input.Has("id") && !input.Get("id").IsUndefined() && !input.Get("id").IsNull())
		options.id = static_cast<uint16_t>(input.Get("id").ToNumber().Uint32Value());
	if (input.Has("maxPacketLifeTime") && !input.Get("maxPacketLifeTime").IsUndefined() &&
	    !input.Get("maxPacketLifeTime").IsNull())
		options.maxPacketLifeTime = input.Get("maxPacketLifeTime").ToNumber().Uint32Value();
	if (input.Has("maxRetransmits") && !input.Get("maxRetransmits").IsUndefined() &&
	    !input.Get("maxRetransmits").IsNull())
		options.maxRetransmits = input.Get("maxRetransmits").ToNumber().Uint32Value();
	if (options.maxPacketLifeTime && options.maxRetransmits)
		throw std::invalid_argument("maxPacketLifeTime and maxRetransmits are mutually exclusive");
	return options;
}

rtc::DataChannelInit ToRtcInit(const ChannelOptions &options) {
	rtc::DataChannelInit init;
	init.negotiated = options.negotiated;
	init.protocol = options.protocol;
	if (options.id)
		init.id = *options.id;
	init.reliability.unordered = !options.ordered;
	if (options.maxPacketLifeTime)
		init.reliability.maxPacketLifeTime = std::chrono::milliseconds(*options.maxPacketLifeTime);
	if (options.maxRetransmits)
		init.reliability.maxRetransmits = *options.maxRetransmits;
	return init;
}

struct PeerBinding : public std::enable_shared_from_this<PeerBinding> {
	static std::shared_ptr<PeerBinding> Create(rtc::Configuration config,
	                                           std::shared_ptr<EventDispatcher> dispatcher,
	                                           std::shared_ptr<SendQueue> sendQueue,
	                                           std::shared_ptr<TeardownTasks> teardownTasks) {
		auto binding =
		    std::shared_ptr<PeerBinding>(new PeerBinding(
		        std::move(config), std::move(dispatcher), std::move(sendQueue),
		        std::move(teardownTasks)));
		binding->AttachCallbacks();
		return binding;
	}

	std::shared_ptr<ChannelBinding> AddChannel(std::shared_ptr<rtc::DataChannel> dataChannel,
	                                           ChannelOptions options, bool incoming = false) {
		if (shutdown.load()) {
			lateChannels->Add(std::move(dataChannel));
			return nullptr;
		}
		std::weak_ptr<PeerBinding> weak = shared_from_this();
		auto channel = ChannelBinding::Create(
		    std::move(dataChannel), dispatcher, sendQueue, handoff, std::move(options), incoming,
		    [weak](uint32_t id, const ChannelBinding *expected) {
			    if (auto self = weak.lock())
				    self->RemoveChannel(id, expected);
		    });
		bool closeChannel = false;
		{
			std::lock_guard<std::mutex> lock(channelsMutex);
			if (shutdown.load())
				closeChannel = true;
			else
				channels[channel->id] = channel;
		}
		if (closeChannel) {
			channel->DeactivateCallbacks();
			lateChannels->Add(channel->dataChannel);
			return nullptr;
		}
		if (channel->dataChannel->isClosed())
			RemoveChannel(channel->id, channel.get());
		return channel;
	}

	void ClosePeer() { ScheduleShutdown(PEER_CLOSE_HANDOFF_GRACE); }

	void Destroy() { ScheduleShutdown(std::chrono::steady_clock::duration::zero()); }

	std::shared_ptr<rtc::PeerConnection> peerConnection;
	std::shared_ptr<EventDispatcher> dispatcher;

private:
	PeerBinding(rtc::Configuration config, std::shared_ptr<EventDispatcher> dispatcher_,
	            std::shared_ptr<SendQueue> sendQueue_, std::shared_ptr<TeardownTasks> teardownTasks_)
	    : peerConnection(std::make_shared<rtc::PeerConnection>(std::move(config))),
	      dispatcher(std::move(dispatcher_)), sendQueue(std::move(sendQueue_)),
	      teardownTasks(std::move(teardownTasks_)) {}

	void Emit(NativeEvent event) {
		std::lock_guard<std::mutex> lock(callbacksMutex);
		if (!callbacksActive)
			return;
		dispatcher->Emit(std::move(event));
	}

	// The native callbacks stay installed until the transport closes. They reject
	// channels that the remote side still opens, which nothing would read otherwise.
	void DeactivateCallbacks() {
		std::lock_guard<std::mutex> lock(callbacksMutex);
		callbacksActive = false;
	}

	void RemoveChannel(uint32_t id, const ChannelBinding *expected) {
		std::lock_guard<std::mutex> lock(channelsMutex);
		auto found = channels.find(id);
		if (found != channels.end() && found->second.get() == expected)
			channels.erase(found);
	}

	std::optional<PeerTeardownWork> PrepareShutdown(std::chrono::steady_clock::duration grace) {
		if (shutdown.exchange(true))
			return std::nullopt;
		handoff->Close(grace);

		std::vector<std::shared_ptr<ChannelBinding>> channelSnapshot;
		{
			std::lock_guard<std::mutex> lock(channelsMutex);
			channelSnapshot.reserve(channels.size());
			for (auto &[_, channel] : channels)
				channelSnapshot.push_back(channel);
			channels.clear();
		}

		PeerTeardownWork work;
		work.dataChannels.reserve(channelSnapshot.size());
		for (auto &channel : channelSnapshot) {
			channel->DeactivateCallbacks();
			if (channel->dataChannel)
				work.dataChannels.push_back(channel->dataChannel);
			if (!channel->receivedMessage.load(std::memory_order_relaxed))
				work.notBefore = std::max(work.notBefore,
				                          channel->openedAt.load() + CHANNEL_ANNOUNCEMENT_TIME);
		}
		DeactivateCallbacks();
		dispatcher->Close();
		work.peerConnection = std::move(peerConnection);
		work.lateChannels = lateChannels;
		return work;
	}

	void ScheduleShutdown(std::chrono::steady_clock::duration grace) {
		auto work = PrepareShutdown(grace);
		if (!work)
			return;

		teardownTasks->Start([&](TeardownTasks::Wake wake) -> TeardownTasks::Step {
			auto teardown =
			    std::make_shared<PeerTeardown>(std::move(*work), handoff, std::move(wake));
			return [teardown](auto now) { return teardown->Step(now); };
		});
	}

	void AttachCallbacks() {
		std::weak_ptr<PeerBinding> weak = shared_from_this();

		dispatcher->OnReceivePause([weakPeer = std::weak_ptr(peerConnection)](bool paused) {
			if (auto peer = weakPeer.lock())
				peer->setReceivePaused(paused);
		});

		peerConnection->onLocalDescription([weak](rtc::Description description) {
			if (auto self = weak.lock()) {
				NativeEvent event;
				event.target = "peerconnection";
				event.type = "localdescription";
				event.descriptionType = description.typeString();
				event.sdp = std::string(description);
				self->Emit(std::move(event));
			}
		});

		peerConnection->onLocalCandidate([weak](rtc::Candidate candidate) {
			if (auto self = weak.lock()) {
				NativeEvent event;
				event.target = "peerconnection";
				event.type = "localcandidate";
				event.candidate = candidate.candidate();
				event.mid = candidate.mid();
				self->Emit(std::move(event));
			}
		});

		peerConnection->onStateChange([weak](rtc::PeerConnection::State state) {
			if (auto self = weak.lock()) {
				NativeEvent event;
				event.target = "peerconnection";
				event.type = "connectionstatechange";
				event.state = ToString(state);
				self->Emit(std::move(event));
			}
		});

		peerConnection->onIceUpdate([weak](rtc::PeerConnection::IceUpdate update) {
			if (auto self = weak.lock()) {
				NativeEvent event;
				event.target = "peerconnection";
				event.type = "iceconnectionstatechange";
				event.state = ToString(update.state);
				event.ice = std::make_shared<const rtc::PeerConnection::IceUpdate>(std::move(update));
				self->Emit(std::move(event));
			}
		});

		peerConnection->onIceStateChange([weak](rtc::PeerConnection::IceState state) {
			// Closing the peer bypasses the ICE agent's checklist callback.
			if (state != rtc::PeerConnection::IceState::Closed)
				return;
			if (auto self = weak.lock()) {
				NativeEvent event;
				event.target = "peerconnection";
				event.type = "iceconnectionstatechange";
				event.state = ToString(state);
				self->Emit(std::move(event));
			}
		});

		peerConnection->onGatheringStateChange([weak](rtc::PeerConnection::GatheringState state) {
			if (auto self = weak.lock()) {
				NativeEvent event;
				event.target = "peerconnection";
				event.type = "icegatheringstatechange";
				event.state = ToString(state);
				self->Emit(std::move(event));
			}
		});

		peerConnection->onSignalingStateChange([weak](rtc::PeerConnection::SignalingState state) {
			if (auto self = weak.lock()) {
				NativeEvent event;
				event.target = "peerconnection";
				event.type = "signalingstatechange";
				event.state = ToString(state);
				self->Emit(std::move(event));
			}
		});

		peerConnection->onDataChannel([weak, late = lateChannels](std::shared_ptr<rtc::DataChannel> dataChannel) {
			if (auto self = weak.lock()) {
				auto channel = self->AddChannel(
				    dataChannel, ChannelBinding::IncomingOptions(dataChannel), /*incoming=*/true);
				if (!channel)
					return;
				NativeEvent event;
				event.target = "peerconnection";
				event.type = "datachannel";
				event.channelId = channel->id;
				event.cost = channel->MemoryCost();
				event.channel = std::move(channel);
				self->Emit(std::move(event));
			} else {
				late->Add(std::move(dataChannel));
			}
		});
	}

	std::atomic<bool> shutdown{false};
	std::shared_ptr<SendQueue> sendQueue;
	std::shared_ptr<PeerSendHandoff> handoff = std::make_shared<PeerSendHandoff>();
	std::shared_ptr<TeardownTasks> teardownTasks;
	std::shared_ptr<LateChannels> lateChannels = std::make_shared<LateChannels>();
	bool callbacksActive = true;
	std::mutex callbacksMutex;
	std::mutex channelsMutex;
	std::unordered_map<uint32_t, std::shared_ptr<ChannelBinding>> channels;
};

void RegisterPeerBinding(Napi::Env env, const std::shared_ptr<PeerBinding> &binding) {
	auto &registry = env.GetInstanceData<EnvironmentState>()->peers;
	registry.erase(std::remove_if(registry.begin(), registry.end(),
	                              [](const auto &entry) { return entry.expired(); }),
	               registry.end());
	registry.push_back(binding);
}

void CloseAllPeerBindings(EnvironmentState *state) {
	auto entries = std::move(state->peers);
	state->peers.clear();
	for (auto &entry : entries) {
		if (auto binding = entry.lock())
			binding->Destroy();
	}
}

class NativePeerConnection : public Napi::ObjectWrap<NativePeerConnection> {
public:
	static void Init(Napi::Env env, Napi::Object exports) {
		Napi::Function func = DefineClass(
		    env, "NativePeerConnection",
		    {
		        InstanceMethod("createDataChannel", &NativePeerConnection::CreateDataChannel),
		        InstanceMethod("isDataChannelPending", &NativePeerConnection::IsDataChannelPending),
		        InstanceMethod("createOffer", &NativePeerConnection::CreateOffer),
		        InstanceMethod("createAnswer", &NativePeerConnection::CreateAnswer),
		        InstanceMethod("setLocalDescription", &NativePeerConnection::SetLocalDescription),
		        InstanceMethod("setRemoteDescription", &NativePeerConnection::SetRemoteDescription),
		        InstanceMethod("addRemoteCandidate", &NativePeerConnection::AddRemoteCandidate),
		        InstanceMethod("gatherLocalCandidates", &NativePeerConnection::GatherLocalCandidates),
		        InstanceMethod("setIceConfiguration", &NativePeerConnection::SetIceConfiguration),
		        InstanceMethod("localDescription", &NativePeerConnection::LocalDescription),
		        InstanceMethod("remoteDescription", &NativePeerConnection::RemoteDescription),
		        InstanceMethod("remoteFingerprint", &NativePeerConnection::RemoteFingerprint),
		        InstanceMethod("selectedCandidatePair", &NativePeerConnection::SelectedCandidatePair),
		        InstanceMethod("transportStats", &NativePeerConnection::TransportStats),
		        InstanceMethod("dtlsParameters", &NativePeerConnection::DtlsParameters),
		        InstanceMethod("setReceivePaused", &NativePeerConnection::SetReceivePaused),
		        InstanceMethod("close", &NativePeerConnection::Close),
		        InstanceAccessor("connectionState", &NativePeerConnection::GetConnectionState, nullptr),
		        InstanceAccessor("iceConnectionState", &NativePeerConnection::GetIceConnectionState,
		                         nullptr),
		        InstanceAccessor("iceGatheringState", &NativePeerConnection::GetIceGatheringState,
		                         nullptr),
		        InstanceAccessor("signalingState", &NativePeerConnection::GetSignalingState, nullptr),
		        InstanceAccessor("remoteMaxMessageSize",
		                         &NativePeerConnection::GetRemoteMaxMessageSize, nullptr),
		        InstanceAccessor("maxDataChannelId", &NativePeerConnection::GetMaxDataChannelId,
		                         nullptr),
		    });
		exports.Set("NativePeerConnection", func);
	}

	NativePeerConnection(const Napi::CallbackInfo &info)
	    : Napi::ObjectWrap<NativePeerConnection>(info) {
		Napi::Env env = info.Env();
		if (info.Length() < 2 || !info[1].IsFunction())
			throw Napi::TypeError::New(env, "NativePeerConnection requires an event callback");
		try {
			auto dispatcher = EventDispatcher::Create(env, info[1].As<Napi::Function>());
			webrtc_node::OpenSslErrorScope errorScope;
			binding_ = PeerBinding::Create(ParseConfiguration(info), dispatcher,
			                             env.GetInstanceData<EnvironmentState>()->sendQueue,
			                             env.GetInstanceData<EnvironmentState>()->teardownTasks);
			RegisterPeerBinding(env, binding_);
		} catch (const Napi::Error &) {
			throw;
		} catch (const std::exception &error) {
			throw Napi::Error::New(env, error.what());
		}
	}

	~NativePeerConnection() override {
		if (binding_)
			binding_->Destroy();
	}

private:
	std::shared_ptr<PeerBinding> binding_;

	std::shared_ptr<rtc::PeerConnection> RequirePeer(Napi::Env env) const {
		if (!binding_ || !binding_->peerConnection)
			throw Napi::Error::New(env, "Native peer connection is closed");
		return binding_->peerConnection;
	}

	// A rollback discards a gathering transport without a completion event.
	void ReleaseUnlessGathering(Napi::Env env) {
		if (binding_->peerConnection &&
		    binding_->peerConnection->gatheringState() !=
		        rtc::PeerConnection::GatheringState::InProgress)
			binding_->dispatcher->ReleaseEventLoop(env);
	}

	Napi::Value IsDataChannelPending(const Napi::CallbackInfo &info) {
		RequirePeer(info.Env());
		const uint32_t id = info[0].As<Napi::Number>().Uint32Value();
		return Napi::Boolean::New(info.Env(), binding_->dispatcher->IsChannelPending(id));
	}

	Napi::Value CreateDataChannel(const Napi::CallbackInfo &info) {
		Napi::Env env = info.Env();
		try {
			std::string label = info[0].ToString().Utf8Value();
			ChannelOptions options =
			    ParseChannelOptions(info.Length() > 1 ? info[1] : env.Undefined());
			auto dataChannel =
			    RequirePeer(info.Env())->createDataChannel(label, ToRtcInit(options));
			auto channel = binding_->AddChannel(std::move(dataChannel), std::move(options));
			return NativeDataChannel::NewInstance(env, std::move(channel));
		} catch (const std::exception &e) {
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
			return env.Undefined();
		}
	}

	Napi::Value CreateOffer(const Napi::CallbackInfo &info) {
		Napi::Env env = info.Env();
		try {
			return DescriptionToObject(env, RequirePeer(info.Env())->createOffer());
		} catch (const std::exception &e) {
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
			return env.Undefined();
		}
	}

	Napi::Value CreateAnswer(const Napi::CallbackInfo &info) {
		Napi::Env env = info.Env();
		try {
			return DescriptionToObject(env, RequirePeer(info.Env())->createAnswer());
		} catch (const std::exception &e) {
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
			return env.Undefined();
		}
	}

	Napi::Value SetLocalDescription(const Napi::CallbackInfo &info) {
		Napi::Env env = info.Env();
		try {
			std::string type;
			if (info.Length() > 0 && !info[0].IsUndefined() && !info[0].IsNull())
				type = info[0].ToString().Utf8Value();
			rtc::LocalDescriptionInit init;
			if (info.Length() > 1)
				init = ParseLocalDescriptionInit(info[1]);
			RequirePeer(info.Env())->setLocalDescription(ParseDescriptionType(type), init);
			ReleaseUnlessGathering(env);
			return env.Undefined();
		} catch (const std::exception &e) {
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
			return env.Undefined();
		}
	}

	Napi::Value SetRemoteDescription(const Napi::CallbackInfo &info) {
		Napi::Env env = info.Env();
		try {
			Napi::Object object = info[0].As<Napi::Object>();
			std::string type = object.Get("type").ToString().Utf8Value();
			std::string sdp = object.Get("sdp").ToString().Utf8Value();
			RequirePeer(info.Env())->setRemoteDescription(rtc::Description(sdp, type));
			ReleaseUnlessGathering(env);
			return env.Undefined();
		} catch (const std::exception &e) {
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
			return env.Undefined();
		}
	}

	Napi::Value AddRemoteCandidate(const Napi::CallbackInfo &info) {
		Napi::Env env = info.Env();
		try {
			Napi::Object object = info[0].As<Napi::Object>();
			std::string candidate = object.Get("candidate").ToString().Utf8Value();
			std::string mid;
			if (object.Has("sdpMid") && !object.Get("sdpMid").IsNull() &&
			    !object.Get("sdpMid").IsUndefined())
				mid = object.Get("sdpMid").ToString().Utf8Value();
			RequirePeer(info.Env())->addRemoteCandidate(rtc::Candidate(candidate, mid));
			return env.Undefined();
		} catch (const std::exception &e) {
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
			return env.Undefined();
		}
	}

	Napi::Value SetIceConfiguration(const Napi::CallbackInfo &info) {
		Napi::Env env = info.Env();
		try {
			auto config = ParseConfiguration(info);
			return Napi::Boolean::New(env, RequirePeer(env)->setIceConfiguration(
			    config.iceTransportPolicy, std::move(config.iceServers)));
		} catch (const std::exception &e) {
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
			return env.Undefined();
		}
	}

	Napi::Value GatherLocalCandidates(const Napi::CallbackInfo &info) {
		Napi::Env env = info.Env();
		bool starting = false;
		try {
			auto peer = RequirePeer(env);
			starting = peer->gatheringState() == rtc::PeerConnection::GatheringState::New;
			if (starting)
				binding_->dispatcher->HoldEventLoop(env);
			peer->gatherLocalCandidates();
		} catch (const std::exception &e) {
			// A failed start, for example without a free socket, never reports completion.
			if (starting)
				binding_->dispatcher->ReleaseEventLoop(env);
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
		}
		return env.Undefined();
	}

	Napi::Value LocalDescription(const Napi::CallbackInfo &info) {
		Napi::Env env = info.Env();
		try {
			auto description = RequirePeer(info.Env())->localDescription();
			if (!description)
				return env.Null();
			return DescriptionToObject(env, *description);
		} catch (const std::exception &e) {
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
			return env.Undefined();
		}
	}

	Napi::Value RemoteDescription(const Napi::CallbackInfo &info) {
		Napi::Env env = info.Env();
		try {
			auto description = RequirePeer(info.Env())->remoteDescription();
			if (!description)
				return env.Null();
			return DescriptionToObject(env, *description);
		} catch (const std::exception &e) {
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
			return env.Undefined();
		}
	}

	Napi::Value RemoteFingerprint(const Napi::CallbackInfo &info) {
		Napi::Env env = info.Env();
		try {
			auto fingerprint = RequirePeer(info.Env())->remoteFingerprint();
			if (!fingerprint.isValid())
				return env.Null();
			Napi::Object result = Napi::Object::New(env);
			result.Set("algorithm",
			           rtc::CertificateFingerprint::AlgorithmIdentifier(fingerprint.algorithm));
			result.Set("value", fingerprint.value);
			return result;
		} catch (const std::exception &e) {
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
			return env.Undefined();
		}
	}

	Napi::Value SelectedCandidatePair(const Napi::CallbackInfo &info) {
		Napi::Env env = info.Env();
		try {
			rtc::Candidate local;
			rtc::Candidate remote;
			if (!RequirePeer(info.Env())->getSelectedCandidatePair(&local, &remote))
				return env.Null();
			Napi::Object pair = Napi::Object::New(env);
			pair.Set("local", CandidateToObject(env, local));
			pair.Set("remote", CandidateToObject(env, remote));
			return pair;
		} catch (const std::exception &e) {
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
			return env.Undefined();
		}
	}

	Napi::Value TransportStats(const Napi::CallbackInfo &info) {
		Napi::Env env = info.Env();
		try {
			auto stats = RequirePeer(env)->transportStats();
			if (!stats)
				return env.Null();
			Napi::Object result = Napi::Object::New(env);
			result.Set("packetsSent", static_cast<double>(stats->packetsSent));
			result.Set("bytesSent", static_cast<double>(stats->bytesSent));
			result.Set("packetsReceived", static_cast<double>(stats->packetsReceived));
			result.Set("bytesReceived", static_cast<double>(stats->bytesReceived));
			return result;
		} catch (const std::exception &e) {
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
			return env.Undefined();
		}
	}

	Napi::Value DtlsParameters(const Napi::CallbackInfo &info) {
		Napi::Env env = info.Env();
		try {
			auto parameters = RequirePeer(env)->dtlsParameters();
			if (!parameters)
				return env.Null();
			const auto &der = parameters->remoteCertificate;
			auto certificate = Napi::ArrayBuffer::New(env, der.size());
			std::copy(der.begin(), der.end(), static_cast<std::byte *>(certificate.Data()));
			Napi::Object result = Napi::Object::New(env);
			result.Set("role", parameters->isClient ? "client" : "server");
			result.Set("version", static_cast<double>(parameters->version));
			result.Set("cipher", parameters->cipher);
			result.Set("remoteCertificate", certificate);
			return result;
		} catch (const std::exception &e) {
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
			return env.Undefined();
		}
	}

	Napi::Value SetReceivePaused(const Napi::CallbackInfo &info) {
		binding_->dispatcher->SetConsumerPaused(info[0].ToBoolean().Value());
		return info.Env().Undefined();
	}

	Napi::Value Close(const Napi::CallbackInfo &info) {
		try {
			binding_->ClosePeer();
		} catch (const std::exception &e) {
			Napi::Error::New(info.Env(), e.what()).ThrowAsJavaScriptException();
		}
		return info.Env().Undefined();
	}

	Napi::Value GetConnectionState(const Napi::CallbackInfo &info) {
		return Napi::String::New(info.Env(), ToString(RequirePeer(info.Env())->state()));
	}

	Napi::Value GetIceConnectionState(const Napi::CallbackInfo &info) {
		return Napi::String::New(info.Env(), ToString(RequirePeer(info.Env())->iceState()));
	}

	Napi::Value GetIceGatheringState(const Napi::CallbackInfo &info) {
		return Napi::String::New(info.Env(), ToString(RequirePeer(info.Env())->gatheringState()));
	}

	Napi::Value GetSignalingState(const Napi::CallbackInfo &info) {
		return Napi::String::New(info.Env(), ToString(RequirePeer(info.Env())->signalingState()));
	}

	Napi::Value GetRemoteMaxMessageSize(const Napi::CallbackInfo &info) {
		return Napi::Number::New(info.Env(), RequirePeer(info.Env())->remoteMaxMessageSize());
	}

	Napi::Value GetMaxDataChannelId(const Napi::CallbackInfo &info) {
		return Napi::Number::New(info.Env(), RequirePeer(info.Env())->maxDataChannelId());
	}
};

} // namespace
