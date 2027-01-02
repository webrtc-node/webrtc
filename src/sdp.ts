import type * as Crypto from "node:crypto";

import { MAX_REMOTE_ICE_CANDIDATES } from "./constants";
import { defineReadonly, kInternalConstruct, makeDOMException, RTCError } from "./errors";
import type {
  RTCIceCandidateType,
  RTCIceProtocol,
  RTCIceTcpCandidateType,
  RTCSdpType,
} from "./types";
import { normalizeEnum, toDictionary, toDOMString, toUnsignedShort } from "./webidl";

// Any object with SDP, such as RTCSessionDescription or a plain description.
export interface SdpDescriptionLike {
  type?: string;
  sdp?: string;
  _webrtcNodeJsOnlyIceRestart?: boolean;
}

export interface CandidateInitLike {
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
  usernameFragment: string | null;
}

export interface NormalizedCandidateInit extends CandidateInitLike {
  toJSON(): CandidateInitLike;
}

export interface ParsedCandidate {
  foundation: string | null;
  component: "rtp" | "rtcp" | null;
  priority: number | null;
  address: string | null;
  protocol: RTCIceProtocol | null;
  port: number | null;
  type: RTCIceCandidateType | null;
  tcpType: RTCIceTcpCandidateType | null;
  relatedAddress: string | null;
  relatedPort: number | null;
}

export interface SdpMediaSection {
  startLine: string;
  lines: string[];
  mid: string | null;
  iceUfrag: string | null;
  icePwd: string | null;
}

export interface ParsedSdp {
  sessionLines: string[];
  mediaSections: SdpMediaSection[];
}

export interface IceCredentials {
  iceUfrag: string;
  icePwd: string;
}

const END_OF_CANDIDATES = "a=end-of-candidates";

type Dictionary = Record<string, unknown>;
type MaybeDescription = SdpDescriptionLike | null | undefined;

export function normalizeDescription(init: unknown): RTCSessionDescription {
  return new RTCSessionDescription(init);
}

export function normalizeLocalDescriptionInit(init: unknown): { type?: RTCSdpType; sdp: string } {
  const input = toDictionary(init, "Session description");
  const sdpValue = input.sdp;
  const sdp = sdpValue === undefined ? "" : toDOMString(sdpValue);
  const type = normalizeEnum(
    input.type,
    "RTCSdpType",
    ["offer", "answer", "pranswer", "rollback"],
    undefined,
  );
  return { type, sdp };
}

export function isNoMediaSdp(description: MaybeDescription): boolean {
  return (
    typeof description?.sdp === "string" &&
    /^v=0(?:\r?\n|$)/.test(description.sdp) &&
    !/\r?\nm=/.test(description.sdp)
  );
}

export function sdpSyntaxErrorLine(sdp: unknown): number | null {
  const lines = String(sdp ?? "").split(/\r?\n/);
  if (lines[0] !== "v=0") return 1;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === "" && index === lines.length - 1) continue;
    if (!/^[a-z]=[^\r]*$/.test(line)) return index + 1;
  }
  return null;
}

export function assertValidSdpSyntax(description: SdpDescriptionLike): void {
  if (description.type === "rollback") return;
  const line = sdpSyntaxErrorLine(description.sdp);
  if (line === null) return;
  throw new RTCError(
    {
      errorDetail: "sdp-syntax-error",
      sdpLineNumber: line,
    },
    "Invalid SDP syntax",
  );
}

// Whether the description offers or accepts data channels. A rejected section only
// keeps its place.
export function hasDataMediaSection(description: MaybeDescription): boolean {
  const line = /\r?\nm=application\b( 0 )?/i.exec(description?.sdp || "");
  if (!line?.[1]) return line !== null;
  const { mediaSections } = parseSdpMediaSections(description?.sdp);
  return mediaSections.some((section) => isDataSection(section) && !isRejectedSection(section));
}

export function rejectsDataMediaSection(description: MaybeDescription): boolean {
  return !hasDataMediaSection(description) && /\r?\nm=application\b/i.test(description?.sdp || "");
}

// Port zero also marks a section of an offer that only works inside its bundle.
export function isRejectedSection(section: SdpMediaSection): boolean {
  return /^m=\S+ 0 /.test(section.startLine) && !section.lines.includes("a=bundle-only");
}

export function isDataSection(section: SdpMediaSection): boolean {
  return /^m=application\b/i.test(section.startLine);
}

export function dataSectionMid(description: MaybeDescription): string | null {
  return parseSdpMediaSections(description?.sdp).mediaSections.find(isDataSection)?.mid ?? null;
}

function withMid(section: SdpMediaSection, mid: string | null): SdpMediaSection {
  if (mid === null || section.mid === mid) return section;
  const lines = section.lines.filter((line) => !line.startsWith("a=mid:"));
  lines.splice(1, 0, `a=mid:${mid}`);
  return { ...section, lines, mid };
}

function withBundleGroup(sessionLines: readonly string[], mids: Array<string | null>): string[] {
  const lines = sessionLines.filter((line) => !line.startsWith("a=group:"));
  const tags = mids.filter((mid) => mid !== null);
  if (tags.length > 0) lines.push(`a=group:BUNDLE ${tags.join(" ")}`);
  return lines;
}

function isRejected(section: SdpMediaSection): boolean {
  return /^m=\S+ 0 /.test(section.startLine);
}

// The section whose transport a bundle uses when it is not the data section.
function bundleCarrier({ sessionLines, mediaSections }: ParsedSdp): SdpMediaSection | null {
  const data = mediaSections.find(isDataSection);
  for (const line of sessionLines) {
    if (!line.startsWith("a=group:BUNDLE ")) continue;
    const mids = line.slice("a=group:BUNDLE ".length).split(" ");
    if (data?.mid == null || !mids.includes(data.mid) || mids[0] === data.mid) continue;
    return mediaSections.find((section) => section.mid === mids[0]) ?? null;
  }
  return null;
}

// The section whose mid and lines carry the candidates of the data transport.
// Browsers ignore candidates in the other sections of a bundle.
export function dataTransportSection(parsed: ParsedSdp): SdpMediaSection | undefined {
  return bundleCarrier(parsed) ?? parsed.mediaSections.find(isDataSection);
}

function dataTransportMatcher(parsed: ParsedSdp): (section: SdpMediaSection) => boolean {
  const data = parsed.mediaSections.find(isDataSection);
  return (section) =>
    section === data || (section.iceUfrag !== null && section.iceUfrag === data?.iceUfrag);
}

const TRANSPORT_ATTRIBUTES = ["a=ice-ufrag:", "a=ice-pwd:", "a=fingerprint:", "a=setup:"];

function transportLines(section: SdpMediaSection, sessionLines: readonly string[] = []): string[] {
  return TRANSPORT_ATTRIBUTES.flatMap((attribute) => {
    const line = [...section.lines, ...sessionLines].find((entry) => entry.startsWith(attribute));
    return line === undefined ? [] : [line];
  });
}

// The native transport only carries data channels. Give it the data section
// alone, under the mid it already uses, so other sections and their transports
// cannot affect it.
export function dataOnlyDescription(
  description: RTCSessionDescription,
  nativeMid: string | null,
): RTCSessionDescription {
  const parsed = parseSdpMediaSections(description.sdp);
  const { sessionLines, mediaSections } = parsed;
  const data = mediaSections.find(isDataSection);
  if (!data) return description;
  if (mediaSections.length === 1 && (nativeMid === null || nativeMid === data.mid)) {
    return description;
  }
  const section = withMid(data, nativeMid);
  const carrier = bundleCarrier(parsed);
  if (carrier && !data.lines.some((line) => line.startsWith("a=ice-ufrag:"))) {
    // A bundle-only section may leave its transport attributes to the carrier.
    section.lines = [...section.lines, ...transportLines(carrier)];
  }
  // The other sections of the bundle can hold the candidates of the transport.
  const sharesDataTransport = dataTransportMatcher(parsed);
  const candidates = mediaSections
    .filter((entry) => entry !== data && sharesDataTransport(entry))
    .flatMap((entry) => entry.lines.filter(isIceCandidateLine));
  if (candidates.length > 0) {
    const all = new Set([...section.lines.filter(isIceCandidateLine), ...candidates]);
    const ended = all.delete(END_OF_CANDIDATES);
    section.lines = [
      ...section.lines.filter((line) => !isIceCandidateLine(line)),
      ...[...all].slice(0, MAX_REMOTE_ICE_CANDIDATES),
      ...(ended ? [END_OF_CANDIDATES] : []),
    ];
  }
  return new RTCSessionDescription({
    type: description.type,
    sdp: serializeSdp(withBundleGroup(sessionLines, [section.mid]), [section]),
  });
}

function withoutMedia(section: SdpMediaSection, port: number): SdpMediaSection {
  const startLine = section.startLine.replace(/^(m=\S+) \S+/, `$1 ${port}`);
  const lines = [startLine, "c=IN IP4 0.0.0.0"];
  if (section.mid !== null) lines.push(`a=mid:${section.mid}`);
  lines.push("a=inactive");
  return { ...section, startLine, lines };
}

// Offers and answers must keep every media section negotiated so far, in order
// (RFC 8829, sections 5.2.2 and 5.3.1). Reject the ones that are not data. The
// exception is the section that carries the bundled transport: with max-bundle,
// rejecting it takes the data section down too, so accept it without media.
export function alignMediaSections(
  description: RTCSessionDescription,
  reference: MaybeDescription,
): RTCSessionDescription {
  const remote = parseSdpMediaSections(reference?.sdp);
  const expected = remote.mediaSections;
  const { sessionLines, mediaSections } = parseSdpMediaSections(description.sdp);
  let data = mediaSections.find(isDataSection);
  const known = expected.find(isDataSection);
  if (expected.length === 0 || (expected.length === 1 && known && known.mid === data?.mid)) {
    return description;
  }
  if (data) {
    const taken = new Set(expected.map((entry) => entry.mid));
    let mid = known ? known.mid : data.mid;
    for (let next = 0; !known && taken.has(mid); next += 1) {
      mid = String(next);
    }
    data = withMid(data, mid);
  }
  const shared = bundleCarrier(remote);
  // Offers do not say which bundle policy made them, so matching ICE
  // credentials are the only sign that the data section has no fallback.
  const carrier =
    data &&
    shared &&
    !isRejected(shared) &&
    [null, shared.iceUfrag].includes(known?.iceUfrag ?? null)
      ? shared
      : null;
  const candidates = carrier && data ? data.lines.filter(isIceCandidateLine) : [];
  if (candidates.length > 0 && data) {
    data = { ...data, lines: data.lines.filter((line) => !isIceCandidateLine(line)) };
  }
  const sections = expected.map((entry) => {
    if (entry === known && data) return data;
    if (entry !== carrier || !data) return withoutMedia(entry, 0);
    const accepted = withoutMedia(entry, 9);
    accepted.lines.push(
      "a=rtcp-mux",
      ...transportLines(data, sessionLines),
      ...entry.lines.filter((line) => /^a=(?:rtpmap|fmtp):/.test(line)),
      ...candidates,
    );
    return accepted;
  });
  if (data && !known) sections.push(data);
  const mids = data ? [...(carrier ? [carrier.mid] : []), data.mid] : [];
  return new RTCSessionDescription({
    type: description.type,
    sdp: serializeSdp(withBundleGroup(sessionLines, mids), sections),
  });
}

// Candidates for a rejected section belong to another transport unless that
// section shares the transport of the data section.
export function isDataTransportCandidate(parsed: ParsedSdp, candidate: CandidateInitLike): boolean {
  const targets = selectSections(parsed, candidate);
  if (targets.length === 0) return true;
  return targets.some(dataTransportMatcher(parsed));
}

export function hasTrickleIceOption(description: MaybeDescription): boolean {
  return /\r?\na=ice-options:[^\r\n]*\btrickle\b/i.test(description?.sdp || "");
}

export function maxMessageSizeFromSdp(description: MaybeDescription): number | null {
  const match = /\r?\na=max-message-size:(\d+)/i.exec(description?.sdp || "");
  return match ? Number(match[1]) : null;
}

export const ICE_CREDENTIAL_CHARS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function randomIceCredential(length: number): string {
  // Loading node:crypto is slow, and most connections never need it.
  const { randomBytes } = require("node:crypto") as typeof Crypto;
  const bytes = randomBytes(length);
  let value = "";
  for (const byte of bytes) value += ICE_CREDENTIAL_CHARS[byte & 0x3f];
  return value;
}

export function createIceRestartCredentials(): IceCredentials {
  return {
    iceUfrag: randomIceCredential(16),
    icePwd: randomIceCredential(32),
  };
}

export function rewriteIceCredentials(sdp: string, credentials: IceCredentials): string {
  if (!/^a=ice-ufrag:/m.test(sdp) || !/^a=ice-pwd:/m.test(sdp)) return sdp;
  return sdp
    .replace(/^a=ice-ufrag:.*$/gm, `a=ice-ufrag:${credentials.iceUfrag}`)
    .replace(/^a=ice-pwd:.*$/gm, `a=ice-pwd:${credentials.icePwd}`);
}

export function markJsOnlyIceRestart<T>(description: T): T {
  if (description && typeof description === "object") {
    Object.defineProperty(description, "_webrtcNodeJsOnlyIceRestart", {
      value: true,
      configurable: true,
    });
  }
  return description;
}

export function isAnswer(description: MaybeDescription): boolean {
  return description?.type === "answer" || description?.type === "pranswer";
}

export function hasDifferentIceCredentials(
  left: MaybeDescription,
  right: MaybeDescription,
): boolean {
  const leftParameters = firstIceParameters(left);
  const rightParameters = firstIceParameters(right);
  if (!leftParameters || !rightParameters) return false;
  return (
    leftParameters.usernameFragment !== rightParameters.usernameFragment ||
    leftParameters.password !== rightParameters.password
  );
}

export class RTCSessionDescription {
  type: RTCSdpType;
  sdp: string;

  constructor(init: unknown) {
    const { type, sdp } = normalizeLocalDescriptionInit(init);
    if (type === undefined) throw new TypeError("RTCSessionDescriptionInit.type is required");
    this.type = type;
    this.sdp = sdp;
  }

  toJSON(): { type: RTCSdpType; sdp: string } {
    return { type: this.type, sdp: this.sdp };
  }
}

const publicDescriptions = new WeakMap<RTCSessionDescription, RTCSessionDescription>();

// The value can be an accessor of the application, which must not run here.
function hasOwnValue(target: object, name: string, value: unknown): boolean {
  const property = Object.getOwnPropertyDescriptor(target, name);
  return property !== undefined && "value" in property && property.value === value;
}

// Applications get a copy, because its fields are writable as in browsers. The
// same copy is returned until the description or the copy changes.
export function publicDescription(
  description: RTCSessionDescription | null,
): RTCSessionDescription | null {
  if (!description) return null;
  let copy = publicDescriptions.get(description);
  if (
    !copy ||
    !hasOwnValue(copy, "sdp", description.sdp) ||
    !hasOwnValue(copy, "type", description.type)
  ) {
    copy = new RTCSessionDescription(description);
    if ((description as SdpDescriptionLike)._webrtcNodeJsOnlyIceRestart) markJsOnlyIceRestart(copy);
    publicDescriptions.set(description, copy);
  }
  return copy;
}

// Applications can read these fields but not assign them.
export function setCandidateFields(
  candidate: RTCIceCandidate,
  fields: Partial<Omit<RTCIceCandidate, "toJSON">>,
) {
  for (const [name, value] of Object.entries(fields)) defineReadonly(candidate, name, value);
}

const toNullableString = (value: unknown) => (value == null ? null : toDOMString(value));

// Converts RTCIceCandidateInit: WebIDL gets each member once, in this order.
function convertCandidateInit(input: Dictionary, nullCandidate = "null") {
  const { candidate = "", sdpMLineIndex } = input;
  return {
    candidate: candidate === null ? nullCandidate : toDOMString(candidate),
    sdpMLineIndex: sdpMLineIndex == null ? null : toUnsignedShort(sdpMLineIndex),
    sdpMid: toNullableString(input.sdpMid),
    usernameFragment: toNullableString(input.usernameFragment),
  };
}

export class RTCIceCandidate implements CandidateInitLike, ParsedCandidate {
  // Set as read-only own properties in the constructor.
  declare readonly candidate: string;
  declare readonly sdpMid: string | null;
  declare readonly sdpMLineIndex: number | null;
  declare readonly usernameFragment: string | null;
  declare readonly relayProtocol: string | null;
  declare readonly url: string | null;
  declare readonly foundation: string | null;
  declare readonly component: "rtp" | "rtcp" | null;
  declare readonly priority: number | null;
  declare readonly address: string | null;
  declare readonly protocol: RTCIceProtocol | null;
  declare readonly port: number | null;
  declare readonly type: RTCIceCandidateType | null;
  declare readonly tcpType: RTCIceTcpCandidateType | null;
  declare readonly relatedAddress: string | null;
  declare readonly relatedPort: number | null;

  constructor(init: unknown = {}) {
    if (init == null || typeof init !== "object")
      throw new TypeError("RTCIceCandidateInit required");
    const input = init as Dictionary;
    const { candidate, sdpMLineIndex, sdpMid, usernameFragment } = convertCandidateInit(input);
    // Only the constructor takes these members, after the inherited ones.
    const relayProtocol = toNullableString(input.relayProtocol);
    const url = toNullableString(input.url);
    if (sdpMid === null && sdpMLineIndex === null) {
      throw new TypeError("Either sdpMid or sdpMLineIndex must be provided");
    }

    setCandidateFields(this, {
      candidate,
      sdpMid,
      sdpMLineIndex,
      usernameFragment,
      relayProtocol,
      url,
      ...parseCandidate(candidate),
    });
  }

  toJSON(): CandidateInitLike {
    return {
      candidate: this.candidate,
      sdpMid: this.sdpMid,
      sdpMLineIndex: this.sdpMLineIndex,
      usernameFragment: this.usernameFragment,
    };
  }
}

export class RTCIceCandidatePair {
  // Set as read-only own properties in the constructor.
  declare readonly local: RTCIceCandidate;
  declare readonly remote: RTCIceCandidate;

  constructor(token: unknown, local: RTCIceCandidate, remote: RTCIceCandidate) {
    if (token !== kInternalConstruct) throw new TypeError("Illegal constructor");
    defineReadonly(this, "local", local);
    defineReadonly(this, "remote", remote);
  }
}

export function parseCandidate(candidate: unknown): ParsedCandidate {
  const empty: ParsedCandidate = {
    foundation: null,
    component: null,
    priority: null,
    address: null,
    protocol: null,
    port: null,
    type: null,
    tcpType: null,
    relatedAddress: null,
    relatedPort: null,
  };
  if (
    typeof candidate !== "string" ||
    !candidate.startsWith("candidate:") ||
    /[^\x20-\x7e]/.test(candidate)
  )
    return empty;
  // Only the fixed fields, related endpoint and TCP type affect these attributes.
  // Bound tokenization even when a candidate carries a long extension list.
  const parts = candidate.slice("candidate:".length).split(" ", 14);
  if (parts.length < 8) return empty;
  const [foundation, componentId, transport, priorityText, address, portText, marker, kind] = parts;
  const protocol = transport.toLowerCase();
  const type = kind.toLowerCase();
  const component = Number(componentId);
  const priority = Number(priorityText);
  if (
    !/^[a-zA-Z0-9+/]{1,32}$/.test(foundation) ||
    !/^\d{1,3}$/.test(componentId) ||
    component < 1 ||
    component > 256 ||
    (protocol !== "udp" && protocol !== "tcp") ||
    !/^\d{1,10}$/.test(priorityText) ||
    priority < 1 ||
    priority > 0x7fffffff ||
    !address ||
    !validCandidatePort(portText) ||
    marker.toLowerCase() !== "typ" ||
    !["host", "srflx", "prflx", "relay"].includes(type)
  )
    return empty;

  let relatedAddress = null;
  let relatedPort = null;
  let index = 8;
  if (type !== "host" || parts[index]?.toLowerCase() === "raddr") {
    if (
      parts[index]?.toLowerCase() !== "raddr" ||
      !parts[index + 1] ||
      parts[index + 2]?.toLowerCase() !== "rport" ||
      !validCandidatePort(parts[index + 3])
    )
      return empty;
    relatedAddress = parts[index + 1];
    relatedPort = Number(parts[index + 3]);
    index += 4;
  } else if (parts[index]?.toLowerCase() === "rport") return empty;

  let tcpType: RTCIceTcpCandidateType | null = null;
  if (protocol === "tcp" && (type !== "relay" || parts[index]?.toLowerCase() === "tcptype")) {
    if (parts[index]?.toLowerCase() !== "tcptype") return empty;
    const value = parts[index + 1]?.toLowerCase();
    if (!value || !["active", "passive", "so"].includes(value)) return empty;
    tcpType = value as RTCIceTcpCandidateType;
  }

  return {
    foundation,
    component: component === 1 ? "rtp" : component === 2 ? "rtcp" : null,
    protocol,
    priority,
    address,
    port: Number(portText),
    type: type as RTCIceCandidateType,
    tcpType,
    relatedAddress,
    relatedPort,
  };
}

function validCandidatePort(value: string | undefined) {
  return value !== undefined && /^\d{1,5}$/.test(value) && Number(value) <= 65535;
}

export function normalizeAddIceCandidateInput(init: unknown): NormalizedCandidateInit {
  if (init == null) {
    return {
      candidate: "",
      sdpMid: null,
      sdpMLineIndex: null,
      usernameFragment: null,
      toJSON() {
        return {
          candidate: this.candidate,
          sdpMid: this.sdpMid,
          sdpMLineIndex: this.sdpMLineIndex,
          usernameFragment: this.usernameFragment,
        };
      },
    };
  }
  if (typeof init !== "object") throw new TypeError("RTCIceCandidateInit required");
  // Unlike in WebIDL, a null candidate is accepted as the end of candidates.
  const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = convertCandidateInit(
    init as Dictionary,
    "",
  );
  if (candidate !== "" && sdpMid === null && sdpMLineIndex === null) {
    throw new TypeError("Either sdpMid or sdpMLineIndex must be provided");
  }
  return {
    candidate,
    sdpMid,
    sdpMLineIndex,
    usernameFragment,
    toJSON() {
      return {
        candidate: this.candidate,
        sdpMid: this.sdpMid,
        sdpMLineIndex: this.sdpMLineIndex,
        usernameFragment: this.usernameFragment,
      };
    },
  };
}

export function splitSdpLines(sdp: unknown): string[] {
  return String(sdp || "")
    .split(/\r?\n/)
    .filter((line) => line !== "");
}

// A bundled section may leave its credentials to the first one of the bundle.
function inheritBundleCredentials(
  sessionLines: readonly string[],
  mediaSections: readonly SdpMediaSection[],
): void {
  const sections = new Map<string, SdpMediaSection>();
  for (const section of mediaSections) {
    if (section.mid !== null && !sections.has(section.mid)) sections.set(section.mid, section);
  }
  for (const line of sessionLines) {
    if (!line.startsWith("a=group:BUNDLE ")) continue;
    const [first, ...mids] = line.slice("a=group:BUNDLE ".length).split(" ");
    const carrier = sections.get(first);
    if (!carrier) continue;
    for (const mid of mids) {
      const section = sections.get(mid);
      if (!section || section.iceUfrag !== null || section.icePwd !== null) continue;
      section.iceUfrag = carrier.iceUfrag;
      section.icePwd = carrier.icePwd;
    }
  }
}

export function parseSdpMediaSections(sdp: unknown): ParsedSdp {
  const sessionLines: string[] = [];
  const mediaSections: SdpMediaSection[] = [];
  let sessionIceUfrag: string | null = null;
  let sessionIcePwd: string | null = null;
  let current: SdpMediaSection | null = null;
  for (const line of splitSdpLines(sdp)) {
    if (line.startsWith("m=")) {
      current = { startLine: line, lines: [line], mid: null, iceUfrag: null, icePwd: null };
      mediaSections.push(current);
    } else if (current) {
      current.lines.push(line);
      if (line.startsWith("a=mid:")) current.mid = line.slice("a=mid:".length);
      if (line.startsWith("a=ice-ufrag:")) current.iceUfrag = line.slice("a=ice-ufrag:".length);
      if (line.startsWith("a=ice-pwd:")) current.icePwd = line.slice("a=ice-pwd:".length);
    } else {
      sessionLines.push(line);
      if (line.startsWith("a=ice-ufrag:")) sessionIceUfrag = line.slice("a=ice-ufrag:".length);
      if (line.startsWith("a=ice-pwd:")) sessionIcePwd = line.slice("a=ice-pwd:".length);
    }
  }
  for (const section of mediaSections) {
    if (section.iceUfrag === null) section.iceUfrag = sessionIceUfrag;
    if (section.icePwd === null) section.icePwd = sessionIcePwd;
  }
  inheritBundleCredentials(sessionLines, mediaSections);
  return { sessionLines, mediaSections };
}

export function serializeSdp(
  sessionLines: readonly string[],
  mediaSections: readonly SdpMediaSection[],
): string {
  const lines = [...sessionLines];
  for (const section of mediaSections) lines.push(...section.lines);
  return `${lines.join("\r\n")}\r\n`;
}

export function validateCandidateSyntax(candidate: unknown): boolean {
  if (candidate === "") return true;
  if (
    typeof candidate !== "string" ||
    !candidate.startsWith("candidate:") ||
    /[^\x20-\x7e]/.test(candidate)
  )
    return false;
  const parts = candidate.slice("candidate:".length).trim().split(/\s+/);
  // Other transports and types are allowed here, and ignored like in browsers.
  return (
    parts.length >= 8 &&
    parts[6] === "typ" &&
    isDecimal(parts[1], 0xffff) &&
    isDecimal(parts[3], 0xffffffff) &&
    isDecimal(parts[5], 0xffff) &&
    validCandidateExtensions(parts.slice(8))
  );
}

const NUMERIC_CANDIDATE_EXTENSIONS: Record<string, number> = {
  generation: 0xffffffff,
  "network-id": 0xffff,
  "network-cost": 0xffff,
};

// Chrome checks the same fields. It accepts a name without a value at the end, and a
// related port only follows the type or the related address.
function validCandidateExtensions(parts: string[]): boolean {
  let index = parts[0] === "raddr" ? 2 : 0;
  if (parts[index] === "rport") {
    if (index + 1 < parts.length && !isDecimal(parts[index + 1], 0xffff)) return false;
    index += 2;
  }
  for (; index + 1 < parts.length; index += 2) {
    const [name, value] = [parts[index], parts[index + 1]];
    if (Object.hasOwn(NUMERIC_CANDIDATE_EXTENSIONS, name)) {
      if (!isDecimal(value, NUMERIC_CANDIDATE_EXTENSIONS[name])) return false;
    } else if (name === "tcptype" && !/^(active|passive|so)$/i.test(value)) return false;
  }
  return true;
}

function isDecimal(value: string, max: number): boolean {
  return /^\d{1,10}$/.test(value) && Number(value) <= max;
}

// Candidates in the sections that native does not use stay unchecked.
export function assertValidDescriptionCandidates(description: SdpDescriptionLike): void {
  const parsed = parseSdpMediaSections(description.sdp);
  const sharesDataTransport = dataTransportMatcher(parsed);
  for (const section of parsed.mediaSections) {
    if (!sharesDataTransport(section)) continue;
    for (const line of section.lines) {
      if (!line.startsWith("a=candidate:") || validateCandidateSyntax(line.slice("a=".length))) {
        continue;
      }
      const sdpLineNumber = splitSdpLines(description.sdp).indexOf(line) + 1;
      throw new RTCError(
        { errorDetail: "sdp-syntax-error", sdpLineNumber },
        "Invalid ICE candidate in SDP",
      );
    }
  }
}

export function selectCandidateSections(
  description: MaybeDescription,
  candidate: CandidateInitLike,
): { parsed: ParsedSdp; targets: SdpMediaSection[] } {
  const parsed = parseSdpMediaSections(description?.sdp || "");
  return { parsed, targets: selectSections(parsed, candidate) };
}

function selectSections(parsed: ParsedSdp, candidate: CandidateInitLike): SdpMediaSection[] {
  const sections = parsed.mediaSections;
  if (sections.length === 0) return [];

  let targets: SdpMediaSection[];
  if (candidate.sdpMid !== null) {
    const section = sections.find((entry) => entry.mid === candidate.sdpMid);
    if (!section)
      throw makeDOMException("sdpMid does not match a remote media section", "OperationError");
    targets = [section];
  } else if (candidate.sdpMLineIndex !== null) {
    const index = Number(candidate.sdpMLineIndex);
    if (!Number.isInteger(index) || index < 0 || index >= sections.length) {
      throw makeDOMException(
        "sdpMLineIndex does not match a remote media section",
        "OperationError",
      );
    }
    targets = [sections[index]];
  } else if (candidate.usernameFragment !== null) {
    targets = sections.filter((entry) => entry.iceUfrag === candidate.usernameFragment);
    if (targets.length === 0) {
      throw makeDOMException(
        "usernameFragment does not match a remote ICE generation",
        "OperationError",
      );
    }
  } else {
    targets = sections;
  }

  if (candidate.usernameFragment !== null) {
    const matches = targets.some((entry) => entry.iceUfrag === candidate.usernameFragment);
    if (!matches) {
      throw makeDOMException(
        "usernameFragment does not match the selected media section",
        "OperationError",
      );
    }
  }

  return targets;
}

// A candidate can end with spaces and one line break.
function trimCandidate(candidate: string): string {
  let end = candidate.length;
  if (candidate.charCodeAt(end - 1) === 10) {
    end--;
    if (candidate.charCodeAt(end - 1) === 13) end--;
  } else if (candidate.charCodeAt(end - 1) === 13) {
    end--;
  }
  while (end > 0 && candidate.charCodeAt(end - 1) === 32) end--;
  return candidate.slice(0, end);
}

// Applications can name the section by its mid, its index or both, and leave out the
// username fragment. Fills in all of them, so that the same candidate looks the same.
export function resolveRemoteCandidate(
  parsed: ParsedSdp,
  candidate: CandidateInitLike,
): RTCIceCandidate {
  const [section] = selectSections(parsed, candidate);
  return new RTCIceCandidate({
    candidate: trimCandidate(candidate.candidate),
    sdpMid: section?.mid ?? candidate.sdpMid,
    sdpMLineIndex: section ? parsed.mediaSections.indexOf(section) : candidate.sdpMLineIndex,
    usernameFragment: candidate.usernameFragment ?? section?.iceUfrag ?? null,
  });
}

export function appendRemoteCandidateToDescription<D extends MaybeDescription>(
  description: D,
  candidate: CandidateInitLike,
): D | RTCSessionDescription {
  if (!description?.sdp || isNoMediaSdp(description)) return description;
  const rawCandidate = candidate.candidate;
  const candidateLine = trimCandidate(rawCandidate);
  if ((rawCandidate !== "" && candidateLine === "") || !validateCandidateSyntax(candidateLine)) {
    throw makeDOMException("Invalid ICE candidate syntax", "OperationError");
  }

  const { parsed, targets } = selectCandidateSections(description, candidate);
  if (targets.length === 0) return description;

  const line = candidateLine === "" ? END_OF_CANDIDATES : `a=${candidateLine}`;
  let changed = false;
  for (const section of targets) {
    if (section.lines.includes(line)) continue;
    if (candidateLine !== "" && candidateLimitReached(section)) continue;
    changed = true;
    // Signaling can deliver a candidate after the marker, as in browsers.
    const marker = section.lines.indexOf(END_OF_CANDIDATES);
    if (marker === -1) section.lines.push(line);
    else section.lines.splice(marker, 0, line);
  }
  if (!changed) return description;
  return new RTCSessionDescription({
    type: description.type,
    sdp: serializeSdp(parsed.sessionLines, parsed.mediaSections),
  });
}

function candidateLimitReached(section: SdpMediaSection): boolean {
  if (section.lines.length < MAX_REMOTE_ICE_CANDIDATES) return false;
  // The public description still contains duplicates supplied by the remote peer.
  const distinct = new Set<string>();
  for (const line of section.lines) {
    if (!line.startsWith("a=candidate:")) continue;
    distinct.add(trimCandidate(line));
    if (distinct.size >= MAX_REMOTE_ICE_CANDIDATES) return true;
  }
  return false;
}

export function isIceCandidateLine(line: string): boolean {
  return line.startsWith("a=candidate:") || line === END_OF_CANDIDATES;
}

export function stripIceCandidateLinesFromDescription<D extends MaybeDescription>(
  description: D,
): D | RTCSessionDescription {
  return filterDescriptionLines(description, (line) => !isIceCandidateLine(line));
}

// All sections sharing the native transport draw from one candidate budget.
export function limitIceCandidateLinesInDescription(
  description: RTCSessionDescription,
  limit: number,
) {
  const candidates = new Set<string>();
  const sharesDataTransport = dataTransportMatcher(parseSdpMediaSections(description.sdp));
  const filtered = filterDescriptionLines(description, (line, section) => {
    if (!line.startsWith("a=candidate:") || !sharesDataTransport(section)) return true;
    const key = trimCandidate(line);
    if (candidates.size >= limit || candidates.has(key)) return false;
    candidates.add(key);
    return true;
  });
  return { description: filtered, count: candidates.size };
}

function filterDescriptionLines<D extends MaybeDescription>(
  description: D,
  keep: (line: string, section: SdpMediaSection) => boolean,
): D | RTCSessionDescription {
  if (!description?.sdp || isNoMediaSdp(description)) return description;
  const parsed = parseSdpMediaSections(description.sdp);
  let changed = false;
  for (const section of parsed.mediaSections) {
    const lines = section.lines.filter((line) => keep(line, section));
    if (lines.length === section.lines.length) continue;
    section.lines = lines;
    changed = true;
  }
  if (!changed) return description;
  const result = new RTCSessionDescription({
    type: description.type,
    sdp: serializeSdp(parsed.sessionLines, parsed.mediaSections),
  });
  if (description._webrtcNodeJsOnlyIceRestart) markJsOnlyIceRestart(result);
  return result;
}

export function extractIceCandidatesFromDescription(
  description: MaybeDescription,
): RTCIceCandidate[] {
  if (!description?.sdp || isNoMediaSdp(description)) return [];
  const parsed = parseSdpMediaSections(description.sdp);
  const candidates: RTCIceCandidate[] = [];
  for (let index = 0; index < parsed.mediaSections.length; index += 1) {
    const section = parsed.mediaSections[index];
    for (const line of section.lines) {
      if (!line.startsWith("a=candidate:")) continue;
      candidates.push(
        new RTCIceCandidate({
          candidate: line.slice("a=".length),
          sdpMid: section.mid,
          sdpMLineIndex: index,
          usernameFragment: section.iceUfrag,
        }),
      );
    }
  }
  return candidates;
}

export function firstIceParameters(
  description: MaybeDescription,
): { usernameFragment: string; password: string } | null {
  const sections = parseSdpMediaSections(description?.sdp || "").mediaSections.filter(
    (entry) => entry.iceUfrag && entry.icePwd,
  );
  // A rejected media section can still carry the credentials of a stopped
  // transport, so the data section decides when there is one.
  const section = sections.find(isDataSection) || sections[0];
  if (!section) return null;
  return {
    // find() above only matches sections with both values.
    usernameFragment: section.iceUfrag as string,
    password: section.icePwd as string,
  };
}

export function dtlsSetupFromDescription(description: MaybeDescription): string | null {
  const parsed = parseSdpMediaSections(description?.sdp || "");
  const section =
    parsed.mediaSections.find((entry) => /^m=application\b/i.test(entry.startLine)) ||
    parsed.mediaSections[0];
  const setupLine =
    section?.lines.find((line) => /^a=setup:/i.test(line)) ||
    parsed.sessionLines.find((line) => /^a=setup:/i.test(line));
  return setupLine ? setupLine.slice("a=setup:".length).toLowerCase() : null;
}

export function sameCandidate(left: CandidateInitLike, right: CandidateInitLike): boolean {
  return (
    left.candidate === right.candidate &&
    left.sdpMid === right.sdpMid &&
    left.sdpMLineIndex === right.sdpMLineIndex &&
    left.usernameFragment === right.usernameFragment
  );
}
