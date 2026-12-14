import { performance } from "node:perf_hooks";
import type { RTCDataChannel } from "../data-channel";

const MAX_CALLBACKS = 8;
const MAX_WINDOW_MS = 0.5;

// Each channel can occupy one place in its peer's queue. A channel that
// still has work rejoins at the tail after dispatching a single message.
export class MessageScheduler {
  private readonly ready: RTCDataChannel[] = [];
  private pending = 0;
  private deadline = 0;

  enqueue(channel: RTCDataChannel) {
    this.ready.push(channel);
    if (this.pending === 0) this.schedule();
  }

  private schedule() {
    const first = this.ready[0];
    const depth = first._queuedMessageEvents.length - first._queuedMessageEventIndex;
    this.pending = Math.min(MAX_CALLBACKS, Math.max(this.ready.length, depth));
    this.deadline = 0;
    // Separate callbacks let Node drain nextTicks and nested promises between messages.
    for (let i = 0; i < this.pending; i++) setImmediate(this.dispatch);
  }

  private readonly dispatch = () => {
    try {
      const channel = this.ready[0];
      if (!channel) return;
      const now = performance.now();
      if (this.deadline === 0) this.deadline = now + MAX_WINDOW_MS;
      else if (now >= this.deadline) return;
      this.ready.shift();
      channel._messageEventFlushScheduled = false;
      channel._flushQueuedMessageEvents();
    } finally {
      this.pending--;
      if (this.pending === 0 && this.ready.length) this.schedule();
    }
  };
}
