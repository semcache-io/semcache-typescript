import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  Keyring,
  bundleVersion,
  bundleVersionFromManifest,
  decodeBase64,
  decryptAnswer,
  decryptEnvelope,
  deriveKeyId,
  encodeBase64,
  encryptAnswer,
  encryptEnvelope,
} from "../../src/crypto.js";
import { bundleVersionFromManifest as bundleVersionFromManifestIndex } from "../../src/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const VECTORS_PATH = resolve(HERE, "../../testdata/crypto_v1.json");

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

describe("@semcache/sdk crypto", () => {
  it("should match all 5 vendored client-side AES-256-GCM test vectors byte-for-byte including key rotation", async () => {
    const vectors = JSON.parse(readFileSync(VECTORS_PATH, "utf-8")) as {
      version: number;
      cases: Array<{
        name: string;
        key_base64: string;
        key_id_hex: string;
        cache_id: string;
        bundle_id: string;
        bundle_version: string;
        question: string;
        plaintext: string;
        salt_hex: string;
        nonce_hex: string;
        digest_hex: string;
        envelope_base64: string;
      }>;
    };

    expect(vectors.version).toBe(1);
    expect(vectors.cases).toHaveLength(5);

    for (const c of vectors.cases) {
      const ring = new Keyring(c.key_base64);
      const rawKey = decodeBase64(c.key_base64);
      expect(bytesToHex(await deriveKeyId(rawKey))).toBe(c.key_id_hex);
      expect(bytesToHex(await ring.currentKeyId())).toBe(c.key_id_hex);

      const binding = {
        cacheId: c.cache_id,
        bundleId: c.bundle_id,
        bundleVersion: c.bundle_version,
        question: c.question,
      };
      const encrypted = await encryptAnswer(ring, binding, c.plaintext, {
        salt: hexToBytes(c.salt_hex),
        nonce: hexToBytes(c.nonce_hex),
      });
      expect(encodeBase64(encrypted)).toBe(c.envelope_base64);
      expect(bytesToHex(encrypted.subarray(53, 85))).toBe(c.digest_hex);

      // Verify both primary and compatibility alias functions match identically
      expect(await decryptAnswer(ring, binding, encrypted)).toBe(c.plaintext);
      expect(await decryptEnvelope(ring, binding, encrypted)).toBe(c.plaintext);

      const viaAlias = await encryptEnvelope(ring, binding, c.plaintext, {
        salt: hexToBytes(c.salt_hex),
        nonce: hexToBytes(c.nonce_hex),
      });
      expect(encodeBase64(viaAlias)).toBe(c.envelope_base64);

      // Tampering with any AAD binding component must fail authentication
      await expect(
        decryptAnswer(
          ring,
          { ...binding, cacheId: "01960000-0000-7000-8000-00000000ffff" },
          encrypted,
        ),
      ).rejects.toThrow();
      await expect(
        decryptAnswer(ring, { ...binding, bundleId: `${binding.bundleId}-other` }, encrypted),
      ).rejects.toThrow();
      await expect(
        decryptAnswer(ring, { ...binding, bundleVersion: `${binding.bundleVersion}-other` }, encrypted),
      ).rejects.toThrow();
      await expect(
        decryptAnswer(ring, { ...binding, question: `${binding.question}?` }, encrypted),
      ).rejects.toThrow();

      // Tampering with ciphertext must fail authentication
      const tampered = new Uint8Array(encrypted);
      tampered[tampered.length - 1]! ^= 0x01;
      await expect(decryptAnswer(ring, binding, tampered)).rejects.toThrow();
    }

    // Key rotation: decrypt old payload using [newKey, previous=[oldKey]]
    const oldCase = vectors.cases[0]!;
    const newCase = vectors.cases[3]!;
    const rotated = new Keyring(newCase.key_base64, [oldCase.key_base64]);
    const oldBinding = {
      cacheId: oldCase.cache_id,
      bundleId: oldCase.bundle_id,
      bundleVersion: oldCase.bundle_version,
      question: oldCase.question,
    };

    expect(await decryptAnswer(rotated, oldBinding, decodeBase64(oldCase.envelope_base64))).toBe(
      oldCase.plaintext,
    );

    // New writes use the rotated current key
    const reEncrypted = await encryptAnswer(rotated, oldBinding, "rotated answer");
    expect(bytesToHex(reEncrypted.subarray(1, 9))).toBe(newCase.key_id_hex);
    expect(await decryptAnswer(rotated, oldBinding, reEncrypted)).toBe("rotated answer");
  });

  it("should generate cryptographically random 32-byte keys with Keyring.generateKey and Keyring.generateKeyBase64", async () => {
    const k1 = Keyring.generateKey();
    const k2 = Keyring.generateKey();
    expect(k1).toBeInstanceOf(Uint8Array);
    expect(k1.byteLength).toBe(32);
    expect(k2.byteLength).toBe(32);
    expect(bytesToHex(k1)).not.toBe(bytesToHex(k2));

    const b64 = Keyring.generateKeyBase64();
    expect(decodeBase64(b64).byteLength).toBe(32);

    const ring = new Keyring(b64);
    const binding = {
      cacheId: "01960000-0000-7000-8000-000000000001",
      bundleId: "docs/handbook",
      bundleVersion: "v1",
      question: "Generated key round-trip?",
    };
    const payload = await encryptAnswer(ring, binding, "works with generated key ✅");
    expect(await decryptAnswer(ring, binding, payload)).toBe("works with generated key ✅");
  });

  it("should compute deterministic order-independent bundleVersion hashes across inputs", async () => {
    const crossSdkA = await bundleVersion([
      ["b.txt", "beta"],
      ["a.txt", "alpha"],
    ]);
    const crossSdkB = await bundleVersion([
      ["a.txt", new TextEncoder().encode("alpha")],
      ["b.txt", new TextEncoder().encode("beta")],
    ]);
    expect(crossSdkA).toBe(crossSdkB);
    expect(crossSdkA).toMatch(/^sha256:[0-9a-f]{64}$/);
    // Known cross-SDK deterministic digest for [["b.txt", "beta"], ["a.txt", "alpha"]]
    expect(crossSdkA).toBe(
      "sha256:f0d668531eb951b73cb938fc3b5499aa19fcf41436b8a0137a956044b2927d5e",
    );

    const differentContent = await bundleVersion([
      ["a.txt", "alpha"],
      ["b.txt", "BETA"],
    ]);
    expect(differentContent).not.toBe(crossSdkA);

    const utf8A = await bundleVersion([
      ["合同/b.txt", "β"],
      ["合同/a.txt", "α"],
    ]);
    const utf8B = await bundleVersion([
      ["合同/a.txt", "α"],
      ["合同/b.txt", "β"],
    ]);
    expect(utf8A).toBe(utf8B);
  });

  it("should compute deterministic order-independent bundleVersionFromManifest hashes matching the wire formula", async () => {
    expect(bundleVersionFromManifestIndex).toBe(bundleVersionFromManifest);

    const docA = {
      docId: "  refund-doc  ",
      filename: "refunds.pdf",
      hash: "  sha256:aaa111  ",
    };
    const docB = {
      docId: "   ",
      filename: " addendum.pdf ",
      hash: "sha256:bbb222",
    };

    const vAB = await bundleVersionFromManifest([docA, docB]);
    const vBA = await bundleVersionFromManifest([docB, docA]);
    expect(vAB).toBe(vBA);
    expect(vAB).toMatch(/^sha256:[0-9a-f]{64}$/);

    // Verify exact SHA-256 wire formula byte-for-byte
    const hasher = createHash("sha256");
    hasher.update("semcache.bundle_manifest_version.v1\0");
    for (const [key, hash] of [
      ["addendum.pdf", "sha256:bbb222"],
      ["refund-doc", "sha256:aaa111"],
    ] as const) {
      const keyBytes = Buffer.from(key, "utf8");
      const hashBytes = Buffer.from(hash, "utf8");
      const keyLen = Buffer.alloc(8);
      keyLen.writeBigUInt64BE(BigInt(keyBytes.length));
      const hashLen = Buffer.alloc(8);
      hashLen.writeBigUInt64BE(BigInt(hashBytes.length));
      hasher.update(keyLen);
      hasher.update(keyBytes);
      hasher.update(hashLen);
      hasher.update(hashBytes);
    }
    expect(vAB).toBe(`sha256:${hasher.digest("hex")}`);

    // Changing any document hash produces a different manifest version
    const changed = await bundleVersionFromManifest([
      { ...docA, hash: "sha256:ccc333" },
      docB,
    ]);
    expect(changed).not.toBe(vAB);

    // Multibyte UTF-8 filenames sort identically regardless of input order
    const utf8A = await bundleVersionFromManifest([
      { filename: "合同/条款-b.pdf", hash: "sha256:222" },
      { filename: "合同/条款-a.pdf", hash: "sha256:111" },
    ]);
    const utf8B = await bundleVersionFromManifest([
      { filename: "合同/条款-a.pdf", hash: "sha256:111" },
      { filename: "合同/条款-b.pdf", hash: "sha256:222" },
    ]);
    expect(utf8A).toBe(utf8B);

    // Cross-SDK canonical ASCII-only whitespace trimming vector (preserves U+FEFF, U+0085, U+001F)
    const canonical = await bundleVersionFromManifest([
      { filename: " \t\ufeffa.pdf\u0085\r\n ", hash: " \x1fsha256:123\v\f " },
    ]);
    expect(canonical).toBe(
      "sha256:a7857e1343569aaf98c90b9c4f51778f5906d23794cf014b5731fc80e97331be",
    );

    // Empty document keys or hashes are rejected cleanly
    await expect(
      bundleVersionFromManifest([{ docId: "   ", filename: "\t\r\n", hash: "sha256:1" }]),
    ).rejects.toThrow(/non-empty docId or filename/i);
    await expect(
      bundleVersionFromManifest([{ filename: "a.pdf", hash: " \v\f " }]),
    ).rejects.toThrow(/hash must not be empty/i);
  });

  it("should reject invalid key lengths, UUIDs, salts, nonces, short/unknown payloads, and unknown key IDs", async () => {
    const cid = "01960000-0000-7000-8000-000000000001";
    const binding = { cacheId: cid, bundleId: "b", bundleVersion: "v1", question: "Q?" };
    const ring = new Keyring(new Uint8Array(32).fill(0x22), [new Uint8Array(32).fill(0x33)]);

    expect(() => new Keyring(new Uint8Array(16))).toThrow(/32 bytes/);
    expect(() => new Keyring(new Uint8Array(32).fill(1), [new Uint8Array(12)])).toThrow(/32 bytes/);

    await expect(
      encryptAnswer(ring, { ...binding, cacheId: "not-a-uuid" }, "A"),
    ).rejects.toThrow(/UUID/i);
    await expect(
      encryptAnswer(ring, binding, "A", { salt: new Uint8Array(4) }),
    ).rejects.toThrow(/salt/i);
    await expect(
      encryptAnswer(ring, binding, "A", { nonce: new Uint8Array(4) }),
    ).rejects.toThrow(/nonce/i);

    const payload = await encryptAnswer(ring, binding, "secret");

    await expect(decryptAnswer(ring, binding, new Uint8Array(10))).rejects.toThrow(/short/i);

    const badVer = new Uint8Array(payload);
    badVer[0] = 9;
    await expect(decryptAnswer(ring, binding, badVer)).rejects.toThrow(/version/i);

    const wrongRing = new Keyring(new Uint8Array(32).fill(0x99));
    await expect(decryptAnswer(wrongRing, binding, payload)).rejects.toThrow(/key/i);
  });

  it("should preserve leading UTF-8 BOM and reject non-string plaintext", async () => {
    const cid = "01960000-0000-7000-8000-000000000001";
    const binding = { cacheId: cid, bundleId: "b", bundleVersion: "v1", question: "Q?" };
    const ring = new Keyring(Keyring.generateKey());

    const bomAnswer = "\uFEFFabc";
    const encrypted = await encryptAnswer(ring, binding, bomAnswer);
    const decrypted = await decryptAnswer(ring, binding, encrypted);
    expect(decrypted).toBe(bomAnswer);
    expect(decrypted.charCodeAt(0)).toBe(0xfeff);

    await expect(
      encryptAnswer(ring, binding, null as unknown as string),
    ).rejects.toThrow(TypeError);
    await expect(
      encryptAnswer(ring, binding, undefined as unknown as string),
    ).rejects.toThrow(TypeError);
  });
});
