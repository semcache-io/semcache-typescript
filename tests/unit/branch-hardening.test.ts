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
});
