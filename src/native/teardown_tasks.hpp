#pragma once

#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <thread>
#include <utility>
#include <vector>

namespace webrtc_node {

// Runs peer teardowns off the JavaScript thread. A teardown mostly waits for its
// remote side, so it runs as a series of short steps and holds no thread between
// them. Closing thousands of unreachable peers therefore needs no more threads
// than closing a few. Starting and joining belong to the owning Node environment
// thread.
class TeardownTasks {
	friend struct TeardownTasksTestAccess;

public:
	using Clock = std::chrono::steady_clock;
	// Makes progress and returns the deadline of its next wait, or nothing once
	// the teardown is finished. A step whose deadline has passed must not wait again
	// for the same thing.
	using Step = std::function<std::optional<Clock::time_point>(Clock::time_point now)>;
	// Resumes a waiting teardown before its deadline. Safe to call from any thread,
	// repeatedly, and after the teardown has finished.
	using Wake = std::function<void()>;
	using Factory = std::function<Step(Wake)>;

private:
	static constexpr auto IDLE_TIMEOUT = std::chrono::seconds(2);
	// More than one, so that a step blocked in a dependency does not hold up the rest.
	static constexpr size_t MAX_WORKERS = 4;

	struct Task;
	using Waiting = std::multimap<Clock::time_point, std::shared_ptr<Task>>;

	struct Task {
		Step step;
		bool woken = false;                     // guarded by State::mutex
		std::optional<Waiting::iterator> wait;  // guarded by State::mutex
	};

	// Wake callbacks can outlive the environment that owns the tasks.
	struct State {
		std::mutex mutex;
		std::condition_variable wake;
		std::deque<std::shared_ptr<Task>> queue; // guarded by mutex; ready to run
		Waiting waiting;                         // guarded by mutex
		std::vector<std::thread::id> exited;     // guarded by mutex
		size_t workers = 0;                      // guarded by mutex; still in their loop
		size_t idle = 0;                         // guarded by mutex; workers waiting
		bool stopping = false;                   // guarded by mutex

		void ResumeLocked(const std::shared_ptr<Task> &task) {
			waiting.erase(*task->wait);
			task->wait.reset();
			queue.push_back(task);
		}
	};

	std::shared_ptr<State> state = std::make_shared<State>();
	std::vector<std::thread> threads; // owned by the environment thread

	static std::optional<Clock::time_point> Run(Task &task, Clock::time_point now) noexcept {
		try {
			return task.step(now);
		} catch (...) {
			// Native handle destruction remains best-effort during shutdown.
			return std::nullopt;
		}
	}

	static void Work(const std::shared_ptr<State> &state) {
		std::unique_lock lock(state->mutex);
		for (;;) {
			const auto now = Clock::now();
			while (!state->waiting.empty() && state->waiting.begin()->first <= now)
				state->ResumeLocked(std::shared_ptr<Task>(state->waiting.begin()->second));

			if (state->queue.empty()) {
				if (state->stopping && state->waiting.empty())
					break;
				const bool timed = !state->waiting.empty();
				const auto until = timed ? state->waiting.begin()->first : now + IDLE_TIMEOUT;
				++state->idle;
				const auto status = state->wake.wait_until(lock, until);
				--state->idle;
				// The last worker stays while any teardown is waiting.
				if (status == std::cv_status::timeout && !timed && !state->stopping &&
				    state->queue.empty() && state->waiting.empty())
					break;
				continue;
			}

			auto task = std::move(state->queue.front());
			state->queue.pop_front();
			task->woken = false;
			lock.unlock();
			const auto until = Run(*task, Clock::now());
			if (!until)
				task.reset();
			lock.lock();
			if (!task)
				continue;
			if (task->woken)
				state->queue.push_back(std::move(task));
			else
				task->wait = state->waiting.emplace(*until, task);
		}
		--state->workers;
		state->exited.push_back(std::this_thread::get_id());
		// Another worker may have to notice that the last teardown has finished.
		if (state->stopping)
			state->wake.notify_all();
	}

	// Joins workers that have already left their loop.
	void ReapExited() {
		std::vector<std::thread::id> done;
		{
			std::lock_guard lock(state->mutex);
			done.swap(state->exited);
		}
		for (const auto &id : done) {
			for (auto thread = threads.begin(); thread != threads.end(); ++thread) {
				if (thread->get_id() == id) {
					thread->join();
					threads.erase(thread);
					break;
				}
			}
		}
	}

public:
	~TeardownTasks() { Join(); }

	void Start(const Factory &create) {
		ReapExited();
		auto task = std::make_shared<Task>();
		task->step = create([state = std::weak_ptr<State>(state), weak = std::weak_ptr<Task>(task)]() {
			auto owner = state.lock();
			auto task = weak.lock();
			if (!owner || !task)
				return;
			std::lock_guard lock(owner->mutex);
			task->woken = true;
			if (task->wait) {
				owner->ResumeLocked(task);
				owner->wake.notify_one();
			}
		});

		{
			std::lock_guard lock(state->mutex);
			if (state->idle <= state->queue.size() && state->workers < MAX_WORKERS) {
				try {
					threads.emplace_back([state = state]() { Work(state); });
					++state->workers;
				} catch (...) {
					// An existing worker can still take the task.
				}
			}
			if (state->workers > 0) {
				state->queue.push_back(std::move(task));
				state->wake.notify_one();
				return;
			}
		}
		// Without any thread, finish here as the last resort. Every deadline counts
		// as passed, so the JavaScript thread does not wait for the remote side.
		while (Run(*task, Clock::time_point::max())) {
		}
	}

	// Waits for every scheduled teardown, then leaves the pool ready for reuse.
	void Join() {
		{
			std::lock_guard lock(state->mutex);
			state->stopping = true;
		}
		state->wake.notify_all();
		for (auto &thread : threads)
			thread.join();
		threads.clear();
		std::lock_guard lock(state->mutex);
		state->exited.clear();
		state->stopping = false;
	}
};

} // namespace webrtc_node
