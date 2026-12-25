// Test material only: makes a three-certificate chain in the shape of Apple's (P-384 root and
// intermediate, P-256 leaf, Apple's two marker extensions) with keys created for the test run, and
// signs JWS with it. Nothing here is trusted by the app: the server pins Apple's own root, and the
// tests pass this chain's root explicitly. No key is ever written to disk.

const encoder = new TextEncoder();

type Part = Uint8Array | number[];

function join(parts: Part[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function tlv(tag: number, ...parts: Part[]): Uint8Array {
  const body = join(parts);
  const length: number[] = [];
  if (body.length < 0x80) length.push(body.length);
  else {
    let rest = body.length;
    while (rest > 0) {
      length.unshift(rest & 0xff);
      rest >>>= 8;
    }
    length.unshift(0x80 | length.length);
  }
  return join([[tag], length, body]);
}

const sequence = (...parts: Part[]) => tlv(0x30, ...parts);

function objectId(dotted: string): Uint8Array {
  const arcs = dotted.split(".").map(Number);
  const bytes = [arcs[0] * 40 + arcs[1]];
  for (const arc of arcs.slice(2)) {
    const chunk = [arc & 0x7f];
    let rest = Math.floor(arc / 128);
    while (rest > 0) {
      chunk.unshift((rest & 0x7f) | 0x80);
      rest = Math.floor(rest / 128);
    }
    bytes.push(...chunk);
  }
  return tlv(0x06, bytes);
}

function integer(bytes: Uint8Array): Uint8Array {
  let from = 0;
  while (from < bytes.length - 1 && bytes[from] === 0) from++;
  const trimmed = bytes.subarray(from);
  return tlv(0x02, trimmed[0] & 0x80 ? join([[0], trimmed]) : trimmed);
}

function utcTime(ms: number): Uint8Array {
  const date = new Date(ms);
  const two = (value: number) => String(value).padStart(2, "0");
  return tlv(
    0x17,
    encoder.encode(
      `${two(date.getUTCFullYear() % 100)}${two(date.getUTCMonth() + 1)}${two(date.getUTCDate())}` +
        `${two(date.getUTCHours())}${two(date.getUTCMinutes())}${two(date.getUTCSeconds())}Z`,
    ),
  );
}

const name = (commonName: string) =>
  sequence(tlv(0x31, sequence(objectId("2.5.4.3"), tlv(0x0c, encoder.encode(commonName)))));

const extension = (id: string, value: Part, critical = false) =>
  sequence(objectId(id), ...(critical ? [tlv(0x01, [0xff])] : []), tlv(0x04, value));

export const APPLE_LEAF_MARKER = "1.2.840.113635.100.6.11.1";
export const APPLE_INTERMEDIATE_MARKER = "1.2.840.113635.100.6.2.1";
const authority = (isAuthority: boolean) =>
  extension("2.5.29.19", sequence(...(isAuthority ? [tlv(0x01, [0xff])] : [])), true);
const marker = (id: string) => extension(id, [0x05, 0x00]);

const ECDSA_SHA384 = sequence(objectId("1.2.840.10045.4.3.3"));
let serial = 1;

async function keyPair(namedCurve: "P-256" | "P-384"): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey({ name: "ECDSA", namedCurve }, true, ["sign", "verify"]);
}

async function issue(options: {
  subject: string;
  issuer: string;
  publicKey: CryptoKey;
  signer: CryptoKey;
  from: number;
  to: number;
  extensions: Uint8Array[];
}): Promise<Uint8Array> {
  const key = new Uint8Array(await crypto.subtle.exportKey("spki", options.publicKey));
  const tbs = sequence(
    tlv(0xa0, tlv(0x02, [2])),
    tlv(0x02, [serial++ & 0x7f]),
    ECDSA_SHA384,
    name(options.issuer),
    sequence(utcTime(options.from), utcTime(options.to)),
    name(options.subject),
    key,
    ...(options.extensions.length > 0 ? [tlv(0xa3, sequence(...options.extensions))] : []),
  );
  const plain = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-384" }, options.signer, tbs));
  const half = plain.length / 2;
  const signature = sequence(integer(plain.subarray(0, half)), integer(plain.subarray(half)));
  return sequence(tbs, ECDSA_SHA384, tlv(0x03, [0], signature));
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const base64Url = (bytes: Uint8Array) => base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export type TestChain = {
  /** leaf, intermediate, root as DER. */
  certificates: [Uint8Array, Uint8Array, Uint8Array];
  /** SHA-256 of the root, lower-case hex: what a test passes as `roots`. */
  root: string;
  leafKey: CryptoKey;
  /** The public keys, for checking the certificates with an independent X.509 reader. */
  publicKeys: { leaf: CryptoKey; intermediate: CryptoKey; root: CryptoKey };
};

export type ChainOptions = {
  /** Validity of all three certificates. */
  from?: number;
  to?: number;
  leafMarker?: boolean;
  intermediateMarker?: boolean;
  intermediateIsAuthority?: boolean;
  /** Sign the leaf with a key that is not the intermediate's. */
  leafSignedByStranger?: boolean;
  /** Name another issuer on the leaf than the intermediate's subject. */
  leafIssuerName?: string;
  leafCurve?: "P-256" | "P-384";
};

export const DAY = 86_400_000;
/** The moment every test signs at unless it says otherwise. */
export const SIGNED_AT = Math.floor(Date.now() / 1000) * 1000;

export async function makeChain(options: ChainOptions = {}): Promise<TestChain> {
  const from = options.from ?? SIGNED_AT - 30 * DAY;
  const to = options.to ?? SIGNED_AT + 365 * DAY;
  const rootKeys = await keyPair("P-384");
  const intermediateKeys = await keyPair("P-384");
  const leafKeys = await keyPair(options.leafCurve ?? "P-256");
  const stranger = await keyPair("P-384");

  const root = await issue({
    subject: "Test Root CA - G3",
    issuer: "Test Root CA - G3",
    publicKey: rootKeys.publicKey,
    signer: rootKeys.privateKey,
    from,
    to,
    extensions: [authority(true)],
  });
  const intermediate = await issue({
    subject: "Test Worldwide Developer Relations CA",
    issuer: "Test Root CA - G3",
    publicKey: intermediateKeys.publicKey,
    signer: rootKeys.privateKey,
    from,
    to,
    extensions: [
      authority(options.intermediateIsAuthority ?? true),
      ...(options.intermediateMarker === false ? [] : [marker(APPLE_INTERMEDIATE_MARKER)]),
    ],
  });
  const leaf = await issue({
    subject: "Test Receipt Signing",
    issuer: options.leafIssuerName ?? "Test Worldwide Developer Relations CA",
    publicKey: leafKeys.publicKey,
    signer: options.leafSignedByStranger ? stranger.privateKey : intermediateKeys.privateKey,
    from,
    to,
    extensions: [authority(false), ...(options.leafMarker === false ? [] : [marker(APPLE_LEAF_MARKER)])],
  });

  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", root));
  return {
    certificates: [leaf, intermediate, root],
    root: Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""),
    leafKey: leafKeys.privateKey,
    publicKeys: { leaf: leafKeys.publicKey, intermediate: intermediateKeys.publicKey, root: rootKeys.publicKey },
  };
}

export type SignOptions = {
  algorithm?: string;
  /** Replace the certificate list of the header. */
  certificates?: Uint8Array[];
};

/** A compact JWS over `payload`, signed with the chain's leaf key the way Apple signs (ES256, x5c). */
export async function signJws(chain: TestChain, payload: unknown, options: SignOptions = {}): Promise<string> {
  const header = {
    alg: options.algorithm ?? "ES256",
    x5c: (options.certificates ?? chain.certificates).map(base64),
  };
  const signedText = `${base64Url(encoder.encode(JSON.stringify(header)))}.${base64Url(encoder.encode(JSON.stringify(payload)))}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, chain.leafKey, encoder.encode(signedText)),
  );
  return `${signedText}.${base64Url(signature)}`;
}

/** A signed transaction payload as Apple sends it, for one subscription period. */
export function transaction(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    transactionId: "2000000000000002",
    originalTransactionId: "2000000000000001",
    webOrderLineItemId: "2000000000000003",
    bundleId: "com.restpilotai.app",
    productId: "restpilot_monthly",
    subscriptionGroupIdentifier: "21000001",
    purchaseDate: SIGNED_AT - 1000,
    originalPurchaseDate: SIGNED_AT - 1000,
    expiresDate: SIGNED_AT + 30 * DAY,
    quantity: 1,
    type: "Auto-Renewable Subscription",
    inAppOwnershipType: "PURCHASED",
    signedDate: SIGNED_AT,
    environment: "Production",
    transactionReason: "PURCHASE",
    storefront: "USA",
    storefrontId: "143441",
    appTransactionId: "704000000000000001",
    ...overrides,
  };
}
