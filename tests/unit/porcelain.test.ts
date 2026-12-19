import { describe, expect, it } from "vitest";
import {
  BundleHandle,
  CacheHandle,
  Keyring,
  SemcacheClient,
  SemcacheError,
  decodeBase64,
  decryptAnswer,
} from "../../src/index.js";

const CID_A = "01960000-0000-7000-8000-000000000001";
const CID_B = "01960000-0000-7000-8000-000000000002";

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function problemResp(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/problem+json" },
  });
}

describe("@semcache/sdk porcelain handles and getOrSet", () => {
  it("should scope CacheHandle with per-cache keyring override and defaultExpireInSeconds", async () => {
    const defaultRing = new Keyring(Keyring.generateKey());
    const cacheARing = new Keyring(Keyring.generateKey());
    const cacheBRing = new Keyring(Keyring.generateKey());

    const stored = new Map<string, string>();
    const sentBodies: Array<{ url: string; body: Record<string, unknown> }> = [];

    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      apiKey: "semc_test",
      keyring: defaultRing,
      fetch: async (input, init) => {
        const url = String(input);
        const op = url.split("/").pop()!;
        const cacheId = url.split("/").slice(-2, -1)[0]!;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        sentBodies.push({ url, body });

        if (op === "set") {
          const key = `${cacheId}|${String(body.bundle_id)}|${String(body.bundle_version ?? "default")}|${String(body.question)}`;
          stored.set(key, String(body.answer));
          return jsonResp({ cache_id: cacheId, stored: true, etag: "ee".repeat(32), revision: 1 });
        }
        if (op === "get") {
          const key = `${cacheId}|${String(body.bundle_id)}|${String(body.bundle_version ?? "default")}|${String(body.question)}`;
          const ans = stored.get(key);
          if (!ans) {
            return jsonResp({
              cache_id: cacheId,
              encrypted: true,
              candidates: [],
              threshold_applied: 0.85,
              reason: "no_entries",
            });
          }
          return jsonResp({
            cache_id: cacheId,
            encrypted: true,
            candidates: [
              {
                question: String(body.question),
                answer: ans,
                etag: "ee".repeat(32),
                revision: 1,
                probability: 1,
                matched_by: "exact_text",
              },
            ],
            threshold_applied: 0.85,
          });
        }
        if (op === "entries") {
          const items = [...stored.entries()]
            .filter(([k]) => k.startsWith(`${cacheId}|`))
            .map(([k, ans], idx) => {
              const [, bundle_id, bundle_version, question] = k.split("|");
              return {
                id: `id-${idx}`,
                bundle_id,
                bundle_version,
                question,
                answer: body.include_answers ? ans : undefined,
                answer_bytes: ans.length,
                etag: "ee".repeat(32),
                revision: 1,
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-01T00:00:00Z",
              };
            });
          return jsonResp({ cache_id: cacheId, encrypted: true, items });
        }
        if (op === "diff") {
          const fromKey = `${cacheId}|${String(body.bundle_id)}|${String(body.from_version)}|${String(body.question)}`;
          const toKey = `${cacheId}|${String(body.bundle_id)}|${String(body.to_version)}|${String(body.question)}`;
          return jsonResp({
            cache_id: cacheId,
            encrypted: true,
            question: String(body.question),
            threshold: 0.85,
            from: {
              bundle_version: String(body.from_version),
              candidate: stored.has(fromKey)
                ? {
                    question: String(body.question),
                    answer: stored.get(fromKey)!,
                    etag: "11".repeat(32),
                    revision: 1,
                    probability: 1,
                    matched_by: "exact_text",
                  }
                : undefined,
            },
            to: {
              bundle_version: String(body.to_version),
              candidate: stored.has(toKey)
                ? {
                    question: String(body.question),
                    answer: stored.get(toKey)!,
                    etag: "22".repeat(32),
                    revision: 1,
                    probability: 1,
                    matched_by: "exact_text",
                  }
                : undefined,
            },
          });
        }
        return jsonResp({ cache_id: cacheId, deleted: true });
      },
    });

    // Validate invalid CacheHandle options fail fast
    expect(() => client.cache("")).toThrow(/cacheId/);
    expect(() => client.cache(CID_A, { defaultExpireInSeconds: 0 })).toThrow(/defaultExpireInSeconds/);
    expect(() => client.cache(CID_A, { defaultExpireInSeconds: 1.5 })).toThrow(/defaultExpireInSeconds/);

    const cacheA = client.cache(CID_A, { keyring: cacheARing, defaultExpireInSeconds: 3600 });
    const cacheB = client.cache(CID_B, { keyring: cacheBRing });
    expect(cacheA).toBeInstanceOf(CacheHandle);
    expect(cacheA.cacheId).toBe(CID_A);
    expect(cacheA.defaultExpireInSeconds).toBe(3600);

    // 1. Default TTL applied when neither expireInSeconds nor expireAt is passed
    await cacheA.set({ bundleId: "docs", bundleVersion: "v1", question: "Q?", answer: "Secret A v1" });
    expect(sentBodies.at(-1)?.body.expire_in_seconds).toBe(3600);
    expect(sentBodies.at(-1)?.body.expire_at).toBeUndefined();

    // Verify encrypted with cacheARing (not defaultRing)
    const rawCipherA = stored.get(`${CID_A}|docs|v1|Q?`)!;
    expect(
      await decryptAnswer(
        cacheARing,
        { cacheId: CID_A, bundleId: "docs", bundleVersion: "v1", question: "Q?" },
        decodeBase64(rawCipherA),
      ),
    ).toBe("Secret A v1");
    await expect(
      decryptAnswer(
        defaultRing,
        { cacheId: CID_A, bundleId: "docs", bundleVersion: "v1", question: "Q?" },
        decodeBase64(rawCipherA),
      ),
    ).rejects.toThrow();

    // 2. Explicit expireInSeconds overrides defaultExpireInSeconds
    await cacheA.set({
      bundleId: "docs",
      bundleVersion: "v2",
      question: "Q?",
      answer: "Secret A v2",
      expireInSeconds: 120,
    });
    expect(sentBodies.at(-1)?.body.expire_in_seconds).toBe(120);

    // 3. Explicit expireAt suppresses defaultExpireInSeconds (no conflict!)
    await cacheA.set({
      bundleId: "docs",
      bundleVersion: "v3",
      question: "Q?",
      answer: "Secret A v3",
      expireAt: "2027-06-01T00:00:00Z",
    });
    expect(sentBodies.at(-1)?.body.expire_at).toBe("2027-06-01T00:00:00Z");
    expect(sentBodies.at(-1)?.body.expire_in_seconds).toBeUndefined();

    // 4. Separate cacheB uses cacheBRing independently
    await cacheB.set({ bundleId: "docs", bundleVersion: "v1", question: "Q?", answer: "Secret B" });
    expect((await cacheA.get({ bundleId: "docs", bundleVersion: "v1", question: "Q?" })).candidates[0]?.answer).toBe(
      "Secret A v1",
    );
    expect((await cacheB.get({ bundleId: "docs", bundleVersion: "v1", question: "Q?" })).candidates[0]?.answer).toBe(
      "Secret B",
    );

    // 5. diff & iterEntries decrypt using cacheA's keyring
    const diffRes = await cacheA.diff({
      bundleId: "docs",
      fromVersion: "v1",
      toVersion: "v2",
      question: "Q?",
    });
    expect(diffRes.from.candidate?.answer).toBe("Secret A v1");
    expect(diffRes.to.candidate?.answer).toBe("Secret A v2");
    expect(diffRes.answerChanged).toBe(true);

    const streamed: string[] = [];
    for await (const entry of cacheA.iterEntries({ includeAnswers: true })) {
      streamed.push(entry.answer ?? "");
    }
    expect(streamed).toEqual(["Secret A v1", "Secret A v2", "Secret A v3"]);
  });

  it("should support all BundleHandle methods including immutable .version() chaining", async () => {
    const calls: Array<{ op: string; body: Record<string, unknown> }> = [];
    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      fetch: async (input, init) => {
        const op = String(input).split("/").pop()!;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calls.push({ op, body });
        if (op === "set") return jsonResp({ cache_id: CID_A, stored: true, etag: "aa".repeat(32), revision: 1 });
        if (op === "get") {
          return jsonResp({
            cache_id: CID_A,
            encrypted: false,
            candidates:
              body.question === "hit?"
                ? [
                    {
                      question: "hit?",
                      answer: "cached-value",
                      etag: "aa".repeat(32),
                      revision: 2,
                      probability: 0.99,
                      matched_by: "exact_text",
                    },
                  ]
                : [],
            threshold_applied: 0.85,
            reason: body.question === "hit?" ? undefined : "no_entries",
          });
        }
        if (op === "delete" || op === "delete-bundle") {
          return jsonResp({ cache_id: CID_A, deleted: true });
        }
        if (op === "diff") {
          return jsonResp({
            cache_id: CID_A,
            encrypted: false,
            question: String(body.question),
            threshold: 0.85,
            from: { bundle_version: String(body.from_version), reason: "no_entries" },
            to: { bundle_version: String(body.to_version), reason: "no_entries" },
          });
        }
        if (op === "entries") {
          const cursor = typeof body.cursor === "string" ? body.cursor : "";
          if (cursor === "") {
            return jsonResp({
              cache_id: CID_A,
              encrypted: false,
              items: [
                {
                  id: "e1",
                  bundle_id: String(body.bundle_id),
                  bundle_version: String(body.bundle_version ?? "default"),
                  question: "Q1?",
                  answer_bytes: 5,
                  etag: "1",
                  revision: 1,
                  created_at: "2026-01-01T00:00:00Z",
                  updated_at: "2026-01-01T00:00:00Z",
                },
              ],
              next_cursor: "e-p2",
            });
          }
          return jsonResp({
            cache_id: CID_A,
            encrypted: false,
            items: [
              {
                id: "e2",
                bundle_id: String(body.bundle_id),
                bundle_version: String(body.bundle_version ?? "default"),
                question: "Q2?",
                answer_bytes: 5,
                etag: "2",
                revision: 1,
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-01T00:00:00Z",
              },
            ],
          });
        }
        if (op === "versions") {
          const cursor = typeof body.cursor === "string" ? body.cursor : "";
          if (cursor === "") {
            return jsonResp({
              items: [{ bundle_version: "v1", first_seen_at: "2026-01-01T00:00:00Z" }],
              next_cursor: "v-p2",
            });
          }
          return jsonResp({
            items: [{ bundle_version: "v2", previous_version: "v1", first_seen_at: "2026-01-02T00:00:00Z" }],
          });
        }
        if (op === "bundles") {
          return jsonResp({
            items: [{ bundle_id: "handbook", created_at: "2026-01-01T00:00:00Z", version_count: 2, entry_count: 2 }],
          });
        }
        return jsonResp({});
      },
    });

    const cache = client.cache(CID_A, { defaultExpireInSeconds: 600 });
    expect(() => cache.bundle("")).toThrow(/bundleId/);
    expect(() => cache.bundle("handbook", "")).toThrow(/bundleVersion/);

    const unversioned = cache.bundle("handbook");
    expect(unversioned).toBeInstanceOf(BundleHandle);
    expect(unversioned.cacheId).toBe(CID_A);
    expect(unversioned.bundleId).toBe("handbook");
    expect(unversioned.bundleVersion).toBeUndefined();

    const v1 = unversioned.version("v1");
    const v2 = v1.version("v2");
    expect(unversioned.bundleVersion).toBeUndefined();
    expect(v1.bundleVersion).toBe("v1");
    expect(v2.bundleVersion).toBe("v2");
    expect(() => v1.version("  ")).toThrow(/bundleVersion/);

    // set inherits defaultExpireInSeconds
    await v2.set("Q?", "A2", { onlyIfNew: true });
    expect(calls.at(-1)).toEqual({
      op: "set",
      body: {
        bundle_id: "handbook",
        bundle_version: "v2",
        question: "Q?",
        answer: "A2",
        only_if_new: true,
        expire_in_seconds: 600,
      },
    });

    // get
    const got = await v2.get("hit?", { k: 1, threshold: 0.9, consistent: true });
    expect(got.candidates[0]?.answer).toBe("cached-value");
    expect(calls.at(-1)?.body).toEqual({
      bundle_id: "handbook",
      bundle_version: "v2",
      question: "hit?",
      k: 1,
      threshold: 0.9,
      consistent: true,
    });

    // getOrSet miss -> default cacheable=true + defaultExpireInSeconds
    const outcome = await v2.getOrSet("miss?", async () => ({ answer: "produced-v2" }));
    expect(outcome).toEqual({
      hit: false,
      degraded: false,
      answer: "produced-v2",
      stored: true,
      etag: "aa".repeat(32),
      revision: 1,
    });
    expect(calls.at(-1)?.body).toEqual({
      bundle_id: "handbook",
      bundle_version: "v2",
      question: "miss?",
      answer: "produced-v2",
      expire_in_seconds: 600,
    });

    // delete & deleteAll
    expect((await v2.delete("Q?")).deleted).toBe(true);
    expect(calls.at(-1)).toEqual({
      op: "delete",
      body: { bundle_id: "handbook", bundle_version: "v2", question: "Q?" },
    });

    expect((await v2.deleteAll()).deleted).toBe(true);
    expect(calls.at(-1)).toEqual({ op: "delete-bundle", body: { bundle_id: "handbook" } });

    // diff
    const d = await v2.diff("v1", "v2", "Q?", { threshold: 0.8 });
    expect(d.from.bundleVersion).toBe("v1");
    expect(d.to.bundleVersion).toBe("v2");
    expect(calls.at(-1)?.body).toEqual({
      bundle_id: "handbook",
      from_version: "v1",
      to_version: "v2",
      question: "Q?",
      threshold: 0.8,
    });

    // listEntries & iterEntries
    const page = await v2.listEntries({ limit: 1, match: "Q*" });
    expect(page.items).toHaveLength(1);
    expect(calls.at(-1)?.body).toEqual({
      bundle_id: "handbook",
      bundle_version: "v2",
      match: "Q*",
      limit: 1,
    });

    const entryIds: string[] = [];
    for await (const e of v2.iterEntries()) {
      entryIds.push(e.id);
    }
    expect(entryIds).toEqual(["e1", "e2"]);

    // allVersions: true on a version-pinned BundleHandle must omit bundle_version on the wire
    await v2.listEntries({ allVersions: true, limit: 5 });
    expect(calls.at(-1)?.body).toEqual({
      bundle_id: "handbook",
      all_versions: true,
      limit: 5,
    });
    const allVerEntryIds: string[] = [];
    for await (const e of v2.iterEntries({ allVersions: true })) {
      allVerEntryIds.push(e.id);
    }
    expect(allVerEntryIds).toEqual(["e1", "e2"]);
    expect(calls.at(-1)?.body.bundle_version).toBeUndefined();
    expect(calls.at(-1)?.body.all_versions).toBe(true);

    // versions & iterVersions
    const vPage = await v2.versions({ limit: 1 });
    expect(vPage.items[0]?.bundleVersion).toBe("v1");

    const allVersions: string[] = [];
    for await (const ver of v2.iterVersions()) {
      allVersions.push(ver.bundleVersion);
    }
    expect(allVersions).toEqual(["v1", "v2"]);

    // CacheHandle listBundles, iterBundles, deleteBundles
    expect((await cache.listBundles()).items[0]?.bundleId).toBe("handbook");
    const bList: string[] = [];
    for await (const b of cache.iterBundles()) {
      bList.push(b.bundleId);
    }
    expect(bList).toEqual(["handbook"]);

    const delBatch = await cache.deleteBundles(["handbook"]);
    expect(delBatch).toEqual([{ bundleId: "handbook", deleted: true }]);
  });

  it("should cover all getOrSet paths: hit, miss+default cacheable, cacheable=false, TTLs, degradeError, storeError, and non-degradable propagation", async () => {
    type Mode =
      | "hit"
      | "miss"
      | "get_503"
      | "get_429"
      | "get_timeout"
      | "get_401"
      | "get_421"
      | "set_500";
    let mode: Mode = "hit";
    let setCalls = 0;
    let lastSetBody: Record<string, unknown> | undefined;

    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      getTimeoutMs: 50,
      retry: { maxAttempts: 1 },
      fetch: async (input, init) => {
        const op = String(input).split("/").pop()!;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (op === "set") {
          setCalls++;
          lastSetBody = body;
          if (mode === "set_500") {
            return problemResp({ kind: "internal", detail: "write failed", request_id: "req-set-500" }, 500);
          }
          return jsonResp({ cache_id: CID_A, stored: true, etag: "cc".repeat(32), revision: 4 });
        }
        if (mode === "get_503") {
          return problemResp({ kind: "unavailable", detail: "down", request_id: "req-503" }, 503);
        }
        if (mode === "get_429") {
          return problemResp({ kind: "rate_limited", detail: "busy", request_id: "req-429" }, 429);
        }
        if (mode === "get_timeout") {
          const err = new Error("timed out");
          err.name = "TimeoutError";
          throw err;
        }
        if (mode === "get_401") {
          return problemResp({ kind: "unauthorized", detail: "bad key" }, 401);
        }
        if (mode === "get_421") {
          return problemResp(
            {
              kind: "wrong_region",
              detail: "wrong region",
              region: "eu-central-1",
              endpoint: "https://eu-central-1.api.semcache.io",
            },
            421,
          );
        }
        if (mode === "hit") {
          return jsonResp({
            cache_id: CID_A,
            encrypted: false,
            candidates: [
              {
                question: "Original Q?",
                answer: "hit-answer",
                etag: "ff".repeat(32),
                revision: 7,
                probability: 0.96,
                matched_by: "meaning",
              },
            ],
            threshold_applied: 0.85,
          });
        }
        return jsonResp({
          cache_id: CID_A,
          encrypted: false,
          candidates: [],
          threshold_applied: 0.85,
          reason: "no_match",
        });
      },
    });

    const cache = client.cache(CID_A, { defaultExpireInSeconds: 900 });
    const bundle = cache.bundle("docs", "v1");

    // 1. Hit: produce must NOT run
    mode = "hit";
    const hitOut = await bundle.getOrSet("Paraphrased Q?", async () => {
      throw new Error("produce must not be called on cache hit");
    });
    expect(hitOut).toEqual({
      hit: true,
      degraded: false,
      answer: "hit-answer",
      matchedQuestion: "Original Q?",
      etag: "ff".repeat(32),
      revision: 7,
      probability: 0.96,
      matchedBy: "meaning",
    });

    // 2. Miss with default cacheable=true + fallback to defaultExpireInSeconds
    mode = "miss";
    const missDefault = await bundle.getOrSet("Q?", () => ({ answer: "fresh-1" }));
    expect(missDefault).toEqual({
      hit: false,
      degraded: false,
      answer: "fresh-1",
      stored: true,
      etag: "cc".repeat(32),
      revision: 4,
    });
    expect(lastSetBody?.expire_in_seconds).toBe(900);
    expect(lastSetBody?.expire_at).toBeUndefined();

    // 3. Miss with explicit expireInSeconds
    await bundle.getOrSet("Q?", async () => ({ answer: "fresh-2", expireInSeconds: 45 }));
    expect(lastSetBody?.expire_in_seconds).toBe(45);
    expect(lastSetBody?.expire_at).toBeUndefined();

    // 4. Miss with explicit expireAt suppresses defaultExpireInSeconds
    await bundle.getOrSet("Q?", async () => ({
      answer: "fresh-3",
      expireAt: new Date("2028-01-01T00:00:00Z"),
    }));
    expect(lastSetBody?.expire_at).toBe("2028-01-01T00:00:00.000Z");
    expect(lastSetBody?.expire_in_seconds).toBeUndefined();

    // 5. Miss with cacheable=false skips set
    const beforeUncacheable = setCalls;
    const uncacheable = await bundle.getOrSet("Q?", async () => ({
      answer: "do-not-store",
      cacheable: false,
    }));
    expect(uncacheable).toEqual({
      hit: false,
      degraded: false,
      answer: "do-not-store",
      stored: false,
    });
    expect(setCalls).toBe(beforeUncacheable);

    // 6. Miss where produce returns mutually exclusive expireInSeconds + expireAt throws invalid_input
    await expect(
      bundle.getOrSet("Q?", async () => ({
        answer: "bad-ttl",
        expireInSeconds: 10,
        expireAt: "2028-01-01T00:00:00Z",
      })),
    ).rejects.toMatchObject({ kind: "invalid_input", status: 400 });

    // 7. Degradable errors (503, 429, timeout) surface degradeError and skip set
    for (const [degradeMode, expectedKind] of [
      ["get_503", "unavailable"],
      ["get_429", "rate_limited"],
      ["get_timeout", "deadline_exceeded"],
    ] as const) {
      mode = degradeMode;
      const beforeDegradeSets = setCalls;
      const deg = await bundle.getOrSet("Q?", async () => ({ answer: `fallback-${degradeMode}` }));
      expect(deg.hit).toBe(false);
      if (!deg.hit) {
        expect(deg.degraded).toBe(true);
        expect(deg.stored).toBe(false);
        expect(deg.answer).toBe(`fallback-${degradeMode}`);
        expect(deg.degradeError).toBeInstanceOf(SemcacheError);
        expect(deg.degradeError?.kind).toBe(expectedKind);
        expect(deg.storeError).toBeUndefined();
      }
      expect(setCalls).toBe(beforeDegradeSets);
    }

    // 8. Best-effort set failure on miss surfaces storeError with stored=false
    mode = "set_500";
    const storeFail = await bundle.getOrSet("Q?", async () => ({ answer: "produced-anyway" }));
    expect(storeFail.hit).toBe(false);
    if (!storeFail.hit) {
      expect(storeFail.degraded).toBe(false);
      expect(storeFail.stored).toBe(false);
      expect(storeFail.answer).toBe("produced-anyway");
      expect(storeFail.degradeError).toBeUndefined();
      expect(storeFail.storeError).toBeInstanceOf(SemcacheError);
      expect(storeFail.storeError?.kind).toBe("internal");
      expect(storeFail.storeError?.requestId).toBe("req-set-500");
    }

    // 9. Non-degradable 401 and 421 propagate without calling produce
    for (const [errMode, expectedKind, expectedStatus] of [
      ["get_401", "unauthorized", 401],
      ["get_421", "wrong_region", 421],
    ] as const) {
      mode = errMode;
      let produced = false;
      await expect(
        bundle.getOrSet("Q?", async () => {
          produced = true;
          return { answer: "should not run" };
        }),
      ).rejects.toMatchObject({ kind: expectedKind, status: expectedStatus });
      expect(produced).toBe(false);
    }

    // 10. Caller AbortSignal propagates immediately without degrading (including combined req + opts signals)
    mode = "miss";
    const ctrl1 = new AbortController();
    const ctrl2 = new AbortController();
    ctrl2.abort();
    let producedOnAbort = false;
    await expect(
      cache.getOrSet(
        { bundleId: "docs", bundleVersion: "v1", question: "Q?", signal: ctrl1.signal },
        async () => {
          producedOnAbort = true;
          return { answer: "should not run" };
        },
        { signal: ctrl2.signal },
      ),
    ).rejects.toMatchObject({ kind: "deadline_exceeded" });
    expect(producedOnAbort).toBe(false);

    // 11. CacheHandle.set and BundleHandle.set reject mutually exclusive TTLs before calling fetch
    await expect(
      cache.set({
        bundleId: "docs",
        question: "Q?",
        answer: "A",
        expireInSeconds: 60,
        expireAt: "2028-01-01T00:00:00Z",
      }),
    ).rejects.toMatchObject({ kind: "invalid_input", status: 400 });
    await expect(
      bundle.set("Q?", "A", {
        expireInSeconds: 60,
        expireAt: "2028-01-01T00:00:00Z",
      }),
    ).rejects.toMatchObject({ kind: "invalid_input", status: 400 });
  });

  it("should inherit the client default keyring when CacheHandle does not override keyring", async () => {
    const clientRing = new Keyring(Keyring.generateKey());
    let storedCipher = "";

    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      keyring: clientRing,
      fetch: async (input, init) => {
        const op = String(input).split("/").pop()!;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (op === "set") {
          expect(body.answer_encrypted).toBe(true);
          storedCipher = String(body.answer);
          return jsonResp({ cache_id: CID_A, stored: true, etag: "aa".repeat(32), revision: 1 });
        }
        return jsonResp({
          cache_id: CID_A,
          encrypted: true,
          candidates: [
            {
              question: "Q?",
              answer: storedCipher,
              etag: "aa".repeat(32),
              revision: 1,
              probability: 1,
              matched_by: "exact_text",
            },
          ],
          threshold_applied: 0.85,
        });
      },
    });

    const bundle = client.cache(CID_A).bundle("docs", "v1");
    await bundle.set("Q?", "inherited-secret");
    expect(storedCipher).not.toBe("inherited-secret");
    const got = await bundle.get("Q?");
    expect(got.candidates[0]?.answer).toBe("inherited-secret");
  });
});
