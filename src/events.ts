import { EventEmitter } from "node:events";

import type { RTCDataChannel } from "./data-channel";
import type { RTCError } from "./errors";
import { extendGlobalInterface, makeDOMException } from "./errors";
import { RTCIceCandidate } from "./sdp";
import { enforceRange } from "./webidl";

// A listener is a function or an object with handleEvent, as in the DOM.
export type EventListenerValue =
  ((this: unknown, event: never) => unknown) | { handleEvent(event: never): unknown };

interface ListenerEntry {
  callback: EventListenerValue;
  once: boolean;
  capture: boolean;
  removed: boolean;
  order: number;
  ignoreSignal?: () => void;
}

// Any object with a string type can be dispatched, not only SimpleEvent.
export interface DispatchableEvent {
  type: string;
  defaultPrevented?: boolean;
  target?: unknown;
  currentTarget?: unknown;
}

export const kHandlers = new WeakMap<object, Map<string, ListenerEntry[]>>();
// Events of other classes that are being dispatched, and whether they were stopped.
const foreignEvents = new WeakMap<object, { stopped: boolean; restore(): void }>();

export const kDispatching: unique symbol = Symbol("dispatching");
export const EMPTY_PORTS: readonly never[] = Object.freeze([]);

export interface SimpleEventInit {
  bubbles?: boolean;
  cancelable?: boolean;
}

export class SimpleEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  target: SimpleEventTarget | null;
  currentTarget: SimpleEventTarget | null;
  // "skip" is an event that was stopped before its dispatch.
  [kDispatching]: boolean | "stopped" | "skip";

  constructor(type: unknown, init: SimpleEventInit = {}) {
    this.type = String(type);
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
    this.defaultPrevented = false;
    this.target = null;
    this.currentTarget = null;
    this[kDispatching] = false;
  }

  preventDefault(): void {
    if (this.cancelable) this.defaultPrevented = true;
  }

  // Targets have no parents to propagate to.
  stopPropagation(): void {}

  stopImmediatePropagation(): void {
    this[kDispatching] = this.currentTarget ? "stopped" : "skip";
  }

  composedPath(): SimpleEventTarget[] {
    return this.currentTarget ? [this.currentTarget] : [];
  }
}

export interface SimpleMessageEventInit extends SimpleEventInit {
  data?: unknown;
  origin?: string;
  lastEventId?: string;
  source?: unknown;
  ports?: readonly unknown[];
}

export class SimpleMessageEvent extends SimpleEvent {
  data: unknown;
  origin: string;
  lastEventId: string;
  source: unknown;
  ports: readonly unknown[];

  constructor(type: unknown, init: SimpleMessageEventInit = {}) {
    super(type, init);
    this.data = init.data;
    this.origin = init.origin || "";
    this.lastEventId = init.lastEventId || "";
    this.source = init.source || null;
    this.ports = init.ports || EMPTY_PORTS;
  }
}

// Declares on* attributes on the interface, as Web IDL does. Instances then need no
// accessors of their own, which would make V8 store them as slow hash tables.
export function defineEventHandlers(
  type: { prototype: SimpleEventTarget },
  events: readonly string[],
): void {
  for (const event of events) {
    const key = `on${event}`;
    Object.defineProperty(type.prototype, key, {
      enumerable: true,
      configurable: true,
      get(this: SimpleEventTarget) {
        return this._eventHandlers?.[key] ?? null;
      },
      set(this: SimpleEventTarget, value: unknown) {
        if (!this._eventHandlers) return;
        // Web IDL event handlers turn anything that is not an object into null.
        const handler = typeof value === "function" || typeof value === "object" ? value : null;
        this._orderEventHandler(key, this._eventHandlers[key], handler);
        this._eventHandlers[key] = handler;
        this._refreshEventInterest?.();
      },
    });
  }
}

let listenerCount = 0;

export class SimpleEventTarget {
  _refreshEventInterest?: () => void;

  _eventHandlers?: Record<string, unknown>;

  #handlerOrder: Record<string, number> | null = null;

  // Handlers with their own accessors, such as onmessage, call the same hook.
  _watchEventHandlers(update: () => void) {
    this._refreshEventInterest = update;
    this._eventHandlers = {};
  }

  // A handler keeps its place among the listeners until it is set to null.
  _orderEventHandler(key: string, previous: unknown, handler: unknown): void {
    if (handler && !previous) (this.#handlerOrder ??= {})[key] = ++listenerCount;
  }

  // Optional hooks that subclasses implement to track listener interest.
  _eventListenerAdded?(type: string): void;
  _eventListenerRemoved?(type: string): void;

  addEventListener(type: unknown, callback: unknown, options: unknown = undefined): void {
    if (callback == null) return;
    if (typeof callback !== "function" && typeof callback !== "object") {
      throw new TypeError("Event listener must be a function or an object");
    }
    let map = kHandlers.get(this);
    if (!map) {
      map = new Map();
      kHandlers.set(this, map);
    }
    const key = String(type);
    const signal = listenerSignal(options);
    const once =
      typeof options === "object" &&
      options !== null &&
      Boolean((options as { once?: unknown }).once);
    const capture = listenerCapture(options);
    // An options getter can abort the signal during conversion.
    if (signal?.aborted) return;
    let listeners = map.get(key);
    if (!listeners) {
      listeners = [];
      map.set(key, listeners);
    }
    let added = false;
    if (
      !listeners.some((listener) => listener.callback === callback && listener.capture === capture)
    ) {
      const listener: ListenerEntry = {
        callback: callback as EventListenerValue,
        once,
        capture,
        removed: false,
        order: ++listenerCount,
      };
      listeners.push(listener);
      added = true;
      if (signal) listener.ignoreSignal = removeOnAbort(signal, this, key, listener);
    }
    if (added && typeof this._eventListenerAdded === "function") this._eventListenerAdded(key);
    if (added) this._refreshEventInterest?.();
  }

  removeEventListener(type: unknown, callback: unknown, options: unknown = undefined): void {
    const key = String(type);
    const listeners = kHandlers.get(this)?.get(key);
    if (!listeners) return;
    const capture = listenerCapture(options);
    const index = listeners.findIndex(
      (listener) => listener.callback === callback && listener.capture === capture,
    );
    if (index !== -1) {
      const [listener] = listeners.splice(index, 1);
      listener.removed = true;
      listener.ignoreSignal?.();
      if (typeof this._eventListenerRemoved === "function") this._eventListenerRemoved(key);
      this._refreshEventInterest?.();
    }
  }

  dispatchEvent(event: unknown): boolean {
    if (!event || typeof (event as DispatchableEvent).type !== "string") {
      throw new TypeError("dispatchEvent requires an Event object");
    }
    const dispatched = event as DispatchableEvent;
    beginEventDispatch(this, dispatched);
    try {
      const registeredListeners = kHandlers.get(this)?.get(dispatched.type);
      const listeners = registeredListeners?.length ? Array.from(registeredListeners) : [];
      const key = `on${dispatched.type}`;
      const handlers = this as unknown as Record<string, unknown>;
      // A handler set during the dispatch replaces an earlier one, but isn't added.
      const currentOrder = () => this.#handlerOrder?.[key] ?? Infinity;
      let handlerOrder = handlers[key] ? currentOrder() : null;
      const callHandler = () => {
        const replaced = handlerOrder !== currentOrder();
        handlerOrder = null;
        if (replaced) return;
        const handler = handlers[key];
        if (typeof handler === "function") {
          callListener(handler as EventListenerValue, this, dispatched);
        }
      };
      for (const listener of listeners) {
        if (isStopped(dispatched)) break;
        if (handlerOrder !== null && handlerOrder < listener.order) {
          callHandler();
          if (isStopped(dispatched)) break;
        }
        if (listener.removed) continue;
        if (listener.once)
          this.removeEventListener(dispatched.type, listener.callback, listener.capture);
        callListener(listener.callback, this, dispatched);
      }
      if (handlerOrder !== null && !isStopped(dispatched)) callHandler();
      return !dispatched.defaultPrevented;
    } finally {
      endEventDispatch(dispatched);
    }
  }

  _hasEventConsumer(type: unknown): boolean {
    const listeners = kHandlers.get(this)?.get(String(type));
    return Boolean(
      (listeners && listeners.length > 0) ||
        typeof (this as unknown as Record<string, unknown>)[`on${type}`] === "function",
    );
  }
}

const collectedListeners = new FinalizationRegistry((ignoreSignal: () => void) => ignoreSignal());

// The signal can outlive the target, so it must not keep it in memory.
function removeOnAbort(
  signal: AbortSignal,
  target: SimpleEventTarget,
  type: string,
  listener: ListenerEntry,
): () => void {
  const targetRef = new WeakRef(target);
  const listenerRef = new WeakRef(listener);
  const onAbort = () => {
    const entry = listenerRef.deref();
    if (entry) targetRef.deref()?.removeEventListener(type, entry.callback, entry.capture);
  };
  // Other abort listeners can't stop this one. Node.js before 20.5 doesn't have it.
  if (EventEmitter.addAbortListener) EventEmitter.addAbortListener(signal, onAbort);
  else signal.addEventListener("abort", onAbort, { once: true });
  const ignoreSignal = () => signal.removeEventListener("abort", onAbort);
  collectedListeners.register(listener, ignoreSignal);
  return ignoreSignal;
}

function listenerSignal(options: unknown): AbortSignal | undefined {
  if (typeof options !== "object" || options === null) return undefined;
  const { signal } = options as { signal?: unknown };
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw new TypeError("signal must be an AbortSignal");
  }
  return signal;
}

function isStopped(event: DispatchableEvent): boolean {
  return event instanceof SimpleEvent
    ? event[kDispatching] === "stopped"
    : (foreignEvents.get(event)?.stopped ?? false);
}

export function listenerCapture(options: unknown): boolean {
  return typeof options === "object" && options !== null
    ? Boolean((options as { capture?: unknown }).capture)
    : Boolean(options);
}

// Facade events carry their dispatch flag; other event objects use the WeakMap.
export function beginEventDispatch(target: object, event: DispatchableEvent): void {
  const ownEvent = event instanceof SimpleEvent;
  const state = ownEvent ? event[kDispatching] : foreignEvents.has(event);
  if (state === true || state === "stopped") {
    throw makeDOMException("Event is already being dispatched", "InvalidStateError");
  }
  if (ownEvent) {
    event.target = target as SimpleEventTarget;
    event.currentTarget = target as SimpleEventTarget;
    event[kDispatching] = state === "skip" ? "stopped" : true;
    return;
  }
  setEventAttribute(event, "target", target);
  setEventAttribute(event, "currentTarget", target);
  foreignEvents.set(event, watchStop(event));
}

export function endEventDispatch(event: DispatchableEvent): void {
  if (event instanceof SimpleEvent) {
    event.currentTarget = null;
    event[kDispatching] = false;
    return;
  }
  setEventAttribute(event, "currentTarget", null);
  foreignEvents.get(event)?.restore();
  foreignEvents.delete(event);
}

// Node's Event does not tell that it was stopped, so watch the call that stops it.
function watchStop(event: object): { stopped: boolean; restore(): void } {
  const key = "stopImmediatePropagation";
  const state = { stopped: false, restore() {} };
  const stop: unknown = Reflect.get(event, key);
  if (typeof stop !== "function") return state;
  const own = Reflect.getOwnPropertyDescriptor(event, key);
  const value = () => {
    state.stopped = true;
    Reflect.apply(stop, event, []);
  };
  if (Reflect.defineProperty(event, key, { value, configurable: true, writable: true })) {
    state.restore = () => {
      if (own) Reflect.defineProperty(event, key, own);
      else Reflect.deleteProperty(event, key);
    };
  }
  return state;
}

// Node's Event declares its targets as accessors without setters. An own
// property replaces them, since only Node's EventTarget can set them.
function setEventAttribute(
  event: DispatchableEvent,
  name: "target" | "currentTarget",
  value: object | null,
): void {
  if (Reflect.set(event, name, value)) return;
  Object.defineProperty(event, name, { value, configurable: true, writable: true });
}

export function dispatchDirectEvent(
  target: object,
  event: DispatchableEvent,
  handler: EventListenerValue,
): void {
  beginEventDispatch(target, event);
  try {
    callListener(handler, target, event);
  } finally {
    endEventDispatch(event);
  }
}

export function callListener(listener: EventListenerValue, target: unknown, event: unknown): void {
  try {
    if (typeof listener === "function") {
      (listener as (this: unknown, event: unknown) => unknown).call(target, event);
    } else {
      (listener as { handleEvent(event: unknown): unknown }).handleEvent(event);
    }
  } catch (error) {
    // Report through Node without interrupting event delivery or native cleanup.
    process.nextTick(() => {
      throw error;
    });
  }
}

export function makeEvent(type: string, init?: SimpleEventInit): SimpleEvent {
  return new SimpleEvent(type, init);
}

export function makeMessageEvent(type: string, init?: SimpleMessageEventInit): SimpleMessageEvent {
  return new SimpleMessageEvent(type, init);
}

export const dataMessageInit: { data: unknown } = { data: undefined };

// Per-message fast path: reuses one init dictionary instead of allocating one.
export function makeDataMessageEvent(data: unknown): SimpleMessageEvent {
  dataMessageInit.data = data;
  const event = new SimpleMessageEvent("message", dataMessageInit);
  dataMessageInit.data = undefined;
  return event;
}

export interface RTCDataChannelEventInit extends SimpleEventInit {
  channel?: RTCDataChannel;
}

export class RTCDataChannelEvent extends SimpleEvent {
  channel: RTCDataChannel;

  constructor(type: unknown, init: RTCDataChannelEventInit) {
    if (!init || !init.channel) throw new TypeError("RTCDataChannelEventInit.channel is required");
    super(type, init);
    this.channel = init.channel;
  }
}

export interface RTCPeerConnectionIceEventInit extends SimpleEventInit {
  candidate?: RTCIceCandidate | null;
  url?: string | null;
}

export class RTCPeerConnectionIceEvent extends SimpleEvent {
  candidate: RTCIceCandidate | null;
  url: string | null;

  constructor(type: unknown, init: RTCPeerConnectionIceEventInit = {}) {
    if (arguments.length === 0) throw new TypeError("type is required");
    if (
      init.candidate !== undefined &&
      init.candidate !== null &&
      !(init.candidate instanceof RTCIceCandidate)
    ) {
      throw new TypeError("candidate must be an RTCIceCandidate or null");
    }
    super(type, init);
    this.candidate = init.candidate == null ? null : init.candidate;
    this.url = init.url === undefined ? null : init.url;
  }
}

export interface RTCPeerConnectionIceErrorEventInit extends SimpleEventInit {
  address?: unknown;
  port?: unknown;
  url?: unknown;
  errorCode?: unknown;
  errorText?: unknown;
}

export class RTCPeerConnectionIceErrorEvent extends SimpleEvent {
  address: string | null;
  port: number | null;
  url: string;
  errorCode: number;
  errorText: string;

  constructor(type: unknown, init: RTCPeerConnectionIceErrorEventInit = {}) {
    if (arguments.length === 0) throw new TypeError("type is required");
    super(type, init);
    this.address =
      init.address === undefined || init.address === null ? null : String(init.address);
    this.port =
      init.port === undefined || init.port === null ? null : enforceRange(init.port, "port");
    this.url = init.url === undefined ? "" : String(init.url);
    this.errorCode = init.errorCode === undefined ? 0 : enforceRange(init.errorCode, "errorCode");
    this.errorText = init.errorText === undefined ? "" : String(init.errorText);
  }
}

export interface RTCErrorEventInit extends SimpleEventInit {
  error?: RTCError;
}

export class RTCErrorEvent extends SimpleEvent {
  error: RTCError | undefined;

  constructor(type: unknown, init: RTCErrorEventInit = {}) {
    super(type, init);
    this.error = init.error;
  }
}

extendGlobalInterface(SimpleEvent, globalThis.Event);
extendGlobalInterface(SimpleEventTarget, globalThis.EventTarget);
