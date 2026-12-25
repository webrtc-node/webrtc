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
#include <variant>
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
};

// Every received message crosses threads, so keep it much smaller than NativeEvent.
struct ReceivedMessage {
	uint32_t channelId;
	rtc::message_variant data;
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

	void EmitMessage(ReceivedMessage message) {
		std::lock_guard<std::mutex> lock(lifecycleMutex);
		if (!active)
			return;
		queuedMessageCost += MessageCost(message);
		UpdateReceivePauseLocked();
		if (openBatch) {
			openBatch->push_back(std::move(message));
			return;
		}

		auto batch = std::make_shared<MessageBatch>();
		batch->push_back(std::move(message));
		auto *queued = new QueuedBatch{shared_from_this(), batch};
		if (tsfn.NonBlockingCall(queued, DispatchBatch) == napi_ok)
			openBatch = std::move(batch);
		else
			delete queued;
	}

	void Emit(NativeEvent event) {
		event.dispatcher = shared_from_this();
		auto *queued = new NativeEvent(std::move(event));
		std::lock_guard<std::mutex> lock(lifecycleMutex);
		if (!active) {
			delete queued;
			return;
		}

		// Later messages need a new batch so they cannot arrive before this event.
		openBatch.reset();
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

	// Installs the switch that stops the transport from reading further messages. It is
	// only used while the dispatcher is active and must not call back into it.
	void OnReceivePause(std::function<void(bool)> callback) {
		std::lock_guard lock(lifecycleMutex);
		receivePause = std::move(callback);
	}

	// JavaScript asks for a pause while its own message queues are full.
	void SetConsumerPaused(bool paused) {
		std::lock_guard lock(lifecycleMutex);
		consumerPaused = paused;
		UpdateReceivePauseLocked();
	}

	void Close() {
		std::lock_guard<std::mutex> lock(lifecycleMutex);
		openBatch.reset();
		pendingChannels.clear();
		if (active) {
			active = false;
			tsfn.Release();
		}
	}

private:
	using MessageBatch = std::vector<ReceivedMessage>;

	// Each batch holds its own place in the thread-safe function queue.
	struct QueuedBatch {
		std::shared_ptr<EventDispatcher> dispatcher;
		std::shared_ptr<MessageBatch> batch;
	};

	EventDispatcher(Napi::Env env, Napi::Function callback)
	    : tsfn(NativeDispatcher::New(env, callback, "webrtc-node events")) {
		tsfn.Unref(env);
	}

	void Deliver(Napi::Env env, Napi::Function callback,
	             const std::shared_ptr<MessageBatch> &batch) {
		{
			std::lock_guard<std::mutex> lock(lifecycleMutex);
			if (!active)
				return;
			if (openBatch == batch)
				openBatch.reset();
		}

		// No producer can reach the batch once it is no longer open.
		auto &messages = *batch;
		// Message batches cross as (channel ids, payloads) so each message costs one
		// element store rather than a five-property object built through Node-API.
		const size_t count = messages.size();
		size_t batchCost = 0;
		for (const auto &message : messages)
			batchCost += MessageCost(message);
		Napi::ArrayBuffer idsBuffer = Napi::ArrayBuffer::New(env, count * sizeof(uint32_t));
		auto *ids = static_cast<uint32_t *>(idsBuffer.Data());
		Napi::Array payloads = Napi::Array::New(env, count);
		for (uint32_t i = 0; i < count; ++i) {
			ids[i] = messages[i].channelId;
			payloads.Set(i, MessagePayloadToValue(env, messages[i].data));
		}
		callback.Call({Napi::Uint32Array::New(env, count, idsBuffer, 0), payloads});

		// JavaScript has counted these messages by now, and may have asked for a pause.
		std::lock_guard<std::mutex> lock(lifecycleMutex);
		queuedMessageCost -= batchCost;
		UpdateReceivePauseLocked();
	}

	// Small messages occupy much more memory than their payload.
	static size_t MessageCost(const ReceivedMessage &message) {
		return MESSAGE_OVERHEAD +
		       std::visit([](const auto &payload) { return payload.size(); }, message.data);
	}

	void UpdateReceivePauseLocked() {
		if (queuedMessageCost >= MAX_QUEUED_MESSAGE_COST)
			queuePaused = true;
		else if (queuedMessageCost <= MAX_QUEUED_MESSAGE_COST / 2)
			queuePaused = false;
		const bool paused = queuePaused || consumerPaused;
		if (!active || paused == receivePaused || !receivePause)
			return;
		receivePaused = paused;
		receivePause(paused);
	}

	static void DispatchBatch(Napi::Env env, Napi::Function callback, QueuedBatch *queued) {
		std::unique_ptr<QueuedBatch> scoped(queued);
		if (env && callback)
			scoped->dispatcher->Deliver(env, callback, scoped->batch);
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

	static Napi::Value MessagePayloadToValue(Napi::Env env, rtc::message_variant &data) {
		if (const auto *text = std::get_if<std::string>(&data))
			return Napi::String::New(env, *text);

		auto &payload = std::get<rtc::binary>(data);
		if (payload.empty())
			return Napi::ArrayBuffer::New(env, 0);

		// Copying small payloads is cheaper than a finalizer-tracked external buffer.
		if (payload.size() > SMALL_PAYLOAD_COPY_BYTES) {
			auto bytes = std::make_unique<rtc::binary>(std::move(payload));
			napi_value buffer;
			const napi_status status = napi_create_external_arraybuffer(
			    env, bytes->data(), bytes->size(),
			    [](napi_env, void *, void *hint) { delete static_cast<rtc::binary *>(hint); },
			    bytes.get(), &buffer);
			if (status == napi_ok) {
				bytes.release();
				return Napi::Value(env, buffer);
			}
			// Runtimes with a V8 memory cage, such as Electron, reject external buffers.
			payload = std::move(*bytes);
		}

		Napi::ArrayBuffer copy = Napi::ArrayBuffer::New(env, payload.size());
		std::memcpy(copy.Data(), payload.data(), payload.size());
		return copy;
	}

	static Napi::Object EventToObject(Napi::Env env, NativeEvent &event);

	static constexpr size_t SMALL_PAYLOAD_COPY_BYTES = 16 * 1024;
	// Matches MESSAGE_OVERHEAD in src/channel/receive-window.ts.
	static constexpr size_t MESSAGE_OVERHEAD = 256;
	// Matches MAX_QUEUED_COST in src/channel/receive-window.ts.
	static constexpr size_t MAX_QUEUED_MESSAGE_COST = 16 * 1024 * 1024;

	bool active = true;
	std::mutex lifecycleMutex;
	std::shared_ptr<MessageBatch> openBatch; // guarded by lifecycleMutex; accepts messages
	std::unordered_set<uint32_t> pendingChannels;
	std::function<void(bool)> receivePause; // guarded by lifecycleMutex, like the rest
	size_t queuedMessageCost = 0;           // messages waiting for the JavaScript thread
	bool queuePaused = false;
	bool consumerPaused = false;
	bool receivePaused = false;
	NativeDispatcher tsfn;
};

} // namespace
