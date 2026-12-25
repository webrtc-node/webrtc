#pragma once

#include <napi.h>
#include <rtc/rtc.hpp>
#include <algorithm>
#include <atomic>
#include <cstdint>
#include <exception>
#include <functional>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <utility>

#include "event_dispatcher.hpp"

namespace {

struct IceUdpMuxDispatch {
	std::shared_ptr<IceUdpMuxBinding> binding;
	rtc::IceUdpMuxRequest request;
};

struct IceUdpMuxBinding : public std::enable_shared_from_this<IceUdpMuxBinding> {
	static std::shared_ptr<IceUdpMuxBinding> Create(Napi::Env env, Napi::Function callback,
	                                                uint16_t port,
	                                                std::optional<std::string> address) {
		auto binding = std::shared_ptr<IceUdpMuxBinding>(
		    new IceUdpMuxBinding(env, callback, port, std::move(address)));
		try {
			binding->iceUdpMuxListener =
			    std::make_unique<rtc::IceUdpMuxListener>(binding->port, binding->address);
			binding->port = binding->iceUdpMuxListener->port();
			binding->AttachCallback();
		} catch (...) {
			binding->Close();
			throw;
		}
		return binding;
	}

	~IceUdpMuxBinding() { Close(); }

	void Emit(rtc::IceUdpMuxRequest request) {
		std::lock_guard<std::mutex> lock(lifecycleMutex);
		if (!active)
			return;

		// Drop requests beyond the limit. ICE agents send them again.
		if (pendingDispatches.load(std::memory_order_relaxed) >= kMaxPendingDispatches)
			return;

		auto *dispatch = new IceUdpMuxDispatch{shared_from_this(), std::move(request)};
		pendingDispatches.fetch_add(1, std::memory_order_relaxed);
		napi_status status = tsfn.NonBlockingCall(dispatch, Dispatch);
		if (status != napi_ok) {
			pendingDispatches.fetch_sub(1, std::memory_order_relaxed);
			delete dispatch;
		}
	}

	void Close() {
		std::unique_ptr<rtc::IceUdpMuxListener> listener;
		bool release = false;
		{
			std::lock_guard<std::mutex> lock(lifecycleMutex);
			if (!active)
				return;
			active = false;
			listener = std::move(iceUdpMuxListener);
			release = !tsfnReleased;
			tsfnReleased = true;
		}

		if (listener) {
			try {
				listener->OnUnhandledStunRequest(
				    std::function<void(rtc::IceUdpMuxRequest)>{});
				listener->stop();
			} catch (...) {
			}
		}
		if (release)
			tsfn.Release();
	}

	uint16_t Port() const { return port; }

	const std::optional<std::string> &Address() const { return address; }

	bool IsActive() const {
		std::lock_guard<std::mutex> lock(lifecycleMutex);
		return active;
	}

private:
	IceUdpMuxBinding(Napi::Env env, Napi::Function callback, uint16_t port_,
	                 std::optional<std::string> address_)
	    : port(port_), address(std::move(address_)),
	      tsfn(NativeDispatcher::New(env, callback, "webrtc-node ICE UDP mux")) {
		tsfn.Unref(env);
	}

	void AttachCallback() {
		std::weak_ptr<IceUdpMuxBinding> weak = shared_from_this();
		iceUdpMuxListener->OnUnhandledStunRequest([weak](rtc::IceUdpMuxRequest request) {
			if (auto self = weak.lock())
				self->Emit(std::move(request));
		});
	}

	static void Dispatch(Napi::Env env, Napi::Function callback, IceUdpMuxDispatch *dispatch) {
		std::unique_ptr<IceUdpMuxDispatch> scoped(dispatch);
		scoped->binding->pendingDispatches.fetch_sub(1, std::memory_order_relaxed);
		if (!env || !callback)
			return;
		{
			std::lock_guard<std::mutex> lock(scoped->binding->lifecycleMutex);
			if (!scoped->binding->active)
				return;
		}

		Napi::Object request = Napi::Object::New(env);
		request.Set("ufrag", scoped->request.remoteUfrag);
		request.Set("localUfrag", scoped->request.localUfrag);
		request.Set("host", scoped->request.remoteAddress);
		request.Set("port", scoped->request.remotePort);
		callback.Call({request});
	}

	// Unhandled STUN requests that can wait for the JavaScript thread.
	static constexpr uint32_t kMaxPendingDispatches = 256;

	uint16_t port; // the port in use once the listener is open
	const std::optional<std::string> address;
	bool active = true;
	bool tsfnReleased = false;
	std::atomic<uint32_t> pendingDispatches{0};
	mutable std::mutex lifecycleMutex;
	NativeDispatcher tsfn;
	std::unique_ptr<rtc::IceUdpMuxListener> iceUdpMuxListener;
};

void RegisterIceUdpMuxBinding(Napi::Env env, const std::shared_ptr<IceUdpMuxBinding> &binding) {
	auto &registry = env.GetInstanceData<EnvironmentState>()->listeners;
	registry.erase(std::remove_if(registry.begin(), registry.end(),
	                              [](const auto &entry) { return entry.expired(); }),
	               registry.end());
	registry.push_back(binding);
}

std::optional<uint16_t> ActiveIceUdpMuxPort(Napi::Env env) {
	auto &registry = env.GetInstanceData<EnvironmentState>()->listeners;
	std::optional<uint16_t> port;
	registry.erase(std::remove_if(registry.begin(), registry.end(),
	                              [&port](const auto &entry) {
		                              auto binding = entry.lock();
		                              if (!binding)
			                              return true;
		                              if (!binding->IsActive())
			                              return true;
		                              if (!port)
			                              port = binding->Port();
		                              return false;
	                              }),
	               registry.end());
	return port;
}

void CloseAllIceUdpMuxBindings(EnvironmentState *state) {
	auto entries = std::move(state->listeners);
	state->listeners.clear();
	for (auto &entry : entries) {
		if (auto binding = entry.lock())
			binding->Close();
	}
}

class NativeIceUdpMuxListener : public Napi::ObjectWrap<NativeIceUdpMuxListener> {
public:
	static void Init(Napi::Env env, Napi::Object exports) {
		Napi::Function func = DefineClass(
		    env, "NativeIceUdpMuxListener",
		    {
		        InstanceMethod("port", &NativeIceUdpMuxListener::Port),
		        InstanceMethod("address", &NativeIceUdpMuxListener::Address),
		        InstanceMethod("close", &NativeIceUdpMuxListener::Close),
		        InstanceMethod("stop", &NativeIceUdpMuxListener::Close),
		    });
		exports.Set("NativeIceUdpMuxListener", func);
	}

	NativeIceUdpMuxListener(const Napi::CallbackInfo &info)
	    : Napi::ObjectWrap<NativeIceUdpMuxListener>(info) {
		Napi::Env env = info.Env();
		if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsFunction())
			throw Napi::TypeError::New(
			    env, "NativeIceUdpMuxListener requires a port and event callback");
		uint32_t port = info[0].ToNumber().Uint32Value();
		if (port > std::numeric_limits<uint16_t>::max())
			throw Napi::RangeError::New(env, "ICE UDP mux port must be between 0 and 65535");

		std::optional<std::string> address;
		if (info.Length() > 2 && !info[2].IsUndefined() && !info[2].IsNull()) {
			if (!info[2].IsString())
				throw Napi::TypeError::New(env, "ICE UDP mux address must be a string");
			address = info[2].ToString().Utf8Value();
		}

		try {
			binding_ = IceUdpMuxBinding::Create(env, info[1].As<Napi::Function>(),
			                                   static_cast<uint16_t>(port), std::move(address));
			RegisterIceUdpMuxBinding(env, binding_);
		} catch (const std::exception &e) {
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
		}
	}

	~NativeIceUdpMuxListener() override {
		if (binding_)
			binding_->Close();
	}

private:
	std::shared_ptr<IceUdpMuxBinding> binding_;

	Napi::Value Port(const Napi::CallbackInfo &info) {
		return Napi::Number::New(info.Env(), binding_->Port());
	}

	Napi::Value Address(const Napi::CallbackInfo &info) {
		const auto &address = binding_->Address();
		if (!address)
			return info.Env().Undefined();
		return Napi::String::New(info.Env(), *address);
	}

	Napi::Value Close(const Napi::CallbackInfo &info) {
		binding_->Close();
		return info.Env().Undefined();
	}
};

} // namespace
