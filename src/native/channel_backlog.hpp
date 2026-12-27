#pragma once

#include <algorithm>
#include <cstddef>
#include <deque>
#include <stdexcept>
#include <utility>
#include <vector>

namespace webrtc_node {

// Owned by one ChannelBinding under its send mutex. The shared worker queue
// only carries drain tickets, so payload capacity belongs to this backlog.
// SCTP queues what the network has not taken yet without a limit of its own, so
// messages stay charged here until SCTP has sent them.
template <class Message> class ChannelBacklog {
public:
	static constexpr size_t Capacity = 64 * 1024 * 1024;
	static constexpr size_t Overhead = 64;
	static constexpr size_t TurnMessages = 256;
	static constexpr size_t TurnBytes = 1024 * 1024;

	struct Batch {
		std::vector<Message> messages;
		size_t bytes = 0;
		size_t charge = 0;
	};

	size_t Available() const { return Capacity - std::min(Capacity, charged + handedOffCharge); }
	bool HasPending() const { return charged != 0; }
	bool HasQueued() const { return !queued.empty(); }

	// Check before materializing binary payloads. Empty messages still cost one slot.
	void CheckAdmission(size_t bytes) const {
		if (bytes > Capacity - Overhead || bytes + Overhead > Available())
			throw std::runtime_error("Native send queue is full");
	}

	void Push(Message message) {
		CheckAdmission(message.size);
		const size_t charge = message.size + Overhead;
		queued.push_back(std::move(message));
		charged += charge;
	}

	// Retain the charge during handoff. A single large message must make progress.
	Batch TakeBatch() {
		Batch batch;
		while (!queued.empty() && batch.messages.size() < TurnMessages) {
			const size_t size = queued.front().size;
			if (!batch.messages.empty() && batch.bytes + size > TurnBytes)
				break;
			batch.bytes += size;
			batch.charge += size + Overhead;
			batch.messages.push_back(std::move(queued.front()));
			queued.pop_front();
		}
		return batch;
	}

	void Complete(const Batch &batch) {
		charged -= std::min(charged, batch.charge);
		TrackHandoff(batch.messages.size(), batch.bytes, batch.charge);
	}

	void CompleteDirect(size_t bytes) { TrackHandoff(1, bytes, bytes + Overhead); }

	// SCTP sends in order, so what it still buffers belongs to the newest messages.
	// Empty messages add no bytes, so the messages are counted as well.
	void Settle(size_t transportBytes, size_t transportMessages) {
		while (!handedOff.empty() && handedOffBytes - handedOff.front().bytes >= transportBytes &&
		       handedOffMessages - handedOff.front().messages >= transportMessages) {
			handedOffMessages -= handedOff.front().messages;
			handedOffBytes -= handedOff.front().bytes;
			handedOffCharge -= handedOff.front().charge;
			handedOff.pop_front();
		}
	}

	// Only an unstarted drain ticket can be abandoned. Return ownership to
	// the caller so payload destruction happens outside the mutex.
	void Discard(std::deque<Message> &discarded) {
		discarded.swap(queued);
		charged = 0;
	}

private:
	// Neighboring messages share an entry, which is released as a whole.
	static constexpr size_t HandoffGroupCharge = 64 * 1024;

	struct Handoff {
		size_t messages;
		size_t bytes;
		size_t charge;
	};

	void TrackHandoff(size_t messages, size_t bytes, size_t charge) {
		if (!messages)
			return;
		handedOffMessages += messages;
		handedOffBytes += bytes;
		handedOffCharge += charge;
		if (!handedOff.empty() && handedOff.back().charge + charge <= HandoffGroupCharge) {
			handedOff.back().messages += messages;
			handedOff.back().bytes += bytes;
			handedOff.back().charge += charge;
		} else {
			handedOff.push_back({messages, bytes, charge});
		}
	}

	std::deque<Message> queued;
	size_t charged = 0;
	std::deque<Handoff> handedOff;
	size_t handedOffMessages = 0;
	size_t handedOffBytes = 0;
	size_t handedOffCharge = 0;
};

} // namespace webrtc_node
