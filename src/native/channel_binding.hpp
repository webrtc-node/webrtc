#pragma once

#include <napi.h>
#include <rtc/rtc.hpp>
#include <algorithm>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <deque>
#include <exception>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <utility>
#include <variant>
#include <vector>

#include "event_dispatcher.hpp"

namespace {

std::atomic<uint32_t> nextChannelId{1};

uint32_t AllocateChannelId() {
	uint32_t id;
	do {
		id = nextChannelId.fetch_add(1, std::memory_order_relaxed);
	} while (id == 0);
	return id;
}

struct ChannelOptions {
	bool ordered = true;
	bool negotiated = false;
	std::optional<uint16_t> id;
	std::optional<uint32_t> maxPacketLifeTime;
	std::optional<uint32_t> maxRetransmits;
	std::string protocol;
};

struct ChannelBinding : public std::enable_shared_from_this<ChannelBinding> {
	using ClosedCallback = std::function<void(uint32_t, const ChannelBinding *)>;

	static std::shared_ptr<ChannelBinding> Create(std::shared_ptr<rtc::DataChannel> dataChannel,
	                                              std::shared_ptr<EventDispatcher> dispatcher,
	                                              std::shared_ptr<SendQueue> sendQueue,
	                                              std::shared_ptr<PeerSendHandoff> handoff,
	                                              ChannelOptions options,
	                                              bool incoming,
	                                              ClosedCallback closedCallback) {
		auto binding = std::shared_ptr<ChannelBinding>(new ChannelBinding(
		    std::move(dataChannel), std::move(dispatcher), std::move(sendQueue), std::move(handoff),
		    std::move(options), std::move(closedCallback)));
		if (incoming)
			binding->dispatcher->ExpectChannel(binding->id);
		try {
			binding->AttachCallbacks();
		} catch (...) {
			if (incoming)
				binding->dispatcher->CancelChannelAnnouncement(binding->id);
			throw;
		}
		return binding;
	}

	static ChannelOptions IncomingOptions(const std::shared_ptr<rtc::DataChannel> &dataChannel) {
		ChannelOptions options;
		options.negotiated = false;
		options.protocol = dataChannel->protocol();
		rtc::Reliability reliability = dataChannel->reliability();
		options.ordered = !reliability.unordered;
		if (reliability.maxPacketLifeTime)
			options.maxPacketLifeTime =
			    static_cast<uint32_t>(reliability.maxPacketLifeTime->count());
		if (reliability.maxRetransmits)
			options.maxRetransmits = static_cast<uint32_t>(*reliability.maxRetransmits);
		return options;
	}

	// Payloads wait in a per-channel backlog; the shared send worker drains busy
	// channels in bounded turns instead of running one queued job per message.
	template <typename Producer> bool Send(size_t size, Producer produce) {
		if (closeRequested.load() || sendsCancelled.load() || !handoff->Accepting() ||
		    !dataChannel->isOpen())
			throw std::runtime_error("DataChannel is not open");
		if (size > dataChannel->maxMessageSize())
			throw std::invalid_argument("Message size exceeds limit");
		const size_t cost = BacklogCost(size);
		{
			std::lock_guard lock(sendMutex);
			if (cost > MAX_CHANNEL_BACKLOG_BYTES - backlogBytes)
				throw std::runtime_error("Native send queue is full");
		}
		// Only this channel's JavaScript thread admits payloads, so capacity cannot shrink here.
		auto data = produce();
		bool schedule = false;
		{
			std::lock_guard lock(sendMutex);
			backlog.push_back({std::move(data), size});
			backlogBytes += cost;
			pendingSendBytes.fetch_add(size);
			schedule = BeginDrainLocked();
		}
		if (schedule)
			ScheduleDrain();
		return true;
	}

	size_t AvailableSendBytes() {
		std::lock_guard lock(sendMutex);
		return MAX_CHANNEL_BACKLOG_BYTES - backlogBytes;
	}

	size_t BufferedAmount() const {
		// Read our backlog first: a handoff to SCTP must never expose a false zero.
		const size_t pending = pendingSendBytes.load();
		return pending + dataChannel->bufferedAmount();
	}

	bool HasPendingSends() {
		std::lock_guard lock(sendMutex);
		return backlogBytes != 0;
	}

	void Close() {
		if (closeRequested.exchange(true) || !handoff->Accepting())
			return;
		bool schedule = false;
		{
			// The drain closes the channel after every previously accepted send.
			std::lock_guard lock(sendMutex);
			closeQueued = true;
			schedule = BeginDrainLocked();
		}
		if (schedule)
			ScheduleDrain();
	}

	void DeactivateCallbacks() {
		{
			std::lock_guard<std::mutex> lock(callbacksMutex);
			if (!callbacksActive)
				return;
			callbacksActive = false;
		}
		auto dc = dataChannel;
		if (dc)
			dc->resetCallbacks();
	}

	const uint32_t id;
	std::shared_ptr<rtc::DataChannel> dataChannel;
	std::shared_ptr<EventDispatcher> dispatcher;
	ChannelOptions options;

private:
	struct PendingSend {
		rtc::message_variant data;
		size_t size;
	};

	// Per-channel backlog bound, matching browser-style per-channel buffering.
	// Each message is charged a fixed overhead so empty messages stay bounded.
	static constexpr size_t MAX_CHANNEL_BACKLOG_BYTES = 64 * 1024 * 1024;
	static constexpr size_t BACKLOG_MESSAGE_OVERHEAD = 64;
	static constexpr size_t DRAIN_TURN_MESSAGES = 256;
	static constexpr size_t DRAIN_TURN_BYTES = 1024 * 1024;

	static size_t BacklogCost(size_t size) {
		return size > MAX_CHANNEL_BACKLOG_BYTES ? MAX_CHANNEL_BACKLOG_BYTES + 1
		                                        : size + BACKLOG_MESSAGE_OVERHEAD;
	}

	// A busy channel holds one peer handoff token until its backlog is handed
	// to SCTP, so peer teardown still waits for every accepted send.
	bool BeginDrainLocked() {
		if (drainQueued)
			return false;
		drainQueued = true;
		handoffPending.emplace(*handoff);
		return true;
	}

	// Releases queued work that can no longer run; the caller must not hold sendMutex.
	void AbandonDrain() {
		std::deque<PendingSend> discarded;
		{
			std::lock_guard lock(sendMutex);
			discarded.swap(backlog);
			backlogBytes = 0;
			closeQueued = false;
			drainQueued = false;
			handoffPending.reset();
		}
		size_t bytes = 0;
		for (const auto &pending : discarded)
			bytes += pending.size;
		pendingSendBytes.fetch_sub(bytes);
	}

	// Abandons the drain if the worker discards the job without running it.
	struct DrainTicket {
		std::shared_ptr<ChannelBinding> binding;
		bool ran = false;
		~DrainTicket() {
			if (!ran && binding)
				binding->AbandonDrain();
		}
	};

	void ScheduleDrain() {
		auto ticket = std::make_shared<DrainTicket>();
		ticket->binding = shared_from_this();
		try {
			sendQueue->Enqueue([ticket]() {
				ticket->ran = true;
				ticket->binding->Drain();
			}, 0, true);
		} catch (...) {
			ticket->ran = true;
			AbandonDrain();
			throw;
		}
	}

	// Runs on the send worker. One turn sends a bounded batch, then yields the
	// worker to other channels by re-queueing itself if more work remains.
	void Drain() {
		std::vector<PendingSend> batch;
		bool closeNow = false;
		{
			std::lock_guard lock(sendMutex);
			size_t batchBytes = 0;
			while (!backlog.empty() && batch.size() < DRAIN_TURN_MESSAGES &&
			       (batch.empty() || batchBytes < DRAIN_TURN_BYTES)) {
				batchBytes += backlog.front().size;
				batch.push_back(std::move(backlog.front()));
				backlog.pop_front();
			}
			if (backlog.empty() && closeQueued) {
				closeQueued = false;
				closeNow = true;
			}
		}

		size_t sentBytes = 0;
		size_t cost = 0;
		for (auto &pending : batch) {
			cost += BacklogCost(pending.size);
			if (!sendsCancelled.load() && handoff->CanHandoff()) {
				try {
					// A false result means SCTP buffered the accepted message; never resend it.
					dataChannel->send(std::move(pending.data));
				} catch (const std::exception &error) {
					NativeEvent event;
					event.target = "datachannel";
					event.type = "error";
					event.channelId = id;
					event.error = error.what();
					Emit(std::move(event));
				}
			}
			// Decrease after the SCTP handoff so bufferedAmount never reports a false zero.
			pendingSendBytes.fetch_sub(pending.size);
			sentBytes += pending.size;
		}
		batch.clear();

		if (closeNow) {
			try {
				dataChannel->close();
			} catch (...) {
			}
		}

		bool more = false;
		{
			std::lock_guard lock(sendMutex);
			backlogBytes -= std::min(backlogBytes, cost);
			more = !backlog.empty() || closeQueued;
			if (!more) {
				drainQueued = false;
				handoffPending.reset();
			}
		}

		// Announce an empty backlog so JS can settle bufferedAmount without timer polling.
		if (sentBytes > 0 && pendingSendBytes.load() == 0 && !sendsCancelled.load())
			EmitSendDrain();
		if (more) {
			try {
				ScheduleDrain();
			} catch (...) {
			}
		}
	}

	ChannelBinding(std::shared_ptr<rtc::DataChannel> dataChannel_,
	               std::shared_ptr<EventDispatcher> dispatcher_, std::shared_ptr<SendQueue> sendQueue_,
	               std::shared_ptr<PeerSendHandoff> handoff_,
	               ChannelOptions options_,
	               ClosedCallback closedCallback_)
	    : id(AllocateChannelId()), dataChannel(std::move(dataChannel_)),
	      dispatcher(std::move(dispatcher_)), options(std::move(options_)),
	      sendQueue(std::move(sendQueue_)), handoff(std::move(handoff_)),
	      closedCallback(std::move(closedCallback_)) {}

	void Emit(NativeEvent event) {
		std::lock_guard<std::mutex> lock(callbacksMutex);
		if (!callbacksActive)
			return;
		dispatcher->Emit(std::move(event));
	}

	void EmitSendDrain() {
		NativeEvent event;
		event.target = "datachannel";
		event.type = "senddrain";
		event.channelId = id;
		Emit(std::move(event));
	}

	void AttachCallbacks() {
		std::weak_ptr<ChannelBinding> weak = shared_from_this();

		dataChannel->onOpen([weak]() {
			if (auto self = weak.lock()) {
				NativeEvent event;
				event.target = "datachannel";
				event.type = "open";
				event.channelId = self->id;
				self->Emit(std::move(event));
			}
		});

		dataChannel->onClosed([weak]() {
			if (auto self = weak.lock()) {
				self->sendsCancelled.store(true);
				NativeEvent event;
				event.target = "datachannel";
				event.type = "close";
				event.channelId = self->id;
				self->Emit(std::move(event));
				if (self->closedCallback)
					self->closedCallback(self->id, self.get());
			}
		});

		dataChannel->onError([weak](std::string error) {
			if (auto self = weak.lock()) {
				NativeEvent event;
				event.target = "datachannel";
				event.type = "error";
				event.channelId = self->id;
				event.error = std::move(error);
				self->Emit(std::move(event));
			}
		});

		dataChannel->onBufferedAmountLow([weak]() {
			if (auto self = weak.lock()) {
				NativeEvent event;
				event.target = "datachannel";
				event.type = "bufferedamountlow";
				event.channelId = self->id;
				self->Emit(std::move(event));
			}
		});

		dataChannel->onMessage([weak](rtc::message_variant data) {
			if (auto self = weak.lock()) {
				NativeEvent event;
				event.target = "datachannel";
				event.type = "message";
				event.channelId = self->id;
				if (std::holds_alternative<std::string>(data)) {
					event.binary = false;
					event.text = std::get<std::string>(std::move(data));
				} else {
					event.binary = true;
					event.bytes = std::move(std::get<rtc::binary>(data));
				}
				self->Emit(std::move(event));
			}
		});
	}

	bool callbacksActive = true;
	std::shared_ptr<SendQueue> sendQueue;
	std::mutex sendMutex;
	std::deque<PendingSend> backlog;  // guarded by sendMutex
	size_t backlogBytes = 0;          // guarded by sendMutex; payload plus overhead
	bool drainQueued = false;         // guarded by sendMutex
	bool closeQueued = false;         // guarded by sendMutex
	std::shared_ptr<PeerSendHandoff> handoff;
	// Declared after handoff so the token is destroyed while its tracker is alive.
	std::optional<PeerSendHandoff::Pending> handoffPending; // guarded by sendMutex
	std::atomic<size_t> pendingSendBytes{0};
	std::atomic<bool> closeRequested{false};
	std::atomic<bool> sendsCancelled{false};
	std::mutex callbacksMutex;
	ClosedCallback closedCallback;
};

class NativeDataChannel : public Napi::ObjectWrap<NativeDataChannel> {
public:
	static void Init(Napi::Env env, Napi::Object exports) {
		Napi::Function func = DefineClass(
		    env, "NativeDataChannel",
		    {
		        InstanceMethod("sendString", &NativeDataChannel::SendString),
		        InstanceMethod("sendBinary", &NativeDataChannel::SendBinary),
		        InstanceMethod("close", &NativeDataChannel::Close),
		        InstanceMethod("setBufferedAmountLowThreshold",
		                       &NativeDataChannel::SetBufferedAmountLowThreshold),
		        InstanceAccessor("bindingId", &NativeDataChannel::GetBindingId, nullptr),
		        InstanceAccessor("id", &NativeDataChannel::GetId, nullptr),
		        InstanceAccessor("label", &NativeDataChannel::GetLabel, nullptr),
		        InstanceAccessor("protocol", &NativeDataChannel::GetProtocol, nullptr),
		        InstanceAccessor("ordered", &NativeDataChannel::GetOrdered, nullptr),
		        InstanceAccessor("negotiated", &NativeDataChannel::GetNegotiated, nullptr),
		        InstanceAccessor("maxPacketLifeTime", &NativeDataChannel::GetMaxPacketLifeTime,
		                         nullptr),
		        InstanceAccessor("maxRetransmits", &NativeDataChannel::GetMaxRetransmits, nullptr),
		        InstanceAccessor("bufferedAmount", &NativeDataChannel::GetBufferedAmount, nullptr),
		        InstanceAccessor("availableSendBytes", &NativeDataChannel::GetAvailableSendBytes,
		                         nullptr),
		        InstanceAccessor("isOpen", &NativeDataChannel::GetIsOpen, nullptr),
		        InstanceAccessor("isClosed", &NativeDataChannel::GetIsClosed, nullptr),
		        InstanceAccessor("maxMessageSize", &NativeDataChannel::GetMaxMessageSize, nullptr),
		        InstanceAccessor("hasPendingSends", &NativeDataChannel::HasPendingSends, nullptr),
		    });
		env.GetInstanceData<EnvironmentState>()->dataChannelConstructor = Napi::Persistent(func);
		exports.Set("NativeDataChannel", func);
	}

	static Napi::Object NewInstance(Napi::Env env, std::shared_ptr<ChannelBinding> binding) {
		auto *payload = new std::shared_ptr<ChannelBinding>(std::move(binding));
		auto external = Napi::External<std::shared_ptr<ChannelBinding>>::New(
		    env, payload, [](Napi::Env, std::shared_ptr<ChannelBinding> *data) { delete data; });
		return env.GetInstanceData<EnvironmentState>()->dataChannelConstructor.New({external});
	}

	NativeDataChannel(const Napi::CallbackInfo &info) : Napi::ObjectWrap<NativeDataChannel>(info) {
		if (!info[0].IsExternal())
			throw Napi::TypeError::New(info.Env(), "NativeDataChannel requires a native binding");
		binding_ = *info[0].As<Napi::External<std::shared_ptr<ChannelBinding>>>().Data();
	}

private:
	std::shared_ptr<ChannelBinding> binding_;

	Napi::Value SendString(const Napi::CallbackInfo &info) {
		Napi::Env env = info.Env();
		try {
			Napi::String value = info[0].ToString();
			size_t size;
			if (napi_get_value_string_utf8(env, value, nullptr, 0, &size) != napi_ok)
				throw Napi::Error::New(env);
			bool sent = binding_->Send(size, [&]() {
				std::string data(size, '\0');
				if (napi_get_value_string_utf8(env, value, data.data(), size + 1, nullptr) != napi_ok)
					throw Napi::Error::New(env);
				return rtc::message_variant(std::move(data));
			});
			return Napi::Boolean::New(env, sent);
		} catch (const std::exception &e) {
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
			return env.Undefined();
		}
	}

	Napi::Value SendBinary(const Napi::CallbackInfo &info) {
		Napi::Env env = info.Env();
		try {
			if (!info[0].IsTypedArray())
				throw std::invalid_argument("sendBinary expects a Uint8Array");
			auto view = info[0].As<Napi::Uint8Array>();
			const auto *bytes = reinterpret_cast<const rtc::byte *>(view.Data());
			const size_t size = view.ByteLength();
			bool sent = binding_->Send(size, [&]() {
				rtc::binary data(size);
				if (!data.empty())
					std::memcpy(data.data(), bytes, data.size());
				return rtc::message_variant(std::move(data));
			});
			return Napi::Boolean::New(env, sent);
		} catch (const std::exception &e) {
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
			return env.Undefined();
		}
	}

	Napi::Value Close(const Napi::CallbackInfo &info) {
		try {
			binding_->Close();
		} catch (const std::exception &e) {
			Napi::Error::New(info.Env(), e.what()).ThrowAsJavaScriptException();
		}
		return info.Env().Undefined();
	}

	Napi::Value SetBufferedAmountLowThreshold(const Napi::CallbackInfo &info) {
		Napi::Env env = info.Env();
		try {
			size_t value = info[0].ToNumber().Uint32Value();
			binding_->dataChannel->setBufferedAmountLowThreshold(value);
		} catch (const std::exception &e) {
			Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
		}
		return env.Undefined();
	}

	Napi::Value GetBindingId(const Napi::CallbackInfo &info) {
		return Napi::Number::New(info.Env(), binding_->id);
	}

	Napi::Value GetId(const Napi::CallbackInfo &info) {
		auto id = binding_->dataChannel->id();
		if (!id)
			return info.Env().Null();
		return Napi::Number::New(info.Env(), *id);
	}

	Napi::Value GetLabel(const Napi::CallbackInfo &info) {
		return Napi::String::New(info.Env(), binding_->dataChannel->label());
	}

	Napi::Value GetProtocol(const Napi::CallbackInfo &info) {
		return Napi::String::New(info.Env(), binding_->dataChannel->protocol());
	}

	Napi::Value GetOrdered(const Napi::CallbackInfo &info) {
		return Napi::Boolean::New(info.Env(), binding_->options.ordered);
	}

	Napi::Value GetNegotiated(const Napi::CallbackInfo &info) {
		return Napi::Boolean::New(info.Env(), binding_->options.negotiated);
	}

	Napi::Value GetMaxPacketLifeTime(const Napi::CallbackInfo &info) {
		if (!binding_->options.maxPacketLifeTime)
			return info.Env().Null();
		return Napi::Number::New(info.Env(), *binding_->options.maxPacketLifeTime);
	}

	Napi::Value GetMaxRetransmits(const Napi::CallbackInfo &info) {
		if (!binding_->options.maxRetransmits)
			return info.Env().Null();
		return Napi::Number::New(info.Env(), *binding_->options.maxRetransmits);
	}

	Napi::Value GetAvailableSendBytes(const Napi::CallbackInfo &info) {
		return Napi::Number::New(info.Env(), binding_->AvailableSendBytes());
	}

	Napi::Value GetBufferedAmount(const Napi::CallbackInfo &info) {
		return Napi::Number::New(info.Env(), binding_->BufferedAmount());
	}

	Napi::Value GetIsOpen(const Napi::CallbackInfo &info) {
		return Napi::Boolean::New(info.Env(), binding_->dataChannel->isOpen());
	}

	Napi::Value GetIsClosed(const Napi::CallbackInfo &info) {
		return Napi::Boolean::New(info.Env(), binding_->dataChannel->isClosed());
	}

	Napi::Value HasPendingSends(const Napi::CallbackInfo &info) {
		return Napi::Boolean::New(info.Env(), binding_->HasPendingSends());
	}

	Napi::Value GetMaxMessageSize(const Napi::CallbackInfo &info) {
		return Napi::Number::New(info.Env(), binding_->dataChannel->maxMessageSize());
	}
};

// Incoming channel events need the complete native wrapper to construct a JS value.
Napi::Object EventDispatcher::EventToObject(Napi::Env env, NativeEvent &event) {
	Napi::Object object = Napi::Object::New(env);
	object.Set("target", event.target);
	object.Set("type", event.type);
	if (event.channelId)
		object.Set("channelId", event.channelId);
	if (!event.state.empty())
		object.Set("state", event.state);
	if (!event.descriptionType.empty()) {
		Napi::Object description = Napi::Object::New(env);
		description.Set("type", event.descriptionType);
		description.Set("sdp", event.sdp);
		object.Set("description", description);
	}
	if (!event.candidate.empty() || !event.mid.empty()) {
		Napi::Object candidate = Napi::Object::New(env);
		candidate.Set("candidate", event.candidate);
		if (!event.mid.empty())
			candidate.Set("sdpMid", event.mid);
		object.Set("candidate", candidate);
	}
	if (!event.error.empty())
		object.Set("error", event.error);
	if (event.type == "message") {
		object.Set("binary", event.binary);
		object.Set("data", MessagePayloadToValue(env, event));
	}
	if (event.channel) {
		object.Set("channel", NativeDataChannel::NewInstance(env, event.channel));
		object.Set("channelId", event.channel->id);
		object.Set("channelReadyState", "open");
	}

	return object;
}

} // namespace
