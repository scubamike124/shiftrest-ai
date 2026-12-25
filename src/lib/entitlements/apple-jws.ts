// Checks that a JWS really was signed by Apple's App Store: a signed transaction, signed renewal
// information, or a version 2 server notification. Taken over from the owner's Dayli app; only what
// the payloads are read for differs (the end of this file).
//
// The steps are the offline ones of Apple's own library (@apple/app-store-server-library,
// SignedDataVerifier with online checks off). That library needs Node's X509Certificate, jsonwebtoken
// and jsrsasign; this module needs only Web Crypto, so it runs on Cloudflare Workers, in Node and in
// the unit tests, and adds no dependency.
//
//   1. The header names ES256 and carries exactly three certificates (x5c): leaf, intermediate, root.
//   2. The root is Apple Root CA - G3, recognised by its SHA-256 fingerprint.
//   3. The intermediate is signed by the root, issued by it, is a certificate authority and carries
//      Apple's marker 1.2.840.113635.100.6.2.1. The leaf is signed by the intermediate, issued by it
//      and carries Apple's marker 1.2.840.113635.100.6.11.1.
//   4. All three certificates were valid at the moment Apple signed the data.
//   5. The JWS signature is valid for the leaf's key.
//
// Nothing here decides what a payload is worth: see apple-store.server.ts for those rules.

/**
 * SHA-256 of Apple Root CA - G3 (the DER file AppleRootCA-G3.cer), lower-case hex.
 * Published at https://www.apple.com/certificateauthority/ ("Apple Root CA - G3 Root").
 * With an empty or malformed value every JWS is refused.
 */
export const APPLE_ROOT_CA_G3_SHA256 =
  "63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179";

const OID_APPLE_LEAF = "1.2.840.113635.100.6.11.1";
const OID_APPLE_INTERMEDIATE = "1.2.840.113635.100.6.2.1";
const OID_BASIC_CONSTRAINTS = "2.5.29.19";
const OID_EC_PUBLIC_KEY = "1.2.840.10045.2.1";
const HASH_BY_SIGNATURE: Record<string, "SHA-256" | "SHA-384"> = {
  "1.2.840.10045.4.3.2": "SHA-256",
  "1.2.840.10045.4.3.3": "SHA-384",
};
const CURVE_BY_OID: Record<string, { name: "P-256" | "P-384"; size: number }> = {
  "1.2.840.10045.3.1.7": { name: "P-256", size: 32 },
  "1.3.132.0.34": { name: "P-384", size: 48 },
};
/** A notification carries two more signed objects inside it; nothing Apple sends is near this size. */
const MAX_JWS_LENGTH = 100_000;

/** Why a JWS was refused. The message is a short code, safe to log; it never contains the data. */
export class AppleSignatureError extends Error {
  constructor(code: string) {
    super(code);
    this.name = "AppleSignatureError";
  }
}

function refuse(code: string): never {
  throw new AppleSignatureError(code);
}

// ───────────── Bytes ─────────────

/** A copy in a buffer of its own, which is what Web Crypto's types ask for. */
function owned(view: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(new ArrayBuffer(view.length));
  copy.set(view);
  return copy.buffer;
}

function fromBase64(text: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) refuse("encoding");
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    return refuse("encoding");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function fromBase64Url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) refuse("encoding");
  const padded =
    text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  return fromBase64(padded);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

function readJson(bytes: Uint8Array): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return refuse("json");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return refuse("json");
  return value as Record<string, unknown>;
}

// ───────────── DER (only what an X.509 certificate needs) ─────────────

type Node = { tag: number; start: number; body: number; end: number };

function node(der: Uint8Array, at: number, limit: number): Node {
  if (at + 2 > limit) refuse("der");
  const tag = der[at];
  if ((tag & 0x1f) === 0x1f) refuse("der");
  let length = der[at + 1];
  let body = at + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count < 1 || count > 3 || body + count > limit) refuse("der");
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + der[body + i];
    body += count;
  }
  const end = body + length;
  if (end > limit) refuse("der");
  return { tag, start: at, body, end };
}

function children(der: Uint8Array, parent: Node): Node[] {
  const list: Node[] = [];
  let at = parent.body;
  while (at < parent.end) {
    const child = node(der, at, parent.end);
    list.push(child);
    at = child.end;
  }
  return list;
}

function expect(item: Node | undefined, tag: number): Node {
  if (!item || item.tag !== tag) return refuse("der");
  return item;
}

function objectId(der: Uint8Array, item: Node | undefined): string {
  const id = expect(item, 0x06);
  const values: number[] = [];
  let value = 0;
  for (let i = id.body; i < id.end; i++) {
    value = value * 128 + (der[i] & 0x7f);
    if (!(der[i] & 0x80)) {
      values.push(value);
      value = 0;
    }
  }
  if (values.length === 0) refuse("der");
  const first = Math.min(2, Math.floor(values[0] / 40));
  return [first, values[0] - first * 40, ...values.slice(1)].join(".");
}

function time(der: Uint8Array, item: Node | undefined): number {
  if (!item) return refuse("der");
  let text = "";
  for (let i = item.body; i < item.end; i++) text += String.fromCharCode(der[i]);
  const match =
    item.tag === 0x17
      ? /^(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(text)
      : item.tag === 0x18
        ? /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(text)
        : null;
  if (!match) return refuse("der");
  const parts = match.slice(1).map(Number);
  // UTCTime has two-digit years: 50 to 99 are 1950 to 1999 (RFC 5280).
  const year = item.tag === 0x17 ? parts[0] + (parts[0] < 50 ? 2000 : 1900) : parts[0];
  return Date.UTC(year, parts[1] - 1, parts[2], parts[3], parts[4], parts[5]);
}

type Certificate = {
  /** The bytes the issuer signed. */
  signed: Uint8Array;
  signatureAlgorithm: string;
  /** ECDSA signature as DER: SEQUENCE { r, s }. */
  signature: Uint8Array;
  issuer: Uint8Array;
  subject: Uint8Array;
  notBefore: number;
  notAfter: number;
  publicKey: Uint8Array;
  curve: string;
  /** Extension id → the bytes inside its OCTET STRING. */
  extensions: Map<string, Uint8Array>;
};

function certificate(der: Uint8Array): Certificate {
  const outer = expect(node(der, 0, der.length), 0x30);
  if (outer.end !== der.length) refuse("der");
  const parts = children(der, outer);
  if (parts.length !== 3) refuse("der");
  const tbs = expect(parts[0], 0x30);
  const algorithm = expect(parts[1], 0x30);
  const signatureBits = expect(parts[2], 0x03);
  // A BIT STRING starts with the count of unused bits, which is zero for a signature.
  if (signatureBits.end - signatureBits.body < 2 || der[signatureBits.body] !== 0) refuse("der");

  const fields = children(der, tbs);
  // [0] version is present in every version 3 certificate; then serial, algorithm, issuer, validity, subject, key.
  const base = fields[0]?.tag === 0xa0 ? 1 : 0;
  const issuer = expect(fields[base + 2], 0x30);
  const validity = children(der, expect(fields[base + 3], 0x30));
  const subject = expect(fields[base + 4], 0x30);
  const key = expect(fields[base + 5], 0x30);
  const keyAlgorithm = children(der, expect(children(der, key)[0], 0x30));
  if (objectId(der, keyAlgorithm[0]) !== OID_EC_PUBLIC_KEY) refuse("key");

  const extensions = new Map<string, Uint8Array>();
  const wrapper = fields.slice(base + 6).find((field) => field.tag === 0xa3);
  if (wrapper) {
    for (const extension of children(der, expect(children(der, wrapper)[0], 0x30))) {
      const inside = children(der, expect(extension, 0x30));
      const value = expect(inside[inside.length - 1], 0x04);
      extensions.set(objectId(der, inside[0]), der.subarray(value.body, value.end));
    }
  }

  return {
    signed: der.subarray(tbs.start, tbs.end),
    signatureAlgorithm: objectId(der, children(der, algorithm)[0]),
    signature: der.subarray(signatureBits.body + 1, signatureBits.end),
    issuer: der.subarray(issuer.start, issuer.end),
    subject: der.subarray(subject.start, subject.end),
    notBefore: time(der, validity[0]),
    notAfter: time(der, validity[1]),
    publicKey: der.subarray(key.start, key.end),
    curve: objectId(der, keyAlgorithm[1]),
    extensions,
  };
}

/** basicConstraints: SEQUENCE { cA BOOLEAN DEFAULT FALSE, ... }. */
function isAuthority(cert: Certificate): boolean {
  const value = cert.extensions.get(OID_BASIC_CONSTRAINTS);
  if (!value) return false;
  const sequence = expect(node(value, 0, value.length), 0x30);
  const flag = children(value, sequence)[0];
  return Boolean(flag && flag.tag === 0x01 && flag.end - flag.body === 1 && value[flag.body] !== 0);
}

/** DER SEQUENCE { r, s } → r and s side by side, each `size` bytes, as Web Crypto wants them. */
function plainSignature(der: Uint8Array, size: number): Uint8Array {
  const sequence = expect(node(der, 0, der.length), 0x30);
  const numbers = children(der, sequence);
  if (numbers.length !== 2 || sequence.end !== der.length) refuse("signature");
  const plain = new Uint8Array(size * 2);
  numbers.forEach((item, index) => {
    const number = expect(item, 0x02);
    let from = number.body;
    while (from < number.end - 1 && der[from] === 0) from++;
    const length = number.end - from;
    if (length > size) refuse("signature");
    plain.set(der.subarray(from, number.end), size * (index + 1) - length);
  });
  return plain;
}

async function importKey(cert: Certificate): Promise<{ key: CryptoKey; size: number }> {
  const curve = CURVE_BY_OID[cert.curve];
  if (!curve) return refuse("key");
  try {
    const key = await crypto.subtle.importKey(
      "spki",
      owned(cert.publicKey),
      { name: "ECDSA", namedCurve: curve.name },
      false,
      ["verify"],
    );
    return { key, size: curve.size };
  } catch {
    return refuse("key");
  }
}

async function signedBy(cert: Certificate, issuer: Certificate): Promise<boolean> {
  const hash = HASH_BY_SIGNATURE[cert.signatureAlgorithm];
  if (!hash) return false;
  const { key, size } = await importKey(issuer);
  return crypto.subtle.verify(
    { name: "ECDSA", hash },
    key,
    owned(plainSignature(cert.signature, size)),
    owned(cert.signed),
  );
}

async function fingerprint(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", owned(bytes)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const validAt = (cert: Certificate, moment: number) =>
  cert.notBefore <= moment && moment <= cert.notAfter;

// ───────────── The check ─────────────

export type AppleJwsOptions = {
  /** SHA-256 fingerprints (lower-case hex) of the accepted roots. Only the tests pass anything else than Apple's. */
  roots?: readonly string[];
};

/**
 * Returns the payload of a JWS that Apple's App Store signed, or throws AppleSignatureError.
 * The payload's own fields (bundle, product, dates) are NOT judged here.
 */
export async function verifyAppleJws(
  jws: unknown,
  options: AppleJwsOptions = {},
): Promise<Record<string, unknown>> {
  // No usable trust anchor: refuse everything rather than trust anything.
  const roots = (options.roots ?? [APPLE_ROOT_CA_G3_SHA256]).filter((root) =>
    /^[0-9a-f]{64}$/.test(root),
  );
  if (roots.length === 0) refuse("no-root");

  if (typeof jws !== "string" || jws.length === 0 || jws.length > MAX_JWS_LENGTH)
    return refuse("format");
  const parts = jws.split(".");
  if (parts.length !== 3) refuse("format");
  const [headerPart, payloadPart, signaturePart] = parts;

  const header = readJson(fromBase64Url(headerPart));
  if (header.alg !== "ES256") refuse("algorithm");
  const chain = header.x5c;
  if (
    !Array.isArray(chain) ||
    chain.length !== 3 ||
    chain.some((entry) => typeof entry !== "string")
  ) {
    return refuse("chain-length");
  }
  const encoded = (chain as string[]).map(fromBase64);
  if (!roots.includes(await fingerprint(encoded[2]))) refuse("root");

  const [leaf, intermediate, root] = encoded.map(certificate);
  const chained =
    sameBytes(intermediate.issuer, root.subject) &&
    sameBytes(leaf.issuer, intermediate.subject) &&
    isAuthority(intermediate) &&
    intermediate.extensions.has(OID_APPLE_INTERMEDIATE) &&
    leaf.extensions.has(OID_APPLE_LEAF) &&
    (await signedBy(intermediate, root)) &&
    (await signedBy(leaf, intermediate));
  if (!chained) refuse("chain");

  const payload = readJson(fromBase64Url(payloadPart));
  // The certificates must have been valid when Apple signed (Apple's offline rule).
  const signedAt = payload.signedDate;
  if (typeof signedAt !== "number" || !Number.isFinite(signedAt)) return refuse("signed-date");
  if (![leaf, intermediate, root].every((cert) => validAt(cert, signedAt))) refuse("validity");

  if (CURVE_BY_OID[leaf.curve]?.name !== "P-256") refuse("key");
  const signature = fromBase64Url(signaturePart);
  if (signature.length !== 64) refuse("signature");
  const { key } = await importKey(leaf);
  const genuine = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    owned(signature),
    owned(new TextEncoder().encode(`${headerPart}.${payloadPart}`)),
  );
  if (!genuine) refuse("signature");
  return payload;
}

// ───────────── What the payloads say (shape only) ─────────────

export type AppleEnvironment = "Production" | "Sandbox";

const text = (value: unknown, max = 200): string | null =>
  typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
const moment = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
const environment = (value: unknown): AppleEnvironment | null =>
  value === "Production" || value === "Sandbox" ? value : null;
/** Apple's transaction ids are decimal numbers. */
const id = (value: unknown): string | null =>
  typeof value === "string" && /^[0-9]{1,32}$/.test(value) ? value : null;

/** The facts of a signed transaction (JWSTransactionDecodedPayload) that the access rules use. */
export type StoreTransaction = {
  originalTransactionId: string;
  transactionId: string;
  bundleId: string;
  productId: string;
  type: string;
  environment: AppleEnvironment;
  expiresAt: number | null;
  revokedAt: number | null;
  signedAt: number;
  /** When Apple says this billing period was bought: it orders the periods of one subscription. */
  purchasedAt: number;
  /** The account id the app gave Apple with the purchase. */
  appAccountToken: string | null;
  /** Shared through Apple's Family Sharing instead of bought. */
  familyShared: boolean;
  /** Replaced by a higher plan. */
  upgraded: boolean;
};

/** Null when a required field is missing or the environment is not Apple's Production or Sandbox. */
export function readTransaction(payload: Record<string, unknown>): StoreTransaction | null {
  const originalTransactionId = id(payload.originalTransactionId);
  const transactionId = id(payload.transactionId);
  const bundleId = text(payload.bundleId);
  const productId = text(payload.productId);
  const type = text(payload.type);
  const env = environment(payload.environment);
  const signedAt = moment(payload.signedDate);
  const purchasedAt = moment(payload.purchaseDate);
  if (
    !originalTransactionId ||
    !transactionId ||
    !bundleId ||
    !productId ||
    !type ||
    !env ||
    !signedAt ||
    !purchasedAt
  ) {
    return null;
  }
  return {
    originalTransactionId,
    transactionId,
    bundleId,
    productId,
    type,
    environment: env,
    expiresAt: moment(payload.expiresDate),
    revokedAt: moment(payload.revocationDate),
    signedAt,
    purchasedAt,
    appAccountToken: text(payload.appAccountToken)?.toLowerCase() ?? null,
    familyShared: payload.inAppOwnershipType === "FAMILY_SHARED",
    upgraded: payload.isUpgraded === true,
  };
}

/** The facts of signed renewal information (JWSRenewalInfoDecodedPayload) that the access rules use. */
export type StoreRenewal = {
  originalTransactionId: string;
  environment: AppleEnvironment;
  autoRenew: boolean;
  graceUntil: number | null;
  /** Apple could not take the payment and is trying again. */
  billingRetry: boolean;
  signedAt: number;
};

export function readRenewal(payload: Record<string, unknown>): StoreRenewal | null {
  const originalTransactionId = id(payload.originalTransactionId);
  const env = environment(payload.environment);
  const signedAt = moment(payload.signedDate);
  if (!originalTransactionId || !env || !signedAt) return null;
  return {
    originalTransactionId,
    environment: env,
    autoRenew: payload.autoRenewStatus === 1,
    graceUntil: moment(payload.gracePeriodExpiresDate),
    billingRetry: payload.isInBillingRetryPeriod === true,
    signedAt,
  };
}
