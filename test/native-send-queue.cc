#include "channel_backlog.hpp"
#include "send_queue.hpp"
#include "teardown_tasks.hpp"

#include <atomic>
#include <chrono>
#include <deque>
#include <future>
#include <iostream>
#include <iterator>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <thread>
#include <vector>

using webrtc_node::SendQueue;
using webrtc_node::PeerSendHandoff;
using webrtc_node::TeardownTasks;
using namespace std::chrono_literals;

namespace webrtc_node {

struct TeardownTasksTestAccess {
	static void WaitUntilIdle(TeardownTasks &tasks) {
		// Only the owner starts tasks, so the worker list is stable here. A
		// completed task alone does not mean its worker has rejoined the pool.
		const auto deadline = std::chrono::steady_clock::now() + 5s;
		for (;;) {
			{
				std::lock_guard lock(tasks.state->mutex);
				if (!tasks.state->exited.empty())
					throw std::runtime_error("A teardown worker exited before reuse");
				if (tasks.state->queue.empty() && tasks.state->idle == tasks.threads.size())
					return;
			}
			if (std::chrono::steady_clock::now() >= deadline)
				throw std::runtime_error("Teardown workers did not become idle");
			std::this_thread::sleep_for(1ms);
		}
	}

	static size_t WorkerLimit() { return TeardownTasks::MAX_WORKERS; }
};

} // namespace webrtc_node

namespace {

using webrtc_node::TeardownTasksTestAccess;

void WaitForHandoff(PeerSendHandoff &peer) {
	TeardownTasks tasks;
	tasks.Start([&](TeardownTasks::Wake wake) -> TeardownTasks::Step {
		peer.OnHandoff(std::move(wake));
		return [&](auto now) {
			auto deadline = peer.HandoffDeadline();
			return deadline && now < *deadline ? deadline : std::nullopt;
		};
	});
	tasks.Join();
}

// Starts a teardown that finishes in one step.
template <typename Work> void StartOnce(TeardownTasks &tasks, Work work) {
	tasks.Start([&](TeardownTasks::Wake) -> TeardownTasks::Step {
		return [work = std::move(work)](auto) mutable {
			work();
			return std::nullopt;
		};
	});
}

void Require(bool condition, const char *message) {
	if (!condition)
		throw std::runtime_error(message);
}

template <typename Run> void Rejects(Run run, const char *message) {
	try {
		run();
	} catch (const std::runtime_error &error) {
		Require(std::string(error.what()) == message, "Unexpected queue rejection");
		return;
	}
	throw std::runtime_error("Expected queue rejection");
}

struct Gate {
	std::mutex mutex;
	std::condition_variable condition;
	bool started = false;
	bool open = false;

	void Block() {
		std::unique_lock lock(mutex);
		started = true;
		condition.notify_all();
		condition.wait(lock, [&]() { return open; });
	}
	void WaitUntilStarted() {
		std::unique_lock lock(mutex);
		Require(condition.wait_for(lock, 5s, [&]() { return started; }), "Send worker did not start");
	}
	void Open() {
		std::lock_guard lock(mutex);
		open = true;
		condition.notify_all();
	}
};

struct BlockedQueue {
	Gate gate;
	SendQueue queue;
	~BlockedQueue() {
		gate.Open();
		queue.Stop();
	}
	void Block(size_t bytes) {
		queue.Enqueue([this]() { gate.Block(); }, bytes);
		gate.WaitUntilStarted();
	}
};

struct TestSend {
	std::unique_ptr<size_t> sequence;
	size_t size;
};

using Backlog = webrtc_node::ChannelBacklog<TestSend>;

void ChannelBacklogAdmissionAndHandoff() {
	Backlog backlog;
	Require(backlog.Available() == 64 * 1024 * 1024, "Unexpected channel capacity");
	backlog.Push({std::make_unique<size_t>(1), 0});
	Require(backlog.Available() == Backlog::Capacity - 64, "Empty message bypassed overhead");
	backlog.Push({std::make_unique<size_t>(2), Backlog::Capacity - 128});
	Require(backlog.Available() == 0, "Boundary message was not charged");
	Rejects([&]() { backlog.CheckAdmission(0); }, "Native send queue is full");
	Rejects([&]() { backlog.CheckAdmission(std::numeric_limits<size_t>::max()); },
	        "Native send queue is full");
	auto first = backlog.TakeBatch();
	auto batch = backlog.TakeBatch();
	Require(first.messages.size() == 1 && *first.messages[0].sequence == 1 &&
	            batch.messages.size() == 1 && *batch.messages[0].sequence == 2,
	        "Channel batches lost FIFO order");
	Require(!backlog.HasQueued() && backlog.HasPending(), "Lost in-flight handoff");
	Rejects([&]() { backlog.CheckAdmission(1); }, "Native send queue is full");
	backlog.Complete(first);
	backlog.Complete(batch);
	Require(!backlog.HasPending() && backlog.Available() == 0,
	        "SCTP's queue escaped the channel capacity");
	backlog.Settle(1, 1);
	Require(backlog.Available() == 64, "Released a message that SCTP still queues");
	backlog.Settle(0, 0);
	Require(backlog.Available() == Backlog::Capacity, "Handoff did not release its charge");
}

void ChannelBacklogChargesTheTransportQueue() {
	Backlog backlog;
	constexpr size_t Size = 256 * 1024;
	// The oldest messages leave SCTP first.
	for (size_t i = 0; i < 3; ++i)
		backlog.CompleteDirect(Size);
	backlog.Settle(2 * Size + 1, 3);
	Require(backlog.Available() == Backlog::Capacity - 3 * (Size + 64), "Released a partial send");
	backlog.Settle(2 * Size, 2);
	Require(backlog.Available() == Backlog::Capacity - 2 * (Size + 64), "Kept a finished send");
	backlog.Push({std::make_unique<size_t>(1), Size});
	Require(backlog.Available() == Backlog::Capacity - 3 * (Size + 64), "Charges do not add up");
	backlog.Settle(0, 0);
	backlog.Complete(backlog.TakeBatch());
	backlog.Settle(0, 0);
	Require(backlog.Available() == Backlog::Capacity, "Transport charge did not recover");

	// The charge of small messages counts, although they add few bytes.
	size_t accepted = 0;
	while (backlog.Available() >= 65) {
		backlog.CompleteDirect(1);
		++accepted;
	}
	Require(accepted == Backlog::Capacity / 65, "Small messages escaped the capacity");
	Rejects([&]() { backlog.CheckAdmission(1); }, "Native send queue is full");
	backlog.Settle(0, 0);
	Require(backlog.Available() == Backlog::Capacity, "Small messages kept their charge");
}

void ChannelBacklogChargesEmptyMessages() {
	Backlog backlog;
	constexpr size_t Groups = 1024;
	constexpr size_t Messages = Backlog::Capacity / 64;
	for (size_t i = 0; i < Messages; ++i)
		backlog.CompleteDirect(0);
	backlog.Settle(0, Messages);
	Require(backlog.Available() == 0, "Released empty messages that SCTP still queues");
	backlog.Settle(0, Messages - 1);
	Require(backlog.Available() == 0, "Released a part of a group");
	backlog.Settle(0, Messages - Messages / Groups);
	Require(backlog.Available() == Backlog::Capacity / Groups, "Kept the oldest empty messages");
	// Neither count alone is enough when both kinds wait.
	backlog.CompleteDirect(64 * 1024);
	backlog.Settle(64 * 1024, 1);
	Require(backlog.Available() == Backlog::Capacity - 64 * 1024 - 64, "Released a queued message");
	backlog.Settle(0, 1);
	Require(backlog.Available() == Backlog::Capacity - 64 * 1024 - 64, "Ignored a queued message");
	backlog.Settle(0, 0);
	Require(backlog.Available() == Backlog::Capacity, "Empty messages kept their charge");
}

void ChannelBacklogTurnLimitsAndDiscard() {
	Backlog backlog;
	for (size_t i = 0; i < 257; ++i)
		backlog.Push({std::make_unique<size_t>(i), 0});
	auto empty = backlog.TakeBatch();
	Require(empty.messages.size() == 256 && backlog.HasQueued(), "Unbounded empty-message turn");
	backlog.Push({std::make_unique<size_t>(257), 1024 * 1024});
	backlog.Push({std::make_unique<size_t>(258), 17});
	backlog.Complete(empty);
	auto large = backlog.TakeBatch();
	Require(large.messages.size() == 2 && *large.messages.front().sequence == 256 &&
	            *large.messages.back().sequence == 257,
	        "Byte limit did not yield at the next message boundary");
	backlog.Complete(large);
	backlog.Settle(0, 0);
	Require(backlog.Available() == Backlog::Capacity - 81, "Released a newer send's charge");
	std::deque<TestSend> discarded;
	backlog.Discard(discarded);
	Require(discarded.size() == 1 && *discarded.front().sequence == 258,
	        "Shutdown discarded the wrong payload");
	Require(!backlog.HasQueued() && !backlog.HasPending(), "Shutdown retained a charge");
	backlog.Push({std::make_unique<size_t>(259), 1});
	Require(backlog.Available() == Backlog::Capacity - 65, "Capacity did not recover");
}

void ChannelBacklogTurnStaysWithinItsBytes() {
	Backlog backlog;
	for (size_t i = 0; i < 2; ++i)
		backlog.Push({std::make_unique<size_t>(i), 768 * 1024});
	Require(backlog.TakeBatch().messages.size() == 1, "Two messages exceeded the turn");
	Require(backlog.TakeBatch().messages.size() == 1, "The next turn lost its message");
	// A message larger than a turn still has to go out, alone.
	backlog.Push({std::make_unique<size_t>(2), 2 * 1024 * 1024});
	backlog.Push({std::make_unique<size_t>(3), 1});
	Require(backlog.TakeBatch().messages.size() == 1, "A large message did not get its own turn");
}

void ByteLimitAndPayloadAdmission() {
	std::vector<int> order;
	BlockedQueue fixture;
	fixture.Block(64 * 1024 * 1024 - 1);
	const auto caller = std::this_thread::get_id();
	int produced = 0;
	auto factory = [&]() {
		Require(std::this_thread::get_id() == caller, "Payload factory left the submitting thread");
		++produced;
		return [&]() { order.push_back(1); };
	};
	fixture.queue.EnqueueProduced(1, factory);
	Rejects([&]() { fixture.queue.EnqueueProduced(1, factory); }, "Native send queue is full");
	Rejects([&]() { fixture.queue.EnqueueProduced(64 * 1024 * 1024 + 1, factory); },
	        "Native send queue is full");
	Require(produced == 1, "Rejected sends produced a payload");
	std::promise<void> closed;
	auto done = closed.get_future();
	fixture.queue.Enqueue([&]() { order.push_back(2); closed.set_value(); }, 0, true);
	fixture.gate.Open();
	Require(done.wait_for(5s) == std::future_status::ready, "Full byte queue blocked close");
	Require(order == std::vector<int>({1, 2}), "Close overtook an accepted send");
	fixture.queue.Stop();
}

void EmptyMessagesRespectJobLimit() {
	BlockedQueue fixture;
	fixture.Block(0);
	for (size_t index = 1; index < 65536; ++index)
		fixture.queue.Enqueue([]() {}, 0);
	bool produced = false;
	Rejects([&]() {
		fixture.queue.EnqueueProduced(0, [&]() {
			produced = true;
			return []() {};
		});
	}, "Native send queue is full");
	Require(!produced, "A full zero-byte queue produced a payload");
	std::promise<void> closed;
	auto done = closed.get_future();
	fixture.queue.Enqueue([&]() { closed.set_value(); }, 0, true);
	fixture.gate.Open();
	Require(done.wait_for(5s) == std::future_status::ready, "Full job queue blocked close");
	fixture.queue.Stop();
}

struct StopThread {
	BlockedQueue &fixture;
	std::thread thread;
	StopThread(BlockedQueue &fixture_, std::atomic<bool> &stopped) : fixture(fixture_) {
		thread = std::thread([&fixture_, &stopped]() {
			fixture_.queue.Stop();
			stopped.store(true);
		});
	}
	~StopThread() {
		fixture.gate.Open();
		if (thread.joinable())
			thread.join();
	}
};

void ShutdownDiscardsAndJoins() {
	std::promise<void> released;
	auto dropped = released.get_future();
	std::atomic<bool> ran{false};
	std::atomic<bool> stopped{false};
	BlockedQueue fixture;
	fixture.Block(1);
	auto payload = std::shared_ptr<int>(new int(1), [&](int *data) {
		delete data;
		released.set_value();
	});
	fixture.queue.Enqueue([payload, &ran]() { ran.store(true); }, 1);
	payload.reset();
	StopThread stopper(fixture, stopped);
	Require(dropped.wait_for(5s) == std::future_status::ready, "Shutdown retained an unstarted payload");
	Require(!stopped.load(), "Shutdown returned before its active job finished");
	fixture.gate.Open();
	stopper.thread.join();
	Require(stopped.load() && !ran.load(), "Shutdown ran a discarded job");
	bool produced = false;
	Rejects([&]() {
		fixture.queue.EnqueueProduced(1, [&]() {
			produced = true;
			return []() {};
		});
	}, "Native send queue is stopped");
	Require(!produced, "A stopped queue produced a payload");
	fixture.queue.Stop();
}

void TeardownJoinsThroughThreadExit() {
	Gate exitGate;
	TeardownTasks tasks;
	struct OpenOnExit {
		Gate &gate;
		~OpenOnExit() { gate.Open(); }
	} openOnExit{exitGate};
	struct ThreadExit {
		Gate *gate;
		~ThreadExit() { gate->Block(); }
	};
	StartOnce(tasks, [&]() {
		thread_local ThreadExit cleanup{&exitGate};
	});
	exitGate.WaitUntilStarted();
	auto joined = std::async(std::launch::async, [&]() { tasks.Join(); });
	const bool waited = joined.wait_for(50ms) == std::future_status::timeout;
	exitGate.Open();
	joined.get();
	Require(waited, "Teardown returned while thread-local destructors were still running");
	std::atomic<bool> ran{false};
	StartOnce(tasks, [&]() { ran.store(true); });
	tasks.Join();
	Require(ran.load(), "Explicit cleanup prevented later teardown work");
}

void SlowTeardownDoesNotDelayOthers() {
	TeardownTasks tasks;
	Gate slow;
	struct OpenOnExit {
		Gate &gate;
		~OpenOnExit() { gate.Open(); }
	} openOnExit{slow};
	StartOnce(tasks, [&]() { slow.Block(); });
	slow.WaitUntilStarted();
	std::promise<void> fast;
	auto done = fast.get_future();
	StartOnce(tasks, [&]() { fast.set_value(); });
	Require(done.wait_for(5s) == std::future_status::ready,
	        "A blocked teardown delayed an unrelated teardown");
	slow.Open();
	tasks.Join();
}

void SequentialTeardownsReuseAThread() {
	std::thread::id first;
	std::thread::id second;
	TeardownTasks tasks;
	StartOnce(tasks, [&]() { first = std::this_thread::get_id(); });
	TeardownTasksTestAccess::WaitUntilIdle(tasks);
	StartOnce(tasks, [&]() { second = std::this_thread::get_id(); });
	tasks.Join();
	Require(first == second, "An idle teardown worker was not reused");
}

void TeardownBurstRunsEveryTask() {
	TeardownTasks tasks;
	std::mutex mutex;
	std::set<std::thread::id> threads;
	std::atomic<int> ran{0};
	for (int i = 0; i < 200; ++i) {
		StartOnce(tasks, [&]() {
			{
				std::lock_guard lock(mutex);
				threads.insert(std::this_thread::get_id());
			}
			std::this_thread::sleep_for(1ms);
			++ran;
		});
		std::this_thread::sleep_for(200us);
	}
	tasks.Join();
	Require(ran.load() == 200, "A teardown in a burst did not run");
	Require(threads.size() <= TeardownTasksTestAccess::WorkerLimit(),
	        "A burst of teardowns exceeded the worker limit");
}

// Back-to-back starts let busy workers take queued tasks before the woken idle
// worker does. That must not stop later bursts from reusing idle workers.
void RepeatedBurstsKeepReusingWorkers() {
	std::mutex mutex;
	std::set<std::thread::id> threads;
	size_t ran = 0;
	TeardownTasks tasks;
	constexpr size_t burst = 50;
	for (size_t round = 0; round < 10; ++round) {
		for (size_t i = 0; i < burst; ++i) {
			StartOnce(tasks, [&]() {
				std::lock_guard lock(mutex);
				threads.insert(std::this_thread::get_id());
				++ran;
			});
		}
		TeardownTasksTestAccess::WaitUntilIdle(tasks);
		Require(ran == (round + 1) * burst, "A teardown in a repeated burst did not run");
	}
	tasks.Join();
	Require(threads.size() <= TeardownTasksTestAccess::WorkerLimit(),
	        "Repeated teardown bursts kept starting new threads instead of reusing idle ones");
}

// Peers whose remote side vanished all wait for the full close timeout.
void WaitingTeardownsShareWorkers() {
	constexpr int count = 500;
	std::mutex mutex;
	std::set<std::thread::id> threads;
	int finished = 0;
	TeardownTasks tasks;
	const auto started = TeardownTasks::Clock::now();
	const auto deadline = started + 200ms;
	for (int i = 0; i < count; ++i) {
		tasks.Start([&](TeardownTasks::Wake) -> TeardownTasks::Step {
			return [&](auto now) -> std::optional<TeardownTasks::Clock::time_point> {
				std::lock_guard lock(mutex);
				threads.insert(std::this_thread::get_id());
				if (now < deadline)
					return deadline;
				++finished;
				return std::nullopt;
			};
		});
	}
	std::atomic<bool> ran{false};
	StartOnce(tasks, [&]() { ran = true; });
	while (!ran && TeardownTasks::Clock::now() < started + 5s)
		std::this_thread::sleep_for(1ms);
	const bool prompt = TeardownTasks::Clock::now() < deadline;
	tasks.Join();
	Require(ran.load() && prompt, "Waiting teardowns delayed an unrelated teardown");
	Require(finished == count, "A waiting teardown did not finish");
	Require(TeardownTasks::Clock::now() < started + 5s, "Waiting teardowns ran one after another");
	Require(threads.size() <= TeardownTasksTestAccess::WorkerLimit(),
	        "Waiting teardowns each held a thread");
}

void WakeResumesAWaitingTeardown() {
	TeardownTasks tasks;
	TeardownTasks::Wake wake;
	std::atomic<bool> ready{false};
	std::atomic<int> steps{0};
	tasks.Start([&](TeardownTasks::Wake wake_) -> TeardownTasks::Step {
		wake = std::move(wake_);
		return [&](auto now) -> std::optional<TeardownTasks::Clock::time_point> {
			++steps;
			if (!ready)
				return now + 1h;
			return std::nullopt;
		};
	});
	TeardownTasksTestAccess::WaitUntilIdle(tasks);
	ready = true;
	wake();
	tasks.Join();
	Require(steps.load() == 2, "Waking a teardown did not resume it once");
	wake();
}

void PeerCloseWaitsOnlyForItsOwnSends() {
	PeerSendHandoff peer;
	std::atomic<bool> handedOff{false};
	Gate ownSend;
	Gate unrelated;
	struct OpenOnExit {
		Gate &gate;
		~OpenOnExit() { gate.Open(); }
	};
	BlockedQueue fixture;
	OpenOnExit openOwnSendOnExit{ownSend};
	OpenOnExit openOnExit{unrelated};
	fixture.Block(0);
	fixture.queue.Enqueue([ticket = std::make_shared<PeerSendHandoff::Pending>(peer),
	                       &peer, &handedOff, &ownSend]() {
		ownSend.Block();
		handedOff = peer.CanHandoff();
	}, 0);
	fixture.queue.Enqueue([&]() { unrelated.Block(); }, 0);

	peer.Close(5s);
	Require(!peer.Accepting(), "Closing peer still accepts new sends");
	std::promise<void> started;
	auto waiting = started.get_future();
	auto teardown = std::async(std::launch::async, [&]() {
		started.set_value();
		WaitForHandoff(peer);
		return handedOff.load();
	});
	waiting.get();
	const bool queuedWait = teardown.wait_for(20ms) == std::future_status::timeout;
	fixture.gate.Open();
	ownSend.WaitUntilStarted();
	const bool inflightWait = teardown.wait_for(20ms) == std::future_status::timeout;
	ownSend.Open();
	unrelated.WaitUntilStarted();
	const bool finished = teardown.wait_for(1s) == std::future_status::ready;
	unrelated.Open();
	Require(queuedWait, "Peer close overtook a queued empty send");
	Require(inflightWait, "Peer close overtook an in-flight send");
	Require(finished, "Peer close waited on a different peer's queued job");
	Require(teardown.get(), "Send was cancelled during the handoff window");
}

void PeerCloseExpiresWhileSendIsQueued() {
	PeerSendHandoff peer;
	std::atomic<bool> handedOff{false};
	std::promise<void> resumed;
	auto next = resumed.get_future();
	BlockedQueue fixture;
	fixture.Block(0);
	fixture.queue.Enqueue([ticket = std::make_shared<PeerSendHandoff::Pending>(peer),
	                       &peer, &handedOff]() { handedOff = peer.CanHandoff(); }, 1);
	fixture.queue.Enqueue([&]() { resumed.set_value(); }, 0);

	peer.Close(20ms);
	WaitForHandoff(peer);
	Require(!peer.CanHandoff(), "Bounded handoff returned before it expired");
	fixture.gate.Open();
	Require(next.wait_for(5s) == std::future_status::ready, "Shared send worker did not resume");
	Require(!handedOff.load(), "Expired peer still handed off a queued send");

	PeerSendHandoff destroyed;
	PeerSendHandoff::Pending pending(destroyed);
	destroyed.Close(0ms);
	WaitForHandoff(destroyed);
	Require(!destroyed.CanHandoff(), "Immediate cleanup permitted a send");
}

} // namespace

int main() {
	try {
		constexpr void (*cases[])() = {
		    ChannelBacklogAdmissionAndHandoff,
		    ChannelBacklogTurnLimitsAndDiscard,
		    ChannelBacklogTurnStaysWithinItsBytes,
		    ChannelBacklogChargesTheTransportQueue,
		    ChannelBacklogChargesEmptyMessages,
		    ByteLimitAndPayloadAdmission,
		    EmptyMessagesRespectJobLimit,
		    ShutdownDiscardsAndJoins,
		    TeardownJoinsThroughThreadExit,
		    SlowTeardownDoesNotDelayOthers,
		    SequentialTeardownsReuseAThread,
		    TeardownBurstRunsEveryTask,
		    RepeatedBurstsKeepReusingWorkers,
		    WaitingTeardownsShareWorkers,
		    WakeResumesAWaitingTeardown,
		    PeerCloseWaitsOnlyForItsOwnSends,
		    PeerCloseExpiresWhileSendIsQueued,
		};
		// If the test program is stopped at its time limit, this shows where it was.
		size_t number = 0;
		for (auto run : cases) {
			std::cerr << "case " << ++number << std::flush;
			const auto started = std::chrono::steady_clock::now();
			run();
			const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
			    std::chrono::steady_clock::now() - started);
			std::cerr << ": " << elapsed.count() << " ms\n";
		}
		std::cout << "Native send queue and teardown: " << std::size(cases) << " cases passed\n";
		return 0;
	} catch (const std::exception &error) {
		std::cerr << error.what() << '\n';
		return 1;
	}
}
