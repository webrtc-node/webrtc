#pragma once

#include <napi.h>
#include <rtc/rtc.hpp>
#include <cstdint>
#include <cstring>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_set>
#include <utility>
#include <vector>

#include "environment.hpp"

namespace {

struct ChannelBinding;
struct EventDispatcher;

// Unlike the untyped wrapper, dispatch also runs with a null environment so
// queued native payloads are reclaimed when Node discards callbacks at exit.
class NativeDispatcher {
	using Job = std::function<void(Napi::Env, Napi::Function)>;
	static void Dispatch(Napi::Env env, Napi::Function callback, void *, Job *job) {
		std::unique_ptr<Job> owned(job);
		(*owned)(env, callback);
	}
	using Function = Napi::TypedThreadSafeFunction<void, Job, Dispatch>;
	Function function;
	bool released = false;

public:
	static NativeDispatcher New(Napi::Env env, Napi::Function callback, const char *name) {
		NativeDispatcher dispatcher;
		dispatcher.function = Function::New(env, callback, name, 0, 1);
		// Cleanup hooks run in reverse registration order. Stop our producers before
		// Node closes any of the thread-safe function handles they can still call.
		auto *state = env.GetInstanceData<EnvironmentState>();
		state->cleanupHook.Remove(env);
		state->cleanupHook = env.AddCleanupHook(CleanupEnvironment, state);
		return dispatcher;
	}
	template <typename Data, typename Callback>
	napi_status NonBlockingCall(Data *data, Callback callback) {
		if (released)
			return napi_closing;
		auto job = std::make_unique<Job>([data, callback](Napi::Env env, Napi::Function fn) {
			callback(env, fn, data);
		});
		auto status = function.NonBlockingCall(job.get());
		if (status == napi_ok)
			job.release();
		// Node consumes our acquisition when environment shutdown returns napi_closing.
		// The handle must never be used again, including by Release().
		else if (status == napi_closing)
			released = true;
		return status;
	}
	void Ref(Napi::Env env) {
		if (!released)
			function.Ref(env);
	}
	void Unref(Napi::Env env) {
		if (!released)
			function.Unref(env);
	}
	void Release() {
		if (!released) {
			released = true;
			function.Release();
		}
	}
};

Napi::Object CandidateToObject(Napi::Env env, const rtc::Candidate &candidate) {
	Napi::Object object = Napi::Object::New(env);
	object.Set("candidate", candidate.candidate());
	object.Set("sdpMid", candidate.mid());
	object.Set("peerReflexive", candidate.type() == rtc::Candidate::Type::PeerReflexive);
	object.Set("priority", candidate.priority());
	object.Set("foundation", candidate.foundation());
	object.Set("component", candidate.component());
	if (candidate.transportType() == rtc::Candidate::TransportType::Udp)
		object.Set("protocol", "udp");
	if (auto address = candidate.address())
		object.Set("address", *address);
	if (auto port = candidate.port())
		object.Set("port", *port);
	return object;
}

struct NativeEvent {
	std::shared_ptr<const rtc::PeerConnection::IceUpdate> ice;
	std::shared_ptr<EventDispatcher> dispatcher;
	std::string target;
	std::string type;
	uint32_t channelId = 0;
	std::shared_ptr<ChannelBinding> channel;
	std::string state;
	std::string descriptionType;
	std::string sdp;
	std::string candidate;
	std::string mid;
	std::string error;
	bool binary = false;
	std::string text;
	rtc::binary bytes;
};

struct EventDispatcher : public std::enable_shared_from_this<EventDispatcher> {
	static std::shared_ptr<EventDispatcher> Create(Napi::Env env, Napi::Function callback) {
		return std::shared_ptr<EventDispatcher>(new EventDispatcher(env, callback));
	}

	~EventDispatcher() { Close(); }

	// A message drain already scheduled for another channel can run before
	// the incoming channel's announcement. Track only that short interval.
	void ExpectChannel(uint32_t id) {
		std::lock_guard lock(lifecycleMutex);
		if (active)
			pendingChannels.insert(id);
	}

	bool IsChannelPending(uint32_t id) {
		std::lock_guard lock(lifecycleMutex);
		return pendingChannels.count(id) != 0;
	}

	void CancelChannelAnnouncement(uint32_t id) {
		std::lock_guard lock(lifecycleMutex);
		pendingChannels.erase(id);
	}

	void Emit(NativeEvent event) {
		if (event.target != "datachannel" || event.type != "message") {
			EmitDirect(std::move(event));
			return;
		}

		bool scheduleDispatch = false;
		std::lock_guard<std::mutex> lock(lifecycleMutex);
		if (!active) {
			return;
		}

		pendingEvents.push_back(std::move(event));
		if (!dispatchScheduled) {
			dispatchScheduled = true;
			scheduleDispatch = true;
		}
		if (!scheduleDispatch)
			return;

		QueueDispatchLocked();
	}

	void EmitDirect(NativeEvent event) {
		event.dispatcher = shared_from_this();
		auto *queued = new NativeEvent(std::move(event));
		std::lock_guard<std::mutex> lock(lifecycleMutex);
		if (!active) {
			delete queued;
			return;
		}

		napi_status status = tsfn.NonBlockingCall(queued, DispatchDirect);
		if (status != napi_ok) {
			if (queued->channel)
				pendingChannels.erase(queued->channelId);
			delete queued;
		}
	}

	// Candidate gathering is bounded work that always reports its end, so it keeps
	// the event loop alive. Waiting for a remote peer does not. JavaScript thread only.
	void HoldEventLoop(Napi::Env env) {
		std::lock_guard lock(lifecycleMutex);
		tsfn.Ref(env);
	}

	void ReleaseEventLoop(Napi::Env env) {
		std::lock_guard lock(lifecycleMutex);
		tsfn.Unref(env);
	}

	void Close() {
		std::lock_guard<std::mutex> lock(lifecycleMutex);
		pendingEvents.clear();
		pendingChannels.clear();
		dispatchScheduled = false;
		if (active) {
			active = false;
			tsfn.Release();
		}
	}

private:
	EventDispatcher(Napi::Env env, Napi::Function callback)
	    : tsfn(NativeDispatcher::New(env, callback, "webrtc-node events")) {
		tsfn.Unref(env);
	}

	void Drain(Napi::Env env, Napi::Function callback) {
		std::vector<NativeEvent> events;
		{
			std::lock_guard<std::mutex> lock(lifecycleMutex);
			if (pendingEvents.empty()) {
				dispatchScheduled = false;
				return;
			}
			events.swap(pendingEvents);
		}

		// Message batches cross as (channel ids, payloads) so each message costs one
		// element store rather than a five-property object built through Node-API.
		const size_t count = events.size();
		Napi::ArrayBuffer idsBuffer = Napi::ArrayBuffer::New(env, count * sizeof(uint32_t));
		auto *ids = static_cast<uint32_t *>(idsBuffer.Data());
		Napi::Array payloads = Napi::Array::New(env, count);
		for (uint32_t i = 0; i < count; ++i) {
			ids[i] = events[i].channelId;
			payloads.Set(i, MessagePayloadToValue(env, events[i]));
		}
		callback.Call({Napi::Uint32Array::New(env, count, idsBuffer, 0), payloads});

		std::lock_guard<std::mutex> lock(lifecycleMutex);
		if (!active || pendingEvents.empty()) {
			dispatchScheduled = false;
			return;
		}
		QueueDispatchLocked();
	}

	void QueueDispatchLocked() {
		auto *dispatcher = new std::shared_ptr<EventDispatcher>(shared_from_this());
		napi_status status = tsfn.NonBlockingCall(dispatcher, DispatchQueued);
		if (status != napi_ok) {
			dispatchScheduled = false;
			pendingEvents.clear();
			delete dispatcher;
		}
	}

	static void DispatchQueued(Napi::Env env, Napi::Function callback,
	                           std::shared_ptr<EventDispatcher> *dispatcher) {
		std::shared_ptr<EventDispatcher> scoped = std::move(*dispatcher);
		delete dispatcher;
		if (!env || !callback)
			return;
		scoped->Drain(env, callback);
	}

	static void DispatchDirect(Napi::Env env, Napi::Function callback, NativeEvent *event) {
		std::unique_ptr<NativeEvent> scoped(event);
		if (!env || !callback)
			return;
		{
			std::lock_guard lock(scoped->dispatcher->lifecycleMutex);
			if (!scoped->dispatcher->active)
				return;
			if (scoped->channel)
				scoped->dispatcher->pendingChannels.erase(scoped->channelId);
		}
		// The loop still finishes this callback and the tasks it schedules. A native
		// close can end gathering without a completion event.
		if ((scoped->type == "icegatheringstatechange" && scoped->state == "complete") ||
		    (scoped->type == "connectionstatechange" && scoped->state == "closed"))
			scoped->dispatcher->ReleaseEventLoop(env);
		callback.Call({EventToObject(env, *scoped)});
	}

	static Napi::Value MessagePayloadToValue(Napi::Env env, NativeEvent &event) {
		if (!event.binary)
			return Napi::String::New(env, event.text);

		if (event.bytes.empty())
			return Napi::ArrayBuffer::New(env, 0);

		// Copying small payloads is cheaper than a finalizer-tracked external buffer.
		if (event.bytes.size() <= SMALL_PAYLOAD_COPY_BYTES) {
			Napi::ArrayBuffer copy = Napi::ArrayBuffer::New(env, event.bytes.size());
			std::memcpy(copy.Data(), event.bytes.data(), event.bytes.size());
			return copy;
		}

		auto *bytes = new rtc::binary(std::move(event.bytes));
		return Napi::ArrayBuffer::New(
		    env, bytes->data(), bytes->size(),
		    [](Napi::Env, void *, rtc::binary *finalizedBytes) { delete finalizedBytes; },
		    bytes);
	}

	static Napi::Object EventToObject(Napi::Env env, NativeEvent &event);

	static constexpr size_t SMALL_PAYLOAD_COPY_BYTES = 16 * 1024;

	bool active = true;
	std::mutex lifecycleMutex;
	std::vector<NativeEvent> pendingEvents;
	std::unordered_set<uint32_t> pendingChannels;
	bool dispatchScheduled = false;
	NativeDispatcher tsfn;
};

} // namespace
