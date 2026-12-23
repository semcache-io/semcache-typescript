import { BundleHandle, CacheHandle, validateCacheMode } from "./porcelain.js";
import {
  DEFAULT_BUNDLE_VERSION,
  SemcacheError,
  type CacheMode,
  type Candidate,
  type MatchedBy,
  type ObserveEvent,
  type OnObserveCallback,
  type WaitUntilFn,
} from "./types.js";
import { validateTtl } from "./validation.js";

/** JSON value compatible with `@ai-sdk/provider` `JSONValue`. */
export type AiSdkJsonValue =
  | null
  | string
  | number
  | boolean
  | AiSdkJsonObject
  | AiSdkJsonArray;

export type AiSdkJsonObject = { [key: string]: AiSdkJsonValue | undefined };
export type AiSdkJsonArray = AiSdkJsonValue[];

export type AiSdkProviderOptions = Record<string, AiSdkJsonObject>;
export type AiSdkProviderMetadata = Record<string, AiSdkJsonObject>;

export interface AiSdkUsage {
  inputTokens: {
    total: number | undefined;
    noCache: number | undefined;
    cacheRead: number | undefined;
    cacheWrite: number | undefined;
  };
  outputTokens: {
    total: number | undefined;
    text: number | undefined;
    reasoning: number | undefined;
  };
  raw?: unknown;
}

export interface AiSdkFinishReason {
  unified: "stop" | "length" | "content-filter" | "tool-calls" | "error" | "other";
  raw: string | undefined;
}

export interface AiSdkPromptTextPart {
  type: "text";
  text: string;
}

export interface AiSdkPromptMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ReadonlyArray<{ type: string; text?: string }>;
}

export interface AiSdkResponseFormat {
  type: "text" | "json";
  schema?: unknown;
  name?: string;
  description?: string;
}

export interface AiSdkCallOptions {
  prompt: ReadonlyArray<AiSdkPromptMessage>;
  responseFormat?: AiSdkResponseFormat;
  abortSignal?: AbortSignal;
  providerOptions?: Record<string, unknown>;
}

export interface AiSdkModelInfo {
  readonly specificationVersion: string;
  readonly provider: string;
  readonly modelId: string;
}

export interface AiSdkTextContentPart {
  type: "text";
  text: string;
}

export interface AiSdkGenerateResult {
  content: ReadonlyArray<{ type: string; text?: string }>;
  finishReason: { unified: string; raw: string | undefined };
  usage?: unknown;
  providerMetadata?: Record<string, unknown>;
  warnings?: ReadonlyArray<unknown>;
  request?: unknown;
  response?: unknown;
}

export type AiSdkStreamPart =
  | { type: "stream-start"; warnings: Array<never> }
  | { type: "text-start"; id: string }
  | { type: "text-delta"; id: string; delta: string }
  | { type: "text-end"; id: string }
  | {
      type: "finish";
      usage: AiSdkUsage;
      finishReason: AiSdkFinishReason;
      providerMetadata?: AiSdkProviderMetadata;
    };

export interface AiSdkStreamResult<TPart = unknown> {
  stream: ReadableStream<TPart>;
  request?: unknown;
  response?: unknown;
}

/**
 * Per-request options passed through Vercel AI SDK's `providerOptions.semcache`.
 */
export interface SemcacheProviderOptions {
  /** Override the bundle identifier for this request. */
  bundleId?: string;
  /** Override the bundle version for this request. */
  bundleVersion?: string;
  /** Explicit question to look up/store (defaults to the last user text message). */
  question?: string;
  /** Set `false` to bypass Semcache completely for this request (private/ephemeral answers). */
  cacheable?: boolean;
  /** Override `"active"` or `"observe"` mode for this request. */
  mode?: CacheMode;
  /** Relative TTL in seconds for writes on this request. */
  expireInSeconds?: number;
  /** Absolute ISO-8601 expiration timestamp for writes on this request. */
  expireAt?: string;
  /** Pass `true` for read-your-writes consistency on cache lookups. */
  consistent?: boolean;
}

export interface SemcacheResolvedContext {
  bundleId: string;
  bundleVersion?: string;
  question: string;
  cacheable?: boolean;
  mode?: CacheMode;
  expireInSeconds?: number;
  expireAt?: Date | string;
  consistent?: boolean;
}

export interface SemcacheAiSdkHitEvent {
  cacheId: string;
  bundleId: string;
  bundleVersion: string;
  question: string;
  answer: string;
  matchedQuestion: string;
  matchedBy: MatchedBy;
  probability: number;
  etag: string;
  revision: number;
  lookupLatencyMs: number;
  operation: "generate" | "stream";
}

export interface SemcacheAiSdkMissEvent {
  cacheId: string;
  bundleId: string;
  bundleVersion: string;
  question: string;
  answer?: string;
  stored: boolean;
  degraded: boolean;
  skippedReason?: string;
  lookupLatencyMs?: number;
  degradeError?: SemcacheError;
  storeError?: SemcacheError;
  etag?: string;
  revision?: number;
  operation: "generate" | "stream";
}

export type SemcacheMiddlewareSpecVersion = "v4" | "v3";

export interface SemcacheMiddlewareOptions<
  TSpec extends SemcacheMiddlewareSpecVersion = "v4",
> {
  /** Scoped `CacheHandle` or `BundleHandle` created from `SemcacheClient`. */
  cache: CacheHandle | BundleHandle;
  /** Default `bundleId` when `cache` is a `CacheHandle` (can be overridden per request via `providerOptions.semcache`). */
  bundleId?: string;
  /** Default `bundleVersion` when `cache` is a `CacheHandle` (defaults to `"default"` if omitted). */
  bundleVersion?: string;
  /**
   * Execution mode:
   * - `"active"` (default, or inherited from `cache.mode`): serve cache hits directly and skip the LLM.
   * - `"observe"`: always call the LLM and return live output while shadowing lookups/writes.
   */
  mode?: CacheMode;
  /** Lookup timeout override in milliseconds (defaults to client's `getTimeoutMs`). */
  lookupTimeoutMs?: number;
  /** Relative TTL in seconds applied when neither request nor handle specifies one. */
  expireInSeconds?: number;
  /** Read-your-writes consistency flag for lookups. */
  consistent?: boolean;
  /**
   * Namespace cached entries by `model.provider` and `model.modelId` automatically.
   * Enable when comparing or routing multiple models against the same bundle. Defaults to `false`.
   */
  scopeByModel?: boolean;
  /**
   * Maximum character length for auto-extracted prompt questions (default `4_000`).
   * Requests whose auto-extracted question exceeds this limit bypass the cache unless
   * an explicit `providerOptions.semcache.question` or `resolveContext` is supplied.
   */
  maxQuestionChars?: number;
  /** Optional custom resolver for `(bundleId, bundleVersion, question)` per model call. */
  resolveContext?: (
    params: AiSdkCallOptions,
    model: AiSdkModelInfo,
  ) => SemcacheResolvedContext | null | undefined | Promise<SemcacheResolvedContext | null | undefined>;
  /** Optional hook invoked on active cache hits (great for Langfuse/Braintrust/Helicone tagging). */
  onHit?: (event: SemcacheAiSdkHitEvent) => void | Promise<void>;
  /** Optional hook invoked on active cache misses or degradations. */
  onMiss?: (event: SemcacheAiSdkMissEvent) => void | Promise<void>;
  /** Optional hook invoked in `"observe"` mode with both `cachedAnswer` and `liveAnswer`. */
  onObserve?: OnObserveCallback;
  /** Optional lifecycle hook (e.g. Next.js `after` or Cloudflare `ctx.waitUntil`) for non-blocking writes/shadowing. */
  waitUntil?: WaitUntilFn;
  /**
   * Vercel AI SDK middleware specification version.
   * Defaults to `"v4"` (AI SDK v7). Pass `"v3"` when using AI SDK v6 (`@ai-sdk/provider` v3).
   */
  specificationVersion?: TSpec;
}

export interface SemcacheLanguageModelMiddleware<
  TSpec extends SemcacheMiddlewareSpecVersion = "v4",
> {
  readonly specificationVersion: TSpec;
  wrapGenerate: <TParams extends AiSdkCallOptions, TResult extends AiSdkGenerateResult>(options: {
    doGenerate: () => PromiseLike<TResult>;
    doStream: () => PromiseLike<AiSdkStreamResult<any>>;
    params: TParams;
    model: AiSdkModelInfo;
  }) => Promise<TResult>;
  wrapStream: <TParams extends AiSdkCallOptions, TResult extends AiSdkStreamResult<any>>(options: {
    doGenerate: () => PromiseLike<AiSdkGenerateResult>;
    doStream: () => PromiseLike<TResult>;
    params: TParams;
    model: AiSdkModelInfo;
  }) => Promise<TResult>;
}

const ZERO_USAGE: AiSdkUsage = {
  inputTokens: {
    total: 0,
    noCache: 0,
    cacheRead: 0,
    cacheWrite: 0,
  },
  outputTokens: {
    total: 0,
    text: 0,
    reasoning: 0,
  },
};

const STOP_FINISH_REASON: AiSdkFinishReason = {
  unified: "stop",
  raw: undefined,
};

const DEFAULT_MAX_QUESTION_CHARS = 4_000;

function nowMs(): number {
  return typeof globalThis.performance?.now === "function"
    ? globalThis.performance.now()
    : Date.now();
}

function toSemcacheError(err: unknown): SemcacheError {
  if (err instanceof SemcacheError) return err;
  return new SemcacheError({
    kind: "internal",
    status: 500,
    detail: err instanceof Error ? err.message : String(err),
  });
}

async function safeInvoke<T>(
  fn: ((event: T) => void | Promise<void>) | undefined,
  event: T,
): Promise<void> {
  if (!fn) return;
  try {
    await fn(event);
  } catch {
    // Telemetry/observe callbacks must never break live model calls.
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

async function shortSha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return hex.slice(0, 16);
}

/**
 * Extracts the latest user text message from a Vercel AI SDK prompt array.
 * Returns `undefined` when the prompt contains tool-loop messages, multimodal-only user parts,
 * or empty user text.
 */
export function extractQuestionFromPrompt(
  prompt: ReadonlyArray<AiSdkPromptMessage>,
): string | undefined {
  if (!Array.isArray(prompt) || prompt.length === 0) return undefined;

  for (const msg of prompt) {
    if (msg.role === "tool") return undefined;
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === "tool-call" || part.type === "tool-result") {
          return undefined;
        }
      }
    }
  }

  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i];
    if (!msg || msg.role !== "user") continue;
    if (typeof msg.content === "string") {
      const trimmed = msg.content.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }
    if (Array.isArray(msg.content)) {
      const textParts: string[] = [];
      for (const part of msg.content) {
        if (part.type !== "text") {
          // Non-text user parts (files, images) cannot be safely keyed by text alone.
          return undefined;
        }
        if (typeof part.text === "string" && part.text.trim().length > 0) {
          textParts.push(part.text.trim());
        }
      }
      const joined = textParts.join("\n").trim();
      return joined.length > 0 ? joined : undefined;
    }
  }

  return undefined;
}

function readProviderOptions(params: AiSdkCallOptions): SemcacheProviderOptions | undefined {
  const raw = params.providerOptions?.semcache as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const out: SemcacheProviderOptions = {};
  if (typeof raw.bundleId === "string") out.bundleId = raw.bundleId;
  if (typeof raw.bundleVersion === "string") out.bundleVersion = raw.bundleVersion;
  if (typeof raw.question === "string") out.question = raw.question;
  if (typeof raw.cacheable === "boolean") out.cacheable = raw.cacheable;
  if (raw.mode === "active" || raw.mode === "observe") out.mode = raw.mode;
  if (typeof raw.expireInSeconds === "number") out.expireInSeconds = raw.expireInSeconds;
  if (typeof raw.expireAt === "string") out.expireAt = raw.expireAt;
  if (typeof raw.consistent === "boolean") out.consistent = raw.consistent;
  return out;
}

function buildHitProviderMetadata(params: {
  cacheId: string;
  bundleId: string;
  bundleVersion: string;
  candidate: Candidate;
}): AiSdkProviderMetadata {
  return {
    semcache: {
      hit: true,
      cacheId: params.cacheId,
      bundleId: params.bundleId,
      bundleVersion: params.bundleVersion,
      matchedBy: params.candidate.matchedBy,
      matchedQuestion: params.candidate.question,
      probability: params.candidate.probability,
      etag: params.candidate.etag,
      revision: params.candidate.revision,
    },
  };
}

function extractCacheableGenerateText(result: AiSdkGenerateResult): {
  text?: string;
  skippedReason?: string;
} {
  if (result.finishReason?.unified !== "stop") {
    return { skippedReason: `finish_reason:${result.finishReason?.unified ?? "unknown"}` };
  }
  if (!Array.isArray(result.content) || result.content.length === 0) {
    return { skippedReason: "empty_content" };
  }
  const texts: string[] = [];
  for (const part of result.content) {
    if (part.type !== "text") {
      return { skippedReason: `non_text_part:${part.type}` };
    }
    if (typeof part.text === "string") {
      texts.push(part.text);
    }
  }
  const combined = texts.join("");
  if (combined.trim().length === 0) {
    return { skippedReason: "empty_text" };
  }
  return { text: combined };
}

function createCachedTextStream(params: {
  answer: string;
  providerMetadata: AiSdkProviderMetadata;
}): ReadableStream<AiSdkStreamPart> {
  const parts: AiSdkStreamPart[] = [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "semcache-0" },
    { type: "text-delta", id: "semcache-0", delta: params.answer },
    { type: "text-end", id: "semcache-0" },
    {
      type: "finish",
      usage: ZERO_USAGE,
      finishReason: STOP_FINISH_REASON,
      providerMetadata: params.providerMetadata,
    },
  ];
  let idx = 0;
  return new ReadableStream<AiSdkStreamPart>({
    pull(controller) {
      const next = parts[idx++];
      if (next !== undefined) {
        controller.enqueue(next);
      } else {
        controller.close();
      }
    },
  });
}

interface EffectiveCallContext {
  bundleId: string;
  bundleVersion: string;
  question: string;
  mode: CacheMode;
  expireInSeconds?: number;
  expireAt?: Date | string;
  consistent?: boolean;
}

/**
 * Creates a zero-dependency Vercel AI SDK `LanguageModelMiddleware` backed by Semcache.
 *
 * Compatible with AI SDK v7 (`specificationVersion: "v4"`, default) and AI SDK v6
 * (`specificationVersion: "v3"`). Supports both `"active"` caching (default) and
 * `"observe"` shadow mode, streaming and non-streaming calls, structured JSON outputs,
 * and client-side AES-256-GCM encryption via the underlying `CacheHandle` / `BundleHandle`.
 */
export function semcacheMiddleware<TSpec extends SemcacheMiddlewareSpecVersion = "v4">(
  options: SemcacheMiddlewareOptions<TSpec>,
): SemcacheLanguageModelMiddleware<TSpec> {
  const cacheHandle =
    options.cache instanceof BundleHandle ? options.cache.cacheHandle : options.cache;
  const defaultBundleId =
    options.bundleId ?? (options.cache instanceof BundleHandle ? options.cache.bundleId : undefined);
  const defaultBundleVersion =
    options.bundleVersion ??
    (options.cache instanceof BundleHandle ? options.cache.bundleVersion : undefined);
  const defaultMode = validateCacheMode(options.mode ?? cacheHandle.mode);
  const defaultExpireInSeconds = options.expireInSeconds ?? cacheHandle.defaultExpireInSeconds;
  const onObserve = options.onObserve ?? cacheHandle.onObserve;
  const waitUntil = options.waitUntil ?? cacheHandle.waitUntil;
  const lookupTimeoutMs = options.lookupTimeoutMs ?? cacheHandle.defaultGetTimeoutMs;
  const maxQuestionChars = options.maxQuestionChars ?? DEFAULT_MAX_QUESTION_CHARS;
  const specVersion = (options.specificationVersion ?? "v4") as TSpec;

  async function resolveEffectiveContext(
    params: AiSdkCallOptions,
    model: AiSdkModelInfo,
  ): Promise<EffectiveCallContext | undefined> {
    if (params.abortSignal?.aborted) return undefined;

    const providerOpts = readProviderOptions(params);
    if (providerOpts?.cacheable === false) return undefined;

    let resolved: SemcacheResolvedContext | null | undefined;
    if (options.resolveContext) {
      resolved = await options.resolveContext(params, model);
      if (!resolved || resolved.cacheable === false) return undefined;
    }

    const bundleId = resolved?.bundleId ?? providerOpts?.bundleId ?? defaultBundleId;
    if (!bundleId || bundleId.trim().length === 0) {
      return undefined;
    }

    let question = resolved?.question ?? providerOpts?.question;
    if (question === undefined) {
      const extracted = extractQuestionFromPrompt(params.prompt);
      if (!extracted || extracted.length > maxQuestionChars) {
        return undefined;
      }
      question = extracted;
    } else {
      question = question.trim();
      if (question.length === 0) return undefined;
    }

    const baseVersion =
      resolved?.bundleVersion ??
      providerOpts?.bundleVersion ??
      defaultBundleVersion ??
      DEFAULT_BUNDLE_VERSION;

    const suffixParts: string[] = [];
    if (options.scopeByModel) {
      suffixParts.push(`model=${model.provider}/${model.modelId}`);
    }
    if (params.responseFormat?.type === "json") {
      const formatHash = await shortSha256Hex(canonicalJson(params.responseFormat));
      suffixParts.push(`json=${formatHash}`);
    }

    const bundleVersion =
      suffixParts.length > 0 ? `${baseVersion}|${suffixParts.join("|")}` : baseVersion;

    const mode = validateCacheMode(resolved?.mode ?? providerOpts?.mode ?? defaultMode);
    const expireAt = resolved?.expireAt ?? providerOpts?.expireAt;
    const expireInSeconds =
      expireAt !== undefined
        ? undefined
        : (resolved?.expireInSeconds ?? providerOpts?.expireInSeconds ?? defaultExpireInSeconds);
    validateTtl(expireInSeconds, expireAt);

    return {
      bundleId,
      bundleVersion,
      question,
      mode,
      expireInSeconds,
      expireAt,
      consistent: resolved?.consistent ?? providerOpts?.consistent ?? options.consistent,
    };
  }

  async function runShadowLookup(
    ctx: EffectiveCallContext,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; candidate?: Candidate; latencyMs: number }
    | { ok: false; error: SemcacheError; latencyMs: number }
  > {
    const started = nowMs();
    try {
      const res = await cacheHandle.get(
        {
          bundleId: ctx.bundleId,
          bundleVersion: ctx.bundleVersion,
          question: ctx.question,
          k: 1,
          consistent: ctx.consistent,
        },
        {
          timeoutMs: lookupTimeoutMs,
          signal,
        },
      );
      return {
        ok: true,
        candidate: res.candidates[0],
        latencyMs: Math.max(0, Math.round(nowMs() - started)),
      };
    } catch (err) {
      return {
        ok: false,
        error: toSemcacheError(err),
        latencyMs: Math.max(0, Math.round(nowMs() - started)),
      };
    }
  }

  async function bestEffortStore(
    ctx: EffectiveCallContext,
    answer: string,
    signal?: AbortSignal,
  ): Promise<{ stored: boolean; etag?: string; revision?: number; storeError?: SemcacheError }> {
    try {
      const setRes = await cacheHandle.set(
        {
          bundleId: ctx.bundleId,
          bundleVersion: ctx.bundleVersion,
          question: ctx.question,
          answer,
          expireInSeconds: ctx.expireInSeconds,
          expireAt: ctx.expireAt,
        },
        { signal },
      );
      return {
        stored: setRes.stored,
        etag: setRes.etag,
        revision: setRes.revision,
      };
    } catch (err) {
      return {
        stored: false,
        storeError: toSemcacheError(err),
      };
    }
  }

  async function finalizeObserve(params: {
    ctx: EffectiveCallContext;
    lookupPromise: ReturnType<typeof runShadowLookup>;
    liveText?: string;
    signal?: AbortSignal;
  }): Promise<void> {
    const lookup = await params.lookupPromise;
    if (params.liveText === undefined) {
      return;
    }

    if (!lookup.ok) {
      await safeInvoke(onObserve, {
        cacheId: cacheHandle.cacheId,
        bundleId: params.ctx.bundleId,
        bundleVersion: params.ctx.bundleVersion,
        question: params.ctx.question,
        hit: false,
        liveAnswer: params.liveText,
        stored: false,
        degraded: true,
        lookupLatencyMs: lookup.latencyMs,
        degradeError: lookup.error,
      });
      return;
    }

    if (lookup.candidate) {
      await safeInvoke(onObserve, {
        cacheId: cacheHandle.cacheId,
        bundleId: params.ctx.bundleId,
        bundleVersion: params.ctx.bundleVersion,
        question: params.ctx.question,
        hit: true,
        liveAnswer: params.liveText,
        cachedAnswer: lookup.candidate.answer,
        matchedQuestion: lookup.candidate.question,
        matchedBy: lookup.candidate.matchedBy,
        probability: lookup.candidate.probability,
        etag: lookup.candidate.etag,
        revision: lookup.candidate.revision,
        stored: false,
        degraded: false,
        lookupLatencyMs: lookup.latencyMs,
      });
      return;
    }

    const storedRes = await bestEffortStore(params.ctx, params.liveText, params.signal);
    const event: ObserveEvent = {
      cacheId: cacheHandle.cacheId,
      bundleId: params.ctx.bundleId,
      bundleVersion: params.ctx.bundleVersion,
      question: params.ctx.question,
      hit: false,
      liveAnswer: params.liveText,
      stored: storedRes.stored,
      degraded: false,
      lookupLatencyMs: lookup.latencyMs,
    };
    if (storedRes.etag !== undefined) event.etag = storedRes.etag;
    if (storedRes.revision !== undefined) event.revision = storedRes.revision;
    if (storedRes.storeError !== undefined) event.storeError = storedRes.storeError;
    await safeInvoke(onObserve, event);
  }

  function scheduleOrAwait(work: () => Promise<void>): Promise<void> | void {
    const promise = work().catch(() => {});
    if (waitUntil) {
      waitUntil(promise);
      return;
    }
    return promise;
  }

  return {
    specificationVersion: specVersion,

    async wrapGenerate<TParams extends AiSdkCallOptions, TResult extends AiSdkGenerateResult>({
      doGenerate,
      params,
      model,
    }: {
      doGenerate: () => PromiseLike<TResult>;
      doStream: () => PromiseLike<AiSdkStreamResult<any>>;
      params: TParams;
      model: AiSdkModelInfo;
    }): Promise<TResult> {
      const ctx = await resolveEffectiveContext(params, model);
      if (!ctx) {
        return await doGenerate();
      }

      if (ctx.mode === "observe") {
        const lookupPromise = runShadowLookup(ctx, params.abortSignal);
        let result: TResult;
        try {
          result = await doGenerate();
        } catch (err) {
          void lookupPromise.catch(() => {});
          throw err;
        }
        const extracted = extractCacheableGenerateText(result);
        await scheduleOrAwait(() =>
          finalizeObserve({
            ctx,
            lookupPromise,
            liveText: extracted.text,
            signal: params.abortSignal,
          }),
        );
        return result;
      }

      const started = nowMs();
      let degraded = false;
      let degradeError: SemcacheError | undefined;
      let lookupLatencyMs: number | undefined;

      try {
        const res = await cacheHandle.get(
          {
            bundleId: ctx.bundleId,
            bundleVersion: ctx.bundleVersion,
            question: ctx.question,
            k: 1,
            consistent: ctx.consistent,
          },
          {
            timeoutMs: lookupTimeoutMs,
            signal: params.abortSignal,
          },
        );
        lookupLatencyMs = Math.max(0, Math.round(nowMs() - started));
        const best = res.candidates[0];
        if (best) {
          const providerMetadata = buildHitProviderMetadata({
            cacheId: cacheHandle.cacheId,
            bundleId: ctx.bundleId,
            bundleVersion: ctx.bundleVersion,
            candidate: best,
          });
          await safeInvoke(options.onHit, {
            cacheId: cacheHandle.cacheId,
            bundleId: ctx.bundleId,
            bundleVersion: ctx.bundleVersion,
            question: ctx.question,
            answer: best.answer,
            matchedQuestion: best.question,
            matchedBy: best.matchedBy,
            probability: best.probability,
            etag: best.etag,
            revision: best.revision,
            lookupLatencyMs,
            operation: "generate",
          });
          return {
            content: [{ type: "text", text: best.answer }],
            finishReason: STOP_FINISH_REASON,
            usage: ZERO_USAGE,
            providerMetadata,
            warnings: [],
          } as unknown as TResult;
        }
      } catch (err) {
        lookupLatencyMs = Math.max(0, Math.round(nowMs() - started));
        if (
          !(err instanceof SemcacheError) ||
          !err.isDegradable() ||
          params.abortSignal?.aborted
        ) {
          throw err;
        }
        degraded = true;
        degradeError = err;
      }

      const result = await doGenerate();
      const extracted = extractCacheableGenerateText(result);

      await scheduleOrAwait(async () => {
        if (degraded || extracted.text === undefined) {
          await safeInvoke(options.onMiss, {
            cacheId: cacheHandle.cacheId,
            bundleId: ctx.bundleId,
            bundleVersion: ctx.bundleVersion,
            question: ctx.question,
            answer: extracted.text,
            stored: false,
            degraded,
            skippedReason: extracted.skippedReason,
            lookupLatencyMs,
            degradeError,
            operation: "generate",
          });
          return;
        }

        const storedRes = await bestEffortStore(ctx, extracted.text, params.abortSignal);
        await safeInvoke(options.onMiss, {
          cacheId: cacheHandle.cacheId,
          bundleId: ctx.bundleId,
          bundleVersion: ctx.bundleVersion,
          question: ctx.question,
          answer: extracted.text,
          stored: storedRes.stored,
          degraded: false,
          lookupLatencyMs,
          etag: storedRes.etag,
          revision: storedRes.revision,
          storeError: storedRes.storeError,
          operation: "generate",
        });
      });

      return result;
    },

    async wrapStream<TParams extends AiSdkCallOptions, TResult extends AiSdkStreamResult<any>>({
      doStream,
      params,
      model,
    }: {
      doGenerate: () => PromiseLike<AiSdkGenerateResult>;
      doStream: () => PromiseLike<TResult>;
      params: TParams;
      model: AiSdkModelInfo;
    }): Promise<TResult> {
      const ctx = await resolveEffectiveContext(params, model);
      if (!ctx) {
        return await doStream();
      }

      let shadowLookupPromise: ReturnType<typeof runShadowLookup> | undefined;
      let degraded = false;
      let degradeError: SemcacheError | undefined;
      let lookupLatencyMs: number | undefined;

      if (ctx.mode === "observe") {
        shadowLookupPromise = runShadowLookup(ctx, params.abortSignal);
      } else {
        const started = nowMs();
        try {
          const res = await cacheHandle.get(
            {
              bundleId: ctx.bundleId,
              bundleVersion: ctx.bundleVersion,
              question: ctx.question,
              k: 1,
              consistent: ctx.consistent,
            },
            {
              timeoutMs: lookupTimeoutMs,
              signal: params.abortSignal,
            },
          );
          lookupLatencyMs = Math.max(0, Math.round(nowMs() - started));
          const best = res.candidates[0];
          if (best) {
            const providerMetadata = buildHitProviderMetadata({
              cacheId: cacheHandle.cacheId,
              bundleId: ctx.bundleId,
              bundleVersion: ctx.bundleVersion,
              candidate: best,
            });
            await safeInvoke(options.onHit, {
              cacheId: cacheHandle.cacheId,
              bundleId: ctx.bundleId,
              bundleVersion: ctx.bundleVersion,
              question: ctx.question,
              answer: best.answer,
              matchedQuestion: best.question,
              matchedBy: best.matchedBy,
              probability: best.probability,
              etag: best.etag,
              revision: best.revision,
              lookupLatencyMs,
              operation: "stream",
            });
            return {
              stream: createCachedTextStream({
                answer: best.answer,
                providerMetadata,
              }),
            } as unknown as TResult;
          }
        } catch (err) {
          lookupLatencyMs = Math.max(0, Math.round(nowMs() - started));
          if (
            !(err instanceof SemcacheError) ||
            !err.isDegradable() ||
            params.abortSignal?.aborted
          ) {
            throw err;
          }
          degraded = true;
          degradeError = err;
        }
      }

      let streamResult: TResult;
      try {
        streamResult = await doStream();
      } catch (err) {
        if (shadowLookupPromise) {
          void shadowLookupPromise.catch(() => {});
        }
        throw err;
      }

      const chunks: string[] = [];
      let nonTextReason: string | undefined;
      let finishUnified: string | undefined;

      const ALLOWED_PASSTHROUGH_TYPES = new Set([
        "stream-start",
        "response-metadata",
        "text-start",
        "text-delta",
        "text-end",
        "finish",
        "ping",
        "raw",
      ]);

      type StreamChunkShape = {
        type: string;
        delta?: string;
        finishReason?: { unified: string; raw: string | undefined };
      };

      const transform = new TransformStream<StreamChunkShape, StreamChunkShape>({
        transform(chunk, controller) {
          if (chunk.type === "text-delta" && typeof chunk.delta === "string") {
            chunks.push(chunk.delta);
          } else if (chunk.type === "finish") {
            finishUnified = chunk.finishReason?.unified;
          } else if (!ALLOWED_PASSTHROUGH_TYPES.has(chunk.type) && nonTextReason === undefined) {
            nonTextReason = `non_text_chunk:${chunk.type}`;
          }
          controller.enqueue(chunk);
        },
        async flush() {
          let skippedReason = nonTextReason;
          if (skippedReason === undefined && finishUnified !== "stop") {
            skippedReason = `finish_reason:${finishUnified ?? "missing"}`;
          }
          const combined = chunks.join("");
          if (skippedReason === undefined && combined.trim().length === 0) {
            skippedReason = "empty_text";
          }
          const liveText = skippedReason === undefined ? combined : undefined;

          if (ctx.mode === "observe" && shadowLookupPromise) {
            await scheduleOrAwait(() =>
              finalizeObserve({
                ctx,
                lookupPromise: shadowLookupPromise,
                liveText,
                signal: params.abortSignal,
              }),
            );
            return;
          }

          await scheduleOrAwait(async () => {
            if (degraded || liveText === undefined) {
              await safeInvoke(options.onMiss, {
                cacheId: cacheHandle.cacheId,
                bundleId: ctx.bundleId,
                bundleVersion: ctx.bundleVersion,
                question: ctx.question,
                answer: liveText,
                stored: false,
                degraded,
                skippedReason,
                lookupLatencyMs,
                degradeError,
                operation: "stream",
              });
              return;
            }

            const storedRes = await bestEffortStore(ctx, liveText, params.abortSignal);
            await safeInvoke(options.onMiss, {
              cacheId: cacheHandle.cacheId,
              bundleId: ctx.bundleId,
              bundleVersion: ctx.bundleVersion,
              question: ctx.question,
              answer: liveText,
              stored: storedRes.stored,
              degraded: false,
              lookupLatencyMs,
              etag: storedRes.etag,
              revision: storedRes.revision,
              storeError: storedRes.storeError,
              operation: "stream",
            });
          });
        },
      });

      return {
        ...streamResult,
        stream: streamResult.stream.pipeThrough(transform),
      } as unknown as TResult;
    },
  };
}
