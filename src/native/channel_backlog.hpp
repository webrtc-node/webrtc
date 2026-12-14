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
template <class Message> class ChannelBacklog {
public:
	static constexpr size_t Capacity = 64 * 1024 * 1024;
	static constexpr size_t Overhead = 64;
	static constexpr size_t TurnMessages = 256;
	static constexpr size_t TurnBytes = 1024 * 1024;

	struct Batch {
		std::vector<Message> messages;
		size_t charge = 0;
	};

	size_t Available() const { return Capacity - charged; }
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
		size_t bytes = 0;
		while (!queued.empty() && batch.messages.size() < TurnMessages && bytes < TurnBytes) {
			bytes += queued.front().size;
			batch.charge += queued.front().size + Overhead;
			batch.messages.push_back(std::move(queued.front()));
			queued.pop_front();
		}
		return batch;
	}

	void Complete(const Batch &batch) {
		charged -= std::min(charged, batch.charge);
	}

	// Only an unstarted drain ticket can be abandoned. Return ownership to
	// the caller so payload destruction happens outside the mutex.
	void Discard(std::deque<Message> &discarded) {
		discarded.swap(queued);
		charged = 0;
	}

private:
	std::deque<Message> queued;
	size_t charged = 0;
};

} // namespace webrtc_node
