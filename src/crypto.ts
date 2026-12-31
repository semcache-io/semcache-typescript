export const PAYLOAD_FORMAT_VERSION = 1;
/** Compatibility alias for `PAYLOAD_FORMAT_VERSION`. */
export const ENVELOPE_VERSION = PAYLOAD_FORMAT_VERSION;
export const KEY_ID_LEN = 8;
export const SALT_LEN = 32;
export const NONCE_LEN = 12;
export const DIGEST_LEN = 32;
export const TAG_LEN = 16;
export const HEADER_LEN = 1 + KEY_ID_LEN + SALT_LEN + NONCE_LEN + DIGEST_LEN; // 85
export const MIN_PAYLOAD_LEN = HEADER_LEN + TAG_LEN; // 101
/** Compatibility alias for `MIN_PAYLOAD_LEN`. */
export const MIN_ENVELOPE_LEN = MIN_PAYLOAD_LEN;

const KEY_LEN = 32;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const KID_PREFIX = encoder.encode("semcache.kid.v1\0");
const ANSWER_KEY_INFO = encoder.encode("semcache.answer.v1");
const DIGEST_KEY_INFO = encoder.encode("semcache.digest.v1");
const BUNDLE_VERSION_PREFIX = encoder.encode("semcache.bundle_version.v1\0");
const BUNDLE_MANIFEST_VERSION_PREFIX = encoder.encode("semcache.bundle_manifest_version.v1\0");

/** Context bound as authenticated associated data for client-side AES-256-GCM encryption. */
export interface AnswerBinding {
  cacheId: string;
  bundleId: string;
  bundleVersion: string;
  question: string;
}

/** Compatibility alias for `AnswerBinding`. */
export type EnvelopeBinding = AnswerBinding;

function asBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function decodeBase64(b64: string): Uint8Array {
  const clean = b64.trim();
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function parseUuidBytes(raw: string): Uint8Array {
  const hex = raw.trim().replaceAll("-", "").toLowerCase();
  if (hex.length !== 32 || !/^[0-9a-f]{32}$/.test(hex)) {
    throw new Error(`invalid UUID '${raw}'`);
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function concatBytes(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0;
  for (const p of parts) {
    total += p.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function lp32(value: string): Uint8Array {
  const bytes = encoder.encode(value);
  const header = new Uint8Array(4);
  new DataView(header.buffer).setUint32(0, bytes.byteLength, false);
  return concatBytes([header, bytes]);
}

function u64be(n: number): Uint8Array {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, BigInt(n), false);
  return buf;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function coerceKey(raw: Uint8Array | string): Uint8Array {
  const bytes = typeof raw === "string" ? decodeBase64(raw) : new Uint8Array(raw);
  if (bytes.byteLength !== KEY_LEN) {
    throw new Error(`encryption key must be exactly ${KEY_LEN} bytes (got ${bytes.byteLength})`);
  }
  return bytes;
}

export async function deriveKeyId(keyBytes: Uint8Array): Promise<Uint8Array> {
  const input = concatBytes([KID_PREFIX, keyBytes]);
  const digest = new Uint8Array(
    await globalThis.crypto.subtle.digest("SHA-256", asBufferSource(input)),
  );
  return digest.subarray(0, KEY_ID_LEN);
}

/**
 * Customer keyring holding one active AES-256 key (`current`) and optional rotated `previous` keys.
 * Uses standard WebCrypto so it works identically in Node.js (>= 22) and modern browsers.
 */
export class Keyring {
  readonly current: Uint8Array;
  readonly previous: ReadonlyArray<Uint8Array>;
  private resolvedPromise?: Promise<{
    currentId: Uint8Array;
    byHexId: Map<string, Uint8Array>;
  }>;

  constructor(current: Uint8Array | string, previous: ReadonlyArray<Uint8Array | string> = []) {
    this.current = coerceKey(current);
    this.previous = previous.map(coerceKey);
  }

  /** Generates a cryptographically random 32-byte AES-256 key. */
  static generateKey(): Uint8Array {
    return globalThis.crypto.getRandomValues(new Uint8Array(KEY_LEN));
  }

  /** Generates a cryptographically random 32-byte AES-256 key encoded as Base64. */
  static generateKeyBase64(): string {
    return encodeBase64(Keyring.generateKey());
  }

  private async resolve(): Promise<{
    currentId: Uint8Array;
    byHexId: Map<string, Uint8Array>;
  }> {
    if (!this.resolvedPromise) {
      this.resolvedPromise = (async () => {
        const currentId = await deriveKeyId(this.current);
        const byHexId = new Map<string, Uint8Array>();
        byHexId.set(bytesToHex(currentId), this.current);
        for (const prev of this.previous) {
          const pid = await deriveKeyId(prev);
          const hex = bytesToHex(pid);
          if (!byHexId.has(hex)) {
            byHexId.set(hex, prev);
          }
        }
        return { currentId, byHexId };
      })();
    }
    return this.resolvedPromise;
  }

  async currentKeyId(): Promise<Uint8Array> {
    const { currentId } = await this.resolve();
    return new Uint8Array(currentId);
  }

  async find(keyId: Uint8Array): Promise<Uint8Array | undefined> {
    const { byHexId } = await this.resolve();
    return byHexId.get(bytesToHex(keyId));
  }
}

async function hkdf32(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array): Promise<Uint8Array> {
  const subtle = globalThis.crypto.subtle;
  const baseKey = await subtle.importKey("raw", asBufferSource(ikm), "HKDF", false, ["deriveBits"]);
  const bits = await subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: asBufferSource(salt),
      info: asBufferSource(info),
    },
    baseKey,
    256,
  );
  return new Uint8Array(bits);
}

async function computeDigest(
  keyBytes: Uint8Array,
  cacheUuidBytes: Uint8Array,
  plaintextBytes: Uint8Array,
): Promise<Uint8Array> {
  const subtle = globalThis.crypto.subtle;
  const digestKeyBytes = await hkdf32(keyBytes, cacheUuidBytes, DIGEST_KEY_INFO);
  const hmacKey = await subtle.importKey(
    "raw",
    asBufferSource(digestKeyBytes),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await subtle.sign("HMAC", hmacKey, asBufferSource(plaintextBytes));
  return new Uint8Array(sig);
}

function buildAad(
  version: number,
  keyId: Uint8Array,
  cacheUuidBytes: Uint8Array,
  binding: AnswerBinding,
  digest: Uint8Array,
): Uint8Array {
  return concatBytes([
    new Uint8Array([version]),
    keyId,
    cacheUuidBytes,
    lp32(binding.bundleId),
    lp32(binding.bundleVersion),
    lp32(binding.question),
    digest,
  ]);
}

/**
 * Encrypts a plaintext answer into a self-describing client-side AES-256-GCM payload bound to
 * `(cacheId, bundleId, bundleVersion, question)`.
 */
export async function encryptAnswer(
  keyring: Keyring,
  binding: AnswerBinding,
  plaintext: string,
  deterministic?: { salt?: Uint8Array; nonce?: Uint8Array },
): Promise<Uint8Array> {
  if (typeof plaintext !== "string") {
    throw new TypeError("plaintext answer must be a string");
  }
  const subtle = globalThis.crypto.subtle;
  const cacheUuidBytes = parseUuidBytes(binding.cacheId);
  const salt =
    deterministic?.salt ?? globalThis.crypto.getRandomValues(new Uint8Array(SALT_LEN));
  const nonce =
    deterministic?.nonce ?? globalThis.crypto.getRandomValues(new Uint8Array(NONCE_LEN));
  if (salt.byteLength !== SALT_LEN) throw new Error(`salt must be ${SALT_LEN} bytes`);
  if (nonce.byteLength !== NONCE_LEN) throw new Error(`nonce must be ${NONCE_LEN} bytes`);

  const keyBytes = keyring.current;
  const keyId = await keyring.currentKeyId();
  const plaintextBytes = encoder.encode(plaintext);

  const encKeyBytes = await hkdf32(keyBytes, salt, ANSWER_KEY_INFO);
  const digest = await computeDigest(keyBytes, cacheUuidBytes, plaintextBytes);
  const aad = buildAad(PAYLOAD_FORMAT_VERSION, keyId, cacheUuidBytes, binding, digest);

  const aesKey = await subtle.importKey("raw", asBufferSource(encKeyBytes), "AES-GCM", false, [
    "encrypt",
  ]);
  const ciphertext = new Uint8Array(
    await subtle.encrypt(
      {
        name: "AES-GCM",
        iv: asBufferSource(nonce),
        additionalData: asBufferSource(aad),
        tagLength: 128,
      },
      aesKey,
      asBufferSource(plaintextBytes),
    ),
  );

  return concatBytes([
    new Uint8Array([PAYLOAD_FORMAT_VERSION]),
    keyId,
    salt,
    nonce,
    digest,
    ciphertext,
  ]);
}

/**
 * Decrypts and verifies a client-side AES-256-GCM encrypted answer payload using `keyring`
 * and its authenticated context `binding`.
 */
export async function decryptAnswer(
  keyring: Keyring,
  binding: AnswerBinding,
  payload: Uint8Array,
): Promise<string> {
  if (payload.byteLength < MIN_PAYLOAD_LEN) {
    throw new Error(`encrypted payload too short (${payload.byteLength} bytes)`);
  }
  const version = payload[0]!;
  if (version !== PAYLOAD_FORMAT_VERSION) {
    throw new Error(`unsupported encrypted payload version ${version}`);
  }

  const keyId = payload.subarray(1, 1 + KEY_ID_LEN);
  const saltStart = 1 + KEY_ID_LEN;
  const nonceStart = saltStart + SALT_LEN;
  const digestStart = nonceStart + NONCE_LEN;
  const ctStart = digestStart + DIGEST_LEN;

  const salt = payload.subarray(saltStart, nonceStart);
  const nonce = payload.subarray(nonceStart, digestStart);
  const digest = payload.subarray(digestStart, ctStart);
  const ciphertext = payload.subarray(ctStart);

  const keyBytes = await keyring.find(keyId);
  if (!keyBytes) {
    throw new Error(`unknown encryption key_id ${bytesToHex(keyId)}`);
  }

  const cacheUuidBytes = parseUuidBytes(binding.cacheId);
  const encKeyBytes = await hkdf32(keyBytes, salt, ANSWER_KEY_INFO);
  const aad = buildAad(version, keyId, cacheUuidBytes, binding, digest);

  const subtle = globalThis.crypto.subtle;
  const aesKey = await subtle.importKey("raw", asBufferSource(encKeyBytes), "AES-GCM", false, [
    "decrypt",
  ]);
  const plaintextBytes = new Uint8Array(
    await subtle.decrypt(
      {
        name: "AES-GCM",
        iv: asBufferSource(nonce),
        additionalData: asBufferSource(aad),
        tagLength: 128,
      },
      aesKey,
      asBufferSource(ciphertext),
    ),
  );

  const expectedDigest = await computeDigest(keyBytes, cacheUuidBytes, plaintextBytes);
  if (!constantTimeEqual(expectedDigest, digest)) {
    throw new Error("encrypted payload answer digest mismatch");
  }

  return decoder.decode(plaintextBytes);
}

/** Compatibility alias for `encryptAnswer`. */
export const encryptEnvelope = encryptAnswer;

/** Compatibility alias for `decryptAnswer`. */
export const decryptEnvelope = decryptAnswer;

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.byteLength, b.byteLength);
  for (let i = 0; i < len; i++) {
    const diff = a[i]! - b[i]!;
    if (diff !== 0) return diff;
  }
  return a.byteLength - b.byteLength;
}

/**
 * Computes a deterministic, order-independent fingerprint (`sha256:<64-hex>`) across a set of
 * `(name, content)` document parts, identical across Semcache SDKs.
 */
export async function bundleVersion(
  parts: ReadonlyArray<readonly [string, Uint8Array | string]>,
): Promise<string> {
  const normalized = parts.map(([name, content]) => ({
    name: encoder.encode(name),
    content: typeof content === "string" ? encoder.encode(content) : content,
  }));
  normalized.sort(
    (a, b) => compareBytes(a.name, b.name) || compareBytes(a.content, b.content),
  );

  const chunks: Uint8Array[] = [BUNDLE_VERSION_PREFIX];
  for (const item of normalized) {
    chunks.push(
      u64be(item.name.byteLength),
      item.name,
      u64be(item.content.byteLength),
      item.content,
    );
  }
  const combined = concatBytes(chunks);
  const digest = new Uint8Array(
    await globalThis.crypto.subtle.digest("SHA-256", asBufferSource(combined)),
  );
  return `sha256:${bytesToHex(digest)}`;
}

function trimAsciiWhitespace(value: string): string {
  // Trim strictly ASCII whitespace so manifest hashes agree across JS, Python, Go, and Rust (BB-307).
  return value.replace(/^[ \t\n\r\v\f]+|[ \t\n\r\v\f]+$/g, "");
}

/**
 * Computes a deterministic, order-independent fingerprint (`sha256:<64-hex>`) across a document
 * manifest list, identical across Semcache SDKs.
 */
export async function bundleVersionFromManifest(
  docs: ReadonlyArray<{ docId?: string; filename: string; hash: string }>,
): Promise<string> {
  const normalized = docs.map((d, idx) => {
    const trimmedDocId = d.docId !== undefined ? trimAsciiWhitespace(d.docId) : "";
    const key = trimmedDocId.length > 0 ? trimmedDocId : trimAsciiWhitespace(d.filename);
    if (!key) {
      throw new Error(`document[${idx}] must have non-empty docId or filename`);
    }
    const hash = trimAsciiWhitespace(d.hash);
    if (!hash) {
      throw new Error(`document[${idx}].hash must not be empty`);
    }
    return {
      key: encoder.encode(key),
      hash: encoder.encode(hash),
    };
  });
  normalized.sort(
    (a, b) => compareBytes(a.key, b.key) || compareBytes(a.hash, b.hash),
  );

  const chunks: Uint8Array[] = [BUNDLE_MANIFEST_VERSION_PREFIX];
  for (const item of normalized) {
    chunks.push(
      u64be(item.key.byteLength),
      item.key,
      u64be(item.hash.byteLength),
      item.hash,
    );
  }
  const combined = concatBytes(chunks);
  const digest = new Uint8Array(
    await globalThis.crypto.subtle.digest("SHA-256", asBufferSource(combined)),
  );
  return `sha256:${bytesToHex(digest)}`;
}
