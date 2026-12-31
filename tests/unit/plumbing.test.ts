import { describe, expect, it } from "vitest";
import {
  DEFAULT_BUNDLE_VERSION,
  DEFAULT_ENDPOINT,
  Keyring,
  SemcacheClient,
  SemcacheError,
  encodeBase64,
  encryptAnswer,
  parseRetryAfterMs,
  regionalEndpoint,
  type ErrorKind,
} from "../../src/index.js";

const CID = "01960000-0000-7000-8000-000000000001";

function jsonResp(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function problemResp(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/problem+json", ...headers },
  });
}

describe("@semcache/sdk plumbing", () => {
  it("should call GET /v1/regions via listRegions with auth header, no body, and retry on 503", async () => {
    let attempts = 0;
    let seenInit: RequestInit | undefined;
    let seenUrl = "";

    const client = new SemcacheClient({
      endpoint: "https://api.semcache.io/",
      apiKey: "semc_test_key",
      retry: { maxAttempts: 2, initialBackoffMs: 1, maxBackoffMs: 5 },
      fetch: async (input, init) => {
        attempts++;
        seenUrl = String(input);
        seenInit = init;
        if (attempts === 1) {
          return problemResp({ kind: "unavailable", detail: "warming up" }, 503);
        }
        return jsonResp({
          global_endpoint: "https://api.semcache.io",
          regions: [
            {
              id: "us-east-1",
              label: "US East (Virginia)",
              short_label: "US East",
              endpoint: "https://us-east-1.api.semcache.io",
              accepts_new_caches: true,
            },
            {
              id: "eu-central-1",
              label: "EU Central (Frankfurt)",
              short_label: "EU Central",
              endpoint: "https://eu-central-1.api.semcache.io",
              accepts_new_caches: false,
            },
          ],
        });
      },
    });

    const res = await client.listRegions();
    expect(attempts).toBe(2);
    expect(seenUrl).toBe("https://api.semcache.io/v1/regions");
    expect(seenInit?.method).toBe("GET");
    expect(seenInit?.body).toBeUndefined();
    expect(seenInit?.redirect).toBe("manual");
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer semc_test_key");
    expect(headers["content-type"]).toBeUndefined();
    expect(headers.accept).toBe("application/json");

    expect(res).toEqual({
      globalEndpoint: "https://api.semcache.io",
      regions: [
        {
          id: "us-east-1",
          label: "US East (Virginia)",
          shortLabel: "US East",
          endpoint: "https://us-east-1.api.semcache.io",
          acceptsNewCaches: true,
        },
        {
          id: "eu-central-1",
          label: "EU Central (Frankfurt)",
          shortLabel: "EU Central",
          endpoint: "https://eu-central-1.api.semcache.io",
          acceptsNewCaches: false,
        },
      ],
    });
  });

  it("should serialize and deserialize all 8 cache RPC endpoints accurately", async () => {
    const captured: Record<string, { method: string; body: Record<string, unknown> }> = {};

    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      apiKey: "semc_test",
      fetch: async (input, init) => {
        const op = String(input).split("/").pop()!;
        captured[op] = {
          method: String(init?.method),
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        };
        if (op === "set") {
          return jsonResp({ cache_id: CID, stored: true, etag: "ee".repeat(32), revision: 3 });
        }
        if (op === "get") {
          return jsonResp({
            cache_id: CID,
            encrypted: false,
            candidates: [
              {
                question: "Q?",
                answer: "A",
                etag: "ee".repeat(32),
                revision: 3,
                probability: 0.98,
                matched_by: "meaning",
              },
            ],
          });
        }
        if (op === "delete" || op === "delete-bundle") {
          return jsonResp({ cache_id: CID, deleted: true });
        }
        if (op === "versions") {
          return jsonResp({
            items: [
              {
                bundle_version: "v2",
                previous_version: "v1",
                first_seen_at: "2026-06-01T00:00:00Z",
              },
            ],
            next_cursor: "v-next",
          });
        }
        if (op === "entries") {
          return jsonResp({
            cache_id: CID,
            encrypted: false,
            items: [
              {
                id: "01960000-0000-7000-8000-000000000099",
                bundle_id: "b1",
                bundle_version: "v2",
                question: "Q?",
                answer: "A",
                answer_bytes: 1,
                etag: "ee".repeat(32),
                revision: 3,
                created_at: "2026-06-01T00:00:00Z",
                updated_at: "2026-06-01T00:01:00Z",
                expires_at: "2026-06-02T00:00:00Z",
              },
            ],
            next_cursor: "e-next",
          });
        }
        if (op === "bundles") {
          return jsonResp({
            items: [
              {
                bundle_id: "b1",
                created_at: "2026-06-01T00:00:00Z",
                version_count: 2,
                entry_count: 5,
              },
            ],
            next_cursor: "b-next",
          });
        }
        return jsonResp({
          cache_id: CID,
          encrypted: false,
          question: "Q?",
          from: {
            bundle_version: "v1",
            candidate: {
              question: "Q?",
              answer: "Old",
              etag: "11".repeat(32),
              revision: 1,
              probability: 1,
              matched_by: "exact_text",
            },
            answer_digest: "aa".repeat(32),
          },
          to: {
            bundle_version: "v2",
            candidate: {
              question: "Q?",
              answer: "New",
              etag: "22".repeat(32),
              revision: 2,
              probability: 1,
              matched_by: "exact_text",
            },
            answer_digest: "bb".repeat(32),
          },
          answer_changed: true,
        });
      },
    });

    const setRes = await client.set(CID, {
      bundleId: "b1",
      bundleVersion: "v2",
      question: "Q?",
      answer: "A",
      expireAt: new Date("2027-01-01T00:00:00Z"),
    });
    expect(setRes).toEqual({ cacheId: CID, stored: true, etag: "ee".repeat(32), revision: 3 });
    expect(captured.set?.body).toEqual({
      bundle_id: "b1",
      bundle_version: "v2",
      question: "Q?",
      answer: "A",
      expire_at: "2027-01-01T00:00:00.000Z",
    });

    const getRes = await client.get(CID, {
      bundleId: "b1",
      bundleVersion: "v2",
      question: "Q?",
      k: 2,
      consistent: true,
    });
    expect(getRes.candidates[0]).toEqual({
      question: "Q?",
      answer: "A",
      etag: "ee".repeat(32),
      revision: 3,
      probability: 0.98,
      matchedBy: "meaning",
    });
    expect(captured.get?.body).toEqual({
      bundle_id: "b1",
      bundle_version: "v2",
      question: "Q?",
      k: 2,
      consistent: true,
    });

    const delRes = await client.delete(CID, { bundleId: "b1", bundleVersion: "v2", question: "Q?" });
    expect(delRes).toEqual({ cacheId: CID, deleted: true });

    const delBundleRes = await client.deleteBundle(CID, "b1");
    expect(delBundleRes).toEqual({ cacheId: CID, deleted: true });

    const verRes = await client.bundleVersions(CID, { bundleId: "b1", limit: 10, cursor: "c0" });
    expect(verRes).toEqual({
      items: [
        {
          bundleVersion: "v2",
          previousVersion: "v1",
          firstSeenAt: "2026-06-01T00:00:00Z",
        },
      ],
      nextCursor: "v-next",
    });

    const entriesRes = await client.listEntries(CID, {
      bundleId: "b1",
      bundleVersion: "v2",
      match: "*Q*",
      includeAnswers: true,
      allVersions: true,
      limit: 20,
      cursor: "c0",
      consistent: true,
    });
    expect(entriesRes.nextCursor).toBe("e-next");
    expect(entriesRes.items[0]).toEqual({
      id: "01960000-0000-7000-8000-000000000099",
      bundleId: "b1",
      bundleVersion: "v2",
      question: "Q?",
      answer: "A",
      answerBytes: 1,
      etag: "ee".repeat(32),
      revision: 3,
      createdAt: "2026-06-01T00:00:00Z",
      updatedAt: "2026-06-01T00:01:00Z",
      expiresAt: "2026-06-02T00:00:00Z",
    });

    const bundlesRes = await client.listBundles(CID, {
      match: "b*",
      limit: 10,
      cursor: "c0",
      consistent: true,
    });
    expect(bundlesRes).toEqual({
      items: [
        {
          bundleId: "b1",
          createdAt: "2026-06-01T00:00:00Z",
          versionCount: 2,
          entryCount: 5,
        },
      ],
      nextCursor: "b-next",
    });

    const diffRes = await client.diff(CID, {
      bundleId: "b1",
      fromVersion: "v1",
      toVersion: "v2",
      question: "Q?",
    });
    expect(diffRes.answerChanged).toBe(true);
    expect(diffRes.from.candidate?.answer).toBe("Old");
    expect(diffRes.to.candidate?.answer).toBe("New");
    expect(captured.diff?.body).toEqual({
      bundle_id: "b1",
      from_version: "v1",
      to_version: "v2",
      question: "Q?",
    });
  });

  it("should validate set requests client-side without sending any HTTP requests", async () => {
    let fetchCalls = 0;
    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      fetch: async () => {
        fetchCalls++;
        return jsonResp({ cache_id: CID, stored: true });
      },
    });

    const base = { bundleId: "b1", question: "Q?", answer: "A" };

    // expireInSeconds & expireAt mutually exclusive
    await expect(
      client.set(CID, { ...base, expireInSeconds: 60, expireAt: "2027-01-01T00:00:00Z" }),
    ).rejects.toMatchObject({ kind: "invalid_input", status: 400 });

    // expireInSeconds must be positive finite integer
    for (const badTtl of [0, -10, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(client.set(CID, { ...base, expireInSeconds: badTtl })).rejects.toMatchObject({
        kind: "invalid_input",
        status: 400,
      });
    }

    // expireAt validation
    await expect(client.set(CID, { ...base, expireAt: new Date("not-a-date") })).rejects.toMatchObject({
      kind: "invalid_input",
    });
    await expect(client.set(CID, { ...base, expireAt: "   " })).rejects.toMatchObject({
      kind: "invalid_input",
    });

    // onlyIfNew / ifMatch / ifRevision mutually exclusive
    await expect(
      client.set(CID, { ...base, onlyIfNew: true, ifMatch: "etag-1" }),
    ).rejects.toMatchObject({ kind: "invalid_input" });
    await expect(
      client.set(CID, { ...base, onlyIfNew: true, ifRevision: 1 }),
    ).rejects.toMatchObject({ kind: "invalid_input" });
    await expect(
      client.set(CID, { ...base, ifMatch: "etag-1", ifRevision: 1 }),
    ).rejects.toMatchObject({ kind: "invalid_input" });
    await expect(
      client.set(CID, { ...base, onlyIfNew: true, ifMatch: "etag-1", ifRevision: 1 }),
    ).rejects.toMatchObject({ kind: "invalid_input" });

    // ifRevision must be >= 1 finite integer
    for (const badRev of [0, -1, 1.2, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(client.set(CID, { ...base, ifRevision: badRev })).rejects.toMatchObject({
        kind: "invalid_input",
      });
    }

    // empty ifMatch
    await expect(client.set(CID, { ...base, ifMatch: "  " })).rejects.toMatchObject({
      kind: "invalid_input",
    });

    // empty cacheId
    await expect(client.set("  ", base)).rejects.toThrow(/cacheId/);

    expect(fetchCalls).toBe(0);

    // onlyIfNew: false paired with ifRevision: 2 IS valid and fires the request
    const ok = await client.set(CID, { ...base, onlyIfNew: false, ifRevision: 2 });
    expect(ok.stored).toBe(true);
    expect(fetchCalls).toBe(1);
  });

  it("should expose accurate isRetryable() and isDegradable() across all ErrorKind values", () => {
    const cases: Array<[ErrorKind, number, boolean, boolean]> = [
      ["unavailable", 503, true, true],
      ["rate_limited", 429, true, true],
      ["deadline_exceeded", 504, false, true],
      ["invalid_input", 400, false, false],
      ["unauthorized", 401, false, false],
      ["forbidden", 403, false, false],
      ["not_found", 404, false, false],
      ["method_not_allowed", 405, false, false],
      ["conflict", 409, false, false],
      ["payload_too_large", 413, false, false],
      ["wrong_region", 421, false, false],
      ["internal", 500, false, true],
    ];

    for (const [kind, status, retryable, degradable] of cases) {
      const err = new SemcacheError({ kind, status, detail: "test" });
      expect(err.isRetryable()).toBe(retryable);
      expect(err.isDegradable()).toBe(degradable);
    }
  });

  it("should retry 429/503 honoring Retry-After, stop on AbortSignal, reject redirects, and never retry conditional sets", async () => {
    const now = 1_700_000_000_000;
    expect(parseRetryAfterMs("3", now)).toBe(3000);
    expect(parseRetryAfterMs(new Date(now + 4000).toUTCString(), now)).toBe(4000);
    expect(parseRetryAfterMs("bogus", now)).toBeUndefined();
    expect(parseRetryAfterMs("   ", now)).toBeUndefined();
    expect(parseRetryAfterMs(null, now)).toBeUndefined();

    let getCalls = 0;
    let condCalls = 0;
    let redirectCalls = 0;
    let seenRedirectMode: RequestRedirect | undefined;

    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      apiKey: "semc_test",
      retry: { maxAttempts: 3, initialBackoffMs: 5, maxBackoffMs: 20 },
      fetch: async (input, init) => {
        seenRedirectMode = init?.redirect;
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (url.endsWith("/get")) {
          if (body.question === "redirect") {
            redirectCalls++;
            return new Response(null, {
              status: 302,
              headers: { location: "https://evil.example.com", "x-request-id": "req-redir" },
            });
          }
          getCalls++;
          if (getCalls === 1) {
            return problemResp({ kind: "rate_limited", detail: "slow" }, 429, { "retry-after": "0" });
          }
          if (getCalls === 2) {
            return problemResp({ kind: "unavailable", detail: "booting" }, 503);
          }
          return jsonResp({
            cache_id: CID,
            encrypted: false,
            candidates: [],
            reason: "no_entries",
          });
        }
        condCalls++;
        return problemResp({ kind: "unavailable", detail: "ambiguous" }, 503);
      },
    });

    // Retry succeeds on attempt 3
    const got = await client.get(CID, { bundleId: "b1", bundleVersion: "v1", question: "Q?" });
    expect(got.reason).toBe("no_entries");
    expect(getCalls).toBe(3);
    expect(seenRedirectMode).toBe("manual");

    // Redirects are rejected immediately without following or retrying
    await expect(
      client.get(CID, { bundleId: "b1", question: "redirect" }),
    ).rejects.toMatchObject({ kind: "internal", status: 302, requestId: "req-redir" });
    expect(redirectCalls).toBe(1);

    // Conditional sets (onlyIfNew, ifMatch, ifRevision) must NEVER retry
    for (const cond of [
      { onlyIfNew: true },
      { ifMatch: "etag-1" },
      { ifRevision: 1 },
    ]) {
      const before = condCalls;
      await expect(
        client.set(CID, { bundleId: "b1", question: "Q?", answer: "A", ...cond }),
      ).rejects.toMatchObject({ kind: "unavailable", status: 503 });
      expect(condCalls - before).toBe(1);
    }

    // Pre-aborted AbortSignal rejects without calling fetch
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      client.get(CID, { bundleId: "b1", question: "Q?" }, { signal: preAborted.signal }),
    ).rejects.toMatchObject({ kind: "deadline_exceeded" });

    // Abort mid-backoff sleep cancels immediately
    const midBackoff = new AbortController();
    let backoffCalls = 0;
    const slowClient = new SemcacheClient({
      endpoint: "http://localhost:8080",
      retry: { maxAttempts: 3, initialBackoffMs: 500, maxBackoffMs: 500 },
      fetch: async () => {
        backoffCalls++;
        setTimeout(() => midBackoff.abort(), 15);
        return problemResp({ kind: "rate_limited", detail: "wait" }, 429, { "retry-after": "1" });
      },
    });
    await expect(
      slowClient.get(CID, { bundleId: "b1", question: "Q?" }, { signal: midBackoff.signal }),
    ).rejects.toMatchObject({ kind: "deadline_exceeded" });
    expect(backoffCalls).toBe(1);
  });

  it("should resolve default/regional endpoints, validate constructor options, and decode RFC 9457 / 421 errors", async () => {
    expect(DEFAULT_ENDPOINT).toBe("https://api.semcache.io");
    expect(regionalEndpoint("eu-central-1")).toBe("https://eu-central-1.api.semcache.io");
    expect(() => regionalEndpoint("EU_CENTRAL_1")).toThrow();
    expect(() => regionalEndpoint("eu--central")).toThrow();
    expect(() => new SemcacheClient({ endpoint: "https://api.semcache.io", region: "eu-central-1" })).toThrow(
      /not both/,
    );
    expect(() => new SemcacheClient({ endpoint: "ftp://bad.local" })).toThrow();
    expect(() => new SemcacheClient({ callTimeoutMs: 0 })).toThrow();
    expect(() => new SemcacheClient({ getTimeoutMs: Number.NaN })).toThrow();
    expect(() => new SemcacheClient({ retry: { maxAttempts: 0 } })).toThrow();
    expect(() => new SemcacheClient({ retry: { initialBackoffMs: -1 } })).toThrow();
    expect(() => new SemcacheClient({ retry: { initialBackoffMs: 100, maxBackoffMs: 50 } })).toThrow();

    const seenUrls: string[] = [];
    let mode: "ok" | "wrong_region" | "array_fields" | "map_fields" | "bad_json_502" | "plain_405" = "ok";
    let calls = 0;

    const regionalClient = new SemcacheClient({
      region: "us-east-1",
      apiKey: "semc_test",
      retry: { maxAttempts: 3, initialBackoffMs: 1, maxBackoffMs: 5 },
      fetch: async (input) => {
        calls++;
        seenUrls.push(String(input));
        if (mode === "wrong_region") {
          return problemResp(
            {
              type: "https://semcache.io/problems/wrong_region",
              title: "Wrong region",
              status: 421,
              kind: "wrong_region",
              detail: "Hosted in eu-central-1",
              region: "eu-central-1",
              endpoint: "https://eu-central-1.api.semcache.io",
              request_id: "req-421",
            },
            421,
          );
        }
        if (mode === "array_fields") {
          return problemResp(
            {
              kind: "invalid_input",
              detail: "validation failed",
              fields: [
                { field: "question", message: "must not be empty" },
                { field: "k", message: "must be >= 1" },
              ],
              request_id: "req-arr",
            },
            400,
          );
        }
        if (mode === "map_fields") {
          return problemResp(
            {
              title: "Bad Request",
              fields: { question: "empty" },
              retry_after_ms: 250,
              request_id: "req-map",
            },
            400,
          );
        }
        if (mode === "bad_json_502") {
          return new Response("{broken", {
            status: 502,
            headers: { "content-type": "application/json", "x-request-id": "hdr-502" },
          });
        }
        if (mode === "plain_405") {
          return new Response("Method Not Allowed", { status: 405 });
        }
        return jsonResp({ cache_id: CID, encrypted: false, candidates: [] });
      },
    });

    await regionalClient.get(CID, { bundleId: "b1", question: "Q?" });
    expect(seenUrls[0]).toBe(`https://us-east-1.api.semcache.io/v1/caches/${CID}/get`);

    mode = "wrong_region";
    calls = 0;
    await expect(regionalClient.get(CID, { bundleId: "b1", question: "Q?" })).rejects.toMatchObject({
      kind: "wrong_region",
      status: 421,
      region: "eu-central-1",
      endpoint: "https://eu-central-1.api.semcache.io",
      requestId: "req-421",
    });
    expect(calls).toBe(1);

    mode = "array_fields";
    await expect(regionalClient.get(CID, { bundleId: "b1", question: "" })).rejects.toMatchObject({
      kind: "invalid_input",
      requestId: "req-arr",
      fields: [
        { field: "question", message: "must not be empty" },
        { field: "k", message: "must be >= 1" },
      ],
    });

    mode = "map_fields";
    await expect(regionalClient.get(CID, { bundleId: "b1", question: "" })).rejects.toMatchObject({
      kind: "invalid_input",
      detail: "Bad Request",
      retryAfterMs: 250,
      requestId: "req-map",
      fields: [{ field: "question", message: "empty" }],
    });

    mode = "bad_json_502";
    const singleTryClient = new SemcacheClient({
      endpoint: "http://localhost:8080",
      retry: { maxAttempts: 1 },
      fetch: async () =>
        new Response("{broken", {
          status: 502,
          headers: { "content-type": "application/json", "x-request-id": "hdr-502" },
        }),
    });
    await expect(singleTryClient.get(CID, { bundleId: "b1", question: "Q?" })).rejects.toMatchObject({
      kind: "unavailable",
      status: 502,
      requestId: "hdr-502",
    });

    mode = "plain_405";
    await expect(regionalClient.get(CID, { bundleId: "b1", question: "Q?" })).rejects.toMatchObject({
      kind: "method_not_allowed",
      status: 405,
    });
  });

  it("should encrypt/decrypt transparently on omitted bundleVersion, listEntries, and diff", async () => {
    const ring = new Keyring(Keyring.generateKey());
    let storedCiphertext = "";
    const diffCipherV1 = encodeBase64(
      await encryptAnswer(
        ring,
        { cacheId: CID, bundleId: "b1", bundleVersion: "v1", question: "Q?" },
        "Same answer",
      ),
    );
    const diffCipherV2 = encodeBase64(
      await encryptAnswer(
        ring,
        { cacheId: CID, bundleId: "b1", bundleVersion: "v2", question: "Q?" },
        "Same answer",
      ),
    );

    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      keyring: ring,
      fetch: async (input, init) => {
        const op = String(input).split("/").pop()!;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (op === "set") {
          expect(body.bundle_version).toBeUndefined();
          expect(body.answer_encrypted).toBe(true);
          expect(body.answer).not.toBe("top-secret");
          storedCiphertext = String(body.answer);
          return jsonResp({ cache_id: CID, stored: true, etag: "aa".repeat(32), revision: 1 });
        }
        if (op === "get") {
          return jsonResp({
            cache_id: CID,
            encrypted: true,
            candidates: [
              {
                question: "Q?",
                answer: storedCiphertext,
                etag: "aa".repeat(32),
                revision: 1,
                probability: 1,
                matched_by: "exact_text",
              },
              {
                question: "Corrupt?",
                answer: "!!!not-valid-base64!!!",
                etag: "bb".repeat(32),
                revision: 1,
                probability: 0.9,
                matched_by: "meaning",
              },
            ],
          });
        }
        if (op === "entries") {
          return jsonResp({
            cache_id: CID,
            encrypted: true,
            items: [
              {
                id: "01960000-0000-7000-8000-000000000010",
                bundle_id: "b1",
                bundle_version: DEFAULT_BUNDLE_VERSION,
                question: "Q?",
                answer: storedCiphertext,
                answer_bytes: storedCiphertext.length,
                etag: "aa".repeat(32),
                revision: 1,
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-01T00:00:00Z",
              },
              {
                id: "01960000-0000-7000-8000-000000000011",
                bundle_id: "b1",
                bundle_version: DEFAULT_BUNDLE_VERSION,
                question: "Bad?",
                answer: "!!!corrupt!!!",
                answer_bytes: 13,
                etag: "bb".repeat(32),
                revision: 1,
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-01T00:00:00Z",
              },
            ],
          });
        }
        return jsonResp({
          cache_id: CID,
          encrypted: true,
          question: "Q?",
          from: {
            bundle_version: "v1",
            candidate: {
              question: "Q?",
              answer: diffCipherV1,
              etag: "11".repeat(32),
              revision: 1,
              probability: 1,
              matched_by: "exact_text",
            },
          },
          to: {
            bundle_version: "v2",
            candidate: {
              question: "Q?",
              answer: diffCipherV2,
              etag: "22".repeat(32),
              revision: 1,
              probability: 1,
              matched_by: "exact_text",
            },
          },
          answer_changed: true, // server saw different ciphertexts; SDK must recompute after decrypt!
        });
      },
    });

    await client.set(CID, { bundleId: "b1", question: "Q?", answer: "top-secret" });

    const got = await client.get(CID, { bundleId: "b1", question: "Q?" });
    expect(got.candidates).toHaveLength(1);
    expect(got.candidates[0]?.answer).toBe("top-secret");

    const gotExplicitDefault = await client.get(CID, {
      bundleId: "b1",
      bundleVersion: DEFAULT_BUNDLE_VERSION,
      question: "Q?",
    });
    expect(gotExplicitDefault.candidates[0]?.answer).toBe("top-secret");

    const entries = await client.listEntries(CID, { includeAnswers: true });
    expect(entries.items[0]?.answer).toBe("top-secret");
    expect(entries.items[1]?.answer).toBeUndefined();

    const diff = await client.diff(CID, {
      bundleId: "b1",
      fromVersion: "v1",
      toVersion: "v2",
      question: "Q?",
    });
    expect(diff.from.candidate?.answer).toBe("Same answer");
    expect(diff.to.candidate?.answer).toBe("Same answer");
    expect(diff.answerChanged).toBe(false);
  });

  it("should auto-paginate iterEntries, iterBundles, and iterBundleVersions and stop on empty/repeated cursor or AbortSignal", async () => {
    const entryPages: Record<string, { items: Array<Record<string, unknown>>; next_cursor?: string }> = {
      "": {
        items: [
          {
            id: "1",
            bundle_id: "b1",
            bundle_version: "v1",
            question: "Q1?",
            answer_bytes: 2,
            etag: "e1",
            revision: 1,
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
          {
            id: "2",
            bundle_id: "b1",
            bundle_version: "v1",
            question: "Q2?",
            answer_bytes: 2,
            etag: "e2",
            revision: 1,
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
        ],
        next_cursor: "c2",
      },
      c2: {
        items: [], // sparse empty page with continuation cursor
        next_cursor: "c3",
      },
      c3: {
        items: [
          {
            id: "3",
            bundle_id: "b1",
            bundle_version: "v1",
            question: "Q3?",
            answer_bytes: 2,
            etag: "e3",
            revision: 1,
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
        ],
        next_cursor: "", // empty cursor terminates cleanly
      },
    };

    let bundleFetches = 0;
    let versionFetches = 0;
    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      fetch: async (input, init) => {
        const op = String(input).split("/").pop()!;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const cursor = typeof body.cursor === "string" ? body.cursor : "";
        if (op === "entries") {
          const p = entryPages[cursor] ?? { items: [] };
          return jsonResp({ cache_id: CID, encrypted: false, ...p });
        }
        if (op === "bundles") {
          bundleFetches++;
          // Intentionally cycle cursor c1 -> c2 -> c1 to verify loop guard
          if (cursor === "") {
            return jsonResp({
              items: [{ bundle_id: "b1", created_at: "2026-01-01T00:00:00Z", version_count: 1, entry_count: 1 }],
              next_cursor: "c1",
            });
          }
          if (cursor === "c1") {
            return jsonResp({
              items: [{ bundle_id: "b2", created_at: "2026-01-01T00:00:00Z", version_count: 1, entry_count: 1 }],
              next_cursor: "c2",
            });
          }
          return jsonResp({
            items: [{ bundle_id: "b3", created_at: "2026-01-01T00:00:00Z", version_count: 1, entry_count: 1 }],
            next_cursor: "c1", // repeated cursor must terminate!
          });
        }
        versionFetches++;
        if (cursor === "") {
          return jsonResp({
            items: [{ bundle_version: "v1", first_seen_at: "2026-01-01T00:00:00Z" }],
            next_cursor: "v-page-2",
          });
        }
        return jsonResp({
          items: [{ bundle_version: "v2", previous_version: "v1", first_seen_at: "2026-01-02T00:00:00Z" }],
          next_cursor: "v-page-2", // immediate self-repeat cursor must terminate!
        });
      },
    });

    const entryIds: string[] = [];
    for await (const e of client.iterEntries(CID)) {
      entryIds.push(e.id);
    }
    expect(entryIds).toEqual(["1", "2", "3"]);

    const bundleIds: string[] = [];
    for await (const b of client.iterBundles(CID)) {
      bundleIds.push(b.bundleId);
    }
    expect(bundleIds).toEqual(["b1", "b2", "b3"]);
    expect(bundleFetches).toBe(3);

    const versions: string[] = [];
    for await (const v of client.iterBundleVersions(CID, { bundleId: "b1" })) {
      versions.push(v.bundleVersion);
    }
    expect(versions).toEqual(["v1", "v2"]);
    expect(versionFetches).toBe(2);

    // AbortSignal stops iteration before fetching page 2
    const ctrl = new AbortController();
    let abortedFetches = 0;
    const abortClient = new SemcacheClient({
      endpoint: "http://localhost:8080",
      fetch: async () => {
        abortedFetches++;
        return jsonResp({
          cache_id: CID,
          encrypted: false,
          items: [
            {
              id: "1",
              bundle_id: "b1",
              bundle_version: "v1",
              question: "Q1?",
              answer_bytes: 2,
              etag: "e1",
              revision: 1,
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
            },
          ],
          next_cursor: "page-2",
        });
      },
    });

    const collected: string[] = [];
    await expect(async () => {
      for await (const item of abortClient.iterEntries(CID, {}, { signal: ctrl.signal })) {
        collected.push(item.id);
        ctrl.abort();
      }
    }).rejects.toMatchObject({ kind: "deadline_exceeded" });
    expect(collected).toEqual(["1"]);
    expect(abortedFetches).toBe(1);
  });

  it("should enforce bounded concurrency and preserve order in deleteBundles", async () => {
    let inFlight = 0;
    let peakInFlight = 0;

    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      retry: { maxAttempts: 1 },
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { bundle_id: string };
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 10));
        inFlight--;
        if (body.bundle_id === "denied") {
          return problemResp({ kind: "forbidden", detail: "no permission" }, 403);
        }
        return jsonResp({ cache_id: CID, deleted: true });
      },
    });

    expect(await client.deleteBundles(CID, [])).toEqual([]);
    await expect(client.deleteBundles(CID, ["a"], { concurrency: 0 })).rejects.toThrow(/concurrency/);

    const ids = ["b1", "denied", "b2", "b3", "b4", "b5"];
    const results = await client.deleteBundles(CID, ids, { concurrency: 2 });
    expect(peakInFlight).toBeLessThanOrEqual(2);
    expect(results.map((r) => r.bundleId)).toEqual(ids);
    expect(results[0]?.deleted).toBe(true);
    expect(results[1]?.error).toBeInstanceOf(SemcacheError);
    expect(results[1]?.error?.kind).toBe("forbidden");
    expect(results[5]?.deleted).toBe(true);
  });

  it("should default to https://api.semcache.io without auth header when omitted, bound retry wait by deadline, and support direct client.getOrSet", async () => {
    const seen: Array<{ url: string; auth?: string }> = [];
    const defaultClient = new SemcacheClient({
      callTimeoutMs: 80,
      getTimeoutMs: 50,
      retry: { maxAttempts: 3, initialBackoffMs: 5, maxBackoffMs: 10 },
      fetch: async (input, init) => {
        const headers = init?.headers as Record<string, string>;
        seen.push({ url: String(input), auth: headers?.authorization });
        const op = String(input).split("/").pop()!;
        if (op === "get") {
          return jsonResp({
            cache_id: CID,
            encrypted: false,
            candidates: [],
            reason: "no_entries",
          });
        }
        return jsonResp({ cache_id: CID, stored: true, etag: "11".repeat(32), revision: 1 });
      },
    });

    const outcome = await defaultClient.getOrSet(
      CID,
      { bundleId: "b1", question: "Q?" },
      async () => ({ answer: "direct-client-answer" }),
    );
    expect(outcome).toEqual({
      hit: false,
      degraded: false,
      answer: "direct-client-answer",
      stored: true,
      etag: "11".repeat(32),
      revision: 1,
    });
    expect(seen[0]?.url).toBe(`https://api.semcache.io/v1/caches/${CID}/get`);
    expect(seen[0]?.auth).toBeUndefined();

    // Retry-After exceeding remaining call deadline throws immediately without sleeping
    let retryAfterCalls = 0;
    const boundedClient = new SemcacheClient({
      endpoint: "http://localhost:8080",
      callTimeoutMs: 100,
      retry: { maxAttempts: 3, initialBackoffMs: 10, maxBackoffMs: 50 },
      fetch: async () => {
        retryAfterCalls++;
        return problemResp({ kind: "rate_limited", detail: "slow down" }, 429, {
          "retry-after": "60",
        });
      },
    });
    const started = Date.now();
    await expect(
      boundedClient.get(CID, { bundleId: "b1", question: "Q?" }),
    ).rejects.toMatchObject({ kind: "rate_limited", retryAfterMs: 60_000 });
    expect(retryAfterCalls).toBe(1);
    expect(Date.now() - started).toBeLessThan(200);
  });

  it("should respect initial cursor and abort between items during pagination", async () => {
    const seenCursors: Array<string | undefined> = [];
    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { cursor?: string };
        seenCursors.push(body.cursor);
        return jsonResp({
          cache_id: CID,
          encrypted: false,
          items: [
            {
              id: "a",
              bundle_id: "b1",
              bundle_version: "v1",
              question: "Q1?",
              answer_bytes: 1,
              etag: "1",
              revision: 1,
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
            },
            {
              id: "b",
              bundle_id: "b1",
              bundle_version: "v1",
              question: "Q2?",
              answer_bytes: 1,
              etag: "2",
              revision: 1,
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
            },
          ],
          next_cursor: "next-after-resume",
        });
      },
    });

    const ctrl = new AbortController();
    const collected: string[] = [];
    await expect(async () => {
      for await (const item of client.iterEntries(CID, { cursor: "resume-0" }, { signal: ctrl.signal })) {
        collected.push(item.id);
        ctrl.abort();
      }
    }).rejects.toMatchObject({ kind: "deadline_exceeded" });

    expect(seenCursors).toEqual(["resume-0"]);
    expect(collected).toEqual(["a"]);
  });

  it("should never send a threshold property on the wire for get or diff and omit threshold fields from responses", async () => {
    const sent: Array<{ op: string; body: Record<string, unknown> }> = [];
    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      fetch: async (input, init) => {
        const op = String(input).split("/").pop()!;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        sent.push({ op, body });
        if (op === "get") {
          return jsonResp({
            cache_id: CID,
            encrypted: false,
            candidates: [],
            reason: "no_entries",
          });
        }
        if (op === "diff") {
          return jsonResp({
            cache_id: CID,
            encrypted: false,
            question: "Q?",
            from: { bundle_version: "v1", reason: "no_entries" },
            to: { bundle_version: "v2", reason: "no_entries" },
          });
        }
        return jsonResp({ cache_id: CID, stored: true, etag: "aa".repeat(32), revision: 1 });
      },
    });

    const getRes = await client.get(
      CID,
      {
        bundleId: "b1",
        bundleVersion: "v1",
        question: "Q?",
        k: 2,
        consistent: true,
        ...({ threshold: 0.9 } as Record<string, unknown>),
      } as Parameters<SemcacheClient["get"]>[1],
    );
    const diffRes = await client.diff(
      CID,
      {
        bundleId: "b1",
        fromVersion: "v1",
        toVersion: "v2",
        question: "Q?",
        ...({ threshold: 0.9 } as Record<string, unknown>),
      } as Parameters<SemcacheClient["diff"]>[1],
    );

    const bundle = client.cache(CID).bundle("b1", "v1");
    await bundle.get("Q?", {
      k: 1,
      consistent: true,
      ...({ threshold: 0.85 } as Record<string, unknown>),
    } as Parameters<typeof bundle.get>[1]);
    await bundle.diff(
      "v1",
      "v2",
      "Q?",
      ({ threshold: 0.85 } as Record<string, unknown>) as Parameters<typeof bundle.diff>[3],
    );
    await bundle.getOrSet(
      "Q?",
      async () => ({ answer: "A", cacheable: false }),
      ({ threshold: 0.85 } as Record<string, unknown>) as Parameters<typeof bundle.getOrSet>[2],
    );

    const getAndDiffCalls = sent.filter((c) => c.op === "get" || c.op === "diff");
    expect(getAndDiffCalls).toHaveLength(5);
    for (const call of getAndDiffCalls) {
      expect("threshold" in call.body).toBe(false);
    }

    expect("thresholdApplied" in getRes).toBe(false);
    expect("threshold" in diffRes).toBe(false);
  });

  it("should follow verified 421 wrong_region redirects when followRegionRedirects is enabled and cache per cacheId", async () => {
    const urls: string[] = [];
    const client = new SemcacheClient({
      endpoint: "https://api.semcache.io",
      apiKey: "semc_test",
      followRegionRedirects: true,
      retry: { maxAttempts: 2, initialBackoffMs: 1, maxBackoffMs: 5 },
      fetch: async (input) => {
        const url = String(input);
        urls.push(url);
        if (url.startsWith("https://api.semcache.io/")) {
          return problemResp(
            {
              type: "https://semcache.io/problems/wrong_region",
              title: "Wrong region",
              status: 421,
              kind: "wrong_region",
              detail: "Hosted in eu-central-1",
              region: "eu-central-1",
              endpoint: "https://eu-central-1.api.semcache.io/",
              request_id: "req-421-redirect",
            },
            421,
          );
        }
        if (url.endsWith("/set")) {
          return jsonResp({ cache_id: CID, stored: true, etag: "ee".repeat(32), revision: 1 });
        }
        return jsonResp({ cache_id: CID, encrypted: false, candidates: [], reason: "no_entries" });
      },
    });

    // First call hits global endpoint -> 421 -> retries once against eu-central-1 and caches it.
    const getRes = await client.get(CID, { bundleId: "b1", question: "Q?" });
    expect(getRes.candidates).toEqual([]);
    // Second call (including conditional set with retryable=false) goes straight to eu-central-1.
    const setRes = await client.set(CID, {
      bundleId: "b1",
      question: "Q?",
      answer: "A",
      onlyIfNew: true,
    });
    expect(setRes.stored).toBe(true);
    expect(urls).toEqual([
      `https://api.semcache.io/v1/caches/${CID}/get`,
      `https://eu-central-1.api.semcache.io/v1/caches/${CID}/get`,
      `https://eu-central-1.api.semcache.io/v1/caches/${CID}/set`,
    ]);

    // Conditional set on a brand-new cacheId also follows a single 421 redirect even with retryable=false.
    const cid2 = "0195f111-1111-7111-8111-111111111111";
    const condUrls: string[] = [];
    const condClient = new SemcacheClient({
      endpoint: "https://api.staging.semcache.io",
      apiKey: "semc_test",
      followRegionRedirects: true,
      retry: { maxAttempts: 1 },
      fetch: async (input) => {
        const url = String(input);
        condUrls.push(url);
        if (url.startsWith("https://api.staging.semcache.io/")) {
          return problemResp(
            {
              status: 421,
              kind: "wrong_region",
              detail: "Hosted in us-east-1",
              region: "us-east-1",
              endpoint: "https://us-east-1.api.staging.semcache.io",
            },
            421,
          );
        }
        return jsonResp({ cache_id: cid2, stored: true, etag: "ff".repeat(32), revision: 1 });
      },
    });
    const condRes = await condClient.set(cid2, {
      bundleId: "b1",
      question: "Q?",
      answer: "A",
      onlyIfNew: true,
    });
    expect(condRes.stored).toBe(true);
    expect(condUrls).toEqual([
      `https://api.staging.semcache.io/v1/caches/${cid2}/set`,
      `https://us-east-1.api.staging.semcache.io/v1/caches/${cid2}/set`,
    ]);
  });

  it("should reject untrusted 421 redirect targets and stop after a single hop without looping", async () => {
    const untrustedTargets = [
      "https://evil.example.com",
      "https://api.semcache.io.evil.com",
      "http://eu-central-1.api.semcache.io",
      "https://user:pass@eu-central-1.api.semcache.io",
      "https://eu-central-1.api.semcache.io:8443",
      "https://eu-central-1.api.semcache.io/extra",
      "https://eu-central-1.api.staging.semcache.io",
    ];
    for (const badTarget of untrustedTargets) {
      let calls = 0;
      const client = new SemcacheClient({
        endpoint: "https://api.semcache.io",
        apiKey: "semc_test",
        followRegionRedirects: true,
        fetch: async () => {
          calls++;
          return problemResp(
            {
              status: 421,
              kind: "wrong_region",
              detail: "Bad redirect",
              endpoint: badTarget,
            },
            421,
          );
        },
      });
      await expect(client.get(CID, { bundleId: "b1", question: "Q?" })).rejects.toMatchObject({
        kind: "wrong_region",
        status: 421,
      });
      expect(calls, `expected 1 call for untrusted target ${badTarget}`).toBe(1);
    }

    // Loop guard: if the redirected region ALSO returns 421, fail immediately and evict stale cache entry.
    const loopUrls: string[] = [];
    const loopClient = new SemcacheClient({
      endpoint: "https://api.semcache.io",
      apiKey: "semc_test",
      followRegionRedirects: true,
      fetch: async (input) => {
        const url = String(input);
        loopUrls.push(url);
        const nextEndpoint = url.startsWith("https://eu-central-1.")
          ? "https://us-east-1.api.semcache.io"
          : "https://eu-central-1.api.semcache.io";
        return problemResp(
          {
            status: 421,
            kind: "wrong_region",
            detail: "Still wrong region",
            endpoint: nextEndpoint,
          },
          421,
        );
      },
    });
    await expect(loopClient.get(CID, { bundleId: "b1", question: "Q?" })).rejects.toMatchObject({
      kind: "wrong_region",
      status: 421,
    });
    expect(loopUrls).toEqual([
      `https://api.semcache.io/v1/caches/${CID}/get`,
      `https://eu-central-1.api.semcache.io/v1/caches/${CID}/get`,
    ]);
  });

  it("should normalize JSON null optional wire fields to undefined and resolve globalThis.fetch dynamically", async () => {
    const originalFetch = globalThis.fetch;
    const client = new SemcacheClient({
      endpoint: "https://api.semcache.io",
      apiKey: "semc_test",
    });
    try {
      globalThis.fetch = (async () =>
        jsonResp({
          cache_id: CID,
          encrypted: false,
          reason: null,
          candidates: [
            {
              question: "Q?",
              answer: "A",
              etag: "ee".repeat(32),
              revision: 2,
              probability: 1.0,
              matched_by: "exact_text",
            },
          ],
        })) as unknown as typeof fetch;

      const res = await client.get(CID, { bundleId: "b1", question: "Q?" });
      expect(res.reason).toBeUndefined();
      expect(res.candidates[0]?.revision).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("should send stable Idempotency-Key across mutation retries, map 408/422, skip 504 retries, and wrap malformed 2xx JSON", async () => {
    const readHeader = (headers: HeadersInit | undefined, name: string): string | undefined => {
      if (!headers) return undefined;
      const target = name.toLowerCase();
      if (headers instanceof Headers) return headers.get(target) ?? undefined;
      if (Array.isArray(headers)) {
        return headers.find(([k]) => k.toLowerCase() === target)?.[1];
      }
      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === target) return v;
      }
      return undefined;
    };

    const seenKeys: Record<string, string[]> = { set: [], delete: [], "delete-bundle": [] };
    let opAttempt = 0;

    const retryClient = new SemcacheClient({
      endpoint: "http://localhost:8080",
      apiKey: "semc_test",
      retry: { maxAttempts: 3, initialBackoffMs: 1, maxBackoffMs: 5 },
      fetch: async (input, init) => {
        const op = String(input).split("/").pop()!;
        const key = readHeader(init?.headers, "Idempotency-Key");
        if (op in seenKeys && key) {
          seenKeys[op]!.push(key);
        }
        opAttempt++;
        if (opAttempt === 1) {
          return problemResp({ kind: "unavailable", detail: "retry me" }, 503);
        }
        if (op === "set") {
          return jsonResp({ cache_id: CID, stored: true, etag: "aa".repeat(32), revision: 1 });
        }
        return jsonResp({ cache_id: CID, deleted: true });
      },
    });

    opAttempt = 0;
    await retryClient.set(CID, { bundleId: "b1", question: "Q?", answer: "A" });
    opAttempt = 1; // succeed immediately on second distinct set
    await retryClient.set(CID, { bundleId: "b1", question: "Q2?", answer: "A2" });

    opAttempt = 0;
    await retryClient.delete(CID, { bundleId: "b1", question: "Q?" });

    opAttempt = 0;
    await retryClient.deleteBundle(CID, "b1");

    expect(seenKeys.set).toHaveLength(3);
    expect(seenKeys.set![0]).toBe(seenKeys.set![1]);
    expect(seenKeys.set![2]).not.toBe(seenKeys.set![0]);
    expect(seenKeys.delete).toHaveLength(2);
    expect(seenKeys.delete![0]).toBe(seenKeys.delete![1]);
    expect(seenKeys["delete-bundle"]).toHaveLength(2);
    expect(seenKeys["delete-bundle"]![0]).toBe(seenKeys["delete-bundle"]![1]);

    // 408 / 504 -> deadline_exceeded (never retried, still degradable); 500 -> internal (degradable); 422 -> invalid_input
    for (const [status, expectedKind, degradable] of [
      [408, "deadline_exceeded", true],
      [504, "deadline_exceeded", true],
      [500, "internal", true],
      [422, "invalid_input", false],
    ] as const) {
      let calls = 0;
      const errClient = new SemcacheClient({
        endpoint: "http://localhost:8080",
        retry: { maxAttempts: 3, initialBackoffMs: 1, maxBackoffMs: 5 },
        fetch: async () => {
          calls++;
          return new Response("err", { status });
        },
      });
      let caught: SemcacheError | undefined;
      try {
        await errClient.get(CID, { bundleId: "b1", question: "Q?" });
      } catch (e) {
        caught = e as SemcacheError;
      }
      expect(caught).toBeInstanceOf(SemcacheError);
      expect(caught?.kind).toBe(expectedKind);
      expect(caught?.status).toBe(status);
      expect(caught?.isRetryable()).toBe(false);
      expect(caught?.isDegradable()).toBe(degradable);
      expect(calls).toBe(1);
    }

    // Malformed 2xx JSON, non-object payload, or missing candidates array -> SemcacheError(internal, 500)
    for (const rawBody of ["{broken", "[]", "{}"]) {
      let calls = 0;
      const badJsonClient = new SemcacheClient({
        endpoint: "http://localhost:8080",
        retry: { maxAttempts: 3, initialBackoffMs: 1, maxBackoffMs: 5 },
        fetch: async () => {
          calls++;
          return new Response(rawBody, {
            status: 200,
            headers: { "content-type": "application/json", "x-request-id": "req-bad-2xx" },
          });
        },
      });
      await expect(badJsonClient.get(CID, { bundleId: "b1", question: "Q?" })).rejects.toMatchObject({
        kind: "internal",
        status: 500,
      });
      expect(calls).toBe(1);
    }
  });

  it("should enforce fail-closed encryption contract, keyring: null opt-out, undecryptableCount, fractional timeoutMs, and User-Agent", async () => {
    let serverEncrypted = true;
    const seenUserAgents: string[] = [];
    const seenQuestions: string[] = [];

    const ring = new Keyring(Keyring.generateKey());
    const otherRing = new Keyring(Keyring.generateKey());

    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      apiKey: "semc_test",
      getTimeoutMs: 1500.5,
      callTimeoutMs: 2500.25,
      keyring: ring,
      fetch: async (input, init) => {
        const headers = init?.headers as Record<string, string>;
        if (headers["user-agent"]) seenUserAgents.push(headers["user-agent"]);
        const op = String(input).split("/").pop()!;
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (typeof body.question === "string") seenQuestions.push(body.question);

        if (op === "get") {
          return jsonResp({
            cache_id: CID,
            encrypted: serverEncrypted,
            candidates: [
              {
                question: String(body.question),
                answer: serverEncrypted ? "bad-ciphertext-b64" : "plaintext-answer",
                etag: "e1",
                revision: 1,
                probability: 1,
                matched_by: "exact_text",
              },
            ],
          });
        }
        if (op === "diff") {
          return jsonResp({
            cache_id: CID,
            encrypted: serverEncrypted,
            question: String(body.question),
            from: {
              bundle_version: "v1",
              candidate: {
                question: String(body.question),
                answer: serverEncrypted ? "bad-ciphertext-b64" : "plain-1",
                etag: "e1",
                revision: 1,
                probability: 1,
                matched_by: "exact_text",
              },
            },
            to: { bundle_version: "v2", reason: "no_entries" },
          });
        }
        if (op === "entries") {
          return jsonResp({
            cache_id: CID,
            encrypted: serverEncrypted,
            items: [
              {
                id: "1",
                bundle_id: "b1",
                bundle_version: "v1",
                question: "Q?",
                answer: body.include_answers ? (serverEncrypted ? "bad-b64" : "plain") : undefined,
                answer_bytes: 5,
                etag: "e1",
                revision: 1,
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-01T00:00:00Z",
              },
            ],
          });
        }
        return jsonResp({ cache_id: CID, stored: true, etag: "e1", revision: 1 });
      },
    });

    // 1. Fractional timeoutMs works without RangeError + sends default User-Agent + strips Cc control chars + reports undecryptableCount
    const gotWrongKey = await client.get(
      CID,
      { bundleId: "b1", question: "What\u0000 is\u0007 Q?\n\t\u007f" },
      { timeoutMs: 250.75, keyring: otherRing },
    );
    expect(seenQuestions[0]).toBe("What is Q?\n\t");
    expect(seenUserAgents[0]).toBe("@semcache/sdk/0.4.1");
    expect(gotWrongKey.candidates).toEqual([]);
    expect(gotWrongKey.undecryptableCount).toBe(1);

    // 2. Non-string answer rejected client-side before fetch
    await expect(
      client.set(CID, { bundleId: "b1", question: "Q?", answer: null as unknown as string }),
    ).rejects.toMatchObject({ kind: "invalid_input", status: 400 });

    // 3. Invalid timeoutMs rejected cleanly
    await expect(
      client.get(CID, { bundleId: "b1", question: "Q?" }, { timeoutMs: Number.NaN }),
    ).rejects.toMatchObject({ kind: "invalid_input", status: 400 });

    // 4. Encrypted server with keyring: null fails closed on get/diff/listEntries(includeAnswers: true)
    await expect(
      client.get(CID, { bundleId: "b1", question: "Q?" }, { keyring: null }),
    ).rejects.toMatchObject({ kind: "invalid_input", status: 400 });
    await expect(
      client.diff(CID, { bundleId: "b1", fromVersion: "v1", toVersion: "v2", question: "Q?" }, { keyring: null }),
    ).rejects.toMatchObject({ kind: "invalid_input", status: 400 });
    await expect(
      client.listEntries(CID, { includeAnswers: true }, { keyring: null }),
    ).rejects.toMatchObject({ kind: "invalid_input", status: 400 });
    // Metadata-only listEntries succeeds without keyring
    const meta = await client.listEntries(CID, {}, { keyring: null });
    expect(meta.items).toHaveLength(1);

    // 5. Plaintext server rejects when keyring is active, succeeds with CacheHandle({ keyring: null })
    serverEncrypted = false;
    await expect(client.get(CID, { bundleId: "b1", question: "Q?" })).rejects.toMatchObject({
      kind: "invalid_input",
      status: 400,
    });
    const plainHandle = client.cache(CID, { keyring: null });
    const plainGot = await plainHandle.get({ bundleId: "b1", question: "Q?" });
    expect(plainGot.candidates[0]?.answer).toBe("plaintext-answer");

    // 6. Custom userAgent forwarded on requests
    let customUa: string | undefined;
    const customClient = new SemcacheClient({
      endpoint: "http://localhost:8080",
      userAgent: "semcache-mcp/0.4.0",
      fetch: async (_input, init) => {
        customUa = (init?.headers as Record<string, string>)["user-agent"];
        return jsonResp({ global_endpoint: "https://api.semcache.io", regions: [] });
      },
    });
    await customClient.listRegions();
    expect(customUa).toBe("semcache-mcp/0.4.0");
  });

  it("should preserve unavailable and no_match miss reasons on get and diff responses", async () => {
    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      apiKey: "semc_test",
      fetch: async (input) => {
        const op = String(input).split("/").pop();
        if (op === "get") {
          return jsonResp({
            cache_id: CID,
            encrypted: false,
            candidates: [],
            reason: "unavailable",
          });
        }
        return jsonResp({
          cache_id: CID,
          encrypted: false,
          question: "Q?",
          from: { bundle_version: "v1", reason: "unavailable" },
          to: { bundle_version: "v2", reason: "no_match" },
        });
      },
    });

    const got = await client.get(CID, { bundleId: "b1", question: "Q?" });
    expect(got.candidates).toEqual([]);
    expect(got.reason).toBe("unavailable");

    const diff = await client.diff(CID, {
      bundleId: "b1",
      fromVersion: "v1",
      toVersion: "v2",
      question: "Q?",
    });
    expect(diff.from.reason).toBe("unavailable");
    expect(diff.to.reason).toBe("no_match");
    expect(diff.answerChanged).toBeUndefined();
  });

  it("should support guarded delete with ifRevision, reject invalid values, and preserve unguarded callers", async () => {
    const captured: Array<{ body: Record<string, unknown>; idempotencyKey: string | null }> = [];
    let return503 = false;

    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      apiKey: "semc_test",
      retry: { maxAttempts: 3, initialBackoffMs: 5, maxBackoffMs: 10 },
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const headers = new Headers(init?.headers);
        captured.push({ body, idempotencyKey: headers.get("idempotency-key") });
        if (return503) {
          return new Response(JSON.stringify({ kind: "unavailable", detail: "retry later" }), {
            status: 503,
            headers: { "content-type": "application/problem+json" },
          });
        }
        const deleted = body.if_revision !== 99;
        return jsonResp({ cache_id: CID, deleted });
      },
    });

    // Reject invalid ifRevision values before sending any network call.
    const badRevisions: unknown[] = [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      null,
      "2",
      true,
    ];
    for (const bad of badRevisions) {
      await expect(
        client.delete(CID, {
          bundleId: "b1",
          question: "Q?",
          ifRevision: bad as number,
        }),
      ).rejects.toMatchObject({ kind: "invalid_input", status: 400 });
    }
    expect(captured).toHaveLength(0);

    // Unguarded caller omits if_revision and preserves literal Unicode + whitespace IDs.
    const unguarded = await client.delete(CID, {
      bundleId: "  café / policy  ",
      bundleVersion: " v1 / α ",
      question: "  What is the SLA?  ",
    });
    expect(unguarded).toEqual({ cacheId: CID, deleted: true });
    expect(captured).toHaveLength(1);
    expect("if_revision" in captured[0]!.body).toBe(false);
    expect(captured[0]!.body).toEqual({
      bundle_id: "  café / policy  ",
      bundle_version: " v1 / α ",
      question: "  What is the SLA?  ",
    });
    expect(captured[0]!.idempotencyKey).toBeTruthy();

    // Guarded delete sends exact safe integer if_revision and returns deleted: false on stale with no unguarded retry.
    const stale = await client.delete(CID, {
      bundleId: "  café / policy  ",
      bundleVersion: " v1 / α ",
      question: "  What is the SLA?  ",
      ifRevision: 99,
    });
    expect(stale).toEqual({ cacheId: CID, deleted: false });
    expect(captured).toHaveLength(2);
    expect(captured[1]!.body).toEqual({
      bundle_id: "  café / policy  ",
      bundle_version: " v1 / α ",
      question: "  What is the SLA?  ",
      if_revision: 99,
    });

    // Exact MAX_SAFE_INTEGER is preserved without rounding.
    const maxSafe = await client.delete(CID, {
      bundleId: "b1",
      question: "Q?",
      ifRevision: Number.MAX_SAFE_INTEGER,
    });
    expect(maxSafe.deleted).toBe(true);
    expect(captured[2]!.body.if_revision).toBe(Number.MAX_SAFE_INTEGER);

    // Guarded delete never retries automatically on transient 503.
    return503 = true;
    await expect(
      client.delete(CID, { bundleId: "b1", question: "Q?", ifRevision: 3 }),
    ).rejects.toMatchObject({ kind: "unavailable", status: 503 });
    expect(captured).toHaveLength(4);
    expect(captured[3]!.body.if_revision).toBe(3);
  });
});
