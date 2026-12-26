import { makeDOMException } from "../errors";
import type { RTCPeerConnection } from "../peer-connection";
import type { ParsedSdp, SdpDescriptionLike, SdpMediaSection } from "../sdp";
import { hasDifferentIceCredentials, isDataSection, parseSdpMediaSections } from "../sdp";

// Digest sizes in bytes.
const FINGERPRINT_SIZES: Record<string, number> = {
  "sha-1": 20,
  "sha-224": 28,
  "sha-256": 32,
  "sha-384": 48,
  "sha-512": 64,
};

function invalid(message: string) {
  return makeDOMException(message, "InvalidAccessError");
}

// RFC 8839 allows letters, digits, "+" and "/". Chrome also accepts these four,
// because older software uses them.
function assertIceCredential(value: string | null, name: string, minimum: number) {
  if (value === null) throw invalid(`Remote description has no ${name}`);
  if (value.length < minimum || value.length > 256 || !/^[A-Za-z0-9+/\-=#_]+$/.test(value))
    throw invalid(`Remote description has an invalid ${name}`);
}

function fingerprints(section: SdpMediaSection, { sessionLines }: ParsedSdp) {
  const read = (lines: readonly string[]) =>
    lines
      .filter((line) => line.startsWith("a=fingerprint:"))
      .map((line) => line.slice("a=fingerprint:".length).trim().split(/\s+/))
      .map(([algorithm, value = ""]) => [algorithm.toLowerCase(), value.toLowerCase()] as const);
  const own = read(section.lines);
  return own.length ? own : read(sessionLines);
}

function assertFingerprint(section: SdpMediaSection, parsed: ParsedSdp) {
  const supported = fingerprints(section, parsed).filter(
    ([algorithm]) => algorithm in FINGERPRINT_SIZES,
  );
  if (!supported.length) throw invalid("Remote description has no supported DTLS fingerprint");
  for (const [algorithm, value] of supported) {
    const size = FINGERPRINT_SIZES[algorithm];
    if (value.length !== size * 3 - 1 || !/^[0-9a-f]{2}(:[0-9a-f]{2})*$/.test(value))
      throw invalid(`Remote description has an invalid ${algorithm} fingerprint`);
  }
}

// The section that describes the transport which the given section uses.
function transportSection(section: SdpMediaSection, { sessionLines, mediaSections }: ParsedSdp) {
  for (const line of sessionLines) {
    if (!line.startsWith("a=group:BUNDLE ")) continue;
    const mids = line.slice("a=group:BUNDLE ".length).split(" ");
    if (section.mid !== null && mids.includes(section.mid))
      return mediaSections.find(({ mid }) => mid === mids[0]) ?? section;
  }
  return section;
}

const isRejected = (section: SdpMediaSection) =>
  /^m=\S+ 0 /.test(section.startLine) && !section.lines.includes("a=bundle-only");

function activeSection({ mediaSections }: ParsedSdp) {
  return (
    mediaSections.find((section) => isDataSection(section) && !isRejected(section)) ??
    mediaSections.find((section) => !isRejected(section))
  );
}

function assertAnswerMatchesOffer(offer: ParsedSdp, answer: ParsedSdp) {
  if (offer.mediaSections.length !== answer.mediaSections.length)
    throw invalid("The answer has a different number of media sections than the offer");
  answer.mediaSections.forEach((section, index) => {
    const offered = offer.mediaSections[index];
    if (section.startLine.split(" ")[0] !== offered.startLine.split(" ")[0])
      throw invalid("The media sections of the answer do not match the offer");
    if (section.mid !== null && offered.mid !== null && section.mid !== offered.mid)
      throw invalid("The media section identifiers of the answer do not match the offer");
  });
}

function assertSameDtlsIdentity(pc: RTCPeerConnection, description: SdpDescriptionLike) {
  const provisional = pc._provisionalAnswerApplied && description.type !== "offer";
  const current = provisional ? pc._pendingRemoteDescription : pc._currentRemoteDescription;
  if (!current) return;
  // Chrome moves to another peer here; Firefox rejects the answer too.
  if (provisional && hasDifferentIceCredentials(description, current))
    throw invalid("The answer changes the ICE credentials of the provisional answer");
  if (!provisional && pc._sctpTransport?.transport.state !== "connected") return;
  if (pc._nonstandardConfiguration.disableFingerprintVerification) return;
  const [before, after] = [current, description].map((value) => {
    const parsed = parseSdpMediaSections(value.sdp);
    const active = activeSection(parsed);
    return new Map(active && fingerprints(transportSection(active, parsed), parsed));
  });
  for (const [algorithm, value] of after) {
    const known = before.get(algorithm);
    if (known === undefined || known === value) continue;
    if (!hasDifferentIceCredentials(description, current))
      throw invalid("The remote DTLS fingerprint cannot change without an ICE restart");
    // The DTLS connection cannot be replaced, so nothing could be delivered.
    throw makeDOMException(
      "The remote DTLS identity changed. Use a new RTCPeerConnection for another peer",
      "OperationError",
    );
  }
}

// Rejects descriptions that cannot be applied before they change any state.
export function assertValidRemoteDescription(
  pc: RTCPeerConnection,
  description: SdpDescriptionLike,
) {
  const parsed = parseSdpMediaSections(description.sdp);
  const mids = parsed.mediaSections.flatMap(({ mid }) => (mid === null ? [] : [mid]));
  if (new Set(mids).size !== mids.length)
    throw invalid("Remote description uses a media section identifier twice");
  if (description.type !== "offer" && pc._pendingLocalDescription)
    assertAnswerMatchesOffer(parseSdpMediaSections(pc._pendingLocalDescription.sdp), parsed);
  const active = activeSection(parsed);
  if (!active) return;
  const section = transportSection(active, parsed);
  assertIceCredential(section.iceUfrag, "ICE user fragment", 4);
  assertIceCredential(section.icePwd, "ICE password", 22);
  assertFingerprint(section, parsed);
  if (description.type !== "offer") {
    const setup = [...section.lines, ...parsed.sessionLines].find((line) =>
      line.startsWith("a=setup:"),
    );
    if (setup === "a=setup:actpass") throw invalid("The answer has to choose a DTLS role");
  }
  assertSameDtlsIdentity(pc, description);
}
