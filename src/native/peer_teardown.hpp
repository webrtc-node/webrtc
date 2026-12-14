#pragma once

#include <rtc/rtc.hpp>
#include <chrono>
#include <condition_variable>
#include <memory>
#include <mutex>
#include <vector>

namespace {

constexpr auto PEER_CLOSE_TIMEOUT = std::chrono::seconds(5);
constexpr auto PEER_CLOSE_HANDOFF_GRACE = std::chrono::milliseconds(50);

struct PeerCloseSignal {
	std::mutex mutex;
	std::condition_variable condition;
	bool closed = false;
};

struct PeerTeardownWork {
	std::shared_ptr<rtc::PeerConnection> peerConnection;
	std::vector<std::shared_ptr<rtc::DataChannel>> dataChannels;
};

void CloseDataChannelForTeardown(const std::shared_ptr<rtc::DataChannel> &dataChannel) {
	if (!dataChannel)
		return;
	try {
		dataChannel->resetCallbacks();
		dataChannel->close();
	} catch (...) {
	}
}

void RunPeerTeardown(PeerTeardownWork work) {
	auto closeSignal = std::make_shared<PeerCloseSignal>();
	work.peerConnection->onStateChange([closeSignal](rtc::PeerConnection::State state) {
		if (state != rtc::PeerConnection::State::Closed)
			return;
		{
			std::lock_guard<std::mutex> lock(closeSignal->mutex);
			closeSignal->closed = true;
		}
		closeSignal->condition.notify_all();
	});

	for (auto &dataChannel : work.dataChannels) {
		CloseDataChannelForTeardown(dataChannel);
	}
	work.dataChannels.clear();

	try {
		work.peerConnection->close();
	} catch (...) {
	}

	{
		std::unique_lock<std::mutex> lock(closeSignal->mutex);
		closeSignal->condition.wait_for(lock, PEER_CLOSE_TIMEOUT, [&]() {
			return closeSignal->closed ||
			       work.peerConnection->state() == rtc::PeerConnection::State::Closed;
		});
	}
	work.peerConnection->resetCallbacks();
	work.peerConnection.reset();
}

} // namespace
