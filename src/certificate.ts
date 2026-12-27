import type * as Crypto from "node:crypto";

import { defineReadonly, kInternalConstruct, makeDOMException } from "./errors";
import type { NativeCertificateMaterial } from "./native/binding";
import { native } from "./native/binding";
import { typedArrayByteLength } from "./webidl";

export interface CertificateFingerprint {
  algorithm: string;
  value: string;
}

export interface CertificateMaterial {
  certificatePem: string;
  keyPem: string;
  // Applications can delete the public property.
  expires: number;
}

export interface NormalizedCertificateAlgorithm {
  name: string;
  modulusLength?: number;
}

export const certificateMaterial = new WeakMap<RTCCertificate, CertificateMaterial>();

export interface RTCCertificateInit extends CertificateMaterial {
  algorithm: string;
  fingerprints: readonly CertificateFingerprint[];
}

export class RTCCertificate {
  // A timestamp in milliseconds, set as a read-only own property.
  declare readonly expires: number;
  _algorithm: string;
  _fingerprints: CertificateFingerprint[];

  // Certificates come from generateCertificate() and importCertificate().
  constructor(token: typeof kInternalConstruct, init: RTCCertificateInit) {
    if (token !== kInternalConstruct) throw new TypeError("Illegal constructor");
    defineReadonly(this, "expires", init.expires);
    this._algorithm = init.algorithm;
    this._fingerprints = init.fingerprints.map(({ algorithm, value }) => ({
      algorithm,
      value: value.toLowerCase(),
    }));
    certificateMaterial.set(this, {
      certificatePem: init.certificatePem,
      keyPem: init.keyPem,
      expires: init.expires,
    });
  }

  getFingerprints(): CertificateFingerprint[] {
    return this._fingerprints.map((fingerprint) => ({ ...fingerprint }));
  }
}

export function getCertificateMaterial(certificate: unknown): CertificateMaterial | undefined {
  return certificate instanceof RTCCertificate ? certificateMaterial.get(certificate) : undefined;
}

export function sameCertificateSet(
  left: readonly RTCCertificate[],
  right: readonly RTCCertificate[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((certificate, index) => certificate === right[index]);
}

const DEFAULT_CERTIFICATE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
// About 68 years, which fits every platform's certificate dates.
const MAX_CERTIFICATE_LIFETIME_MS = 0x7fffffff * 1000;

function normalizeCertificateLifetime(value: unknown): number {
  if (value === undefined) return DEFAULT_CERTIFICATE_LIFETIME_MS;
  const number = Number(value);
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < 0) {
    throw new TypeError("expires must be a non-negative integer");
  }
  return Math.min(number, MAX_CERTIFICATE_LIFETIME_MS);
}

// Generated keys always use 65537, the only exponent that WebRTC requires.
function isSupportedPublicExponent(value: unknown): boolean {
  if (value === undefined) return true;
  if (Object.prototype.toString.call(value) !== "[object Uint8Array]") return false;
  const bytes = value as Uint8Array;
  let exponent = 0;
  for (let i = 0; i < typedArrayByteLength.call(bytes); i++) {
    exponent = exponent * 256 + bytes[i];
    if (exponent > 65537) return false;
  }
  return exponent === 65537;
}

export function normalizeCertificateAlgorithm(algorithm: unknown): NormalizedCertificateAlgorithm {
  if (typeof algorithm === "string") {
    throw makeDOMException("Unsupported certificate algorithm", "NotSupportedError");
  }
  if (algorithm === null || typeof algorithm !== "object") {
    throw makeDOMException("Unsupported certificate algorithm", "NotSupportedError");
  }
  const input = algorithm as Record<string, unknown>;
  const name = String(input.name || "").toUpperCase();
  if (name === "ECDSA") {
    if (String(input.namedCurve || "").toUpperCase() !== "P-256") {
      throw makeDOMException("Unsupported ECDSA curve", "NotSupportedError");
    }
    return { name: "ECDSA" };
  }
  if (name === "RSASSA-PKCS1-V1_5") {
    const hash =
      typeof input.hash === "object" && input.hash !== null
        ? String((input.hash as { name?: unknown }).name || "")
        : String(input.hash || "");
    if (hash.toUpperCase() !== "SHA-256") {
      throw makeDOMException("Unsupported RSA hash", "NotSupportedError");
    }
    const modulusLength = Number(input.modulusLength);
    if (!Number.isInteger(modulusLength) || modulusLength < 1024) {
      throw makeDOMException("Unsupported RSA modulus length", "NotSupportedError");
    }
    if (!isSupportedPublicExponent(input.publicExponent)) {
      throw makeDOMException("Unsupported RSA public exponent", "NotSupportedError");
    }
    return { name: "RSASSA-PKCS1-v1_5", modulusLength };
  }
  throw makeDOMException("Unsupported certificate algorithm", "NotSupportedError");
}

export function importCertificate({
  certificatePem,
  privateKeyPem,
  expires,
}: {
  certificatePem?: unknown;
  privateKeyPem?: unknown;
  expires?: unknown;
} = {}): RTCCertificate {
  if (typeof certificatePem !== "string" || certificatePem.length === 0) {
    throw new TypeError("certificatePem must be a non-empty string");
  }
  if (typeof privateKeyPem !== "string" || privateKeyPem.length === 0) {
    throw new TypeError("privateKeyPem must be a non-empty string");
  }
  if (
    expires !== undefined &&
    (!Number.isFinite(Number(expires)) || !Number.isInteger(Number(expires)) || Number(expires) < 0)
  ) {
    throw new TypeError("expires must be a non-negative integer timestamp");
  }

  let material: NativeCertificateMaterial;
  try {
    material = native.importCertificate({ certificatePem, keyPem: privateKeyPem });
  } catch (error) {
    throw new TypeError(
      `Invalid certificate material: ${(error as Error | undefined)?.message || String(error)}`,
    );
  }
  const effectiveExpires =
    expires === undefined ? material.expires : Math.min(Number(expires), material.expires);
  return new RTCCertificate(kInternalConstruct, {
    expires: effectiveExpires,
    algorithm: "imported",
    fingerprints: material.fingerprints,
    certificatePem: material.certificatePem,
    keyPem: material.keyPem,
  });
}

// Native code pre-generates these off the JavaScript thread; each is used once.
export function createDefaultNativeCertificate(): RTCCertificate {
  const material = native.takeDefaultCertificate();
  return new RTCCertificate(kInternalConstruct, {
    expires: material.expires,
    algorithm: "ECDSA",
    fingerprints: material.fingerprints,
    certificatePem: material.certificatePem,
    keyPem: material.keyPem,
  });
}

export function certificatePemToArrayBuffer(pem: string): ArrayBuffer {
  // Loading node:crypto is slow, and most connections never need it.
  const crypto = require("node:crypto") as typeof Crypto;
  const raw = new crypto.X509Certificate(pem).raw;
  return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
}

// A worker thread that is terminated waits for every key that was handed to the libuv
// thread pool, so only a few are. This also leaves threads for files and DNS.
const MAX_RUNNING_GENERATIONS = 2;
let runningGenerations = 0;
const waitingGenerations: (() => void)[] = [];

async function generateMaterial(
  options: Parameters<typeof native.generateCertificate>[0],
): Promise<NativeCertificateMaterial> {
  if (runningGenerations < MAX_RUNNING_GENERATIONS) runningGenerations += 1;
  else await new Promise<void>((resolve) => waitingGenerations.push(resolve));
  try {
    return await native.generateCertificate(options);
  } finally {
    // The next one takes over the place of this one.
    const next = waitingGenerations.shift();
    if (next) next();
    else runningGenerations -= 1;
  }
}

export async function generateCertificate(input: unknown): Promise<RTCCertificate> {
  const { name, modulusLength } = normalizeCertificateAlgorithm(input);
  const expiresMs = normalizeCertificateLifetime((input as { expires?: unknown }).expires);
  const material = await generateMaterial({ algorithm: name, modulusLength, expiresMs });
  return new RTCCertificate(kInternalConstruct, {
    expires: material.expires,
    algorithm: name,
    fingerprints: material.fingerprints,
    certificatePem: material.certificatePem,
    keyPem: material.keyPem,
  });
}
