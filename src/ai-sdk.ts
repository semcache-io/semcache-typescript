import {
  BundleHandle,
  CacheHandle,
  invokeWaitUntil,
  undecryptableKeyError,
  validateCacheMode,
} from "./porcelain.js";
import {
  DEFAULT_BUNDLE_VERSION,
  MAX_QUESTION_CHARS,
  SemcacheError,
  sanitizeQuestion,
  unicodeLength,
  type CacheMode,
  type Candidate,
  type MatchedBy,
  type ObserveEvent,
  type OnObserveCallback,
  type WaitUntilFn,
} from "./types.js";
import { validatePositiveTimeoutMs, validateTtl } from "./validation.js";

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
  tools?: ReadonlyArray<unknown>;
  toolChoice?: unknown;
  stopSequences?: ReadonlyArray<string>;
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
  undecryptableCount?: number;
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
  /**
   * Relative TTL in seconds overriding `cache.defaultExpireInSeconds` when the request does not
   * specify its own TTL (precedence: `resolveContext` > `providerOptions.semcache` > middleware
   * `expireInSeconds` > cache handle `defaultExpireInSeconds`).
   */
  expireInSeconds?: number;
  /** Read-your-writes consistency flag for lookups. */
  consistent?: boolean;
  /**
   * Namespace cached entries by `model.provider` and `model.modelId` automatically.
   * Enable when comparing or routing multiple models against the same bundle. Defaults to `false`.
   */
  scopeByModel?: boolean;
  /**
   * Namespace cached entries by exact system prompt text (`role === "system"` messages) so
   * prompts with different hidden instructions never collide. Defaults to `true`.
   */
  scopeBySystemPrompt?: boolean;
  /**
   * Maximum Unicode character length for auto-extracted prompt questions (default `4_096`).
   * Requests whose question exceeds this limit bypass the cache.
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

const DEFAULT_MAX_QUESTION_CHARS = MAX_QUESTION_CHARS;

function callerAbortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function isEncryptionConfigError(err: SemcacheError): boolean {
  return err.kind === "invalid_input" && err.detail.toLowerCase().includes("encryption keyring");
}

function extractSystemPrompts(prompt: ReadonlyArray<AiSdkPromptMessage>): string[] {
  if (!Array.isArray(prompt)) return [];
  const out: string[] = [];
  for (const msg of prompt) {
    if (!msg || msg.role !== "system") continue;
    if (typeof msg.content === "string") {
      if (msg.content.length > 0) out.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      const serialized = canonicalJson(msg.content);
      if (serialized.length > 0) out.push(serialized);
    }
  }
  return out;
}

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
 * Extracts the single-turn user text message from a Vercel AI SDK prompt array.
 * Returns `undefined` for multi-turn chats (>1 user turn or any assistant turn),
 * tool-loop messages, multimodal user parts, or empty user text.
 */
export function extractQuestionFromPrompt(
  prompt: ReadonlyArray<AiSdkPromptMessage>,
): string | undefined {
  if (!Array.isArray(prompt) || prompt.length === 0) return undefined;

  let singleUserMsg: AiSdkPromptMessage | undefined;
  let userCount = 0;

  for (const msg of prompt) {
    if (!msg) continue;
    if (msg.role === "tool" || msg.role === "assistant") {
      return undefined;
    }
    if (msg.role === "user") {
      userCount++;
      if (userCount > 1) {
        return undefined;
      }
      singleUserMsg = msg;
    }
  }

  if (!singleUserMsg) return undefined;

  if (typeof singleUserMsg.content === "string") {
    const cleaned = sanitizeQuestion(singleUserMsg.content).trim();
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (Array.isArray(singleUserMsg.content)) {
    const textParts: string[] = [];
    for (const part of singleUserMsg.content) {
      if (part.type !== "text") {
        // Non-text user parts (files, images) cannot be safely keyed by text alone.
        return undefined;
      }
      if (typeof part.text === "string") {
        const cleaned = sanitizeQuestion(part.text).trim();
        if (cleaned.length > 0) {
          textParts.push(cleaned);
        }
      }
    }
    const joined = textParts.join("\n").trim();
    return joined.length > 0 ? joined : undefined;
  }

  return undefined;
}

function readProviderOptions(params: AiSdkCallOptions): SemcacheProviderOptions | undefined {
  const raw = params.providerOptions?.semcache as Record<string, unknown> | undefined;
  if (raw === undefined) {
    return undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SemcacheError({
      kind: "invalid_input",
      status: 400,
      detail: "providerOptions.semcache must be a plain object",
      fields: [{ field: "providerOptions.semcache", message: "must be an object" }],
    });
  }
  function failField(field: string, expected: string): never {
    throw new SemcacheError({
      kind: "invalid_input",
      status: 400,
      detail: `providerOptions.semcache.${field} must be ${expected}`,
      fields: [{ field: `providerOptions.semcache.${field}`, message: `must be ${expected}` }],
    });
  }
  const out: SemcacheProviderOptions = {};
  if (raw.bundleId !== undefined) {
    if (typeof raw.bundleId !== "string") failField("bundleId", "a string");
    out.bundleId = raw.bundleId;
  }
  if (raw.bundleVersion !== undefined) {
    if (typeof raw.bundleVersion !== "string") failField("bundleVersion", "a string");
    out.bundleVersion = raw.bundleVersion;
  }
  if (raw.question !== undefined) {
    if (typeof raw.question !== "string") failField("question", "a string");
    out.question = raw.question;
  }
  if (raw.cacheable !== undefined) {
    if (typeof raw.cacheable !== "boolean") failField("cacheable", "a boolean");
    out.cacheable = raw.cacheable;
  }
  if (raw.mode !== undefined) {
    if (raw.mode !== "active" && raw.mode !== "observe") {
      failField("mode", '"active" or "observe"');
    }
    out.mode = raw.mode;
  }
  if (raw.expireInSeconds !== undefined) {
    if (typeof raw.expireInSeconds !== "number") failField("expireInSeconds", "a number");
    out.expireInSeconds = raw.expireInSeconds;
  }
  if (raw.expireAt !== undefined) {
    if (typeof raw.expireAt !== "string") failField("expireAt", "an ISO-8601 string");
    out.expireAt = raw.expireAt;
  }
  if (raw.consistent !== undefined) {
    if (typeof raw.consistent !== "boolean") failField("consistent", "a boolean");
    out.consistent = raw.consistent;
  }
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
    if (part.type === "reasoning" || part.type === "reasoning-file") {
      continue;
    }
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
  requestBundleVersion?: string;
  question: string;
  autoExtracted: boolean;
  hasStrictFormatOrTools: boolean;
  mode: CacheMode;
  expireInSeconds?: number;
  expireAt?: Date | string;
  ttlError?: SemcacheError;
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
  if (options.expireInSeconds !== undefined) {
    validateTtl(options.expireInSeconds, undefined);
  }
  if (options.lookupTimeoutMs !== undefined) {
    validatePositiveTimeoutMs("lookupTimeoutMs", options.lookupTimeoutMs);
  }
  const defaultExpireInSeconds = options.expireInSeconds ?? cacheHandle.defaultExpireInSeconds;
  const onObserve = options.onObserve ?? cacheHandle.onObserve;
  const waitUntil = options.waitUntil ?? cacheHandle.waitUntil;
  const lookupTimeoutMs = options.lookupTimeoutMs ?? cacheHandle.defaultGetTimeoutMs;
  const maxQuestionChars = options.maxQuestionChars ?? DEFAULT_MAX_QUESTION_CHARS;
  const scopeBySystemPrompt = options.scopeBySystemPrompt ?? true;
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
    let autoExtracted = false;
    if (question === undefined) {
      autoExtracted = true;
      const extracted = extractQuestionFromPrompt(params.prompt);
      if (!extracted || unicodeLength(extracted) > maxQuestionChars) {
        return undefined;
      }
      question = extracted;
    } else {
      question = sanitizeQuestion(question).trim();
      if (question.length === 0 || unicodeLength(question) > MAX_QUESTION_CHARS) {
        return undefined;
      }
    }

    const explicitBaseVersion =
      resolved?.bundleVersion ?? providerOpts?.bundleVersion ?? defaultBundleVersion;
    const baseVersion = explicitBaseVersion ?? DEFAULT_BUNDLE_VERSION;

    const suffixParts: string[] = [];
    if (options.scopeByModel) {
      suffixParts.push(`model=${model.provider}/${model.modelId}`);
    }
    if (scopeBySystemPrompt) {
      const systemPrompts = extractSystemPrompts(params.prompt);
      if (systemPrompts.length > 0) {
        const sysHash = await shortSha256Hex(canonicalJson(systemPrompts));
        suffixParts.push(`sys=${sysHash}`);
      }
    }
    const hasJsonFormat = params.responseFormat?.type === "json";
    if (hasJsonFormat) {
      const formatHash = await shortSha256Hex(canonicalJson(params.responseFormat));
      suffixParts.push(`json=${formatHash}`);
    }
    const hasTools = Array.isArray(params.tools) && params.tools.length > 0;
    if (hasTools) {
      const toolsHash = await shortSha256Hex(
        canonicalJson({ tools: params.tools, toolChoice: params.toolChoice ?? null }),
      );
      suffixParts.push(`tools=${toolsHash}`);
    }
    const hasStopSequences = Array.isArray(params.stopSequences) && params.stopSequences.length > 0;
    if (hasStopSequences) {
      const stopHash = await shortSha256Hex(canonicalJson(params.stopSequences));
      suffixParts.push(`stop=${stopHash}`);
    }
    const hasStrictFormatOrTools = hasJsonFormat || hasTools || hasStopSequences;

    // Omit bundle_version on the wire when neither an explicit version nor scoping suffixes
    // exist, so Answer Store auto-versioning (Golden Lock / open draft) works cleanly (BB-284).
    const requestBundleVersion =
      suffixParts.length > 0
        ? `${baseVersion}|${suffixParts.join("|")}`
        : explicitBaseVersion;
    const bundleVersion = requestBundleVersion ?? DEFAULT_BUNDLE_VERSION;

    const mode = validateCacheMode(resolved?.mode ?? providerOpts?.mode ?? defaultMode);
    let expireAt: Date | string | undefined;
    let expireInSeconds: number | undefined;
    let ttlError: SemcacheError | undefined;
    try {
      if (resolved) {
        validateTtl(resolved.expireInSeconds, resolved.expireAt);
      }
      if (providerOpts) {
        validateTtl(providerOpts.expireInSeconds, providerOpts.expireAt);
      }
      if (resolved?.expireAt !== undefined || resolved?.expireInSeconds !== undefined) {
        expireAt = resolved.expireAt;
        expireInSeconds = resolved.expireInSeconds;
      } else if (
        providerOpts?.expireAt !== undefined ||
        providerOpts?.expireInSeconds !== undefined
      ) {
        expireAt = providerOpts.expireAt;
        expireInSeconds = providerOpts.expireInSeconds;
      } else {
        expireInSeconds = defaultExpireInSeconds;
      }
      validateTtl(expireInSeconds, expireAt);
    } catch (err) {
      if (mode === "observe") {
        ttlError = toSemcacheError(err);
      } else {
        throw err;
      }
    }

    return {
      bundleId,
      bundleVersion,
      requestBundleVersion,
      question,
      autoExtracted,
      hasStrictFormatOrTools,
      mode,
      expireInSeconds,
      expireAt,
      ttlError,
      consistent: resolved?.consistent ?? providerOpts?.consistent ?? options.consistent,
    };
  }

  async function runShadowLookup(
    ctx: EffectiveCallContext,
    signal?: AbortSignal,
  ): Promise<
    | {
        ok: true;
        candidate?: Candidate;
        servedBundleId?: string;
        servedBundleVersion?: string;
        versionMismatch?: boolean;
        undecryptableCount: number;
        latencyMs: number;
      }
    | { ok: false; error: SemcacheError; latencyMs: number }
  > {
    const started = nowMs();
    try {
      const res = await cacheHandle.get(
        {
          bundleId: ctx.bundleId,
          bundleVersion: ctx.requestBundleVersion,
          question: ctx.question,
          k: 1,
          consistent: ctx.consistent,
        },
        {
          timeoutMs: lookupTimeoutMs,
          signal,
        },
      );
      const rawCandidate = res.candidates[0];
      const versionMismatch =
        rawCandidate !== undefined &&
        ctx.hasStrictFormatOrTools &&
        res.servedBundleVersion !== undefined &&
        res.servedBundleVersion !== ctx.bundleVersion;
      return {
        ok: true,
        candidate: versionMismatch ? undefined : rawCandidate,
        servedBundleId: res.servedBundleId,
        servedBundleVersion: res.servedBundleVersion,
        versionMismatch,
        undecryptableCount: res.undecryptableCount ?? 0,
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
  ): Promise<{
    stored: boolean;
    etag?: string;
    revision?: number;
    bundleVersion?: string;
    storeError?: SemcacheError;
  }> {
    if (ctx.ttlError) {
      return { stored: false, storeError: ctx.ttlError };
    }
    try {
      const setRes = await cacheHandle.set(
        {
          bundleId: ctx.bundleId,
          bundleVersion: ctx.requestBundleVersion,
          question: ctx.question,
          answer,
          expireInSeconds: ctx.expireInSeconds,
          expireAt: ctx.expireAt,
        },
        { timeoutMs: lookupTimeoutMs, retry: false, signal },
      );
      return {
        stored: setRes.stored,
        etag: setRes.etag,
        revision: setRes.revision,
        bundleVersion: setRes.bundleVersion,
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
    skippedReason?: string;
    signal?: AbortSignal;
  }): Promise<void> {
    const lookup = await params.lookupPromise;
    const liveAnswer = params.liveText ?? "";

    if (!lookup.ok) {
      const event: ObserveEvent = {
        cacheId: cacheHandle.cacheId,
        bundleId: params.ctx.bundleId,
        bundleVersion: params.ctx.bundleVersion,
        question: params.ctx.question,
        hit: false,
        liveAnswer,
        stored: false,
        degraded: true,
        lookupLatencyMs: lookup.latencyMs,
        degradeError: lookup.error,
      };
      if (params.skippedReason !== undefined) event.skippedReason = params.skippedReason;
      await safeInvoke(onObserve, event);
      return;
    }

    if (lookup.candidate) {
      const event: ObserveEvent = {
        cacheId: cacheHandle.cacheId,
        bundleId: lookup.servedBundleId ?? params.ctx.bundleId,
        bundleVersion: lookup.servedBundleVersion ?? params.ctx.bundleVersion,
        question: params.ctx.question,
        hit: true,
        liveAnswer,
        cachedAnswer: lookup.candidate.answer,
        matchedQuestion: lookup.candidate.question,
        matchedBy: lookup.candidate.matchedBy,
        probability: lookup.candidate.probability,
        etag: lookup.candidate.etag,
        revision: lookup.candidate.revision,
        stored: false,
        degraded: false,
        lookupLatencyMs: lookup.latencyMs,
      };
      if (params.skippedReason !== undefined) event.skippedReason = params.skippedReason;
      await safeInvoke(onObserve, event);
      return;
    }

    if (lookup.undecryptableCount > 0) {
      const event: ObserveEvent = {
        cacheId: cacheHandle.cacheId,
        bundleId: params.ctx.bundleId,
        bundleVersion: params.ctx.bundleVersion,
        question: params.ctx.question,
        hit: false,
        liveAnswer,
        stored: false,
        degraded: true,
        lookupLatencyMs: lookup.latencyMs,
        skippedReason: "undecryptable_match",
        undecryptableCount: lookup.undecryptableCount,
        degradeError: undecryptableKeyError(lookup.undecryptableCount),
      };
      await safeInvoke(onObserve, event);
      return;
    }

    if (lookup.versionMismatch) {
      const event: ObserveEvent = {
        cacheId: cacheHandle.cacheId,
        bundleId: params.ctx.bundleId,
        bundleVersion: params.ctx.bundleVersion,
        question: params.ctx.question,
        hit: false,
        liveAnswer,
        stored: false,
        degraded: false,
        lookupLatencyMs: lookup.latencyMs,
        skippedReason: "version_mismatch_locked",
      };
      await safeInvoke(onObserve, event);
      return;
    }

    if (params.liveText === undefined) {
      const event: ObserveEvent = {
        cacheId: cacheHandle.cacheId,
        bundleId: params.ctx.bundleId,
        bundleVersion: params.ctx.bundleVersion,
        question: params.ctx.question,
        hit: false,
        liveAnswer: "",
        stored: false,
        degraded: false,
        lookupLatencyMs: lookup.latencyMs,
      };
      if (params.skippedReason !== undefined) event.skippedReason = params.skippedReason;
      await safeInvoke(onObserve, event);
      return;
    }

    const storedRes = await bestEffortStore(params.ctx, params.liveText, params.signal);
    const event: ObserveEvent = {
      cacheId: cacheHandle.cacheId,
      bundleId: params.ctx.bundleId,
      bundleVersion: storedRes.bundleVersion ?? params.ctx.bundleVersion,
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
      invokeWaitUntil(waitUntil, promise);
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
            skippedReason: extracted.skippedReason,
            signal: params.abortSignal,
          }),
        );
        return result;
      }

      const started = nowMs();
      let degraded = false;
      let degradeError: SemcacheError | undefined;
      let undecryptableCount: number | undefined;
      let lookupSkippedReason: string | undefined;
      let lookupLatencyMs: number | undefined;

      try {
        const res = await cacheHandle.get(
          {
            bundleId: ctx.bundleId,
            bundleVersion: ctx.requestBundleVersion,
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
        const versionMismatch =
          best !== undefined &&
          ctx.hasStrictFormatOrTools &&
          res.servedBundleVersion !== undefined &&
          res.servedBundleVersion !== ctx.bundleVersion;
        if (best && !versionMismatch) {
          const servedBundleId = res.servedBundleId ?? ctx.bundleId;
          const servedBundleVersion = res.servedBundleVersion ?? ctx.bundleVersion;
          const providerMetadata = buildHitProviderMetadata({
            cacheId: cacheHandle.cacheId,
            bundleId: servedBundleId,
            bundleVersion: servedBundleVersion,
            candidate: best,
          });
          await safeInvoke(options.onHit, {
            cacheId: cacheHandle.cacheId,
            bundleId: servedBundleId,
            bundleVersion: servedBundleVersion,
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
        if (versionMismatch) {
          lookupSkippedReason = "version_mismatch_locked";
        } else if ((res.undecryptableCount ?? 0) > 0) {
          undecryptableCount = res.undecryptableCount;
          degraded = true;
          degradeError = undecryptableKeyError(res.undecryptableCount ?? 0);
          lookupSkippedReason = "undecryptable_match";
        }
      } catch (err) {
        lookupLatencyMs = Math.max(0, Math.round(nowMs() - started));
        if (params.abortSignal?.aborted) {
          throw callerAbortError(params.abortSignal);
        }
        if (
          err instanceof SemcacheError &&
          ctx.autoExtracted &&
          err.kind === "invalid_input" &&
          !isEncryptionConfigError(err)
        ) {
          lookupSkippedReason = "invalid_lookup_key";
        } else if (!(err instanceof SemcacheError) || !err.isDegradable()) {
          throw err;
        } else {
          degraded = true;
          degradeError = err;
        }
      }

      const result = await doGenerate();
      const extracted = extractCacheableGenerateText(result);

      await scheduleOrAwait(async () => {
        if (degraded || lookupSkippedReason !== undefined || extracted.text === undefined) {
          await safeInvoke(options.onMiss, {
            cacheId: cacheHandle.cacheId,
            bundleId: ctx.bundleId,
            bundleVersion: ctx.bundleVersion,
            question: ctx.question,
            answer: extracted.text,
            stored: false,
            degraded,
            skippedReason: lookupSkippedReason ?? extracted.skippedReason,
            undecryptableCount,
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
          bundleVersion: storedRes.bundleVersion ?? ctx.bundleVersion,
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
      let undecryptableCount: number | undefined;
      let lookupSkippedReason: string | undefined;
      let lookupLatencyMs: number | undefined;

      if (ctx.mode === "observe") {
        shadowLookupPromise = runShadowLookup(ctx, params.abortSignal);
      } else {
        const started = nowMs();
        try {
          const res = await cacheHandle.get(
            {
              bundleId: ctx.bundleId,
              bundleVersion: ctx.requestBundleVersion,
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
          const versionMismatch =
            best !== undefined &&
            ctx.hasStrictFormatOrTools &&
            res.servedBundleVersion !== undefined &&
            res.servedBundleVersion !== ctx.bundleVersion;
          if (best && !versionMismatch) {
            const servedBundleId = res.servedBundleId ?? ctx.bundleId;
            const servedBundleVersion = res.servedBundleVersion ?? ctx.bundleVersion;
            const providerMetadata = buildHitProviderMetadata({
              cacheId: cacheHandle.cacheId,
              bundleId: servedBundleId,
              bundleVersion: servedBundleVersion,
              candidate: best,
            });
            await safeInvoke(options.onHit, {
              cacheId: cacheHandle.cacheId,
              bundleId: servedBundleId,
              bundleVersion: servedBundleVersion,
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
          if (versionMismatch) {
            lookupSkippedReason = "version_mismatch_locked";
          } else if ((res.undecryptableCount ?? 0) > 0) {
            undecryptableCount = res.undecryptableCount;
            degraded = true;
            degradeError = undecryptableKeyError(res.undecryptableCount ?? 0);
            lookupSkippedReason = "undecryptable_match";
          }
        } catch (err) {
          lookupLatencyMs = Math.max(0, Math.round(nowMs() - started));
          if (params.abortSignal?.aborted) {
            throw callerAbortError(params.abortSignal);
          }
          if (
            err instanceof SemcacheError &&
            ctx.autoExtracted &&
            err.kind === "invalid_input" &&
            !isEncryptionConfigError(err)
          ) {
            lookupSkippedReason = "invalid_lookup_key";
          } else if (!(err instanceof SemcacheError) || !err.isDegradable()) {
            throw err;
          } else {
            degraded = true;
            degradeError = err;
          }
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
        "reasoning",
        "reasoning-start",
        "reasoning-delta",
        "reasoning-end",
        "reasoning-file",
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
                skippedReason,
                signal: params.abortSignal,
              }),
            );
            return;
          }

          await scheduleOrAwait(async () => {
            if (degraded || lookupSkippedReason !== undefined || liveText === undefined) {
              await safeInvoke(options.onMiss, {
                cacheId: cacheHandle.cacheId,
                bundleId: ctx.bundleId,
                bundleVersion: ctx.bundleVersion,
                question: ctx.question,
                answer: liveText,
                stored: false,
                degraded,
                skippedReason: lookupSkippedReason ?? skippedReason,
                undecryptableCount,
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
              bundleVersion: storedRes.bundleVersion ?? ctx.bundleVersion,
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
