import { CONNECTING_HOLD_TIMEOUT_MS } from "./constants";

const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export function nextTask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface EventLoopHold {
  release(): void;
}

// A collected owner can no longer release its hold.
const abandonedHolds = new FinalizationRegistry<ReturnType<typeof setTimeout>>(clearTimeout);

// Keeps Node running for an owner until release(). A connecting transport
// normally connects or fails first, so its timer only bounds the hold.
export function holdEventLoop(owner: object, reason: "connecting" | "open"): EventLoopHold {
  const timer =
    reason === "connecting"
      ? setTimeout(() => {}, CONNECTING_HOLD_TIMEOUT_MS)
      : setInterval(() => {}, MAX_TIMER_DELAY_MS);
  const token = {};
  abandonedHolds.register(owner, timer, token);
  return {
    release() {
      abandonedHolds.unregister(token);
      clearTimeout(timer);
    },
  };
}
