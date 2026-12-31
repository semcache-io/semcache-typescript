import { generateText, wrapLanguageModel } from "ai";
import type { LanguageModelV4, LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { semcacheMiddleware } from "../../src/ai-sdk.js";
import { SemcacheClient, SemcacheError } from "../../src/index.js";

const CACHE_ID = "01960000-0000-7000-8000-000000000001";

function createFakeModel(text: string): LanguageModelV4 {
  return {
    specificationVersion: "v4",
    provider: "fake",
    modelId: "fake-model",
    supportedUrls: {},
    async doGenerate(): Promise<LanguageModelV4GenerateResult> {
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        },
        warnings: [],
      };
    },
    async doStream() {
      throw new Error("not used");
    },
  };
}

describe("semcache-typescript branch-completeness regressions", () => {
  it("should validate each AI SDK TTL layer independently instead of masking invalid values", async () => {
    const client = new SemcacheClient({
      endpoint: "http://127.0.0.1:18080",
      apiKey: "semc_test",
      fetch: async () =>
        new Response(
          JSON.stringify({ cache_id: CACHE_ID, encrypted: false, candidates: [], reason: "no_entries" }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const wrapped = wrapLanguageModel({
      model: createFakeModel("Hello"),
      middleware: semcacheMiddleware({
        cache: client.cache(CACHE_ID),
        resolveContext: () => ({
          bundleId: "docs/faq",
          question: "What is Semcache?",
          // Invalid negative TTL on the higher-precedence resolved layer must NOT be masked by providerOptions.expireAt.
          expireInSeconds: -5,
        }),
      }),
    });

    await expect(
      generateText({
        model: wrapped,
        prompt: "What is Semcache?",
        providerOptions: {
          semcache: {
            expireAt: "2099-01-01T00:00:00Z",
          },
        },
      }),
    ).rejects.toBeInstanceOf(SemcacheError);
  });

  it("should respect retry: false on listEntries and listBundles", async () => {
    let entriesCalls = 0;
    let bundlesCalls = 0;

    const client = new SemcacheClient({
      endpoint: "http://127.0.0.1:18080",
      apiKey: "semc_test",
      retry: { maxAttempts: 3, initialBackoffMs: 1, maxBackoffMs: 2 },
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/entries")) entriesCalls += 1;
        if (url.endsWith("/bundles")) bundlesCalls += 1;
        return new Response(
          JSON.stringify({ kind: "unavailable", status: 503, detail: "overloaded" }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      },
    });

    await expect(client.listEntries(CACHE_ID, {}, { retry: false })).rejects.toBeInstanceOf(
      SemcacheError,
    );
    await expect(client.listBundles(CACHE_ID, {}, { retry: false })).rejects.toBeInstanceOf(
      SemcacheError,
    );
    expect(entriesCalls).toBe(1);
    expect(bundlesCalls).toBe(1);
  });

  it("should reject invalid API keys, validate error kinds, retry mid-body drops, clamp large timeouts, and honor getOrSet retry: false (BB-285..BB-291)", async () => {
    // BB-290: invalid API key fails without echoing secret.
    const secret = "semc_secret_abc\n";
    let caught: unknown;
    try {
      new SemcacheClient({ apiKey: secret });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SemcacheError);
    expect((caught as SemcacheError).kind).toBe("invalid_input");
    expect((caught as SemcacheError).detail).not.toContain("semc_secret_abc");

    // BB-285: unknown kind on 503 stays retryable/degradable (falls back to unavailable).
    let attempts = 0;
    const c503 = new SemcacheClient({
      endpoint: "http://127.0.0.1:18080",
      apiKey: "semc_test",
      retry: { maxAttempts: 2, initialBackoffMs: 1, maxBackoffMs: 2 },
      fetch: async () => {
        attempts += 1;
        return new Response(JSON.stringify({ kind: "Status", detail: "proxy 503" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      },
    });
    await expect(
      c503.get(CACHE_ID, { bundleId: "b1", question: "Q?" }),
    ).rejects.toMatchObject({ kind: "unavailable", status: 503 });
    expect(attempts).toBe(2);

    // BB-287: getOrSet honors retry: false.
    let getOrSetCalls = 0;
    const cNoRetry = new SemcacheClient({
      endpoint: "http://127.0.0.1:18080",
      apiKey: "semc_test",
      retry: { maxAttempts: 3, initialBackoffMs: 1, maxBackoffMs: 2 },
      fetch: async () => {
        getOrSetCalls += 1;
        return new Response(JSON.stringify({ kind: "unavailable", detail: "down" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const degraded = await cNoRetry.getOrSet(
      CACHE_ID,
      { bundleId: "b1", question: "Q?" },
      async () => ({ answer: "live" }),
      { retry: false },
    );
    expect(degraded.hit).toBe(false);
    expect(degraded.degraded).toBe(true);
    expect(getOrSetCalls).toBe(1);

    // BB-288: huge timeout (> 2^32 ms) does not throw RangeError or clamp to 1ms.
    const cHugeTimeout = new SemcacheClient({
      endpoint: "http://127.0.0.1:18080",
      apiKey: "semc_test",
      callTimeoutMs: 5_000_000_000,
      fetch: async () =>
        new Response(
          JSON.stringify({ cache_id: CACHE_ID, encrypted: false, candidates: [], reason: "no_entries" }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const hugeRes = await cHugeTimeout.get(CACHE_ID, { bundleId: "b1", question: "Q?" });
    expect(hugeRes.candidates).toEqual([]);

    // BB-291: mid-body socket drop during resp.text() is retried as unavailable (503).
    let bodyDrops = 0;
    const cDrop = new SemcacheClient({
      endpoint: "http://127.0.0.1:18080",
      apiKey: "semc_test",
      retry: { maxAttempts: 2, initialBackoffMs: 1, maxBackoffMs: 2 },
      fetch: async () => {
        bodyDrops += 1;
        if (bodyDrops === 1) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            text: async () => {
              throw new TypeError("terminated");
            },
          } as unknown as Response;
        }
        return new Response(
          JSON.stringify({ cache_id: CACHE_ID, encrypted: false, candidates: [], reason: "no_entries" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    await cDrop.get(CACHE_ID, { bundleId: "b1", question: "Q?" });
    expect(bodyDrops).toBe(2);
  });

  it("should omit bundle_version on AI SDK middleware when unspecified and reject mistyped providerOptions (BB-284, BB-286)", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const client = new SemcacheClient({
      endpoint: "http://127.0.0.1:18080",
      apiKey: "semc_test",
      fetch: async (input, init) => {
        const url = String(input);
        sentBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        if (url.endsWith("/get")) {
          return new Response(
            JSON.stringify({ cache_id: CACHE_ID, encrypted: false, candidates: [], reason: "no_entries" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ cache_id: CACHE_ID, stored: true, bundle_version: "v2" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const wrapped = wrapLanguageModel({
      model: createFakeModel("Answer"),
      middleware: semcacheMiddleware({
        cache: client.cache(CACHE_ID),
        bundleId: "faq",
      }),
    });

    // BB-284: no bundleVersion and no scoping suffix -> bundle_version omitted on /get and /set.
    await generateText({ model: wrapped, prompt: "What is Semcache?" });
    expect(sentBodies.length).toBe(2);
    expect("bundle_version" in sentBodies[0]!).toBe(false);
    expect("bundle_version" in sentBodies[1]!).toBe(false);

    // BB-286: mistyped providerOptions.semcache field throws invalid_input instead of silent drop.
    await expect(
      generateText({
        model: wrapped,
        prompt: "What is Semcache?",
        providerOptions: {
          semcache: {
            expireInSeconds: "60" as unknown as number,
          },
        },
      }),
    ).rejects.toMatchObject({ kind: "invalid_input" });
  });
});
