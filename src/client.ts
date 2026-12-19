import {
  decodeBase64,
  decryptAnswer,
  encodeBase64,
  encryptAnswer,
  type Keyring,
} from "./crypto.js";
import {
  getJson,
  postJson,
  resolveEndpoint,
  resolveRetryPolicy,
  type ResolvedRetryPolicy,
} from "./http.js";
import {
  CacheHandle,
  paginate,
  runDeleteBundles,
  runGetOrSet,
  type PlumbingClient,
} from "./porcelain.js";
import {
  DEFAULT_BUNDLE_VERSION,
  type BundleSummaryRecord,
  type BundleVersionRecord,
  type CacheOptions,
  type CallOptions,
  type Candidate,
  type ClientOptions,
  type DeleteBundleResponse,
  type DeleteBundlesOptions,
  type DeleteBundlesResult,
  type DeleteRequest,
  type DeleteResponse,
  type DiffRequest,
  type DiffResponse,
  type DiffSide,
  type EntryRecord,
  type GetOrSetOutcome,
  type GetOrSetRequest,
  type GetRequest,
  type GetResponse,
  type ListBundlesRequest,
  type ListEntriesRequest,
  type ListEntriesResponse,
  type MatchedBy,
  type NoCandidatesReason,
  type Page,
  type ProducedAnswer,
  type RegionsResponse,
  type SetRequest,
  type SetResponse,
  type VersionsRequest,
} from "./types.js";
import { validateNonEmptyString, validateSetRequest } from "./validation.js";

interface WireRegionInfo {
  id: string;
  label: string;
  short_label: string;
  endpoint: string;
  accepts_new_caches: boolean;
}

interface WireRegionsResponse {
  global_endpoint: string;
  regions: WireRegionInfo[];
}

interface WireCandidate {
  question: string;
  answer: string;
  etag: string;
  revision?: number;
  probability: number;
  matched_by: MatchedBy;
}

interface WireGetResponse {
  cache_id: string;
  encrypted: boolean;
  candidates: WireCandidate[];
  threshold_applied: number;
  reason?: NoCandidatesReason;
}

interface WireSetResponse {
  cache_id: string;
  stored: boolean;
  etag?: string;
  revision?: number;
}

interface WireDeleteResponse {
  cache_id: string;
  deleted: boolean;
}

interface WireVersionRecord {
  bundle_version: string;
  previous_version?: string;
  first_seen_at: string;
}

interface WireVersionsPage {
  items: WireVersionRecord[];
  next_cursor?: string;
}

interface WireDiffSide {
  bundle_version: string;
  candidate?: WireCandidate;
  answer_digest?: string;
  reason?: NoCandidatesReason;
}

interface WireDiffResponse {
  cache_id: string;
  encrypted: boolean;
  question: string;
  threshold: number;
  from: WireDiffSide;
  to: WireDiffSide;
  answer_changed?: boolean;
}

interface WireEntryRecord {
  id: string;
  bundle_id: string;
  bundle_version: string;
  question: string;
  answer?: string;
  answer_bytes: number;
  etag: string;
  revision?: number;
  created_at: string;
  updated_at: string;
  expires_at?: string;
}

interface WireListEntriesResponse {
  cache_id: string;
  encrypted: boolean;
  items: WireEntryRecord[];
  next_cursor?: string;
}

interface WireBundleSummaryRecord {
  bundle_id: string;
  created_at: string;
  version_count: number;
  entry_count: number;
}

interface WireBundlesPage {
  items: WireBundleSummaryRecord[];
  next_cursor?: string;
}

async function decryptAnswerB64(
  encoded: string,
  keyring: Keyring,
  cacheId: string,
  bundleId: string,
  bundleVersion: string,
  question: string,
): Promise<string | undefined> {
  try {
    const raw = decodeBase64(encoded);
    return await decryptAnswer(keyring, { cacheId, bundleId, bundleVersion, question }, raw);
  } catch {
    return undefined;
  }
}

async function mapCandidate(
  c: WireCandidate,
  encrypted: boolean,
  keyring: Keyring | undefined,
  cacheId: string,
  bundleId: string,
  bundleVersion: string,
): Promise<Candidate | undefined> {
  let answer = c.answer;
  if (encrypted && keyring) {
    const decrypted = await decryptAnswerB64(
      answer,
      keyring,
      cacheId,
      bundleId,
      bundleVersion,
      c.question,
    );
    if (decrypted === undefined) return undefined;
    answer = decrypted;
  }
  return {
    question: c.question,
    answer,
    etag: c.etag,
    revision: c.revision ?? 1,
    probability: c.probability,
    matchedBy: c.matched_by,
  };
}

function cachePath(cacheId: string, suffix: string): string {
  validateNonEmptyString("cacheId", cacheId);
  return `/v1/caches/${encodeURIComponent(cacheId)}/${suffix}`;
}

export class SemcacheClient implements PlumbingClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly keyring?: Keyring;
  private readonly callTimeoutMs: number;
  private readonly getTimeoutMs: number;
  private readonly retry: ResolvedRetryPolicy;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: ClientOptions = {}) {
    this.baseUrl = resolveEndpoint(options);
    this.apiKey = options.apiKey;
    this.keyring = options.keyring;
    this.callTimeoutMs = options.callTimeoutMs ?? 10_000;
    this.getTimeoutMs = options.getTimeoutMs ?? 1_500;
    if (!Number.isFinite(this.callTimeoutMs) || this.callTimeoutMs <= 0) {
      throw new Error("callTimeoutMs must be a finite number > 0");
    }
    if (!Number.isFinite(this.getTimeoutMs) || this.getTimeoutMs <= 0) {
      throw new Error("getTimeoutMs must be a finite number > 0");
    }
    this.retry = resolveRetryPolicy(options.retry);
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  get defaultGetTimeoutMs(): number {
    return this.getTimeoutMs;
  }

  /** Returns a scoped `CacheHandle` bound to `cacheId`. */
  cache(cacheId: string, opts?: CacheOptions): CacheHandle {
    return new CacheHandle(this, cacheId, opts);
  }

  /** Lists available Semcache deployment regions and their API endpoints (`GET /v1/regions`). */
  async listRegions(opts?: CallOptions): Promise<RegionsResponse> {
    const wire = await getJson<WireRegionsResponse>({
      fetchImpl: this.fetchImpl,
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      path: "/v1/regions",
      retryable: true,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      retry: this.retry,
      signal: opts?.signal,
    });

    return {
      globalEndpoint: wire.global_endpoint,
      regions: wire.regions.map((r) => ({
        id: r.id,
        label: r.label,
        shortLabel: r.short_label,
        endpoint: r.endpoint,
        acceptsNewCaches: r.accepts_new_caches,
      })),
    };
  }

  async get(cacheId: string, req: GetRequest, opts?: CallOptions): Promise<GetResponse> {
    const body: Record<string, unknown> = {
      bundle_id: req.bundleId,
      question: req.question,
    };
    if (req.bundleVersion !== undefined) body.bundle_version = req.bundleVersion;
    if (req.k !== undefined) body.k = req.k;
    if (req.threshold !== undefined) body.threshold = req.threshold;
    if (req.consistent) body.consistent = true;

    const wire = await postJson<WireGetResponse>({
      fetchImpl: this.fetchImpl,
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      path: cachePath(cacheId, "get"),
      body,
      retryable: true,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      retry: this.retry,
      signal: opts?.signal,
    });

    const activeKeyring = opts?.keyring ?? this.keyring;
    const effectiveVersion = req.bundleVersion ?? DEFAULT_BUNDLE_VERSION;
    const candidates: Candidate[] = [];
    for (const raw of wire.candidates) {
      const mapped = await mapCandidate(
        raw,
        wire.encrypted,
        activeKeyring,
        cacheId,
        req.bundleId,
        effectiveVersion,
      );
      if (mapped) candidates.push(mapped);
    }

    return {
      cacheId: wire.cache_id,
      encrypted: wire.encrypted,
      candidates,
      thresholdApplied: wire.threshold_applied,
      reason: wire.reason,
    };
  }

  async set(cacheId: string, req: SetRequest, opts?: CallOptions): Promise<SetResponse> {
    validateNonEmptyString("cacheId", cacheId);
    validateSetRequest(req);

    let answer = req.answer;
    let answerEncrypted: boolean | undefined;
    const activeKeyring = opts?.keyring ?? this.keyring;
    const effectiveVersion = req.bundleVersion ?? DEFAULT_BUNDLE_VERSION;
    if (activeKeyring) {
      const encryptedPayload = await encryptAnswer(
        activeKeyring,
        {
          cacheId,
          bundleId: req.bundleId,
          bundleVersion: effectiveVersion,
          question: req.question,
        },
        req.answer,
      );
      answer = encodeBase64(encryptedPayload);
      answerEncrypted = true;
    }

    const body: Record<string, unknown> = {
      bundle_id: req.bundleId,
      question: req.question,
      answer,
    };
    if (req.bundleVersion !== undefined) body.bundle_version = req.bundleVersion;
    if (answerEncrypted !== undefined) body.answer_encrypted = answerEncrypted;
    if (req.onlyIfNew) body.only_if_new = true;
    if (req.ifMatch !== undefined) body.if_match = req.ifMatch;
    if (req.ifRevision !== undefined) body.if_revision = req.ifRevision;
    if (req.expireInSeconds !== undefined) body.expire_in_seconds = req.expireInSeconds;
    if (req.expireAt !== undefined) {
      body.expire_at = req.expireAt instanceof Date ? req.expireAt.toISOString() : req.expireAt;
    }

    const isConditional =
      req.onlyIfNew === true || req.ifMatch !== undefined || req.ifRevision !== undefined;
    const wire = await postJson<WireSetResponse>({
      fetchImpl: this.fetchImpl,
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      path: cachePath(cacheId, "set"),
      body,
      retryable: !isConditional,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      retry: this.retry,
      signal: opts?.signal,
    });

    return {
      cacheId: wire.cache_id,
      stored: wire.stored,
      etag: wire.etag,
      revision: wire.revision,
    };
  }

  async delete(cacheId: string, req: DeleteRequest, opts?: CallOptions): Promise<DeleteResponse> {
    const body: Record<string, unknown> = {
      bundle_id: req.bundleId,
      question: req.question,
    };
    if (req.bundleVersion !== undefined) body.bundle_version = req.bundleVersion;
    const wire = await postJson<WireDeleteResponse>({
      fetchImpl: this.fetchImpl,
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      path: cachePath(cacheId, "delete"),
      body,
      retryable: true,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      retry: this.retry,
      signal: opts?.signal,
    });
    return { cacheId: wire.cache_id, deleted: wire.deleted };
  }

  async deleteBundle(
    cacheId: string,
    bundleId: string,
    opts?: CallOptions,
  ): Promise<DeleteBundleResponse> {
    const wire = await postJson<WireDeleteResponse>({
      fetchImpl: this.fetchImpl,
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      path: cachePath(cacheId, "delete-bundle"),
      body: { bundle_id: bundleId },
      retryable: true,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      retry: this.retry,
      signal: opts?.signal,
    });
    return { cacheId: wire.cache_id, deleted: wire.deleted };
  }

  async deleteBundles(
    cacheId: string,
    bundleIds: ReadonlyArray<string>,
    opts?: DeleteBundlesOptions,
  ): Promise<DeleteBundlesResult[]> {
    return runDeleteBundles(this, cacheId, bundleIds, opts);
  }

  async bundleVersions(
    cacheId: string,
    req: VersionsRequest,
    opts?: CallOptions,
  ): Promise<Page<BundleVersionRecord>> {
    const body: Record<string, unknown> = { bundle_id: req.bundleId };
    if (req.limit !== undefined) body.limit = req.limit;
    if (req.cursor !== undefined) body.cursor = req.cursor;

    const wire = await postJson<WireVersionsPage>({
      fetchImpl: this.fetchImpl,
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      path: cachePath(cacheId, "versions"),
      body,
      retryable: true,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      retry: this.retry,
      signal: opts?.signal,
    });

    return {
      items: wire.items.map((item) => ({
        bundleVersion: item.bundle_version,
        previousVersion: item.previous_version,
        firstSeenAt: item.first_seen_at,
      })),
      nextCursor: wire.next_cursor,
    };
  }

  iterBundleVersions(
    cacheId: string,
    req: VersionsRequest,
    opts?: CallOptions,
  ): AsyncGenerator<BundleVersionRecord, void, undefined> {
    return paginate(
      (cursor) =>
        this.bundleVersions(cacheId, cursor === undefined ? req : { ...req, cursor }, opts),
      req.cursor,
      opts?.signal,
    );
  }

  async listEntries(
    cacheId: string,
    req: ListEntriesRequest = {},
    opts?: CallOptions,
  ): Promise<ListEntriesResponse> {
    const body: Record<string, unknown> = {};
    if (req.bundleId !== undefined) body.bundle_id = req.bundleId;
    if (req.bundleVersion !== undefined) body.bundle_version = req.bundleVersion;
    if (req.match !== undefined) body.match = req.match;
    if (req.includeAnswers) body.include_answers = true;
    if (req.allVersions) body.all_versions = true;
    if (req.limit !== undefined) body.limit = req.limit;
    if (req.cursor !== undefined) body.cursor = req.cursor;
    if (req.consistent) body.consistent = true;

    const wire = await postJson<WireListEntriesResponse>({
      fetchImpl: this.fetchImpl,
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      path: cachePath(cacheId, "entries"),
      body,
      retryable: true,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      retry: this.retry,
      signal: opts?.signal,
    });

    const activeKeyring = opts?.keyring ?? this.keyring;
    const items: EntryRecord[] = [];
    for (const raw of wire.items) {
      let answer = raw.answer;
      if (wire.encrypted && activeKeyring && answer !== undefined) {
        answer = await decryptAnswerB64(
          answer,
          activeKeyring,
          cacheId,
          raw.bundle_id,
          raw.bundle_version,
          raw.question,
        );
      }
      items.push({
        id: raw.id,
        bundleId: raw.bundle_id,
        bundleVersion: raw.bundle_version,
        question: raw.question,
        answer,
        answerBytes: raw.answer_bytes,
        etag: raw.etag,
        revision: raw.revision ?? 1,
        createdAt: raw.created_at,
        updatedAt: raw.updated_at,
        expiresAt: raw.expires_at,
      });
    }

    return {
      cacheId: wire.cache_id,
      encrypted: wire.encrypted,
      items,
      nextCursor: wire.next_cursor,
    };
  }

  iterEntries(
    cacheId: string,
    req: ListEntriesRequest = {},
    opts?: CallOptions,
  ): AsyncGenerator<EntryRecord, void, undefined> {
    return paginate(
      (cursor) =>
        this.listEntries(cacheId, cursor === undefined ? req : { ...req, cursor }, opts),
      req.cursor,
      opts?.signal,
    );
  }

  async listBundles(
    cacheId: string,
    req: ListBundlesRequest = {},
    opts?: CallOptions,
  ): Promise<Page<BundleSummaryRecord>> {
    const body: Record<string, unknown> = {};
    if (req.match !== undefined) body.match = req.match;
    if (req.limit !== undefined) body.limit = req.limit;
    if (req.cursor !== undefined) body.cursor = req.cursor;
    if (req.consistent) body.consistent = true;

    const wire = await postJson<WireBundlesPage>({
      fetchImpl: this.fetchImpl,
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      path: cachePath(cacheId, "bundles"),
      body,
      retryable: true,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      retry: this.retry,
      signal: opts?.signal,
    });

    return {
      items: wire.items.map((item) => ({
        bundleId: item.bundle_id,
        createdAt: item.created_at,
        versionCount: item.version_count,
        entryCount: item.entry_count,
      })),
      nextCursor: wire.next_cursor,
    };
  }

  iterBundles(
    cacheId: string,
    req: ListBundlesRequest = {},
    opts?: CallOptions,
  ): AsyncGenerator<BundleSummaryRecord, void, undefined> {
    return paginate(
      (cursor) =>
        this.listBundles(cacheId, cursor === undefined ? req : { ...req, cursor }, opts),
      req.cursor,
      opts?.signal,
    );
  }

  async diff(cacheId: string, req: DiffRequest, opts?: CallOptions): Promise<DiffResponse> {
    const body: Record<string, unknown> = {
      bundle_id: req.bundleId,
      from_version: req.fromVersion,
      to_version: req.toVersion,
      question: req.question,
    };
    if (req.threshold !== undefined) body.threshold = req.threshold;

    const wire = await postJson<WireDiffResponse>({
      fetchImpl: this.fetchImpl,
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      path: cachePath(cacheId, "diff"),
      body,
      retryable: true,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      retry: this.retry,
      signal: opts?.signal,
    });

    const activeKeyring = opts?.keyring ?? this.keyring;
    const mapSide = async (side: WireDiffSide, ver: string): Promise<DiffSide> => ({
      bundleVersion: side.bundle_version,
      candidate: side.candidate
        ? await mapCandidate(
            side.candidate,
            wire.encrypted,
            activeKeyring,
            cacheId,
            req.bundleId,
            ver,
          )
        : undefined,
      answerDigest: side.answer_digest,
      reason: side.reason,
    });

    const from = await mapSide(wire.from, req.fromVersion);
    const to = await mapSide(wire.to, req.toVersion);

    let answerChanged = wire.answer_changed;
    if (wire.encrypted && activeKeyring) {
      answerChanged =
        from.candidate && to.candidate
          ? from.candidate.answer !== to.candidate.answer
          : undefined;
    }

    return {
      cacheId: wire.cache_id,
      encrypted: wire.encrypted,
      question: wire.question,
      threshold: wire.threshold,
      from,
      to,
      answerChanged,
    };
  }

  async getOrSet(
    cacheId: string,
    req: GetOrSetRequest,
    produce: () => ProducedAnswer | Promise<ProducedAnswer>,
    opts?: CallOptions,
  ): Promise<GetOrSetOutcome> {
    return runGetOrSet({
      client: this,
      cacheId,
      req,
      produce,
      opts,
    });
  }
}
