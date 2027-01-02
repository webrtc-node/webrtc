import type { MessagePayload, RTCDataChannel } from "../data-channel";
import type { NativePeerConnection } from "../native/binding";

// Matches MAX_QUEUED_MESSAGE_COST in src/native/event_dispatcher.hpp.
const MAX_QUEUED_COST = 16 * 1024 * 1024;
// An event object and its queue entry, which dominate for small messages.
const MESSAGE_OVERHEAD = 256;
// Matches CHANNEL_OVERHEAD in src/native/channel_binding.hpp.
const CHANNEL_OVERHEAD = 4096;

function messageCost({ data }: MessagePayload) {
  return MESSAGE_OVERHEAD + (typeof data === "string" ? data.length : data.byteLength);
}

// Counts the messages of one peer that wait for their event. All channels share
// one SCTP association, so a full window pauses the whole peer. Closed channels
// that no datachannel listener has seen count too, but are dropped before that.
export class ReceiveWindow {
  private queuedCost = 0;
  paused = false;

  constructor(
    private readonly native: () => NativePeerConnection | null | undefined,
    // Drops closed channels without a listener, oldest first, until enough is free.
    private readonly dropUnclaimedChannels: (isEnough: () => boolean) => void,
    private readonly resumeDelivery: () => void,
  ) {}

  add(channel: RTCDataChannel, events: MessagePayload[]) {
    let cost = 0;
    for (const event of events) cost += messageCost(event);
    this.increase(channel, cost);
  }

  // Released together with the messages when the channel finishes closing.
  addClosedChannel(channel: RTCDataChannel) {
    this.increase(channel, CHANNEL_OVERHEAD + channel.label.length + 2 * channel.protocol.length);
  }

  // Without an event, releases everything the channel still holds.
  release(channel: RTCDataChannel, event?: MessagePayload) {
    const cost = event ? messageCost(event) : channel._queuedMessageCost;
    channel._queuedMessageCost -= cost;
    this.queuedCost -= cost;
    if (this.paused && this.queuedCost <= MAX_QUEUED_COST / 2) this.setPaused(false);
  }

  // Also needed when a listener is removed, because it kept the closed channels.
  makeRoom() {
    if (this.paused || this.queuedCost >= MAX_QUEUED_COST) {
      this.dropUnclaimedChannels(() => this.queuedCost <= MAX_QUEUED_COST / 2);
    }
  }

  private increase(channel: RTCDataChannel, cost: number) {
    channel._queuedMessageCost += cost;
    this.queuedCost += cost;
    this.makeRoom();
    if (!this.paused && this.queuedCost >= MAX_QUEUED_COST) this.setPaused(true);
  }

  private setPaused(paused: boolean) {
    this.paused = paused;
    this.native()?.setReceivePaused(paused);
    if (paused) this.resumeDelivery();
  }
}
