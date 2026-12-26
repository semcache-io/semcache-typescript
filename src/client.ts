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
  SemcacheError,
  sanitizeQuestion,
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
  type GetOrSetOptions,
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
  reason?: NoCandidatesReason | null;
}

interface WireSetResponse {
  cache_id: string;
  stored: boolean;
  etag?: string | null;
  revision?: number | null;
}

interface WireDeleteResponse {
  cache_id: string;
  deleted: boolean;
}

interface WireVersionRecord {
  bundle_version: string;
  previous_version?: string | null;
  first_seen_at: string;
}

interface WireVersionsPage {
  items: WireVersionRecord[];
  next_cursor?: string | null;
}

interface WireDiffSide {
  bundle_version: string;
  candidate?: WireCandidate | null;
  answer_digest?: string | null;
  reason?: NoCandidatesReason | null;
}

interface WireDiffResponse {
  cache_id: string;
  encrypted: boolean;
  question: string;
  from: WireDiffSide;
  to: WireDiffSide;
  answer_changed?: boolean | null;
}

interface WireEntryRecord {
  id: string;
  bundle_id: string;
  bundle_version: string;
  question: string;
  answer?: string | null;
  answer_bytes: number;
  etag: string;
  revision?: number | null;
  created_at: string;
  updated_at: string;
  expires_at?: string | null;
}

interface WireListEntriesResponse {
  cache_id: string;
  encrypted: boolean;
  items: WireEntryRecord[];
  next_cursor?: string | null;
}

interface WireBundleSummaryRecord {
  bundle_id: string;
  created_at: string;
  version_count: number;
  entry_count: number;
}

interface WireBundlesPage {
  items: WireBundleSummaryRecord[];
  next_cursor?: string | null;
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

function resolveKeyring(
  override: Keyring | null | undefined,
  fallback: Keyring | undefined,
): Keyring | undefined {
  if (override === null) return undefined;
  return override ?? fallback;
}

function checkEncryptionContract(respEncrypted: boolean, hasKeyring: boolean): void {
  if (respEncrypted && !hasKeyring) {
    throw new SemcacheError({
      kind: "invalid_input",
      status: 400,
      detail: "cache is encrypted, but no encryption keyring is configured",
    });
  }
  if (!respEncrypted && hasKeyring) {
    throw new SemcacheError({
      kind: "invalid_input",
      status: 400,
      detail:
        "encryption keyring is configured, but server returned a plaintext response; pass keyring: null to opt out for plaintext caches",
    });
  }
}

function assertArrayField<T>(value: unknown, field: string): T[] {
  if (!Array.isArray(value)) {
    throw new SemcacheError({
      kind: "internal",
      status: 500,
      detail: `malformed server response: expected '${field}' to be an array`,
    });
  }
  return value as T[];
}

function cachePath(cacheId: string, suffix: string): string {
  validateNonEmptyString("cacheId", cacheId);
  return `/v1/caches/${encodeURIComponent(cacheId)}/${suffix}`;
}

const MAX_REGION_CACHE_ENTRIES = 1024;

export class SemcacheClient implements PlumbingClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly userAgent?: string;
  private readonly keyring?: Keyring;
  private readonly callTimeoutMs: number;
  private readonly getTimeoutMs: number;
  private readonly retry: ResolvedRetryPolicy;
  private readonly followRegionRedirects: boolean;
  private readonly regionEndpoints = new Map<string, string>();
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: ClientOptions = {}) {
    this.baseUrl = resolveEndpoint(options);
    this.apiKey = options.apiKey;
    this.userAgent = options.userAgent;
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
    this.followRegionRedirects = options.followRegionRedirects ?? false;
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  private rememberRegionEndpoint(cacheId: string, endpoint: string): void {
    if (this.regionEndpoints.has(cacheId)) {
      this.regionEndpoints.delete(cacheId);
    } else if (this.regionEndpoints.size >= MAX_REGION_CACHE_ENTRIES) {
      const oldest = this.regionEndpoints.keys().next().value;
      if (oldest !== undefined) {
        this.regionEndpoints.delete(oldest);
      }
    }
    this.regionEndpoints.set(cacheId, endpoint);
  }

  private postCacheJson<T>(
    cacheId: string,
    suffix: string,
    body: Record<string, unknown>,
    opts: { retryable: boolean; timeoutMs: number; signal?: AbortSignal; idempotencyKey?: string },
  ): Promise<T> {
    const path = cachePath(cacheId, suffix);
    const baseUrl = this.followRegionRedirects
      ? (this.regionEndpoints.get(cacheId) ?? this.baseUrl)
      : this.baseUrl;
    return postJson<T>({
      fetchImpl: this.fetchImpl,
      baseUrl,
      configuredBaseUrl: this.baseUrl,
      apiKey: this.apiKey,
      userAgent: this.userAgent,
      path,
      body,
      retryable: opts.retryable,
      idempotencyKey: opts.idempotencyKey,
      timeoutMs: opts.timeoutMs,
      retry: this.retry,
      signal: opts.signal,
      followRegionRedirects: this.followRegionRedirects,
      onRegionRedirect: this.followRegionRedirects
        ? (resolved) => this.rememberRegionEndpoint(cacheId, resolved)
        : undefined,
      onRegionRedirectRejected: this.followRegionRedirects
        ? () => {
            this.regionEndpoints.delete(cacheId);
          }
        : undefined,
    });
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
      userAgent: this.userAgent,
      path: "/v1/regions",
      retryable: opts?.retry !== false,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      retry: this.retry,
      signal: opts?.signal,
    });

    const regions = assertArrayField<WireRegionInfo>(wire.regions, "regions");
    return {
      globalEndpoint: wire.global_endpoint,
      regions: regions.map((r) => ({
        id: r.id,
        label: r.label,
        shortLabel: r.short_label,
        endpoint: r.endpoint,
        acceptsNewCaches: r.accepts_new_caches,
      })),
    };
  }

  async get(cacheId: string, req: GetRequest, opts?: CallOptions): Promise<GetResponse> {
    const sanitizedQuestion = sanitizeQuestion(req.question);
    const body: Record<string, unknown> = {
      bundle_id: req.bundleId,
      question: sanitizedQuestion,
    };
    if (req.bundleVersion !== undefined) body.bundle_version = req.bundleVersion;
    if (req.k !== undefined) body.k = req.k;
    if (req.consistent) body.consistent = true;

    const wire = await this.postCacheJson<WireGetResponse>(cacheId, "get", body, {
      retryable: opts?.retry !== false,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      signal: opts?.signal,
    });

    const wireCandidates = assertArrayField<WireCandidate>(wire.candidates, "candidates");
    const activeKeyring = resolveKeyring(opts?.keyring, this.keyring);
    checkEncryptionContract(Boolean(wire.encrypted), activeKeyring !== undefined);

    const effectiveVersion = req.bundleVersion ?? DEFAULT_BUNDLE_VERSION;
    const candidates: Candidate[] = [];
    let undecryptableCount = 0;
    for (const raw of wireCandidates) {
      const mapped = await mapCandidate(
        raw,
        wire.encrypted,
        activeKeyring,
        cacheId,
        req.bundleId,
        effectiveVersion,
      );
      if (mapped) {
        candidates.push(mapped);
      } else if (wire.encrypted && activeKeyring) {
        undecryptableCount++;
      }
    }

    const out: GetResponse = {
      cacheId: wire.cache_id,
      encrypted: wire.encrypted,
      candidates,
      reason: wire.reason ?? undefined,
    };
    if (undecryptableCount > 0) {
      out.undecryptableCount = undecryptableCount;
    }
    return out;
  }

  async set(cacheId: string, req: SetRequest, opts?: CallOptions): Promise<SetResponse> {
    validateNonEmptyString("cacheId", cacheId);
    validateSetRequest(req);

    const sanitizedQuestion = sanitizeQuestion(req.question);
    let answer = req.answer;
    let answerEncrypted: boolean | undefined;
    const activeKeyring = resolveKeyring(opts?.keyring, this.keyring);
    const effectiveVersion = req.bundleVersion ?? DEFAULT_BUNDLE_VERSION;
    if (activeKeyring) {
      const encryptedPayload = await encryptAnswer(
        activeKeyring,
        {
          cacheId,
          bundleId: req.bundleId,
          bundleVersion: effectiveVersion,
          question: sanitizedQuestion,
        },
        req.answer,
      );
      answer = encodeBase64(encryptedPayload);
      answerEncrypted = true;
    }

    const body: Record<string, unknown> = {
      bundle_id: req.bundleId,
      question: sanitizedQuestion,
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
    const wire = await this.postCacheJson<WireSetResponse>(cacheId, "set", body, {
      retryable: opts?.retry !== false && !isConditional,
      idempotencyKey: globalThis.crypto.randomUUID(),
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      signal: opts?.signal,
    });

    return {
      cacheId: wire.cache_id,
      stored: wire.stored,
      etag: wire.etag ?? undefined,
      revision: wire.revision ?? undefined,
    };
  }

  async delete(cacheId: string, req: DeleteRequest, opts?: CallOptions): Promise<DeleteResponse> {
    const body: Record<string, unknown> = {
      bundle_id: req.bundleId,
      question: sanitizeQuestion(req.question),
    };
    if (req.bundleVersion !== undefined) body.bundle_version = req.bundleVersion;
    const wire = await this.postCacheJson<WireDeleteResponse>(cacheId, "delete", body, {
      retryable: opts?.retry !== false,
      idempotencyKey: globalThis.crypto.randomUUID(),
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      signal: opts?.signal,
    });
    return { cacheId: wire.cache_id, deleted: wire.deleted };
  }

  async deleteBundle(
    cacheId: string,
    bundleId: string,
    opts?: CallOptions,
  ): Promise<DeleteBundleResponse> {
    const wire = await this.postCacheJson<WireDeleteResponse>(
      cacheId,
      "delete-bundle",
      { bundle_id: bundleId },
      {
        retryable: true,
        idempotencyKey: globalThis.crypto.randomUUID(),
        timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
        signal: opts?.signal,
      },
    );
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

    const wire = await this.postCacheJson<WireVersionsPage>(cacheId, "versions", body, {
      retryable: true,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      signal: opts?.signal,
    });

    const wireItems = assertArrayField<WireVersionRecord>(wire.items, "items");
    return {
      items: wireItems.map((item) => ({
        bundleVersion: item.bundle_version,
        previousVersion: item.previous_version ?? undefined,
        firstSeenAt: item.first_seen_at,
      })),
      nextCursor: wire.next_cursor ?? undefined,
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

    const wire = await this.postCacheJson<WireListEntriesResponse>(cacheId, "entries", body, {
      retryable: true,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      signal: opts?.signal,
    });

    const wireItems = assertArrayField<WireEntryRecord>(wire.items, "items");
    const activeKeyring = resolveKeyring(opts?.keyring, this.keyring);
    const hasAnswer =
      req.includeAnswers === true || wireItems.some((item) => item.answer !== undefined && item.answer !== null);
    if (hasAnswer) {
      checkEncryptionContract(Boolean(wire.encrypted), activeKeyring !== undefined);
    }

    const items: EntryRecord[] = [];
    let undecryptableCount = 0;
    for (const raw of wireItems) {
      let answer = raw.answer ?? undefined;
      if (wire.encrypted && activeKeyring && answer !== undefined) {
        const decrypted = await decryptAnswerB64(
          answer,
          activeKeyring,
          cacheId,
          raw.bundle_id,
          raw.bundle_version,
          raw.question,
        );
        if (decrypted === undefined) {
          undecryptableCount++;
        }
        answer = decrypted;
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
        expiresAt: raw.expires_at ?? undefined,
      });
    }

    const out: ListEntriesResponse = {
      cacheId: wire.cache_id,
      encrypted: wire.encrypted,
      items,
      nextCursor: wire.next_cursor ?? undefined,
    };
    if (undecryptableCount > 0) {
      out.undecryptableCount = undecryptableCount;
    }
    return out;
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

    const wire = await this.postCacheJson<WireBundlesPage>(cacheId, "bundles", body, {
      retryable: true,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      signal: opts?.signal,
    });

    const wireItems = assertArrayField<WireBundleSummaryRecord>(wire.items, "items");
    return {
      items: wireItems.map((item) => ({
        bundleId: item.bundle_id,
        createdAt: item.created_at,
        versionCount: item.version_count,
        entryCount: item.entry_count,
      })),
      nextCursor: wire.next_cursor ?? undefined,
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
      question: sanitizeQuestion(req.question),
    };

    const wire = await this.postCacheJson<WireDiffResponse>(cacheId, "diff", body, {
      retryable: opts?.retry !== false,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      signal: opts?.signal,
    });

    if (!wire.from || !wire.to) {
      throw new SemcacheError({
        kind: "internal",
        status: 500,
        detail: "malformed server response: missing 'from' or 'to' diff side",
      });
    }

    const activeKeyring = resolveKeyring(opts?.keyring, this.keyring);
    checkEncryptionContract(Boolean(wire.encrypted), activeKeyring !== undefined);

    let undecryptableCount = 0;
    const mapSide = async (side: WireDiffSide, ver: string): Promise<DiffSide> => {
      let candidate: Candidate | undefined;
      if (side.candidate) {
        candidate = await mapCandidate(
          side.candidate,
          wire.encrypted,
          activeKeyring,
          cacheId,
          req.bundleId,
          ver,
        );
        if (!candidate && wire.encrypted && activeKeyring) {
          undecryptableCount++;
        }
      }
      return {
        bundleVersion: side.bundle_version,
        candidate,
        answerDigest: side.answer_digest ?? undefined,
        reason: side.reason ?? undefined,
      };
    };

    const from = await mapSide(wire.from, req.fromVersion);
    const to = await mapSide(wire.to, req.toVersion);

    let answerChanged = wire.answer_changed ?? undefined;
    if (wire.encrypted && activeKeyring) {
      answerChanged =
        from.candidate && to.candidate
          ? from.candidate.answer !== to.candidate.answer
          : undefined;
    }

    const out: DiffResponse = {
      cacheId: wire.cache_id,
      encrypted: wire.encrypted,
      question: wire.question,
      from,
      to,
      answerChanged,
    };
    if (undecryptableCount > 0) {
      out.undecryptableCount = undecryptableCount;
    }
    return out;
  }

  async getOrSet(
    cacheId: string,
    req: GetOrSetRequest,
    produce: () => ProducedAnswer | Promise<ProducedAnswer>,
    opts?: GetOrSetOptions,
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
