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
  type Actor,
  type ActorKind,
  type BundleMetadataResponse,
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
  type DeleteVersionRequest,
  type DeleteVersionResponse,
  type DiffRequest,
  type DiffResponse,
  type DiffSide,
  type DocumentDiffItem,
  type DocumentDiffStatus,
  type DocumentManifestEntry,
  type EntryProvenance,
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
  type GoldenLockAction,
  type GoldenLockHistoryRecord,
  type GoldenLockMeta,
  type GoldenLockRecord,
  type GoldenLockRequest,
  type GoldenLockStatusResponse,
  type GoldenLockStatusSummary,
  type GoldenReviewItem,
  type GoldenReviewRequest,
  type GoldenReviewResponse,
  type GoldenReviewSide,
  type GoldenReviewStatus,
  type GoldenStatusRequest,
  type GoldenUnlockRequest,
  type ListBundlesRequest,
  type ListEntriesRequest,
  type ListEntriesResponse,
  type MatchedBy,
  type NoCandidatesReason,
  type Page,
  type PendingVersionSummary,
  type ProducedAnswer,
  type RegionsResponse,
  type SetRequest,
  type SetResponse,
  type SourceCitation,
  type StageCandidateHint,
  type TextDiffGranularity,
  type TextDiffOp,
  type TextDiffPayload,
  type TrustStatus,
  type UpsertBundleMetadataRequest,
  type VersionsRequest,
} from "./types.js";
import { validateDeleteRequest, validateNonEmptyString, validateSetRequest } from "./validation.js";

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

interface WireActor {
  kind: ActorKind;
  id?: string | null;
  label?: string | null;
}

interface WireSourceCitation {
  doc: string;
  section?: string | null;
  page?: string | null;
}

interface WireEntryProvenance {
  agent?: string | null;
  model?: string | null;
  prompt_version?: string | null;
  citations?: WireSourceCitation[] | null;
  trace_id?: string | null;
  custom?: unknown;
}

interface WireDocumentManifestEntry {
  doc_id?: string | null;
  title?: string | null;
  filename: string;
  hash: string;
  size_bytes: number;
  description?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  mime_type?: string | null;
  source_url?: string | null;
}

interface WireGoldenLockMeta {
  golden_version: string;
  bypassed: boolean;
}

interface WireStageCandidateHint {
  bundle_version: string;
  canonical_question: string;
  needed: boolean;
}

interface WireCandidate {
  question: string;
  answer: string;
  etag: string;
  revision?: number;
  probability: number;
  matched_by: MatchedBy;
  trust_status?: TrustStatus | null;
  provenance?: WireEntryProvenance | null;
}

interface WireGetResponse {
  cache_id: string;
  encrypted: boolean;
  served_bundle_version?: string | null;
  served_bundle_id?: string | null;
  golden_lock?: WireGoldenLockMeta | null;
  stage_candidate?: WireStageCandidateHint | null;
  candidates: WireCandidate[];
  reason?: NoCandidatesReason | null;
}

interface WireSetResponse {
  cache_id: string;
  stored: boolean;
  etag?: string | null;
  revision?: number | null;
  bundle_version?: string | null;
}

interface WireDeleteResponse {
  cache_id: string;
  deleted: boolean;
}

interface WireVersionRecord {
  bundle_version: string;
  previous_version?: string | null;
  first_seen_at: string;
  version_label?: string | null;
  change_note?: string | null;
  frozen_for_review?: boolean | null;
  is_golden?: boolean | null;
  entry_count?: number | null;
  version_hash?: string | null;
  documents?: WireDocumentManifestEntry[] | null;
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
  trust_status?: TrustStatus | null;
  verified_at?: string | null;
  verified_by?: WireActor | null;
  verification_reason?: string | null;
  provenance?: WireEntryProvenance | null;
  hits_30d?: number | null;
  pending_v2_update?: boolean | null;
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
  title?: string | null;
  description?: string | null;
  owner_team?: string | null;
  tags?: string[] | null;
  golden_version?: string | null;
  pending_version_count?: number | null;
  verified_entry_count?: number | null;
  documents?: WireDocumentManifestEntry[] | null;
  metadata_revision?: string | null;
}

interface WireBundlesPage {
  items: WireBundleSummaryRecord[];
  next_cursor?: string | null;
}

interface WireBundleMetadataResponse {
  cache_id: string;
  bundle_id: string;
  bundle_version?: string | null;
  updated: boolean;
}

interface WireGoldenLockRecord {
  cache_id: string;
  bundle_id: string;
  locked: boolean;
  golden_version?: string | null;
  version_hash?: string | null;
  lock_revision: number;
  entry_count: number;
  locked_at?: string | null;
  locked_by?: WireActor | null;
  reason?: string | null;
}

interface WireGoldenFreezeResponse {
  cache_id: string;
  bundle_id: string;
  bundle_version: string;
  frozen_for_review: boolean;
  version_hash: string;
  entry_count: number;
  frozen_at?: string | null;
}

interface WirePendingVersionSummary {
  bundle_version: string;
  version_label?: string | null;
  change_note?: string | null;
  entry_count: number;
  first_seen_at: string;
  frozen_for_review: boolean;
  version_hash: string;
}

interface WireGoldenStatusResponse extends WireGoldenLockRecord {
  pending_versions?: WirePendingVersionSummary[] | null;
  rollback_versions?: WirePendingVersionSummary[] | null;
}

interface WireGoldenListSummary {
  bundle_id: string;
  title?: string | null;
  golden_version: string;
  lock_revision: number;
  entry_count: number;
  locked_at: string;
  pending_version_count: number;
  newest_pending_version?: WirePendingVersionSummary | null;
}

interface WireGoldenListPage {
  items: WireGoldenListSummary[];
  next_cursor?: string | null;
}

interface WireGoldenHistoryRecord {
  id: string;
  action: GoldenLockAction;
  from_version?: string | null;
  to_version?: string | null;
  version_hash?: string | null;
  lock_revision: number;
  actor?: WireActor | null;
  reason?: string | null;
  created_at: string;
}

interface WireGoldenHistoryPage {
  items: WireGoldenHistoryRecord[];
  next_cursor?: string | null;
}

interface WireGoldenCopyVersionResponse {
  cache_id: string;
  bundle_id: string;
  from_version: string;
  to_version: string;
  copied_count: number;
  skipped_count: number;
  to_version_hash: string;
}

interface WireGoldenApproveResponse extends WireGoldenLockRecord {
  previous_golden_version: string;
  action: GoldenLockAction;
  missing_keys_count: number;
}

interface WireTextDiffPayload {
  changed: boolean;
  granularity: TextDiffGranularity;
  segments: Array<{ op: TextDiffOp; text: string }>;
  inserted_chars: number;
  deleted_chars: number;
}

interface WireGoldenReviewSide {
  answer?: string | null;
  answer_digest: string;
  answer_bytes: number;
  etag: string;
  revision: number;
  trust_status?: TrustStatus | null;
  updated_at: string;
}

interface WireGoldenReviewItem {
  question: string;
  status: GoldenReviewStatus;
  golden?: WireGoldenReviewSide | null;
  candidate?: WireGoldenReviewSide | null;
  text_diff?: WireTextDiffPayload | null;
}

interface WireDocumentDiffItem {
  doc_key: string;
  status: DocumentDiffStatus;
  from?: WireDocumentManifestEntry | null;
  to?: WireDocumentManifestEntry | null;
}

interface WireGoldenReviewSummary {
  golden_version: string;
  golden_version_hash: string;
  candidate_version: string;
  candidate_version_hash: string;
  candidate_frozen_for_review: boolean;
  golden_entry_count: number;
  candidate_entry_count: number;
  unchanged_count: number;
  changed_count: number;
  missing_in_candidate_count: number;
  added_in_candidate_count: number;
  ready_to_approve: boolean;
}

interface WireGoldenReviewResponse {
  cache_id: string;
  encrypted: boolean;
  bundle_id: string;
  summary: WireGoldenReviewSummary;
  document_diffs?: WireDocumentDiffItem[] | null;
  items: WireGoldenReviewItem[];
  next_cursor?: string | null;
}

function parseActor(raw?: WireActor | null): Actor | undefined {
  if (!raw || typeof raw !== "object" || typeof raw.kind !== "string") return undefined;
  const out: Actor = { kind: raw.kind };
  if (typeof raw.id === "string") out.id = raw.id;
  if (typeof raw.label === "string") out.label = raw.label;
  return out;
}

function serializeDocumentManifest(doc: DocumentManifestEntry): Record<string, unknown> {
  const out: Record<string, unknown> = {
    filename: doc.filename,
    hash: doc.hash,
    size_bytes: doc.sizeBytes,
  };
  if (doc.docId !== undefined) out.doc_id = doc.docId;
  if (doc.title !== undefined) out.title = doc.title;
  if (doc.description !== undefined) out.description = doc.description;
  if (doc.createdAt !== undefined) out.created_at = doc.createdAt;
  if (doc.updatedAt !== undefined) out.updated_at = doc.updatedAt;
  if (doc.mimeType !== undefined) out.mime_type = doc.mimeType;
  if (doc.sourceUrl !== undefined) out.source_url = doc.sourceUrl;
  return out;
}

function parseDocumentManifest(raw: WireDocumentManifestEntry): DocumentManifestEntry {
  const out: DocumentManifestEntry = {
    filename: raw.filename,
    hash: raw.hash,
    sizeBytes: raw.size_bytes,
  };
  if (raw.doc_id != null) out.docId = raw.doc_id;
  if (raw.title != null) out.title = raw.title;
  if (raw.description != null) out.description = raw.description;
  if (raw.created_at != null) out.createdAt = raw.created_at;
  if (raw.updated_at != null) out.updatedAt = raw.updated_at;
  if (raw.mime_type != null) out.mimeType = raw.mime_type;
  if (raw.source_url != null) out.sourceUrl = raw.source_url;
  return out;
}

function serializeProvenance(prov: EntryProvenance): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (prov.agent !== undefined) out.agent = prov.agent;
  if (prov.model !== undefined) out.model = prov.model;
  if (prov.promptVersion !== undefined) out.prompt_version = prov.promptVersion;
  if (prov.citations && prov.citations.length > 0) {
    out.citations = prov.citations.map((c) => {
      const item: Record<string, unknown> = { doc: c.doc };
      if (c.section !== undefined) item.section = c.section;
      if (c.page !== undefined) item.page = c.page;
      return item;
    });
  }
  if (prov.traceId !== undefined) out.trace_id = prov.traceId;
  if (prov.custom !== undefined) out.custom = prov.custom;
  return out;
}

function parseProvenance(raw?: WireEntryProvenance | null): EntryProvenance | undefined {
  if (!raw) return undefined;
  const out: EntryProvenance = {};
  if (raw.agent != null) out.agent = raw.agent;
  if (raw.model != null) out.model = raw.model;
  if (raw.prompt_version != null) out.promptVersion = raw.prompt_version;
  if (Array.isArray(raw.citations)) {
    const citations: SourceCitation[] = raw.citations.map((c) => {
      const item: SourceCitation = { doc: c.doc };
      if (c.section != null) item.section = c.section;
      if (c.page != null) item.page = c.page;
      return item;
    });
    out.citations = citations;
  }
  if (raw.trace_id != null) out.traceId = raw.trace_id;
  if (raw.custom !== undefined && raw.custom !== null) out.custom = raw.custom;
  return out;
}

function parseGoldenLockRecord(raw: WireGoldenLockRecord): GoldenLockRecord {
  const out: GoldenLockRecord = {
    cacheId: raw.cache_id,
    bundleId: raw.bundle_id,
    locked: raw.locked,
    lockRevision: raw.lock_revision,
    entryCount: raw.entry_count,
  };
  if (raw.golden_version != null) out.goldenVersion = raw.golden_version;
  if (raw.version_hash != null) out.versionHash = raw.version_hash;
  if (raw.locked_at != null) out.lockedAt = raw.locked_at;
  const lockedBy = parseActor(raw.locked_by);
  if (lockedBy !== undefined) out.lockedBy = lockedBy;
  if (raw.reason != null) out.reason = raw.reason;
  return out;
}

function parsePendingVersionSummary(raw: WirePendingVersionSummary): PendingVersionSummary {
  const out: PendingVersionSummary = {
    bundleVersion: raw.bundle_version,
    entryCount: raw.entry_count,
    firstSeenAt: raw.first_seen_at,
    frozenForReview: raw.frozen_for_review,
    versionHash: raw.version_hash,
  };
  if (raw.version_label != null) out.versionLabel = raw.version_label;
  if (raw.change_note != null) out.changeNote = raw.change_note;
  return out;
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
  const out: Candidate = {
    question: c.question,
    answer,
    etag: c.etag,
    revision: c.revision ?? 1,
    probability: c.probability,
    matchedBy: c.matched_by,
  };
  if (c.trust_status != null) out.trustStatus = c.trust_status;
  const provenance = parseProvenance(c.provenance);
  if (provenance !== undefined) out.provenance = provenance;
  return out;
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
    if (options.apiKey !== undefined) {
      if (options.apiKey.length === 0 || /[^\x21-\x7E]/.test(options.apiKey)) {
        throw new SemcacheError({
          kind: "invalid_input",
          status: 400,
          detail:
            "apiKey must contain only visible ASCII characters (no whitespace or control characters)",
          fields: [{ field: "apiKey", message: "contains invalid characters" }],
        });
      }
    }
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
    if (req.bypassGoldenLock) body.bypass_golden_lock = true;

    const wire = await this.postCacheJson<WireGetResponse>(cacheId, "get", body, {
      retryable: opts?.retry !== false,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      signal: opts?.signal,
    });

    const wireCandidates = assertArrayField<WireCandidate>(wire.candidates, "candidates");
    const activeKeyring = resolveKeyring(opts?.keyring, this.keyring);
    checkEncryptionContract(Boolean(wire.encrypted), activeKeyring !== undefined);

    const servedBundleVersion =
      typeof wire.served_bundle_version === "string" && wire.served_bundle_version.length > 0
        ? wire.served_bundle_version
        : (req.bundleVersion ?? DEFAULT_BUNDLE_VERSION);
    const servedBundleId =
      typeof wire.served_bundle_id === "string" && wire.served_bundle_id.length > 0
        ? wire.served_bundle_id
        : undefined;
    const effectiveBundleId = servedBundleId ?? req.bundleId;
    const candidates: Candidate[] = [];
    let undecryptableCount = 0;
    for (const raw of wireCandidates) {
      const mapped = await mapCandidate(
        raw,
        wire.encrypted,
        activeKeyring,
        cacheId,
        effectiveBundleId,
        servedBundleVersion,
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
      servedBundleVersion,
      candidates,
      reason: wire.reason ?? undefined,
    };
    if (servedBundleId !== undefined) out.servedBundleId = servedBundleId;
    if (wire.golden_lock) {
      const goldenLock: GoldenLockMeta = {
        goldenVersion: wire.golden_lock.golden_version,
        bypassed: wire.golden_lock.bypassed,
      };
      out.goldenLock = goldenLock;
    }
    if (wire.stage_candidate) {
      const stageCandidate: StageCandidateHint = {
        bundleVersion: wire.stage_candidate.bundle_version,
        canonicalQuestion: wire.stage_candidate.canonical_question,
        needed: wire.stage_candidate.needed,
      };
      out.stageCandidate = stageCandidate;
    }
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
    if (req.provenance !== undefined) body.provenance = serializeProvenance(req.provenance);
    if (req.documents !== undefined) {
      body.documents = req.documents.map(serializeDocumentManifest);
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
      bundleVersion: wire.bundle_version ?? undefined,
    };
  }

  async delete(cacheId: string, req: DeleteRequest, opts?: CallOptions): Promise<DeleteResponse> {
    validateNonEmptyString("cacheId", cacheId);
    validateDeleteRequest(req);
    const body: Record<string, unknown> = {
      bundle_id: req.bundleId,
      question: sanitizeQuestion(req.question),
    };
    if (req.bundleVersion !== undefined) body.bundle_version = req.bundleVersion;
    if (req.ifRevision !== undefined) body.if_revision = req.ifRevision;
    const isConditional = req.ifRevision !== undefined;
    const wire = await this.postCacheJson<WireDeleteResponse>(cacheId, "delete", body, {
      retryable: opts?.retry !== false && !isConditional,
      idempotencyKey: globalThis.crypto.randomUUID(),
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      signal: opts?.signal,
    });
    return { cacheId: wire.cache_id, deleted: wire.deleted };
  }

  async deleteVersion(
    cacheId: string,
    req: DeleteVersionRequest,
    opts?: CallOptions,
  ): Promise<DeleteVersionResponse> {
    const wire = await this.postCacheJson<WireDeleteResponse>(
      cacheId,
      "delete-version",
      {
        bundle_id: req.bundleId,
        bundle_version: req.bundleVersion,
      },
      {
        retryable: opts?.retry !== false,
        idempotencyKey: globalThis.crypto.randomUUID(),
        timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
        signal: opts?.signal,
      },
    );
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
        retryable: opts?.retry !== false,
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
    if (req.consistent) body.consistent = true;

    const wire = await this.postCacheJson<WireVersionsPage>(cacheId, "versions", body, {
      retryable: opts?.retry !== false,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      signal: opts?.signal,
    });

    const wireItems = assertArrayField<WireVersionRecord>(wire.items, "items");
    return {
      items: wireItems.map((item) => {
        const rec: BundleVersionRecord = {
          bundleVersion: item.bundle_version,
          previousVersion: item.previous_version ?? undefined,
          firstSeenAt: item.first_seen_at,
        };
        if (item.version_label != null) rec.versionLabel = item.version_label;
        if (item.change_note != null) rec.changeNote = item.change_note;
        if (item.frozen_for_review != null) rec.frozenForReview = item.frozen_for_review;
        if (item.is_golden != null) rec.isGolden = item.is_golden;
        if (item.entry_count != null) rec.entryCount = item.entry_count;
        if (item.version_hash != null) rec.versionHash = item.version_hash;
        if (Array.isArray(item.documents)) {
          rec.documents = item.documents.map(parseDocumentManifest);
        }
        return rec;
      }),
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
      retryable: opts?.retry !== false,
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
      const entry: EntryRecord = {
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
      };
      if (raw.trust_status != null) entry.trustStatus = raw.trust_status;
      if (raw.verified_at != null) entry.verifiedAt = raw.verified_at;
      const verifiedBy = parseActor(raw.verified_by);
      if (verifiedBy !== undefined) entry.verifiedBy = verifiedBy;
      if (raw.verification_reason != null) entry.verificationReason = raw.verification_reason;
      const provenance = parseProvenance(raw.provenance);
      if (provenance !== undefined) entry.provenance = provenance;
      if (raw.hits_30d != null) entry.hits30d = raw.hits_30d;
      if (raw.pending_v2_update != null) entry.pendingV2Update = raw.pending_v2_update;
      items.push(entry);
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
      retryable: opts?.retry !== false,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      signal: opts?.signal,
    });

    const wireItems = assertArrayField<WireBundleSummaryRecord>(wire.items, "items");
    return {
      items: wireItems.map((item) => {
        const summary: BundleSummaryRecord = {
          bundleId: item.bundle_id,
          createdAt: item.created_at,
          versionCount: item.version_count,
          entryCount: item.entry_count,
        };
        if (item.title != null) summary.title = item.title;
        if (item.description != null) summary.description = item.description;
        if (item.owner_team != null) summary.ownerTeam = item.owner_team;
        if (Array.isArray(item.tags)) summary.tags = item.tags;
        if (item.golden_version != null) summary.goldenVersion = item.golden_version;
        if (item.pending_version_count != null) {
          summary.pendingVersionCount = item.pending_version_count;
        }
        if (item.verified_entry_count != null) {
          summary.verifiedEntryCount = item.verified_entry_count;
        }
        if (Array.isArray(item.documents)) {
          summary.documents = item.documents.map(parseDocumentManifest);
        }
        if (item.metadata_revision != null) {
          summary.metadataRevision = item.metadata_revision;
        }
        return summary;
      }),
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
    if (req.consistent) body.consistent = true;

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
          side.bundle_version || ver,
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

  async upsertBundleMetadata(
    cacheId: string,
    req: UpsertBundleMetadataRequest,
    opts?: CallOptions,
  ): Promise<BundleMetadataResponse> {
    const body: Record<string, unknown> = { bundle_id: req.bundleId };
    if (req.title !== undefined) body.title = req.title;
    if (req.description !== undefined) body.description = req.description;
    if (req.tags !== undefined) body.tags = req.tags;
    if (req.ownerTeam !== undefined) body.owner_team = req.ownerTeam;
    if (req.bundleVersion !== undefined) body.bundle_version = req.bundleVersion;
    if (req.versionLabel !== undefined) body.version_label = req.versionLabel;
    if (req.changeNote !== undefined) body.change_note = req.changeNote;
    if (req.documents !== undefined) {
      body.documents = req.documents.map(serializeDocumentManifest);
    }

    const wire = await this.postCacheJson<WireBundleMetadataResponse>(
      cacheId,
      "bundles/metadata",
      body,
      {
        retryable: false,
        timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
        signal: opts?.signal,
      },
    );
    const out: BundleMetadataResponse = {
      cacheId: wire.cache_id,
      bundleId: wire.bundle_id,
      updated: wire.updated,
    };
    if (wire.bundle_version != null) out.bundleVersion = wire.bundle_version;
    return out;
  }

  async goldenLock(
    cacheId: string,
    req: GoldenLockRequest,
    opts?: CallOptions,
  ): Promise<GoldenLockRecord> {
    const body: Record<string, unknown> = {
      bundle_id: req.bundleId,
      bundle_version: req.bundleVersion,
    };
    if (req.expectedVersionHash !== undefined) {
      body.expected_version_hash = req.expectedVersionHash;
    }
    if (req.reason !== undefined) body.reason = req.reason;

    const wire = await this.postCacheJson<WireGoldenLockRecord>(
      cacheId,
      "golden-lock/lock",
      body,
      {
        retryable: false,
        timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
        signal: opts?.signal,
      },
    );
    return parseGoldenLockRecord(wire);
  }

  async goldenApprove(
    cacheId: string,
    req: GoldenApproveRequest,
    opts?: CallOptions,
  ): Promise<GoldenApproveResponse> {
    const body: Record<string, unknown> = {
      bundle_id: req.bundleId,
      bundle_version: req.bundleVersion,
      expected_version_hash: req.expectedVersionHash,
    };
    if (req.expectedGoldenVersion !== undefined) {
      body.expected_golden_version = req.expectedGoldenVersion;
    }
    if (req.expectedLockRevision !== undefined) {
      body.expected_lock_revision = req.expectedLockRevision;
    }
    if (req.allowMissingKeys) body.allow_missing_keys = true;
    if (req.reason !== undefined) body.reason = req.reason;

    const wire = await this.postCacheJson<WireGoldenApproveResponse>(
      cacheId,
      "golden-lock/approve",
      body,
      {
        retryable: false,
        timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
        signal: opts?.signal,
      },
    );
    return {
      ...parseGoldenLockRecord(wire),
      previousGoldenVersion: wire.previous_golden_version,
      action: wire.action,
      missingKeysCount: wire.missing_keys_count,
    };
  }

  async goldenUnlock(
    cacheId: string,
    req: GoldenUnlockRequest,
    opts?: CallOptions,
  ): Promise<GoldenLockRecord> {
    const body: Record<string, unknown> = { bundle_id: req.bundleId };
    if (req.expectedGoldenVersion !== undefined) {
      body.expected_golden_version = req.expectedGoldenVersion;
    }
    if (req.expectedLockRevision !== undefined) {
      body.expected_lock_revision = req.expectedLockRevision;
    }
    if (req.reason !== undefined) body.reason = req.reason;

    const wire = await this.postCacheJson<WireGoldenLockRecord>(
      cacheId,
      "golden-lock/unlock",
      body,
      {
        retryable: false,
        timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
        signal: opts?.signal,
      },
    );
    return parseGoldenLockRecord(wire);
  }

  private async goldenFreezeOp(
    cacheId: string,
    suffix: "golden-lock/freeze" | "golden-lock/unfreeze",
    req: GoldenFreezeRequest,
    opts?: CallOptions,
  ): Promise<GoldenFreezeResponse> {
    const body: Record<string, unknown> = {
      bundle_id: req.bundleId,
      bundle_version: req.bundleVersion,
    };
    if (req.reason !== undefined) body.reason = req.reason;

    const wire = await this.postCacheJson<WireGoldenFreezeResponse>(cacheId, suffix, body, {
      retryable: false,
      timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
      signal: opts?.signal,
    });
    const out: GoldenFreezeResponse = {
      cacheId: wire.cache_id,
      bundleId: wire.bundle_id,
      bundleVersion: wire.bundle_version,
      frozenForReview: wire.frozen_for_review,
      versionHash: wire.version_hash,
      entryCount: wire.entry_count,
    };
    if (wire.frozen_at != null) out.frozenAt = wire.frozen_at;
    return out;
  }

  async goldenFreeze(
    cacheId: string,
    req: GoldenFreezeRequest,
    opts?: CallOptions,
  ): Promise<GoldenFreezeResponse> {
    return this.goldenFreezeOp(cacheId, "golden-lock/freeze", req, opts);
  }

  async goldenUnfreeze(
    cacheId: string,
    req: GoldenFreezeRequest,
    opts?: CallOptions,
  ): Promise<GoldenFreezeResponse> {
    return this.goldenFreezeOp(cacheId, "golden-lock/unfreeze", req, opts);
  }

  async goldenStatus(
    cacheId: string,
    req: GoldenStatusRequest,
    opts?: CallOptions,
  ): Promise<GoldenLockStatusResponse> {
    const body: Record<string, unknown> = { bundle_id: req.bundleId };
    if (req.consistent) body.consistent = true;

    const wire = await this.postCacheJson<WireGoldenStatusResponse>(
      cacheId,
      "golden-lock/status",
      body,
      {
        retryable: opts?.retry !== false,
        timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
        signal: opts?.signal,
      },
    );
    return {
      ...parseGoldenLockRecord(wire),
      pendingVersions: Array.isArray(wire.pending_versions)
        ? wire.pending_versions.map(parsePendingVersionSummary)
        : [],
      rollbackVersions: Array.isArray(wire.rollback_versions)
        ? wire.rollback_versions.map(parsePendingVersionSummary)
        : [],
    };
  }

  async goldenList(
    cacheId: string,
    req: GoldenListRequest = {},
    opts?: CallOptions,
  ): Promise<Page<GoldenLockStatusSummary>> {
    const body: Record<string, unknown> = {};
    if (req.match !== undefined) body.match = req.match;
    if (req.pendingOnly) body.pending_only = true;
    if (req.limit !== undefined) body.limit = req.limit;
    if (req.cursor !== undefined) body.cursor = req.cursor;
    if (req.consistent) body.consistent = true;

    const wire = await this.postCacheJson<WireGoldenListPage>(
      cacheId,
      "golden-lock/list",
      body,
      {
        retryable: opts?.retry !== false,
        timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
        signal: opts?.signal,
      },
    );
    const wireItems = assertArrayField<WireGoldenListSummary>(wire.items, "items");
    return {
      items: wireItems.map((item) => {
        const out: GoldenLockStatusSummary = {
          bundleId: item.bundle_id,
          goldenVersion: item.golden_version,
          lockRevision: item.lock_revision,
          entryCount: item.entry_count,
          lockedAt: item.locked_at,
          pendingVersionCount: item.pending_version_count,
        };
        if (item.title != null) out.title = item.title;
        if (item.newest_pending_version != null) {
          out.newestPendingVersion = parsePendingVersionSummary(item.newest_pending_version);
        }
        return out;
      }),
      nextCursor: wire.next_cursor ?? undefined,
    };
  }

  iterGoldenList(
    cacheId: string,
    req: GoldenListRequest = {},
    opts?: CallOptions,
  ): AsyncGenerator<GoldenLockStatusSummary, void, undefined> {
    return paginate(
      (cursor) =>
        this.goldenList(cacheId, cursor === undefined ? req : { ...req, cursor }, opts),
      req.cursor,
      opts?.signal,
    );
  }

  async goldenReview(
    cacheId: string,
    req: GoldenReviewRequest,
    opts?: CallOptions,
  ): Promise<GoldenReviewResponse> {
    const includeAnswers = req.includeAnswers ?? true;
    const body: Record<string, unknown> = {
      bundle_id: req.bundleId,
      candidate_version: req.candidateVersion,
      include_answers: includeAnswers,
    };
    if (req.statusFilter !== undefined) body.status_filter = req.statusFilter;
    if (req.match !== undefined) body.match = req.match;
    if (req.limit !== undefined) body.limit = req.limit;
    if (req.cursor !== undefined) body.cursor = req.cursor;
    if (req.consistent) body.consistent = true;

    const wire = await this.postCacheJson<WireGoldenReviewResponse>(
      cacheId,
      "golden-lock/review",
      body,
      {
        retryable: opts?.retry !== false,
        timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
        signal: opts?.signal,
      },
    );

    if (!wire.summary || typeof wire.summary !== "object") {
      throw new SemcacheError({
        kind: "internal",
        status: 500,
        detail: "malformed server response: missing 'summary' in golden review response",
      });
    }
    const wireItems = assertArrayField<WireGoldenReviewItem>(wire.items, "items");
    const activeKeyring = resolveKeyring(opts?.keyring, this.keyring);
    const hasAnswer =
      includeAnswers ||
      wireItems.some((item) => item.golden?.answer != null || item.candidate?.answer != null);
    if (hasAnswer) {
      checkEncryptionContract(Boolean(wire.encrypted), activeKeyring !== undefined);
    }

    const effectiveBundleId = wire.bundle_id || req.bundleId;
    let undecryptableCount = 0;

    const mapSide = async (
      side: WireGoldenReviewSide | null | undefined,
      ver: string,
      question: string,
    ): Promise<GoldenReviewSide | undefined> => {
      if (!side) return undefined;
      let answer = side.answer ?? undefined;
      if (wire.encrypted && activeKeyring && answer !== undefined) {
        const decrypted = await decryptAnswerB64(
          answer,
          activeKeyring,
          cacheId,
          effectiveBundleId,
          ver,
          question,
        );
        if (decrypted === undefined) {
          undecryptableCount++;
        }
        answer = decrypted;
      }
      const mapped: GoldenReviewSide = {
        answerDigest: side.answer_digest,
        answerBytes: side.answer_bytes,
        etag: side.etag,
        revision: side.revision,
        trustStatus: side.trust_status ?? "auto_cached",
        updatedAt: side.updated_at,
      };
      if (answer !== undefined) mapped.answer = answer;
      return mapped;
    };

    const items: GoldenReviewItem[] = [];
    for (const raw of wireItems) {
      const textDiff: TextDiffPayload | undefined = raw.text_diff
        ? {
            changed: raw.text_diff.changed,
            granularity: raw.text_diff.granularity,
            segments: Array.isArray(raw.text_diff.segments)
              ? raw.text_diff.segments.map((s) => ({ op: s.op, text: s.text }))
              : [],
            insertedChars: raw.text_diff.inserted_chars,
            deletedChars: raw.text_diff.deleted_chars,
          }
        : undefined;
      const item: GoldenReviewItem = {
        question: raw.question,
        status: raw.status,
      };
      const goldenSide = await mapSide(raw.golden, wire.summary.golden_version, raw.question);
      if (goldenSide !== undefined) item.golden = goldenSide;
      const candidateSide = await mapSide(
        raw.candidate,
        wire.summary.candidate_version,
        raw.question,
      );
      if (candidateSide !== undefined) item.candidate = candidateSide;
      if (textDiff !== undefined) item.textDiff = textDiff;
      items.push(item);
    }

    const documentDiffs: DocumentDiffItem[] = Array.isArray(wire.document_diffs)
      ? wire.document_diffs.map((d) => {
          const item: DocumentDiffItem = {
            docKey: d.doc_key,
            status: d.status,
          };
          if (d.from != null) item.from = parseDocumentManifest(d.from);
          if (d.to != null) item.to = parseDocumentManifest(d.to);
          return item;
        })
      : [];

    const out: GoldenReviewResponse = {
      cacheId: wire.cache_id,
      encrypted: wire.encrypted,
      bundleId: wire.bundle_id,
      summary: {
        goldenVersion: wire.summary.golden_version,
        goldenVersionHash: wire.summary.golden_version_hash,
        candidateVersion: wire.summary.candidate_version,
        candidateVersionHash: wire.summary.candidate_version_hash,
        candidateFrozenForReview: wire.summary.candidate_frozen_for_review,
        goldenEntryCount: wire.summary.golden_entry_count,
        candidateEntryCount: wire.summary.candidate_entry_count,
        unchangedCount: wire.summary.unchanged_count,
        changedCount: wire.summary.changed_count,
        missingInCandidateCount: wire.summary.missing_in_candidate_count,
        addedInCandidateCount: wire.summary.added_in_candidate_count,
        readyToApprove: wire.summary.ready_to_approve,
      },
      documentDiffs,
      items,
      nextCursor: wire.next_cursor ?? undefined,
    };
    if (undecryptableCount > 0) {
      out.undecryptableCount = undecryptableCount;
    }
    return out;
  }

  async goldenHistory(
    cacheId: string,
    req: GoldenHistoryRequest,
    opts?: CallOptions,
  ): Promise<Page<GoldenLockHistoryRecord>> {
    const body: Record<string, unknown> = { bundle_id: req.bundleId };
    if (req.limit !== undefined) body.limit = req.limit;
    if (req.cursor !== undefined) body.cursor = req.cursor;
    if (req.consistent) body.consistent = true;

    const wire = await this.postCacheJson<WireGoldenHistoryPage>(
      cacheId,
      "golden-lock/history",
      body,
      {
        retryable: opts?.retry !== false,
        timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
        signal: opts?.signal,
      },
    );
    const wireItems = assertArrayField<WireGoldenHistoryRecord>(wire.items, "items");
    return {
      items: wireItems.map((item) => {
        const rec: GoldenLockHistoryRecord = {
          id: item.id,
          action: item.action,
          lockRevision: item.lock_revision,
          createdAt: item.created_at,
        };
        if (item.from_version != null) rec.fromVersion = item.from_version;
        if (item.to_version != null) rec.toVersion = item.to_version;
        if (item.version_hash != null) rec.versionHash = item.version_hash;
        const actor = parseActor(item.actor);
        if (actor !== undefined) rec.actor = actor;
        if (item.reason != null) rec.reason = item.reason;
        return rec;
      }),
      nextCursor: wire.next_cursor ?? undefined,
    };
  }

  iterGoldenHistory(
    cacheId: string,
    req: GoldenHistoryRequest,
    opts?: CallOptions,
  ): AsyncGenerator<GoldenLockHistoryRecord, void, undefined> {
    return paginate(
      (cursor) =>
        this.goldenHistory(cacheId, cursor === undefined ? req : { ...req, cursor }, opts),
      req.cursor,
      opts?.signal,
    );
  }

  async goldenCopyVersion(
    cacheId: string,
    req: GoldenCopyVersionRequest,
    opts?: CallOptions,
  ): Promise<GoldenCopyVersionResponse> {
    const body: Record<string, unknown> = {
      bundle_id: req.bundleId,
      from_version: req.fromVersion,
      to_version: req.toVersion,
    };
    if (req.questions !== undefined) body.questions = req.questions;
    if (req.overwrite) body.overwrite = true;

    const wire = await this.postCacheJson<WireGoldenCopyVersionResponse>(
      cacheId,
      "golden-lock/copy-version",
      body,
      {
        retryable: false,
        timeoutMs: opts?.timeoutMs ?? this.callTimeoutMs,
        signal: opts?.signal,
      },
    );
    return {
      cacheId: wire.cache_id,
      bundleId: wire.bundle_id,
      fromVersion: wire.from_version,
      toVersion: wire.to_version,
      copiedCount: wire.copied_count,
      skippedCount: wire.skipped_count,
      toVersionHash: wire.to_version_hash,
    };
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
