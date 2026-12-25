type Callback = (...args: unknown[]) => unknown;

const isCallback = (value: unknown): value is Callback => typeof value === "function";

// The callback overloads of the WebRTC legacy interface extensions. Their promise
// resolves at once, and only the callbacks report the outcome.
export async function withLegacyCallbacks<T>(
  callbacks: unknown[],
  operation: () => Promise<T>,
): Promise<T | undefined> {
  if (callbacks.length < 2) return operation();
  const [onSuccess, onFailure] = callbacks;
  if (!isCallback(onSuccess) || !isCallback(onFailure)) {
    throw new TypeError("The success and failure callbacks must be functions");
  }
  operation().then(
    (value) => (value === undefined ? invoke(onSuccess) : invoke(onSuccess, value)),
    (error) => invoke(onFailure, error),
  );
  return undefined;
}

// An exception from a callback is uncaught, like one from an event listener.
function invoke(callback: Callback, ...args: unknown[]) {
  try {
    callback(...args);
  } catch (error) {
    process.nextTick(() => {
      throw error;
    });
  }
}
