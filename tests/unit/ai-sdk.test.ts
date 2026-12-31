import { generateText, jsonSchema, Output, streamText, wrapLanguageModel } from "ai";
import type {
  LanguageModelV3Middleware,
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4Middleware,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
} from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import {
  extractQuestionFromPrompt,
  semcacheMiddleware,
  type SemcacheAiSdkHitEvent,
  type SemcacheAiSdkMissEvent,
} from "../../src/ai-sdk.js";
import { Keyring, SemcacheClient, type ObserveEvent } from "../../src/index.js";

const CACHE_ID = "01960000-0000-7000-8000-000000000001";

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createInMemorySemcache(options?: { encrypted?: boolean; failGetStatus?: number }) {
  const store = new Map<string, { question: string; answer: string; revision: number }>();
  const ops: Array<{ op: string; body: Record<string, unknown> }> = [];

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const op = url.split("/").pop()!;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    ops.push({ op, body });

    if (op === "get") {
      if (options?.failGetStatus) {
        return jsonResp(
          {
            title: "error",
            status: options.failGetStatus,
            detail: `forced ${options.failGetStatus}`,
            kind: options.failGetStatus === 401 ? "unauthorized" : "unavailable",
          },
          options.failGetStatus,
        );
      }
      const key = `${String(body.bundle_id)}|${String(body.bundle_version ?? "default")}`;
      const match = store.get(key);
      if (!match) {
        return jsonResp({
          cache_id: CACHE_ID,
          encrypted: Boolean(options?.encrypted),
          candidates: [],
          reason: "no_entries",
        });
      }
      return jsonResp({
        cache_id: CACHE_ID,
        encrypted: Boolean(options?.encrypted),
        candidates: [
          {
            question: match.question,
            answer: match.answer,
            etag: "ef".repeat(32),
            revision: match.revision,
            probability: 0.98,
            matched_by: match.question === body.question ? "exact_text" : "meaning",
          },
        ],
      });
    }

    if (op === "set") {
      const key = `${String(body.bundle_id)}|${String(body.bundle_version ?? "default")}`;
      const prev = store.get(key);
      const revision = (prev?.revision ?? 0) + 1;
      store.set(key, {
        question: String(body.question),
        answer: String(body.answer),
        revision,
      });
      return jsonResp({
        cache_id: CACHE_ID,
        stored: true,
        etag: "12".repeat(32),
        revision,
      });
    }

    throw new Error(`unexpected op: ${op}`);
  };

  const client = new SemcacheClient({
    endpoint: "http://localhost:8080",
    apiKey: "semc_test",
    fetch: fetchImpl,
  });

  return { client, store, ops };
}

function createFakeModel(opts?: {
  generateImpl?: (
    call: LanguageModelV4CallOptions,
    callIndex: number,
  ) => Promise<LanguageModelV4GenerateResult>;
  streamImpl?: (
    call: LanguageModelV4CallOptions,
    callIndex: number,
  ) => Promise<LanguageModelV4StreamResult>;
}): { model: LanguageModelV4; generateCalls: number[]; streamCalls: number[] } {
  const generateCalls: number[] = [];
  const streamCalls: number[] = [];

  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test-provider",
    modelId: "test-model-1",
    supportedUrls: {},
    async doGenerate(call) {
      const idx = generateCalls.length + 1;
      generateCalls.push(idx);
      if (opts?.generateImpl) {
        return await opts.generateImpl(call, idx);
      }
      return {
        content: [{ type: "text", text: `Live answer #${idx}` }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 20, text: 20, reasoning: 0 },
        },
        warnings: [],
      };
    },
    async doStream(call) {
      const idx = streamCalls.length + 1;
      streamCalls.push(idx);
      if (opts?.streamImpl) {
        return await opts.streamImpl(call, idx);
      }
      const chunks: LanguageModelV4StreamPart[] = [
        { type: "stream-start", warnings: [] },
        { type: "text-start", id: "t-1" },
        { type: "text-delta", id: "t-1", delta: `Streamed ` },
        { type: "text-delta", id: "t-1", delta: `answer #${idx}` },
        { type: "text-end", id: "t-1" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 80, noCache: 80, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 12, text: 12, reasoning: 0 },
          },
        },
      ];
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            for (const c of chunks) controller.enqueue(c);
            controller.close();
          },
        }),
      };
    },
  };

  return { model, generateCalls, streamCalls };
}

describe("@semcache/sdk/ai-sdk Vercel AI SDK middleware", () => {
  it("should satisfy LanguageModelV4Middleware and LanguageModelV3Middleware types at compile time", () => {
    const { client } = createInMemorySemcache();
    const cache = client.cache(CACHE_ID);

    const v4Middleware = semcacheMiddleware({ cache, bundleId: "docs", bundleVersion: "v1" });
    const v3Middleware = semcacheMiddleware({
      cache,
      bundleId: "docs",
      bundleVersion: "v1",
      specificationVersion: "v3",
    });

    const checkV4: LanguageModelV4Middleware = v4Middleware;
    const checkV3: LanguageModelV3Middleware = v3Middleware;

    expect(checkV4.specificationVersion).toBe("v4");
    expect(checkV3.specificationVersion).toBe("v3");
  });

  it("should cache and replay generateText hits via real wrapLanguageModel with zero extra LLM calls", async () => {
    const { client } = createInMemorySemcache();
    const cache = client.cache(CACHE_ID, { defaultExpireInSeconds: 3600 });
    const { model, generateCalls } = createFakeModel();
    const hits: SemcacheAiSdkHitEvent[] = [];
    const misses: SemcacheAiSdkMissEvent[] = [];

    const wrapped = wrapLanguageModel({
      model,
      middleware: semcacheMiddleware({
        cache,
        onHit: (ev) => {
          hits.push(ev);
        },
        onMiss: (ev) => {
          misses.push(ev);
        },
      }),
    });

    const first = await generateText({
      model: wrapped,
      prompt: "What is the deductible for flood damage?",
      providerOptions: {
        semcache: { bundleId: "policy-44cfr", bundleVersion: "v2024" },
      },
    });
    expect(first.text).toBe("Live answer #1");
    expect(generateCalls).toEqual([1]);
    expect(misses).toHaveLength(1);
    expect(misses[0]!.stored).toBe(true);

    // Rephrased question against the same bundle + version hits Semcache and skips the LLM
    const second = await generateText({
      model: wrapped,
      prompt: "How much is the flood deductible?",
      providerOptions: {
        semcache: { bundleId: "policy-44cfr", bundleVersion: "v2024" },
      },
    });
    expect(second.text).toBe("Live answer #1");
    expect(generateCalls).toEqual([1]);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.matchedBy).toBe("meaning");
    expect(second.providerMetadata?.semcache?.hit).toBe(true);
    expect(second.providerMetadata?.semcache?.bundleId).toBe("policy-44cfr");
  });

  it("should stream misses through in real time, store on stop, and replay cached stream hits", async () => {
    const { client } = createInMemorySemcache();
    const bundle = client.cache(CACHE_ID).bundle("handbook", "v2");
    const { model, streamCalls } = createFakeModel();
    const hits: SemcacheAiSdkHitEvent[] = [];

    const wrapped = wrapLanguageModel({
      model,
      middleware: semcacheMiddleware({
        cache: bundle,
        onHit: (ev) => {
          hits.push(ev);
        },
      }),
    });

    const firstStream = streamText({
      model: wrapped,
      prompt: "What is the parental leave policy?",
    });
    expect(await firstStream.text).toBe("Streamed answer #1");
    expect(streamCalls).toEqual([1]);

    const secondStream = streamText({
      model: wrapped,
      prompt: "How much parental leave do employees get?",
    });
    expect(await secondStream.text).toBe("Streamed answer #1");
    expect(streamCalls).toEqual([1]);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.operation).toBe("stream");
    const meta = await secondStream.providerMetadata;
    expect(meta?.semcache?.hit).toBe(true);
  });

  it("should support observe-only mode on generateText and streamText without altering live outputs", async () => {
    const { client } = createInMemorySemcache();
    const bundle = client.cache(CACHE_ID).bundle("contracts", "v1");
    const { model, generateCalls, streamCalls } = createFakeModel();
    const observed: ObserveEvent[] = [];

    const wrapped = wrapLanguageModel({
      model,
      middleware: semcacheMiddleware({
        cache: bundle,
        mode: "observe",
        onObserve: (ev) => {
          observed.push(ev);
        },
      }),
    });

    const first = await generateText({
      model: wrapped,
      prompt: "What is the termination notice?",
    });
    expect(first.text).toBe("Live answer #1");

    const second = await generateText({
      model: wrapped,
      prompt: "How much notice is needed to terminate?",
    });
    expect(second.text).toBe("Live answer #2");
    expect(generateCalls).toEqual([1, 2]);
    expect(observed).toHaveLength(2);
    expect(observed[0]!.hit).toBe(false);
    expect(observed[0]!.stored).toBe(true);
    expect(observed[1]!.hit).toBe(true);
    expect(observed[1]!.cachedAnswer).toBe("Live answer #1");
    expect(observed[1]!.liveAnswer).toBe("Live answer #2");

    // Stream observe hit also serves fresh live stream while comparing against cached answer
    const third = streamText({
      model: wrapped,
      prompt: "Termination notice period?",
    });
    expect(await third.text).toBe("Streamed answer #1");
    expect(streamCalls).toEqual([1]);
    expect(observed).toHaveLength(3);
    expect(observed[2]!.hit).toBe(true);
    expect(observed[2]!.cachedAnswer).toBe("Live answer #1");
    expect(observed[2]!.liveAnswer).toBe("Streamed answer #1");
  });

  it("should isolate structured JSON output from plain text on the same bundle version", async () => {
    const { client, ops } = createInMemorySemcache();
    const bundle = client.cache(CACHE_ID).bundle("policy", "v1");
    const { model, generateCalls } = createFakeModel({
      generateImpl: async (call) => {
        const text =
          call.responseFormat?.type === "json"
            ? JSON.stringify({ days: 30 })
            : "30 days written notice.";
        return {
          content: [{ type: "text", text }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 10, text: 10, reasoning: 0 },
          },
          warnings: [],
        };
      },
    });

    const wrapped = wrapLanguageModel({
      model,
      middleware: semcacheMiddleware({ cache: bundle }),
    });

    const plain = await generateText({
      model: wrapped,
      prompt: "What is the notice period?",
    });
    expect(plain.text).toBe("30 days written notice.");

    const daysSchema = jsonSchema<{ days: number }>({
      type: "object",
      properties: { days: { type: "number" } },
      required: ["days"],
      additionalProperties: false,
    });

    const structured = await generateText({
      model: wrapped,
      prompt: "What is the notice period?",
      output: Output.object({ schema: daysSchema }),
    });
    expect(structured.output).toEqual({ days: 30 });
    expect(generateCalls).toEqual([1, 2]);

    // Second structured call with same schema hits the structured cache bucket
    const structuredAgain = await generateText({
      model: wrapped,
      prompt: "How many days notice?",
      output: Output.object({ schema: daysSchema }),
    });
    expect(structuredAgain.output).toEqual({ days: 30 });
    expect(generateCalls).toEqual([1, 2]);

    const getVersions = ops.filter((o) => o.op === "get").map((o) => o.body.bundle_version);
    expect(getVersions[0]).toBe("v1");
    expect(String(getVersions[1])).toMatch(/^v1\|json=[0-9a-f]{16}$/);
  });

  it("should never cache tool calls, non-stop finish reasons, or cancelled streams", async () => {
    const { client, ops } = createInMemorySemcache();
    const bundle = client.cache(CACHE_ID).bundle("docs", "v1");
    const misses: SemcacheAiSdkMissEvent[] = [];

    const { model } = createFakeModel({
      generateImpl: async () => ({
        content: [{ type: "text", text: "Truncated..." }],
        finishReason: { unified: "length", raw: "length" },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 10, text: 10, reasoning: 0 },
        },
        warnings: [],
      }),
      streamImpl: async () => ({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "t-1" });
            controller.enqueue({ type: "text-delta", id: "t-1", delta: "Partial" });
            // Consumer cancels before finish
          },
        }),
      }),
    });

    const wrapped = wrapLanguageModel({
      model,
      middleware: semcacheMiddleware({
        cache: bundle,
        onMiss: (ev) => {
          misses.push(ev);
        },
      }),
    });

    const truncated = await generateText({
      model: wrapped,
      prompt: "Summarize the whole manual",
    });
    expect(truncated.text).toBe("Truncated...");
    expect(misses[0]!.stored).toBe(false);
    expect(misses[0]!.skippedReason).toBe("finish_reason:length");
    expect(ops.filter((o) => o.op === "set")).toHaveLength(0);

    // Direct stream cancellation must never store partial output
    const streamRes = await wrapped.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Read partial" }] }],
    });
    const reader = streamRes.stream.getReader();
    await reader.read(); // stream-start
    await reader.read(); // text-start
    await reader.read(); // text-delta "Partial"
    await reader.cancel();

    expect(ops.filter((o) => o.op === "set")).toHaveLength(0);
  });

  it("should bypass cleanly when bundleId is missing or cacheable is false, and fail open on 503", async () => {
    const { client, ops } = createInMemorySemcache({ failGetStatus: 503 });
    const cache = client.cache(CACHE_ID);
    const { model, generateCalls } = createFakeModel();

    const wrapped = wrapLanguageModel({
      model,
      middleware: semcacheMiddleware({ cache }),
    });

    // Missing bundleId -> zero Semcache calls
    const noBundle = await generateText({ model: wrapped, prompt: "Hello" });
    expect(noBundle.text).toBe("Live answer #1");
    expect(ops).toHaveLength(0);

    // cacheable: false -> zero Semcache calls
    const uncacheable = await generateText({
      model: wrapped,
      prompt: "My private balance?",
      providerOptions: {
        semcache: { bundleId: "billing", cacheable: false },
      },
    });
    expect(uncacheable.text).toBe("Live answer #2");
    expect(ops).toHaveLength(0);

    // 503 on get retries up to default maxAttempts (3) then degrades cleanly to live LLM
    const degraded = await generateText({
      model: wrapped,
      prompt: "What is the SLA?",
      providerOptions: {
        semcache: { bundleId: "docs", bundleVersion: "v1" },
      },
    });
    expect(degraded.text).toBe("Live answer #3");
    expect(generateCalls).toEqual([1, 2, 3]);
    expect(ops.filter((o) => o.op === "get")).toHaveLength(3);
    expect(ops.filter((o) => o.op === "set")).toHaveLength(0);
  });

  it("should propagate 401 in active mode, isolate by model when scopeByModel is true, and honor resolveContext + waitUntil", async () => {
    const { client: badClient } = createInMemorySemcache({ failGetStatus: 401 });
    const { model: badModel } = createFakeModel();
    const activeWrapped = wrapLanguageModel({
      model: badModel,
      middleware: semcacheMiddleware({
        cache: badClient.cache(CACHE_ID).bundle("docs", "v1"),
      }),
    });
    await expect(generateText({ model: activeWrapped, prompt: "Hi?" })).rejects.toThrow(
      /unauthorized/,
    );

    const { client, ops } = createInMemorySemcache();
    const { model } = createFakeModel();
    const bgTasks: Promise<unknown>[] = [];

    const scopedWrapped = wrapLanguageModel({
      model,
      middleware: semcacheMiddleware({
        cache: client.cache(CACHE_ID),
        scopeByModel: true,
        resolveContext: () => ({
          bundleId: "custom-bundle",
          bundleVersion: "v9",
          question: "Explicit custom question?",
        }),
        waitUntil: (p) => {
          bgTasks.push(p);
        },
      }),
    });

    const res = await generateText({ model: scopedWrapped, prompt: "Ignored verbose RAG prompt" });
    expect(res.text).toBe("Live answer #1");
    expect(bgTasks).toHaveLength(1);
    await Promise.all(bgTasks);

    const setCall = ops.find((o) => o.op === "set");
    expect(setCall?.body.bundle_id).toBe("custom-bundle");
    expect(setCall?.body.bundle_version).toBe("v9|model=test-provider/test-model-1");
    expect(setCall?.body.question).toBe("Explicit custom question?");
  });

  it("should encrypt and decrypt cached AI SDK responses locally when Keyring is configured", async () => {
    const keyring = new Keyring(Keyring.generateKey());
    const { client, store } = createInMemorySemcache({ encrypted: true });
    const bundle = client.cache(CACHE_ID, { keyring }).bundle("board-deck", "v1");
    const { model, generateCalls } = createFakeModel();

    const wrapped = wrapLanguageModel({
      model,
      middleware: semcacheMiddleware({ cache: bundle }),
    });

    const first = await generateText({ model: wrapped, prompt: "What is the ARR?" });
    expect(first.text).toBe("Live answer #1");
    const rawStored = store.get("board-deck|v1")?.answer;
    expect(rawStored).toBeDefined();
    expect(rawStored).not.toContain("Live answer #1");

    const second = await generateText({ model: wrapped, prompt: "Annual recurring revenue?" });
    expect(second.text).toBe("Live answer #1");
    expect(generateCalls).toEqual([1]);
  });

  it("should skip extraction for tool-loop prompts and multimodal user messages", () => {
    expect(
      extractQuestionFromPrompt([
        { role: "user", content: [{ type: "text", text: "Check policy" }] },
        { role: "tool", content: [{ type: "tool-result" }] },
      ]),
    ).toBeUndefined();

    expect(
      extractQuestionFromPrompt([
        {
          role: "user",
          content: [
            { type: "text", text: "What is in this image?" },
            { type: "file" },
          ],
        },
      ]),
    ).toBeUndefined();

    expect(
      extractQuestionFromPrompt([
        { role: "system", content: "You are helpful." },
        { role: "user", content: [{ type: "text", text: "  What is the SLA?  " }] },
      ]),
    ).toBe("What is the SLA?");

    // SDK-01: Multi-turn chats (>1 user turn or any assistant turn) bypass extraction completely
    expect(
      extractQuestionFromPrompt([
        { role: "user", content: [{ type: "text", text: "First turn" }] },
        { role: "assistant", content: [{ type: "text", text: "Reply" }] },
        { role: "user", content: [{ type: "text", text: "Follow up" }] },
      ]),
    ).toBeUndefined();
    expect(
      extractQuestionFromPrompt([
        { role: "user", content: [{ type: "text", text: "Turn 1" }] },
        { role: "user", content: [{ type: "text", text: "Turn 2" }] },
      ]),
    ).toBeUndefined();
  });

  it("should scope by exact system prompt by default, support scopeBySystemPrompt=false, bypass multi-turn chats, and scope tools", async () => {
    const { client, ops } = createInMemorySemcache();
    const bundle = client.cache(CACHE_ID).bundle("policy", "v1");
    const { model, generateCalls } = createFakeModel();

    const wrapped = wrapLanguageModel({
      model,
      middleware: semcacheMiddleware({ cache: bundle }),
    });

    // Different system prompts produce distinct bundleVersion hashes and never collide
    const a = await generateText({
      model: wrapped,
      system: "Answer concisely in French.",
      prompt: "What is the deductible?",
    });
    const b = await generateText({
      model: wrapped,
      system: "Answer concisely in German.",
      prompt: "What is the deductible?",
    });
    expect(a.text).toBe("Live answer #1");
    expect(b.text).toBe("Live answer #2");
    expect(generateCalls).toEqual([1, 2]);

    // Same exact system prompt hits the cached bucket
    const a2 = await generateText({
      model: wrapped,
      system: "Answer concisely in French.",
      prompt: "How much is the deductible?",
    });
    expect(a2.text).toBe("Live answer #1");
    expect(generateCalls).toEqual([1, 2]);

    const getVersions = ops.filter((o) => o.op === "get").map((o) => String(o.body.bundle_version));
    expect(getVersions[0]).toMatch(/^v1\|sys=[0-9a-f]{16}$/);
    expect(getVersions[1]).toMatch(/^v1\|sys=[0-9a-f]{16}$/);
    expect(getVersions[0]).not.toBe(getVersions[1]);

    // Multi-turn chat bypasses cache completely (zero Semcache ops)
    const opsBeforeChat = ops.length;
    const chatRes = await generateText({
      model: wrapped,
      messages: [
        { role: "user", content: "What is the deductible?" },
        { role: "assistant", content: "$500" },
        { role: "user", content: "And for floods?" },
      ],
    });
    expect(chatRes.text).toBe("Live answer #3");
    expect(ops.length).toBe(opsBeforeChat);

    // scopeBySystemPrompt: false shares bucket across different system prompts
    const unscopedWrapped = wrapLanguageModel({
      model,
      middleware: semcacheMiddleware({
        cache: client.cache(CACHE_ID).bundle("shared-sys", "v1"),
        scopeBySystemPrompt: false,
      }),
    });
    await generateText({ model: unscopedWrapped, system: "Style A", prompt: "Q?" });
    const hitShared = await generateText({ model: unscopedWrapped, system: "Style B", prompt: "Q?" });
    expect(hitShared.text).toBe("Live answer #4");
    expect(generateCalls).toEqual([1, 2, 3, 4]);

    // Non-empty tools array scopes bundleVersion by tools hash
    const opsBeforeTools = ops.length;
    await wrapped.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "Tool question?" }] }],
      tools: [{ type: "function", name: "lookup_order", inputSchema: { type: "object" } }],
    });
    const toolGet = ops.slice(opsBeforeTools).find((o) => o.op === "get");
    expect(String(toolGet?.body.bundle_version)).toMatch(/^v1\|tools=[0-9a-f]{16}$/);
  });

  it("should allow reasoning parts in generate and stream, emit onObserve on skipped outputs, enforce TTL precedence, validate static options, and rethrow AbortError", async () => {
    const { client, ops } = createInMemorySemcache();
    const cache = client.cache(CACHE_ID, { defaultExpireInSeconds: 60 });

    // SDK-21: Invalid static expireInSeconds / lookupTimeoutMs fail fast at construction
    expect(() =>
      semcacheMiddleware({ cache, mode: "observe", expireInSeconds: 0 }),
    ).toThrow(/expireInSeconds/);
    expect(() =>
      semcacheMiddleware({ cache, lookupTimeoutMs: -5 }),
    ).toThrow(/lookupTimeoutMs/);

    // SDK-22: TTL precedence is request > middleware > cache handle
    const { model: ttlModel } = createFakeModel();
    const ttlWrapped = wrapLanguageModel({
      model: ttlModel,
      middleware: semcacheMiddleware({
        cache: cache.bundle("ttl-test", "v1"),
        expireInSeconds: 3600,
      }),
    });
    await generateText({ model: ttlWrapped, prompt: "Use middleware TTL?" });
    expect(ops.filter((o) => o.op === "set").at(-1)?.body.expire_in_seconds).toBe(3600);

    await generateText({
      model: ttlWrapped,
      prompt: "Use request TTL?",
      providerOptions: { semcache: { bundleId: "ttl-req", expireInSeconds: 90 } },
    });
    expect(ops.filter((o) => o.op === "set").at(-1)?.body.expire_in_seconds).toBe(90);

    // SDK-21: Per-request invalid TTL in observe mode must NOT fail the live call
    const observedInvalidTtl: ObserveEvent[] = [];
    const obsWrapped = wrapLanguageModel({
      model: ttlModel,
      middleware: semcacheMiddleware({
        cache: cache.bundle("obs-ttl", "v1"),
        mode: "observe",
        onObserve: (ev) => {
          observedInvalidTtl.push(ev);
        },
      }),
    });
    const liveRes = await generateText({
      model: obsWrapped,
      prompt: "Bad per-request TTL?",
      providerOptions: { semcache: { expireInSeconds: 0 } },
    });
    expect(liveRes.text).toMatch(/^Live answer/);
    expect(observedInvalidTtl).toHaveLength(1);
    expect(observedInvalidTtl[0]!.storeError?.kind).toBe("invalid_input");

    // SDK-12: Reasoning parts in generate + stream still cache text; skipped observe emits onObserve with skippedReason
    const { model: reasoningModel, generateCalls: rGen, streamCalls: rStr } = createFakeModel({
      generateImpl: async (_call, idx) => ({
        content: [
          { type: "reasoning", text: "internal chain of thought" },
          { type: "text", text: `Reasoned answer #${idx}` },
        ],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 10, text: 5, reasoning: 5 },
        },
        warnings: [],
      }),
      streamImpl: async (_call, idx) => ({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "reasoning-start", id: "r-1" });
            controller.enqueue({ type: "reasoning-delta", id: "r-1", delta: "thinking..." });
            controller.enqueue({ type: "reasoning-end", id: "r-1" });
            controller.enqueue({ type: "text-start", id: "t-1" });
            controller.enqueue({ type: "text-delta", id: "t-1", delta: `Streamed reasoned #${idx}` });
            controller.enqueue({ type: "text-end", id: "t-1" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 10, text: 5, reasoning: 5 },
              },
            });
            controller.close();
          },
        }),
      }),
    });

    const rWrapped = wrapLanguageModel({
      model: reasoningModel,
      middleware: semcacheMiddleware({ cache: cache.bundle("reasoning-gen", "v1") }),
    });
    expect((await generateText({ model: rWrapped, prompt: "Solve X" })).text).toBe("Reasoned answer #1");
    expect((await generateText({ model: rWrapped, prompt: "Solve X again" })).text).toBe("Reasoned answer #1");
    expect(rGen).toEqual([1]);

    const rStreamWrapped = wrapLanguageModel({
      model: reasoningModel,
      middleware: semcacheMiddleware({ cache: cache.bundle("reasoning-stream", "v1") }),
    });
    expect(await streamText({ model: rStreamWrapped, prompt: "Stream X" }).text).toBe("Streamed reasoned #1");
    expect(await streamText({ model: rStreamWrapped, prompt: "Stream X again" }).text).toBe("Streamed reasoned #1");
    expect(rStr).toEqual([1]);

    // Observe mode with non-stop finish reason STILL invokes onObserve with skippedReason
    const skippedObs: ObserveEvent[] = [];
    const { model: truncModel } = createFakeModel({
      generateImpl: async () => ({
        content: [{ type: "text", text: "cut off" }],
        finishReason: { unified: "length", raw: "length" },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 10, text: 10, reasoning: 0 },
        },
        warnings: [],
      }),
    });
    const truncWrapped = wrapLanguageModel({
      model: truncModel,
      middleware: semcacheMiddleware({
        cache: cache.bundle("obs-skip", "v1"),
        mode: "observe",
        onObserve: (ev) => {
          skippedObs.push(ev);
        },
      }),
    });
    await generateText({ model: truncWrapped, prompt: "Truncate me" });
    expect(skippedObs).toHaveLength(1);
    expect(skippedObs[0]!.skippedReason).toBe("finish_reason:length");
    expect(skippedObs[0]!.stored).toBe(false);

    // SDK-26: Caller abort during lookup rethrows AbortError (not SemcacheError deadline_exceeded)
    const slowClient = new SemcacheClient({
      endpoint: "http://localhost:8080",
      fetch: async (_input, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
          });
        }),
    });
    const abortWrapped = wrapLanguageModel({
      model: ttlModel,
      middleware: semcacheMiddleware({ cache: slowClient.cache(CACHE_ID).bundle("abort-test", "v1") }),
    });

    const ac1 = new AbortController();
    setTimeout(() => ac1.abort(), 15);
    await expect(
      generateText({ model: abortWrapped, prompt: "Abort gen", abortSignal: ac1.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });

    const ac2 = new AbortController();
    setTimeout(() => ac2.abort(), 15);
    await expect(
      abortWrapped.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Abort stream" }] }],
        abortSignal: ac2.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("should isolate stopSequences, reject mismatched Golden-Locked JSON/tools hits, report servedBundleVersion, survive throwing waitUntil, and skip overwriting undecryptable entries", async () => {
    const seenGets: Array<Record<string, unknown>> = [];
    const seenSets: Array<Record<string, unknown>> = [];
    let mockMode: "locked_plain" | "normal" | "undecryptable" = "locked_plain";

    const ringA = new Keyring(Keyring.generateKey());
    const ringB = new Keyring(Keyring.generateKey());
    let cipherA = "";
    const seedClient = new SemcacheClient({
      endpoint: "http://localhost:8080",
      keyring: ringA,
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        cipherA = String(body.answer);
        return jsonResp({ cache_id: CACHE_ID, stored: true, etag: "aa".repeat(32), revision: 1 });
      },
    });
    await seedClient.cache(CACHE_ID).bundle("enc", "v1").set("Secret?", "sealed-A");

    const store = new Map<string, string>();
    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      fetch: async (input, init) => {
        const op = String(input).split("/").pop()!;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (op === "set") {
          seenSets.push(body);
          store.set(`${body.bundle_id}:${body.bundle_version}`, String(body.answer));
          return jsonResp({ cache_id: CACHE_ID, stored: true, etag: "ee".repeat(32), revision: 1 });
        }
        seenGets.push(body);
        if (mockMode === "locked_plain") {
          return jsonResp({
            cache_id: CACHE_ID,
            encrypted: false,
            served_bundle_id: String(body.bundle_id),
            served_bundle_version: "v1",
            golden_lock: { golden_version: "v1", bypassed: false },
            candidates: [
              {
                question: String(body.question),
                answer: "Plain text golden answer",
                etag: "11".repeat(32),
                revision: 1,
                probability: 1,
                matched_by: "exact_text",
              },
            ],
          });
        }
        const hit = store.get(`${body.bundle_id}:${body.bundle_version}`);
        if (hit) {
          return jsonResp({
            cache_id: CACHE_ID,
            encrypted: false,
            served_bundle_version: String(body.bundle_version),
            candidates: [
              {
                question: String(body.question),
                answer: hit,
                etag: "22".repeat(32),
                revision: 1,
                probability: 1,
                matched_by: "exact_text",
              },
            ],
          });
        }
        return jsonResp({ cache_id: CACHE_ID, encrypted: false, candidates: [], reason: "no_entries" });
      },
    });

    const hits: SemcacheAiSdkHitEvent[] = [];
    const misses: SemcacheAiSdkMissEvent[] = [];
    const { model, generateCalls } = createFakeModel({
      generateImpl: async (_call, idx) => ({
        content: [{ type: "text", text: `{"step":${idx}}` }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 10, text: 10, reasoning: 0 },
        },
        warnings: [],
      }),
    });

    const wrapped = wrapLanguageModel({
      model,
      middleware: semcacheMiddleware({
        cache: client.cache(CACHE_ID).bundle("locked-b", "v2"),
        onHit: (e) => {
          hits.push(e);
        },
        onMiss: (e) => {
          misses.push(e);
        },
      }),
    });

    // BB-063: Plain-text Golden-Locked hit reports servedBundleVersion ("v1"), NOT requested ("v2").
    const plainRes = await generateText({ model: wrapped, prompt: "Refund?" });
    expect(plainRes.text).toBe("Plain text golden answer");
    expect(hits.at(-1)?.bundleVersion).toBe("v1");
    expect((plainRes.providerMetadata?.semcache as Record<string, unknown>)?.bundleVersion).toBe("v1");
    expect(generateCalls).toHaveLength(0);

    // BB-063: JSON output call against plain-text Golden-Locked v1 MUST miss and call model (not throw).
    const jsonRes = await wrapped.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "Refund?" }] }],
      responseFormat: { type: "json" },
    });
    expect(jsonRes.content[0]?.type === "text" && jsonRes.content[0].text).toBe('{"step":1}');
    expect(generateCalls).toHaveLength(1);
    expect(misses.at(-1)?.skippedReason).toBe("version_mismatch_locked");
    expect(seenSets).toHaveLength(0);

    // BB-070: stopSequences isolates version suffix so cut answers are not served to calls without stopSequences.
    mockMode = "normal";
    const stopWrapped = wrapLanguageModel({
      model,
      middleware: semcacheMiddleware({
        cache: client.cache(CACHE_ID).bundle("stop-b", "v1"),
      }),
    });
    await stopWrapped.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "Steps?" }] }],
      stopSequences: ["Step two:"],
    });
    const stopVersion = String(seenSets.at(-1)?.bundle_version ?? "");
    expect(stopVersion).toContain("|stop=");
    await stopWrapped.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "Steps?" }] }],
    });
    const plainVersion = String(seenSets.at(-1)?.bundle_version ?? "");
    expect(plainVersion).toBe("v1");
    expect(generateCalls).toHaveLength(3);

    // BB-064: Throwing waitUntil in middleware never discards the paid generateText answer.
    const throwWrapped = wrapLanguageModel({
      model,
      middleware: semcacheMiddleware({
        cache: client.cache(CACHE_ID).bundle("throw-wu", "v1"),
        waitUntil: () => {
          throw new Error("waitUntil closed");
        },
      }),
    });
    const resAfterThrow = await generateText({ model: throwWrapped, prompt: "Paid?" });
    expect(resAfterThrow.text).toBe('{"step":4}');

    // BB-065: Undecryptable candidate in middleware must NOT overwrite ciphertext.
    let encSetCalls = 0;
    const encMisses: SemcacheAiSdkMissEvent[] = [];
    const wrongKeyClient = new SemcacheClient({
      endpoint: "http://localhost:8080",
      keyring: ringB,
      fetch: async (input) => {
        const op = String(input).split("/").pop()!;
        if (op === "set") {
          encSetCalls++;
          return jsonResp({ cache_id: CACHE_ID, stored: true, etag: "ff".repeat(32), revision: 2 });
        }
        return jsonResp({
          cache_id: CACHE_ID,
          encrypted: true,
          candidates: [
            {
              question: "Secret?",
              answer: cipherA,
              etag: "aa".repeat(32),
              revision: 1,
              probability: 1,
              matched_by: "exact_text",
            },
          ],
        });
      },
    });
    const encWrapped = wrapLanguageModel({
      model,
      middleware: semcacheMiddleware({
        cache: wrongKeyClient.cache(CACHE_ID).bundle("enc", "v1"),
        onMiss: (e) => {
          encMisses.push(e);
        },
      }),
    });
    const encRes = await generateText({ model: encWrapped, prompt: "Secret?" });
    expect(encRes.text).toBe('{"step":5}');
    expect(encSetCalls).toBe(0);
    expect(encMisses.at(-1)?.degraded).toBe(true);
    expect(encMisses.at(-1)?.undecryptableCount).toBe(1);
    expect(encMisses.at(-1)?.skippedReason).toBe("undecryptable_match");
  });
});
