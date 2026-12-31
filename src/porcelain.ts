import type { Keyring } from "./crypto.js";
import {
  DEFAULT_BUNDLE_VERSION,
  MAX_QUESTION_CHARS,
  SemcacheError,
  sanitizeQuestion,
  unicodeLength,
  type BundleDeleteOptions,
  type BundleDiffOptions,
  type BundleGetOptions,
  type BundleGetOrSetOptions,
  type BundleGoldenApproveOptions,
  type BundleGoldenCopyVersionOptions,
  type BundleGoldenFreezeOptions,
  type BundleGoldenHistoryOptions,
  type BundleGoldenLockOptions,
  type BundleGoldenReviewOptions,
  type BundleGoldenStatusOptions,
  type BundleGoldenUnlockOptions,
  type BundleListEntriesOptions,
  type BundleMetadataResponse,
  type BundleSetOptions,
  type BundleSummaryRecord,
  type BundleUpsertMetadataOptions,
  type BundleVersionRecord,
  type BundleVersionsOptions,
  type CacheMode,
  type CacheOptions,
  type CallOptions,
  type Candidate,
  type DeleteBundleResponse,
  type DeleteBundlesOptions,
  type DeleteBundlesResult,
  type DeleteRequest,
  type DeleteResponse,
  type DeleteVersionRequest,
  type DeleteVersionResponse,
  type DiffRequest,
  type DiffResponse,
  type EntryRecord,
  type GetOrSetOptions,
  type GetOrSetOutcome,
  type GetOrSetRequest,
  type GetRequest,
  type GetResponse,
  type GoldenApproveRequest,
  type GoldenApproveResponse,
  type GoldenCopyVersionRequest,
  type GoldenCopyVersionResponse,
  type GoldenFreezeRequest,
  type GoldenFreezeResponse,
  type GoldenHistoryRequest,
  type GoldenListRequest,
  type GoldenLockHistoryRecord,
  type GoldenLockRecord,
  type GoldenLockRequest,
  type GoldenLockStatusResponse,
  type GoldenLockStatusSummary,
  type GoldenReviewRequest,
  type GoldenReviewResponse,
  type GoldenStatusRequest,
  type GoldenUnlockRequest,
  type ListBundlesRequest,
  type ListEntriesRequest,
  type ListEntriesResponse,
  type ObserveEvent,
  type OnObserveCallback,
  type Page,
  type ProducedAnswer,
  type SetRequest,
  type SetResponse,
  type UpsertBundleMetadataRequest,
  type VersionsRequest,
  type WaitUntilFn,
} from "./types.js";
import {
  validateConcurrency,
  validateDefaultExpireInSeconds,
  validateNonEmptyString,
  validateTtl,
} from "./validation.js";

/**
 * Minimal plumbing surface required by porcelain handles and helpers.
 * Implemented by `SemcacheClient`.
 */
export interface PlumbingClient {
  readonly defaultGetTimeoutMs: number;
  get(cacheId: string, req: GetRequest, opts?: CallOptions): Promise<GetResponse>;
  set(cacheId: string, req: SetRequest, opts?: CallOptions): Promise<SetResponse>;
  delete(cacheId: string, req: DeleteRequest, opts?: CallOptions): Promise<DeleteResponse>;
  deleteVersion(
    cacheId: string,
    req: DeleteVersionRequest,
    opts?: CallOptions,
  ): Promise<DeleteVersionResponse>;
  deleteBundle(cacheId: string, bundleId: string, opts?: CallOptions): Promise<DeleteBundleResponse>;
  diff(cacheId: string, req: DiffRequest, opts?: CallOptions): Promise<DiffResponse>;
  listEntries(
    cacheId: string,
    req?: ListEntriesRequest,
    opts?: CallOptions,
  ): Promise<ListEntriesResponse>;
  listBundles(
    cacheId: string,
    req?: ListBundlesRequest,
    opts?: CallOptions,
  ): Promise<Page<BundleSummaryRecord>>;
  bundleVersions(
    cacheId: string,
    req: VersionsRequest,
    opts?: CallOptions,
  ): Promise<Page<BundleVersionRecord>>;
  upsertBundleMetadata(
    cacheId: string,
    req: UpsertBundleMetadataRequest,
    opts?: CallOptions,
  ): Promise<BundleMetadataResponse>;
  goldenLock(
    cacheId: string,
    req: GoldenLockRequest,
    opts?: CallOptions,
  ): Promise<GoldenLockRecord>;
  goldenApprove(
    cacheId: string,
    req: GoldenApproveRequest,
    opts?: CallOptions,
  ): Promise<GoldenApproveResponse>;
  goldenUnlock(
    cacheId: string,
    req: GoldenUnlockRequest,
    opts?: CallOptions,
  ): Promise<GoldenLockRecord>;
  goldenFreeze(
    cacheId: string,
    req: GoldenFreezeRequest,
    opts?: CallOptions,
  ): Promise<GoldenFreezeResponse>;
  goldenUnfreeze(
    cacheId: string,
    req: GoldenFreezeRequest,
    opts?: CallOptions,
  ): Promise<GoldenFreezeResponse>;
  goldenStatus(
    cacheId: string,
    req: GoldenStatusRequest,
    opts?: CallOptions,
  ): Promise<GoldenLockStatusResponse>;
  goldenList(
    cacheId: string,
    req?: GoldenListRequest,
    opts?: CallOptions,
  ): Promise<Page<GoldenLockStatusSummary>>;
  goldenReview(
    cacheId: string,
    req: GoldenReviewRequest,
    opts?: CallOptions,
  ): Promise<GoldenReviewResponse>;
  goldenHistory(
    cacheId: string,
    req: GoldenHistoryRequest,
    opts?: CallOptions,
  ): Promise<Page<GoldenLockHistoryRecord>>;
  goldenCopyVersion(
    cacheId: string,
    req: GoldenCopyVersionRequest,
    opts?: CallOptions,
  ): Promise<GoldenCopyVersionResponse>;
}

function abortError(): SemcacheError {
  return new SemcacheError({
    kind: "deadline_exceeded",
    status: 504,
    detail: "request aborted by caller",
  });
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b && a !== b) {
    return AbortSignal.any([a, b]);
  }
  return a ?? b;
}

/**
 * Auto-paginates cursor-based responses into an async generator, stopping cleanly on an empty or
 * repeated cursor or when `signal` is aborted.
 */
export async function* paginate<T>(
  fetchPage: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor?: string }>,
  initialCursor?: string,
  signal?: AbortSignal,
): AsyncGenerator<T, void, undefined> {
  let cursor = initialCursor;
  const seenCursors = new Set<string>();
  if (cursor !== undefined && cursor !== "") {
    seenCursors.add(cursor);
  }

  while (true) {
    if (signal?.aborted) {
      throw abortError();
    }

    const page = await fetchPage(cursor);
    for (const item of page.items) {
      if (signal?.aborted) {
        throw abortError();
      }
      yield item;
    }

    const next = page.nextCursor;
    if (!next || seenCursors.has(next)) {
      return;
    }
    seenCursors.add(next);
    cursor = next;
  }
}

export async function runDeleteBundles(
  client: PlumbingClient,
  cacheId: string,
  bundleIds: ReadonlyArray<string>,
  opts?: DeleteBundlesOptions,
): Promise<DeleteBundlesResult[]> {
  validateNonEmptyString("cacheId", cacheId);
  const limit = validateConcurrency(opts?.concurrency);
  const uniqueIds = Array.from(new Set(bundleIds));
  if (uniqueIds.length === 0) return [];

  const results: DeleteBundlesResult[] = new Array(uniqueIds.length);
  let nextIdx = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= uniqueIds.length) return;
      const bundleId = uniqueIds[idx]!;
      try {
        const res = await client.deleteBundle(cacheId, bundleId, {
          signal: opts?.signal,
          timeoutMs: opts?.timeoutMs,
        });
        results[idx] = { bundleId, deleted: res.deleted };
      } catch (err) {
        results[idx] = {
          bundleId,
          error:
            err instanceof SemcacheError
              ? err
              : new SemcacheError({
                  kind: "internal",
                  status: 500,
                  detail: err instanceof Error ? err.message : String(err),
                }),
        };
      }
    }
  };

  const workers = Array.from({ length: Math.min(limit, uniqueIds.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

export function invokeWaitUntil(
  waitUntil: WaitUntilFn | undefined,
  promise: Promise<unknown>,
): boolean {
  if (!waitUntil) {
    return false;
  }
  try {
    waitUntil(promise);
    return true;
  } catch {
    void promise.catch(() => {});
    return false;
  }
}

export function undecryptableKeyError(count: number): SemcacheError {
  return new SemcacheError({
    kind: "invalid_input",
    status: 400,
    detail: `Semcache matched ${count} encrypted candidate(s) that could not be decrypted with the configured keyring; skipping write to avoid overwriting existing ciphertext.`,
  });
}

function nowMs(): number {
  return typeof globalThis.performance?.now === "function"
    ? globalThis.performance.now()
    : Date.now();
}

export function validateCacheMode(mode?: CacheMode): CacheMode {
  if (mode === undefined || mode === "active" || mode === "observe") {
    return mode ?? "active";
  }
  throw new Error(`mode must be "active" or "observe"`);
}

function toSemcacheError(err: unknown): SemcacheError {
  if (err instanceof SemcacheError) return err;
  return new SemcacheError({
    kind: "internal",
    status: 500,
    detail: err instanceof Error ? err.message : String(err),
  });
}

async function safeInvokeOnObserve(
  callback: OnObserveCallback | undefined,
  event: ObserveEvent,
): Promise<void> {
  if (!callback) return;
  try {
    await callback(event);
  } catch {
    // Observability callbacks must never break the caller's live workflow.
  }
}

export async function runGetOrSet(params: {
  client: PlumbingClient;
  cacheId: string;
  req: GetOrSetRequest;
  produce: () => ProducedAnswer | Promise<ProducedAnswer>;
  opts?: GetOrSetOptions;
  defaultExpireInSeconds?: number;
}): Promise<GetOrSetOutcome> {
  const { client, cacheId, req, produce, opts, defaultExpireInSeconds } = params;
  const mode = validateCacheMode(opts?.mode);
  const signal = combineSignals(req.signal, opts?.signal);
  const lookupTimeoutMs = opts?.timeoutMs ?? client.defaultGetTimeoutMs;
  const sanitizedQuestion = sanitizeQuestion(req.question);

  if (unicodeLength(sanitizedQuestion) > MAX_QUESTION_CHARS) {
    const produced = await produce();
    if (mode === "observe") {
      const effectiveVersion = req.bundleVersion ?? DEFAULT_BUNDLE_VERSION;
      const event: ObserveEvent = {
        cacheId,
        bundleId: req.bundleId,
        bundleVersion: effectiveVersion,
        question: sanitizedQuestion,
        hit: false,
        liveAnswer: produced.answer,
        stored: false,
        degraded: false,
        skippedReason: "question_too_long",
      };
      if (opts?.waitUntil) {
        invokeWaitUntil(opts.waitUntil, safeInvokeOnObserve(opts?.onObserve, event));
        return { hit: false, degraded: false, answer: produced.answer, stored: false };
      }
      await safeInvokeOnObserve(opts?.onObserve, event);
      return { hit: false, degraded: false, answer: produced.answer, stored: false, observed: event };
    }
    return {
      hit: false,
      degraded: false,
      answer: produced.answer,
      stored: false,
    };
  }

  if (mode === "observe") {
    const effectiveVersion = req.bundleVersion ?? DEFAULT_BUNDLE_VERSION;
    const lookupStarted = nowMs();

    type ShadowLookupResult =
      | {
          ok: true;
          candidate?: Candidate;
          servedBundleId?: string;
          servedBundleVersion?: string;
          undecryptableCount: number;
          latencyMs: number;
        }
      | { ok: false; error: SemcacheError; latencyMs: number };

    const shadowLookupPromise: Promise<ShadowLookupResult> = client
      .get(
        cacheId,
        {
          bundleId: req.bundleId,
          bundleVersion: req.bundleVersion,
          question: sanitizedQuestion,
          k: 1,
          consistent: req.consistent,
          bypassGoldenLock: req.bypassGoldenLock,
        },
        {
          timeoutMs: lookupTimeoutMs,
          retry: opts?.retry,
          signal,
          keyring: opts?.keyring,
        },
      )
      .then(
        (res): ShadowLookupResult => ({
          ok: true,
          candidate: res.candidates[0],
          servedBundleId: res.servedBundleId,
          servedBundleVersion: res.servedBundleVersion,
          undecryptableCount: res.undecryptableCount ?? 0,
          latencyMs: Math.max(0, Math.round(nowMs() - lookupStarted)),
        }),
        (err): ShadowLookupResult => ({
          ok: false,
          error: toSemcacheError(err),
          latencyMs: Math.max(0, Math.round(nowMs() - lookupStarted)),
        }),
      );

    let produced: ProducedAnswer;
    try {
      produced = await produce();
    } catch (err) {
      // Ensure the parallel shadow lookup never leaks an unhandled rejection.
      void shadowLookupPromise.catch(() => {});
      throw err;
    }

    const finalizeShadow = async (): Promise<ObserveEvent> => {
      const lookup = await shadowLookupPromise;
      const cacheable = produced.cacheable ?? true;
      const isBlankAnswer =
        typeof produced.answer !== "string" || produced.answer.trim().length === 0;

      if (!lookup.ok) {
        const event: ObserveEvent = {
          cacheId,
          bundleId: req.bundleId,
          bundleVersion: effectiveVersion,
          question: sanitizedQuestion,
          hit: false,
          liveAnswer: produced.answer,
          stored: false,
          degraded: true,
          lookupLatencyMs: lookup.latencyMs,
          degradeError: lookup.error,
        };
        await safeInvokeOnObserve(opts?.onObserve, event);
        return event;
      }

      if (lookup.candidate) {
        const event: ObserveEvent = {
          cacheId,
          bundleId: lookup.servedBundleId ?? req.bundleId,
          bundleVersion: lookup.servedBundleVersion ?? effectiveVersion,
          question: sanitizedQuestion,
          hit: true,
          liveAnswer: produced.answer,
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
        await safeInvokeOnObserve(opts?.onObserve, event);
        return event;
      }

      if (lookup.undecryptableCount > 0) {
        const event: ObserveEvent = {
          cacheId,
          bundleId: req.bundleId,
          bundleVersion: effectiveVersion,
          question: sanitizedQuestion,
          hit: false,
          liveAnswer: produced.answer,
          stored: false,
          degraded: true,
          lookupLatencyMs: lookup.latencyMs,
          skippedReason: "undecryptable_match",
          undecryptableCount: lookup.undecryptableCount,
          degradeError: undecryptableKeyError(lookup.undecryptableCount),
        };
        await safeInvokeOnObserve(opts?.onObserve, event);
        return event;
      }

      let stored = false;
      let etag: string | undefined;
      let revision: number | undefined;
      let storeError: SemcacheError | undefined;

      if (cacheable && !isBlankAnswer) {
        try {
          validateTtl(produced.expireInSeconds, produced.expireAt);
          const expireInSeconds =
            produced.expireInSeconds === undefined && produced.expireAt === undefined
              ? defaultExpireInSeconds
              : produced.expireInSeconds;
          const setRes = await client.set(
            cacheId,
            {
              bundleId: req.bundleId,
              bundleVersion: req.bundleVersion,
              question: sanitizedQuestion,
              answer: produced.answer,
              expireInSeconds,
              expireAt: produced.expireAt,
              provenance: produced.provenance,
              documents: req.documents,
            },
            {
              timeoutMs: lookupTimeoutMs,
              retry: false,
              signal,
              keyring: opts?.keyring,
            },
          );
          stored = setRes.stored;
          etag = setRes.etag;
          revision = setRes.revision;
        } catch (err) {
          stored = false;
          storeError = toSemcacheError(err);
        }
      }

      const event: ObserveEvent = {
        cacheId,
        bundleId: req.bundleId,
        bundleVersion: effectiveVersion,
        question: sanitizedQuestion,
        hit: false,
        liveAnswer: produced.answer,
        stored,
        degraded: false,
        lookupLatencyMs: lookup.latencyMs,
      };
      if (isBlankAnswer && cacheable) event.skippedReason = "empty_text";
      if (etag !== undefined) event.etag = etag;
      if (revision !== undefined) event.revision = revision;
      if (storeError !== undefined) event.storeError = storeError;

      await safeInvokeOnObserve(opts?.onObserve, event);
      return event;
    };

    if (opts?.waitUntil) {
      const bg = finalizeShadow().catch(() => {});
      invokeWaitUntil(opts.waitUntil, bg);
      return {
        hit: false,
        degraded: false,
        answer: produced.answer,
        stored: false,
      };
    }

    const observed = await finalizeShadow();
    const outcome: Extract<GetOrSetOutcome, { hit: false }> = {
      hit: false,
      degraded: observed.degraded,
      answer: produced.answer,
      stored: observed.stored,
      observed,
    };
    if (observed.etag !== undefined && !observed.hit) outcome.etag = observed.etag;
    if (observed.revision !== undefined && !observed.hit) outcome.revision = observed.revision;
    if (observed.undecryptableCount !== undefined) {
      outcome.undecryptableCount = observed.undecryptableCount;
    }
    if (observed.degradeError !== undefined) outcome.degradeError = observed.degradeError;
    if (observed.storeError !== undefined) outcome.storeError = observed.storeError;
    return outcome;
  }

  let degraded = false;
  let degradeError: SemcacheError | undefined;
  let undecryptableCount = 0;

  try {
    const res = await client.get(
      cacheId,
      {
        bundleId: req.bundleId,
        bundleVersion: req.bundleVersion,
        question: sanitizedQuestion,
        k: 1,
        consistent: req.consistent,
        bypassGoldenLock: req.bypassGoldenLock,
      },
      {
        timeoutMs: lookupTimeoutMs,
        retry: opts?.retry,
        signal,
        keyring: opts?.keyring,
      },
    );
    const best = res.candidates[0];
    if (best) {
      const hint = res.stageCandidate;
      if (hint?.needed && req.stageCandidateProduce) {
        const hook = req.stageCandidateProduce;
        const stageBundleId = res.servedBundleId ?? req.bundleId;
        const stageDocs = req.documents;
        const prevAnswer = best.answer;
        const stageTask = (async () => {
          try {
            const staged = await hook(hint.canonicalQuestion, prevAnswer);
            const stageCacheable = staged.cacheable ?? true;
            if (
              stageCacheable &&
              typeof staged.answer === "string" &&
              staged.answer.trim().length > 0
            ) {
              validateTtl(staged.expireInSeconds, staged.expireAt);
              const expireInSeconds =
                staged.expireInSeconds === undefined && staged.expireAt === undefined
                  ? defaultExpireInSeconds
                  : staged.expireInSeconds;
              await client.set(
                cacheId,
                {
                  bundleId: stageBundleId,
                  bundleVersion: hint.bundleVersion,
                  question: hint.canonicalQuestion,
                  answer: staged.answer,
                  onlyIfNew: true,
                  expireInSeconds,
                  expireAt: staged.expireAt,
                  provenance: staged.provenance,
                  documents: stageDocs,
                },
                {
                  retry: false,
                  keyring: opts?.keyring,
                },
              );
            }
          } catch {
            // Best-effort background staging: swallow 409 golden_locked/version_frozen and transient errors cleanly.
          }
        })();
        if (opts?.waitUntil) {
          invokeWaitUntil(opts.waitUntil, stageTask);
        } else {
          void stageTask;
        }
      }
      return {
        hit: true,
        degraded: false,
        answer: best.answer,
        matchedQuestion: best.question,
        etag: best.etag,
        revision: best.revision,
        probability: best.probability,
        matchedBy: best.matchedBy,
      };
    }
    if ((res.undecryptableCount ?? 0) > 0) {
      undecryptableCount = res.undecryptableCount ?? 0;
      degraded = true;
      degradeError = undecryptableKeyError(undecryptableCount);
    }
  } catch (err) {
    if (!(err instanceof SemcacheError) || !err.isDegradable() || signal?.aborted) {
      throw err;
    }
    degraded = true;
    degradeError = err;
  }

  const produced = await produce();
  const cacheable = produced.cacheable ?? true;
  if (degraded) {
    const out: Extract<GetOrSetOutcome, { hit: false }> = {
      hit: false,
      degraded: true,
      answer: produced.answer,
      stored: false,
      degradeError,
    };
    if (undecryptableCount > 0) {
      out.undecryptableCount = undecryptableCount;
    }
    return out;
  }
  if (!cacheable || typeof produced.answer !== "string" || produced.answer.trim().length === 0) {
    return {
      hit: false,
      degraded: false,
      answer: produced.answer,
      stored: false,
    };
  }

  const performBestEffortStore = async (): Promise<{
    stored: boolean;
    etag?: string;
    revision?: number;
    storeError?: SemcacheError;
  }> => {
    try {
      validateTtl(produced.expireInSeconds, produced.expireAt);
      const expireInSeconds =
        produced.expireInSeconds === undefined && produced.expireAt === undefined
          ? defaultExpireInSeconds
          : produced.expireInSeconds;
      const setRes = await client.set(
        cacheId,
        {
          bundleId: req.bundleId,
          bundleVersion: req.bundleVersion,
          question: sanitizedQuestion,
          answer: produced.answer,
          expireInSeconds,
          expireAt: produced.expireAt,
          provenance: produced.provenance,
          documents: req.documents,
        },
        {
          timeoutMs: lookupTimeoutMs,
          retry: false,
          signal,
          keyring: opts?.keyring,
        },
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
  };

  if (opts?.waitUntil) {
    const bg = performBestEffortStore().catch(() => {});
    invokeWaitUntil(opts.waitUntil, bg);
    return {
      hit: false,
      degraded: false,
      answer: produced.answer,
      stored: false,
    };
  }

  const { stored, etag, revision, storeError } = await performBestEffortStore();

  const outcome: Extract<GetOrSetOutcome, { hit: false }> = {
    hit: false,
    degraded: false,
    answer: produced.answer,
    stored,
  };
  if (etag !== undefined) outcome.etag = etag;
  if (revision !== undefined) outcome.revision = revision;
  if (storeError !== undefined) outcome.storeError = storeError;
  return outcome;
}

/**
 * Cache-scoped porcelain handle bound to a single `cacheId`, with optional per-cache `keyring`,
 * `defaultExpireInSeconds`, and default `mode` (`"active"` or `"observe"`).
 */
export class CacheHandle {
  readonly cacheId: string;
  readonly keyring?: Keyring | null;
  readonly defaultExpireInSeconds?: number;
  readonly mode: CacheMode;
  readonly onObserve?: OnObserveCallback;
  readonly waitUntil?: WaitUntilFn;
  private readonly client: PlumbingClient;

  constructor(client: PlumbingClient, cacheId: string, opts?: CacheOptions) {
    this.client = client;
    this.cacheId = validateNonEmptyString("cacheId", cacheId);
    this.keyring = opts?.keyring;
    if (opts?.defaultExpireInSeconds !== undefined) {
      this.defaultExpireInSeconds = validateDefaultExpireInSeconds(opts.defaultExpireInSeconds);
    }
    this.mode = validateCacheMode(opts?.mode);
    this.onObserve = opts?.onObserve;
    this.waitUntil = opts?.waitUntil;
  }

  /** @internal */
  get defaultGetTimeoutMs(): number {
    return this.client.defaultGetTimeoutMs;
  }

  private mergeCallOptions(opts?: CallOptions): CallOptions | undefined {
    const keyring = opts?.keyring !== undefined ? opts.keyring : this.keyring;
    if (!opts && keyring === undefined) return undefined;
    return {
      signal: opts?.signal,
      timeoutMs: opts?.timeoutMs,
      keyring,
      retry: opts?.retry,
    };
  }

  private mergeGetOrSetOptions(opts?: GetOrSetOptions): GetOrSetOptions {
    return {
      signal: opts?.signal,
      timeoutMs: opts?.timeoutMs,
      keyring: opts?.keyring !== undefined ? opts.keyring : this.keyring,
      retry: opts?.retry,
      mode: opts?.mode ?? this.mode,
      onObserve: opts?.onObserve ?? this.onObserve,
      waitUntil: opts?.waitUntil ?? this.waitUntil,
    };
  }

  get(req: GetRequest, opts?: CallOptions): Promise<GetResponse> {
    return this.client.get(this.cacheId, req, this.mergeCallOptions(opts));
  }

  async set(req: SetRequest, opts?: CallOptions): Promise<SetResponse> {
    validateTtl(req.expireInSeconds, req.expireAt);
    const effectiveReq: SetRequest =
      req.expireInSeconds === undefined &&
      req.expireAt === undefined &&
      this.defaultExpireInSeconds !== undefined
        ? { ...req, expireInSeconds: this.defaultExpireInSeconds }
        : req;
    return this.client.set(this.cacheId, effectiveReq, this.mergeCallOptions(opts));
  }

  getOrSet(
    req: GetOrSetRequest,
    produce: () => ProducedAnswer | Promise<ProducedAnswer>,
    opts?: GetOrSetOptions,
  ): Promise<GetOrSetOutcome> {
    return runGetOrSet({
      client: this.client,
      cacheId: this.cacheId,
      req,
      produce,
      opts: this.mergeGetOrSetOptions(opts),
      defaultExpireInSeconds: this.defaultExpireInSeconds,
    });
  }

  delete(req: DeleteRequest, opts?: CallOptions): Promise<DeleteResponse> {
    return this.client.delete(this.cacheId, req, opts);
  }

  deleteVersion(
    req: DeleteVersionRequest,
    opts?: CallOptions,
  ): Promise<DeleteVersionResponse> {
    return this.client.deleteVersion(this.cacheId, req, opts);
  }

  deleteBundle(bundleId: string, opts?: CallOptions): Promise<DeleteBundleResponse> {
    return this.client.deleteBundle(this.cacheId, bundleId, opts);
  }

  deleteBundles(
    bundleIds: ReadonlyArray<string>,
    opts?: DeleteBundlesOptions,
  ): Promise<DeleteBundlesResult[]> {
    return runDeleteBundles(this.client, this.cacheId, bundleIds, opts);
  }

  diff(req: DiffRequest, opts?: CallOptions): Promise<DiffResponse> {
    return this.client.diff(this.cacheId, req, this.mergeCallOptions(opts));
  }

  listEntries(req: ListEntriesRequest = {}, opts?: CallOptions): Promise<ListEntriesResponse> {
    return this.client.listEntries(this.cacheId, req, this.mergeCallOptions(opts));
  }

  iterEntries(
    req: ListEntriesRequest = {},
    opts?: CallOptions,
  ): AsyncGenerator<EntryRecord, void, undefined> {
    const mergedOpts = this.mergeCallOptions(opts);
    return paginate(
      (cursor) =>
        this.client.listEntries(
          this.cacheId,
          cursor === undefined ? req : { ...req, cursor },
          mergedOpts,
        ),
      req.cursor,
      mergedOpts?.signal,
    );
  }

  listBundles(
    req: ListBundlesRequest = {},
    opts?: CallOptions,
  ): Promise<Page<BundleSummaryRecord>> {
    return this.client.listBundles(this.cacheId, req, opts);
  }

  iterBundles(
    req: ListBundlesRequest = {},
    opts?: CallOptions,
  ): AsyncGenerator<BundleSummaryRecord, void, undefined> {
    return paginate(
      (cursor) =>
        this.client.listBundles(
          this.cacheId,
          cursor === undefined ? req : { ...req, cursor },
          opts,
        ),
      req.cursor,
      opts?.signal,
    );
  }

  bundleVersions(
    req: VersionsRequest,
    opts?: CallOptions,
  ): Promise<Page<BundleVersionRecord>> {
    return this.client.bundleVersions(this.cacheId, req, opts);
  }

  iterBundleVersions(
    req: VersionsRequest,
    opts?: CallOptions,
  ): AsyncGenerator<BundleVersionRecord, void, undefined> {
    return paginate(
      (cursor) =>
        this.client.bundleVersions(
          this.cacheId,
          cursor === undefined ? req : { ...req, cursor },
          opts,
        ),
      req.cursor,
      opts?.signal,
    );
  }

  upsertBundleMetadata(
    req: UpsertBundleMetadataRequest,
    opts?: CallOptions,
  ): Promise<BundleMetadataResponse> {
    return this.client.upsertBundleMetadata(this.cacheId, req, opts);
  }

  goldenLock(req: GoldenLockRequest, opts?: CallOptions): Promise<GoldenLockRecord> {
    return this.client.goldenLock(this.cacheId, req, opts);
  }

  goldenApprove(
    req: GoldenApproveRequest,
    opts?: CallOptions,
  ): Promise<GoldenApproveResponse> {
    return this.client.goldenApprove(this.cacheId, req, opts);
  }

  goldenUnlock(req: GoldenUnlockRequest, opts?: CallOptions): Promise<GoldenLockRecord> {
    return this.client.goldenUnlock(this.cacheId, req, opts);
  }

  goldenFreeze(
    req: GoldenFreezeRequest,
    opts?: CallOptions,
  ): Promise<GoldenFreezeResponse> {
    return this.client.goldenFreeze(this.cacheId, req, opts);
  }

  goldenUnfreeze(
    req: GoldenFreezeRequest,
    opts?: CallOptions,
  ): Promise<GoldenFreezeResponse> {
    return this.client.goldenUnfreeze(this.cacheId, req, opts);
  }

  goldenStatus(
    req: GoldenStatusRequest,
    opts?: CallOptions,
  ): Promise<GoldenLockStatusResponse> {
    return this.client.goldenStatus(this.cacheId, req, opts);
  }

  goldenList(
    req: GoldenListRequest = {},
    opts?: CallOptions,
  ): Promise<Page<GoldenLockStatusSummary>> {
    return this.client.goldenList(this.cacheId, req, opts);
  }

  iterGoldenList(
    req: GoldenListRequest = {},
    opts?: CallOptions,
  ): AsyncGenerator<GoldenLockStatusSummary, void, undefined> {
    return paginate(
      (cursor) =>
        this.client.goldenList(
          this.cacheId,
          cursor === undefined ? req : { ...req, cursor },
          opts,
        ),
      req.cursor,
      opts?.signal,
    );
  }

  goldenReview(
    req: GoldenReviewRequest,
    opts?: CallOptions,
  ): Promise<GoldenReviewResponse> {
    return this.client.goldenReview(this.cacheId, req, this.mergeCallOptions(opts));
  }

  goldenHistory(
    req: GoldenHistoryRequest,
    opts?: CallOptions,
  ): Promise<Page<GoldenLockHistoryRecord>> {
    return this.client.goldenHistory(this.cacheId, req, opts);
  }

  iterGoldenHistory(
    req: GoldenHistoryRequest,
    opts?: CallOptions,
  ): AsyncGenerator<GoldenLockHistoryRecord, void, undefined> {
    return paginate(
      (cursor) =>
        this.client.goldenHistory(
          this.cacheId,
          cursor === undefined ? req : { ...req, cursor },
          opts,
        ),
      req.cursor,
      opts?.signal,
    );
  }

  goldenCopyVersion(
    req: GoldenCopyVersionRequest,
    opts?: CallOptions,
  ): Promise<GoldenCopyVersionResponse> {
    return this.client.goldenCopyVersion(this.cacheId, req, opts);
  }

  bundle(bundleId: string, bundleVersion?: string): BundleHandle {
    return new BundleHandle(this, bundleId, bundleVersion);
  }
}

/**
 * Bundle-scoped porcelain handle bound to a `(cacheId, bundleId, optional bundleVersion)`.
 * Calling `.version(nextVersion)` returns a new handle pinned to `nextVersion`.
 */
export class BundleHandle {
  readonly bundleId: string;
  readonly bundleVersion?: string;
  private readonly cache: CacheHandle;

  constructor(cache: CacheHandle, bundleId: string, bundleVersion?: string) {
    this.cache = cache;
    this.bundleId = validateNonEmptyString("bundleId", bundleId);
    if (bundleVersion !== undefined) {
      this.bundleVersion = validateNonEmptyString("bundleVersion", bundleVersion);
    }
  }

  get cacheId(): string {
    return this.cache.cacheId;
  }

  get cacheHandle(): CacheHandle {
    return this.cache;
  }

  get mode(): CacheMode {
    return this.cache.mode;
  }

  version(nextVersion: string): BundleHandle {
    return new BundleHandle(this.cache, this.bundleId, nextVersion);
  }

  private resolveRequiredVersion(override?: string): string {
    return validateNonEmptyString("bundleVersion", override ?? this.bundleVersion ?? "");
  }

  get(question: string, opts?: BundleGetOptions): Promise<GetResponse> {
    return this.cache.get(
      {
        bundleId: this.bundleId,
        bundleVersion: this.bundleVersion,
        question,
        k: opts?.k,
        consistent: opts?.consistent,
        bypassGoldenLock: opts?.bypassGoldenLock,
      },
      opts,
    );
  }

  set(question: string, answer: string, opts?: BundleSetOptions): Promise<SetResponse> {
    return this.cache.set(
      {
        bundleId: this.bundleId,
        bundleVersion: this.bundleVersion,
        question,
        answer,
        onlyIfNew: opts?.onlyIfNew,
        ifMatch: opts?.ifMatch,
        ifRevision: opts?.ifRevision,
        expireInSeconds: opts?.expireInSeconds,
        expireAt: opts?.expireAt,
        provenance: opts?.provenance,
        documents: opts?.documents,
      },
      opts,
    );
  }

  getOrSet(
    question: string,
    produce: () => ProducedAnswer | Promise<ProducedAnswer>,
    opts?: BundleGetOrSetOptions,
  ): Promise<GetOrSetOutcome> {
    return this.cache.getOrSet(
      {
        bundleId: this.bundleId,
        bundleVersion: this.bundleVersion,
        question,
        consistent: opts?.consistent,
        bypassGoldenLock: opts?.bypassGoldenLock,
        documents: opts?.documents,
        stageCandidateProduce: opts?.stageCandidateProduce,
        signal: opts?.signal,
      },
      produce,
      opts,
    );
  }

  delete(question: string, opts?: BundleDeleteOptions): Promise<DeleteResponse> {
    return this.cache.delete(
      {
        bundleId: this.bundleId,
        bundleVersion: this.bundleVersion,
        question,
        ifRevision: opts?.ifRevision,
      },
      opts,
    );
  }

  deleteVersion(bundleVersion?: string, opts?: CallOptions): Promise<DeleteVersionResponse> {
    return this.cache.deleteVersion(
      {
        bundleId: this.bundleId,
        bundleVersion: this.resolveRequiredVersion(bundleVersion),
      },
      opts,
    );
  }

  deleteAll(opts?: CallOptions): Promise<DeleteBundleResponse> {
    return this.cache.deleteBundle(this.bundleId, opts);
  }

  diff(
    fromVersion: string,
    toVersion: string,
    question: string,
    opts?: BundleDiffOptions,
  ): Promise<DiffResponse> {
    return this.cache.diff(
      {
        bundleId: this.bundleId,
        fromVersion,
        toVersion,
        question,
        consistent: opts?.consistent,
      },
      opts,
    );
  }

  listEntries(opts?: BundleListEntriesOptions): Promise<ListEntriesResponse> {
    return this.cache.listEntries(
      {
        bundleId: this.bundleId,
        bundleVersion: opts?.allVersions ? undefined : this.bundleVersion,
        match: opts?.match,
        includeAnswers: opts?.includeAnswers,
        allVersions: opts?.allVersions,
        limit: opts?.limit,
        cursor: opts?.cursor,
        consistent: opts?.consistent,
      },
      opts,
    );
  }

  iterEntries(opts?: BundleListEntriesOptions): AsyncGenerator<EntryRecord, void, undefined> {
    return this.cache.iterEntries(
      {
        bundleId: this.bundleId,
        bundleVersion: opts?.allVersions ? undefined : this.bundleVersion,
        match: opts?.match,
        includeAnswers: opts?.includeAnswers,
        allVersions: opts?.allVersions,
        limit: opts?.limit,
        cursor: opts?.cursor,
        consistent: opts?.consistent,
      },
      opts,
    );
  }

  versions(opts?: BundleVersionsOptions): Promise<Page<BundleVersionRecord>> {
    return this.cache.bundleVersions(
      {
        bundleId: this.bundleId,
        limit: opts?.limit,
        cursor: opts?.cursor,
        consistent: opts?.consistent,
      },
      opts,
    );
  }

  iterVersions(opts?: BundleVersionsOptions): AsyncGenerator<BundleVersionRecord, void, undefined> {
    return this.cache.iterBundleVersions(
      {
        bundleId: this.bundleId,
        limit: opts?.limit,
        cursor: opts?.cursor,
        consistent: opts?.consistent,
      },
      opts,
    );
  }

  /**
   * Replace bundle-level catalog metadata (`title`, `description`, `tags`, `ownerTeam` — all four
   * fields are replaced together; omitted fields clear existing values) and/or update version-level
   * metadata (`versionLabel`, `changeNote`, `documents`).
   */
  upsertMetadata(opts: BundleUpsertMetadataOptions): Promise<BundleMetadataResponse> {
    return this.cache.upsertBundleMetadata(
      {
        bundleId: this.bundleId,
        title: opts.title,
        description: opts.description,
        tags: opts.tags,
        ownerTeam: opts.ownerTeam,
        bundleVersion: opts.bundleVersion ?? this.bundleVersion,
        versionLabel: opts.versionLabel,
        changeNote: opts.changeNote,
        documents: opts.documents,
      },
      opts,
    );
  }

  goldenLock(opts?: BundleGoldenLockOptions): Promise<GoldenLockRecord> {
    return this.cache.goldenLock(
      {
        bundleId: this.bundleId,
        bundleVersion: this.resolveRequiredVersion(opts?.bundleVersion),
        expectedVersionHash: opts?.expectedVersionHash,
        reason: opts?.reason,
      },
      opts,
    );
  }

  goldenApprove(opts: BundleGoldenApproveOptions): Promise<GoldenApproveResponse> {
    return this.cache.goldenApprove(
      {
        bundleId: this.bundleId,
        bundleVersion: this.resolveRequiredVersion(opts.bundleVersion),
        expectedVersionHash: opts.expectedVersionHash,
        expectedGoldenVersion: opts.expectedGoldenVersion,
        expectedLockRevision: opts.expectedLockRevision,
        allowMissingKeys: opts.allowMissingKeys,
        reason: opts.reason,
      },
      opts,
    );
  }

  goldenUnlock(opts?: BundleGoldenUnlockOptions): Promise<GoldenLockRecord> {
    return this.cache.goldenUnlock(
      {
        bundleId: this.bundleId,
        expectedGoldenVersion: opts?.expectedGoldenVersion,
        expectedLockRevision: opts?.expectedLockRevision,
        reason: opts?.reason,
      },
      opts,
    );
  }

  goldenFreeze(opts?: BundleGoldenFreezeOptions): Promise<GoldenFreezeResponse> {
    return this.cache.goldenFreeze(
      {
        bundleId: this.bundleId,
        bundleVersion: this.resolveRequiredVersion(opts?.bundleVersion),
        reason: opts?.reason,
      },
      opts,
    );
  }

  goldenUnfreeze(opts?: BundleGoldenFreezeOptions): Promise<GoldenFreezeResponse> {
    return this.cache.goldenUnfreeze(
      {
        bundleId: this.bundleId,
        bundleVersion: this.resolveRequiredVersion(opts?.bundleVersion),
        reason: opts?.reason,
      },
      opts,
    );
  }

  goldenStatus(opts?: BundleGoldenStatusOptions): Promise<GoldenLockStatusResponse> {
    return this.cache.goldenStatus(
      {
        bundleId: this.bundleId,
        consistent: opts?.consistent,
      },
      opts,
    );
  }

  goldenReview(
    candidateVersion: string,
    opts?: BundleGoldenReviewOptions,
  ): Promise<GoldenReviewResponse> {
    return this.cache.goldenReview(
      {
        bundleId: this.bundleId,
        candidateVersion,
        statusFilter: opts?.statusFilter,
        match: opts?.match,
        includeAnswers: opts?.includeAnswers,
        limit: opts?.limit,
        cursor: opts?.cursor,
        consistent: opts?.consistent,
      },
      opts,
    );
  }

  goldenHistory(opts?: BundleGoldenHistoryOptions): Promise<Page<GoldenLockHistoryRecord>> {
    return this.cache.goldenHistory(
      {
        bundleId: this.bundleId,
        limit: opts?.limit,
        cursor: opts?.cursor,
        consistent: opts?.consistent,
      },
      opts,
    );
  }

  iterGoldenHistory(
    opts?: BundleGoldenHistoryOptions,
  ): AsyncGenerator<GoldenLockHistoryRecord, void, undefined> {
    return this.cache.iterGoldenHistory(
      {
        bundleId: this.bundleId,
        limit: opts?.limit,
        cursor: opts?.cursor,
        consistent: opts?.consistent,
      },
      opts,
    );
  }

  goldenCopyVersion(
    fromVersion: string,
    toVersion: string,
    opts?: BundleGoldenCopyVersionOptions,
  ): Promise<GoldenCopyVersionResponse> {
    return this.cache.goldenCopyVersion(
      {
        bundleId: this.bundleId,
        fromVersion,
        toVersion,
        questions: opts?.questions,
        overwrite: opts?.overwrite,
      },
      opts,
    );
  }
}
