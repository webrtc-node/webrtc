import type { RTCPeerConnection } from "../peer-connection";

export function chainOperation<T>(pc: RTCPeerConnection, operation: () => Promise<T>): Promise<T> {
  pc._assertNotClosed();
  return new Promise<T>((resolve, reject) => {
    const settle = (value: unknown, failed: boolean) => {
      // Closing a peer leaves active and queued operation promises pending.
      if (pc._closed) return;
      if (failed) reject(value);
      else resolve(value as T);
      pc._operationQueue.shift();
      finishPendingOperation(pc);
      pc._operationQueue[0]?.();
    };
    const run = () => {
      operation().then(
        (value: unknown) => settle(value, false),
        (error: unknown) => settle(error, true),
      );
    };
    pc._operationsPending += 1;
    if (pc._operationsPending === 1) pc._refreshEventInterest?.();
    pc._operationQueue.push(run);
    if (pc._operationQueue.length === 1) run();
  });
}

function finishPendingOperation(pc: RTCPeerConnection) {
  pc._operationsPending = Math.max(0, pc._operationsPending - 1);
  if (pc._operationsPending === 0) {
    pc._refreshEventInterest?.();
    pc._scheduleSctpTransportUpdate();
    if (pc._pairedPeer && !pc._pairedPeer._closed) {
      pc._pairedPeer._scheduleSctpTransportUpdate();
    }
    pc._scheduleDeferredIceEventFlush();
    pc._scheduleIceCompletion();
    if (pc._negotiationNeededOnIdle) {
      pc._negotiationNeededOnIdle = false;
      pc._updateNegotiationNeeded();
    }
    const callbacks = pc._operationIdleCallbacks.splice(0);
    for (const callback of callbacks) setImmediate(callback);
  }
}

export function afterOperationsIdle(pc: RTCPeerConnection, callback: () => void) {
  if (pc._closed || pc._operationsPending === 0) {
    setImmediate(callback);
    return;
  }
  pc._operationIdleCallbacks.push(callback);
}

export function closeOperations(pc: RTCPeerConnection) {
  pc._operationQueue.length = 0;
  pc._operationsPending = 0;
  const operationIdleCallbacks = pc._operationIdleCallbacks.splice(0);
  for (const callback of operationIdleCallbacks) setImmediate(callback);
}
