#pragma once

#include <rtc/rtc.hpp>
#include <chrono>
#include <memory>
#include <mutex>
#include <optional>
#include <utility>
#include <vector>

#include "environment.hpp"

namespace {

constexpr auto PEER_CLOSE_TIMEOUT = std::chrono::seconds(5);
// The wait ends with the peer's last send. All peers share the send queue, and a full one
// can take seconds to get there.
constexpr auto PEER_CLOSE_HANDOFF_GRACE = std::chrono::seconds(10);
// Browsers drop the messages of a new channel when the connection ends before the page
// knows the channel. Messages can follow right after the channel opens, so give the
// remote peer this long, unless it already sent a message on the channel.
constexpr auto CHANNEL_ANNOUNCEMENT_TIME = std::chrono::milliseconds(50);

void CloseDataChannelForTeardown(const std::shared_ptr<rtc::DataChannel> &dataChannel) {
	if (!dataChannel)
		return;
	try {
		// Closing also resets the callbacks. Resetting them first would leave an open
		// channel without a reader.
		dataChannel->close();
	} catch (...) {
	}
}

// Holds the channels that the remote peer opens while this one closes. Closing them at once
// would tell the remote peer that they were closed normally instead of with an error.
class LateChannels {
public:
	void Add(std::shared_ptr<rtc::DataChannel> dataChannel) {
		{
			std::lock_guard<std::mutex> lock(mutex);
			if (!closed) {
				dataChannels.push_back(std::move(dataChannel));
				return;
			}
		}
		CloseDataChannelForTeardown(dataChannel);
	}

	void Close() {
		std::vector<std::shared_ptr<rtc::DataChannel>> waiting;
		{
			std::lock_guard<std::mutex> lock(mutex);
			closed = true;
			waiting.swap(dataChannels);
		}
		for (auto &dataChannel : waiting)
			CloseDataChannelForTeardown(dataChannel);
	}

private:
	std::mutex mutex;
	std::vector<std::shared_ptr<rtc::DataChannel>> dataChannels;
	bool closed = false;
};

struct PeerTeardownWork {
	std::shared_ptr<rtc::PeerConnection> peerConnection;
	std::vector<std::shared_ptr<rtc::DataChannel>> dataChannels;
	std::shared_ptr<LateChannels> lateChannels;
	std::chrono::steady_clock::time_point notBefore;
};

// Hands off admitted sends, closes the transports and waits for the native peer to
// report Closed before releasing it. Each step returns instead of blocking.
class PeerTeardown {
	using Clock = webrtc_node::TeardownTasks::Clock;

public:
	PeerTeardown(PeerTeardownWork work_, std::shared_ptr<PeerSendHandoff> handoff_,
	             webrtc_node::TeardownTasks::Wake wake_)
	    : work(std::move(work_)), handoff(std::move(handoff_)), wake(std::move(wake_)) {
		handoff->OnHandoff(wake);
	}

	std::optional<Clock::time_point> Step(Clock::time_point now) {
		if (!closeDeadline) {
			const auto handoffDeadline = handoff->HandoffDeadline();
			if (handoffDeadline && now < *handoffDeadline)
				return handoffDeadline;
			if (now < work.notBefore)
				return work.notBefore;
			Close();
			closeDeadline = Clock::now() + PEER_CLOSE_TIMEOUT;
		}
		if (work.peerConnection->state() != rtc::PeerConnection::State::Closed &&
		    now < *closeDeadline)
			return closeDeadline;
		for (auto &dataChannel : work.dataChannels)
			CloseDataChannelForTeardown(dataChannel);
		work.dataChannels.clear();
		work.lateChannels->Close();
		work.peerConnection.reset();
		return std::nullopt;
	}

private:
	void Close() {
		work.peerConnection->onStateChange([wake = wake](rtc::PeerConnection::State state) {
			if (state == rtc::PeerConnection::State::Closed)
				wake();
		});
		// The channels end with the association. Closing them one by one first would tell
		// the remote peer that they were closed normally instead of with an error.
		try {
			work.peerConnection->close();
		} catch (...) {
		}
	}

	PeerTeardownWork work;
	std::shared_ptr<PeerSendHandoff> handoff;
	webrtc_node::TeardownTasks::Wake wake;
	std::optional<Clock::time_point> closeDeadline;
};

} // namespace
