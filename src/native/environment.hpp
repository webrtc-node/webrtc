#pragma once

#include <napi.h>
#include <rtc/rtc.hpp>
#include <cstddef>
#include <memory>
#include <mutex>
#include <vector>

#include "certificate.hpp"
#include "certificate_pool.hpp"
#include "send_queue.hpp"
#include "teardown_tasks.hpp"

namespace {

// All environment and binding headers are private to the addon translation unit.
struct IceUdpMuxBinding;
struct PeerBinding;
struct EnvironmentState;
void CleanupEnvironment(EnvironmentState *state);
void CloseAllPeerBindings(EnvironmentState *state);
void CloseAllIceUdpMuxBindings(EnvironmentState *state);

using webrtc_node::PeerSendHandoff;
using webrtc_node::SendQueue;
using webrtc_node::TeardownTasks;

// The default certificate lifetime when RTCPeerConnection generates one itself.
constexpr double DEFAULT_CERTIFICATE_EXPIRES_MS = 30.0 * 24.0 * 60.0 * 60.0 * 1000.0;

struct EnvironmentState {
	Napi::FunctionReference dataChannelConstructor;
	std::vector<std::weak_ptr<PeerBinding>> peers;
	std::vector<std::weak_ptr<IceUdpMuxBinding>> listeners;
	std::shared_ptr<SendQueue> sendQueue = std::make_shared<SendQueue>();
	std::shared_ptr<TeardownTasks> teardownTasks = std::make_shared<TeardownTasks>();
	webrtc_node::CertificatePool certificatePool{[]() {
		return webrtc_node::GenerateCertificateMaterial("ECDSA", 0, DEFAULT_CERTIFICATE_EXPIRES_MS);
	}};
	// Shared with jobs that can outlive this state.
	std::shared_ptr<webrtc_node::CertificateJobs> certificateJobs =
	    std::make_shared<webrtc_node::CertificateJobs>();
	Napi::Env::CleanupHook<decltype(&CleanupEnvironment), EnvironmentState> cleanupHook;
};

std::mutex environmentMutex;
size_t environmentCount = 0;

void CleanupNative(EnvironmentState *state) {
	// Start every teardown before joining, so unreachable peers wait together.
	CloseAllPeerBindings(state);
	state->teardownTasks->Join();
	CloseAllIceUdpMuxBindings(state);
}

void CleanupEnvironment(EnvironmentState *state) {
	state->certificatePool.Stop();
	state->certificateJobs->Stop();
	CleanupNative(state);
	// After the teardowns, because closing peers hand off their last messages here.
	state->sendQueue->Stop();
	state->dataChannelConstructor.Reset();
	std::lock_guard lock(environmentMutex);
	if (--environmentCount == 0)
		rtc::Cleanup().wait();
}

} // namespace
