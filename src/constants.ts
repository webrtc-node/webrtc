export const CLOSE_FLUSH_DELAY_MS = 50;
export const CLOSE_FLUSH_POLL_INTERVAL_MS = 25;
export const CLOSE_FLUSH_TIMEOUT_MS = 60000;
export const BUFFERED_AMOUNT_NATIVE_DRAIN_POLL_INTERVAL_MS = 10;
export const REMOTE_CLOSE_MESSAGE_GRACE_MS = 25;
export const MESSAGE_CONSUMER_GATE_TIMEOUT_MS = 1000;
export const DATA_CHANNEL_OPEN_REPAIR_INTERVAL_MS = 25;
export const DATA_CHANNEL_OPEN_REPAIR_TIMEOUT_MS = 5000;
export const DATA_CHANNEL_ANNOUNCEMENT_WAIT_INTERVAL_MS = 1;
export const DATA_CHANNEL_ANNOUNCEMENT_WAIT_TIMEOUT_MS = 5000;
export const MAX_LOCAL_DESCRIPTION_PAIRING_KEYS = 4;
export const INITIAL_SCTP_MAX_MESSAGE_SIZE = 65536;
export const DEFAULT_SCTP_MAX_MESSAGE_SIZE = 262144;
// The type, reliability and lengths in front of the label (RFC 8832, section 5.1).
export const OPEN_MESSAGE_HEADER_BYTES = 12;
export const LIBDATACHANNEL_SCTP_MAX_CHANNELS = 1024;
// Only an unreliable or unread message normally outlives this.
export const PAIRED_DELIVERY_HOLD_TIMEOUT_MS = 1000;
// libjuice fails unanswered checks after about 40 seconds.
export const CONNECTING_HOLD_TIMEOUT_MS = 60_000;
// Remote ICE candidates accepted per generation. libjuice keeps at most 30.
export const MAX_REMOTE_ICE_CANDIDATES = 400;
