import type { Keyring } from "./crypto.js";

/** Canonical `bundle_version` applied by the server when omitted on `/get`, `/set`, or `/delete`. */
export const DEFAULT_BUNDLE_VERSION = "default";

/** Default global Semcache API base URL (`https://api.semcache.io`). */
export const DEFAULT_ENDPOINT = "https://api.semcache.io";

/** Maximum Unicode scalar value (code point) count accepted for a question by Semcache. */
export const MAX_QUESTION_CHARS = 4_096;

const DISALLOWED_CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

/**
 * Removes invisible Unicode control characters (`Cc`) while keeping `\n`, `\r`, and `\t`,
 * matching server-side normalization so encryption AAD and wire payloads stay aligned.
 */
export function sanitizeQuestion(raw: string): string {
  return raw.replace(DISALLOWED_CONTROL_CHARS_RE, "");
}

/** Counts Unicode scalar values (code points), matching Rust/Python/Go character counts. */
export function unicodeLength(raw: string): number {
  let count = 0;
  for (const _ of raw) {
    count++;
  }
  return count;
}

export type ErrorKind =
  | "invalid_input"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "method_not_allowed"
  | "conflict"
  | "payload_too_large"
  | "wrong_region"
  | "rate_limited"
  | "unavailable"
  | "deadline_exceeded"
  | "internal";

const RETRYABLE_KINDS: ReadonlySet<ErrorKind> = new Set<ErrorKind>([
  "unavailable",
  "rate_limited",
]);

const DEGRADABLE_KINDS: ReadonlySet<ErrorKind> = new Set<ErrorKind>([
  "unavailable",
  "rate_limited",
  "deadline_exceeded",
  "internal",
]);

export interface FieldError {
  field: string;
  message: string;
}

export interface RetryPolicy {
  maxAttempts?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
}

export interface ClientOptions {
  /** Custom API base URL. Defaults to `https://api.semcache.io` when neither `endpoint` nor `region` is set. */
  endpoint?: string;
  /** Target region slug for single-region caches (e.g. `"eu-central-1"` -> `https://eu-central-1.api.semcache.io`). Cannot be combined with `endpoint`. */
  region?: string;
  apiKey?: string;
  /** Optional customer keyring enabling transparent client-side AES-256-GCM encryption. */
  keyring?: Keyring;
  /** Overall call deadline in milliseconds (default 10_000). */
  callTimeoutMs?: number;
  /** Fast lookup timeout for `getOrSet` (default 1_500). */
  getTimeoutMs?: number;
  retry?: RetryPolicy;
  /**
   * Automatically follow HTTP `421` (`wrong_region`) responses to verified regional Semcache endpoints
   * (at most once per call) and cache the resolved endpoint per `cacheId` on this client instance.
   * Defaults to `false` so misrouted single-region clients fail loudly unless opted in.
   */
  followRegionRedirects?: boolean;
  /** Optional `fetch` override for testing or custom transports. */
  fetch?: typeof globalThis.fetch;
  /** Optional `User-Agent` header sent in non-browser runtimes (defaults to `@semcache/sdk/<version>`). */
  userAgent?: string;
}

export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /**
   * Optional keyring override for this call (takes precedence over client/cache default keyring).
   * Pass `null` to explicitly disable encryption for a plaintext cache when a default keyring is configured.
   */
  keyring?: Keyring | null;
  /** Set `false` to disable automatic retries for this call (defaults to `true` for retryable operations). */
  retry?: boolean;
}

export type CacheMode = "active" | "observe";

export type WaitUntilFn = (promise: Promise<unknown>) => void;

export interface ObserveEvent {
  cacheId: string;
  bundleId: string;
  bundleVersion: string;
  question: string;
  /** Whether Semcache had a cached match that would have been served in `"active"` mode. */
  hit: boolean;
  /** Live answer returned by the model/producer (always served to the user in `"observe"` mode). */
  liveAnswer: string;
  /** Cached answer Semcache would have served if `"active"` (present when `hit` is `true`). */
  cachedAnswer?: string;
  matchedQuestion?: string;
  matchedBy?: MatchedBy;
  probability?: number;
  etag?: string;
  revision?: number;
  /** Whether the live answer was stored in Semcache after a shadow miss. */
  stored: boolean;
  /** True when the shadow lookup failed with an error instead of returning a hit or miss. */
  degraded: boolean;
  /** Shadow lookup duration in milliseconds. */
  lookupLatencyMs?: number;
  /** Reason caching/storing was skipped (for example, non-stop finish reason or blank output). */
  skippedReason?: string;
  /** Count of encrypted lookup candidates that could not be decrypted with the active keyring. */
  undecryptableCount?: number;
  degradeError?: SemcacheError;
  storeError?: SemcacheError;
}

export type OnObserveCallback = (event: ObserveEvent) => void | Promise<void>;

export interface CacheOptions {
  /**
   * Optional keyring override for this cache handle.
   * Pass `null` to explicitly disable client-level encryption for a plaintext cache.
   */
  keyring?: Keyring | null;
  /** Default relative TTL in seconds applied by `set` and `getOrSet` when no explicit TTL is provided. */
  defaultExpireInSeconds?: number;
  /**
   * Execution mode for `getOrSet` and middleware wrappers:
   * - `"active"` (default): serve cache hits directly and skip calling the model.
   * - `"observe"`: always call the model and serve the live answer while shadowing lookups/writes.
   */
  mode?: CacheMode;
  /** Optional callback invoked with shadow comparison details whenever `mode` is `"observe"`. */
  onObserve?: OnObserveCallback;
  /** Optional lifecycle hook (e.g. Next.js `after` or Cloudflare `ctx.waitUntil`) for background shadow work. */
  waitUntil?: WaitUntilFn;
}

export interface RegionInfo {
  id: string;
  label: string;
  shortLabel: string;
  endpoint: string;
  acceptsNewCaches: boolean;
}

export interface RegionsResponse {
  globalEndpoint: string;
  regions: RegionInfo[];
}

export type MatchedBy = "exact_text" | "meaning";
export type NoCandidatesReason = "no_entries" | "no_match" | "unavailable";
export type ActorKind = "api_key" | "user" | "system";
export type TrustStatus = "auto_cached" | "human_verified" | "human_edited";
export type GoldenLockAction =
  | "locked"
  | "frozen"
  | "unfrozen"
  | "approved"
  | "rolled_back"
  | "unlocked";
export type GoldenReviewStatus =
  | "unchanged"
  | "changed"
  | "missing_in_candidate"
  | "added_in_candidate";
export type TextDiffOp = "equal" | "delete" | "insert";
export type TextDiffGranularity = "word" | "line" | "summary_only";
export type DocumentDiffStatus = "modified" | "added" | "removed" | "unchanged";

export interface Actor {
  kind: ActorKind;
  id?: string;
  label?: string;
}

export interface SourceCitation {
  doc: string;
  section?: string;
  page?: string;
}

export interface EntryProvenance {
  agent?: string;
  model?: string;
  promptVersion?: string;
  citations?: SourceCitation[];
  traceId?: string;
  custom?: unknown;
}

export interface DocumentManifestEntry {
  docId?: string;
  title?: string;
  filename: string;
  hash: string;
  sizeBytes: number;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
  mimeType?: string;
  sourceUrl?: string;
}

export interface GoldenLockMeta {
  goldenVersion: string;
  bypassed: boolean;
}

export interface StageCandidateHint {
  bundleVersion: string;
  canonicalQuestion: string;
  needed: boolean;
}

export interface Candidate {
  question: string;
  answer: string;
  etag: string;
  revision: number;
  probability: number;
  matchedBy: MatchedBy;
  trustStatus?: TrustStatus;
  provenance?: EntryProvenance;
}

export interface GetRequest {
  bundleId: string;
  bundleVersion?: string;
  question: string;
  k?: number;
  consistent?: boolean;
  /** Explicitly bypass an active Golden Lock to inspect `bundleVersion`. */
  bypassGoldenLock?: boolean;
}

export interface GetResponse {
  cacheId: string;
  encrypted: boolean;
  /** Effective bundle version that served this lookup (used for AAD decryption when Golden-Locked). */
  servedBundleVersion?: string;
  /** Target bundle ID when the requested `bundleId` resolved through an active merge alias. */
  servedBundleId?: string;
  goldenLock?: GoldenLockMeta;
  stageCandidate?: StageCandidateHint;
  candidates: Candidate[];
  reason?: NoCandidatesReason;
  /** Count of encrypted candidates skipped because they could not be decrypted with the active keyring. */
  undecryptableCount?: number;
}

export interface SetRequest {
  bundleId: string;
  bundleVersion?: string;
  question: string;
  answer: string;
  onlyIfNew?: boolean;
  ifMatch?: string;
  ifRevision?: number;
  expireInSeconds?: number;
  expireAt?: Date | string;
  provenance?: EntryProvenance;
  documents?: DocumentManifestEntry[];
}

export interface SetResponse {
  cacheId: string;
  stored: boolean;
  etag?: string;
  revision?: number;
  bundleVersion?: string;
}

export interface DeleteRequest {
  bundleId: string;
  bundleVersion?: string;
  question: string;
  /** Optional optimistic-concurrency guard (`>= 1`). Deletes only if the live revision matches. */
  ifRevision?: number;
}

export interface DeleteResponse {
  cacheId: string;
  deleted: boolean;
}

export interface DeleteVersionRequest {
  bundleId: string;
  bundleVersion: string;
}

export interface DeleteVersionResponse {
  cacheId: string;
  deleted: boolean;
}

export interface DeleteBundleResponse {
  cacheId: string;
  deleted: boolean;
}

export interface DeleteBundlesOptions {
  concurrency?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface DeleteBundlesResult {
  bundleId: string;
  deleted?: boolean;
  error?: SemcacheError;
}

export interface VersionsRequest {
  bundleId: string;
  limit?: number;
  cursor?: string;
  consistent?: boolean;
}

export interface BundleVersionRecord {
  bundleVersion: string;
  previousVersion?: string;
  firstSeenAt: string;
  versionLabel?: string;
  changeNote?: string;
  frozenForReview?: boolean;
  isGolden?: boolean;
  entryCount?: number;
  versionHash?: string;
  documents?: DocumentManifestEntry[];
}

export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

export interface ListEntriesRequest {
  bundleId?: string;
  bundleVersion?: string;
  /** Case-insensitive wildcard pattern (`*`, `?`) matched against `question`. */
  match?: string;
  /** Opt-in answer inclusion (defaults to `false`; returns keys and metadata only). */
  includeAnswers?: boolean;
  /** Include older bundle versions of each key (defaults to `false`: latest version per key only). */
  allVersions?: boolean;
  limit?: number;
  cursor?: string;
  consistent?: boolean;
}

export interface EntryRecord {
  id: string;
  bundleId: string;
  bundleVersion: string;
  question: string;
  answer?: string;
  answerBytes: number;
  etag: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  trustStatus?: TrustStatus;
  verifiedAt?: string;
  verifiedBy?: Actor;
  verificationReason?: string;
  provenance?: EntryProvenance;
  hits30d?: number;
  pendingV2Update?: boolean;
}

export interface ListEntriesResponse {
  cacheId: string;
  encrypted: boolean;
  items: EntryRecord[];
  nextCursor?: string;
  /** Count of encrypted entries whose answer could not be decrypted with the active keyring. */
  undecryptableCount?: number;
}

export interface ListBundlesRequest {
  /** Case-insensitive wildcard pattern (`*`, `?`) matched against `bundle_id`. */
  match?: string;
  limit?: number;
  cursor?: string;
  consistent?: boolean;
}

export interface BundleSummaryRecord {
  bundleId: string;
  createdAt: string;
  versionCount: number;
  entryCount: number;
  title?: string;
  description?: string;
  ownerTeam?: string;
  tags?: string[];
  goldenVersion?: string;
  pendingVersionCount?: number;
  verifiedEntryCount?: number;
  documents?: DocumentManifestEntry[];
  metadataRevision?: string;
}

export interface DiffRequest {
  bundleId: string;
  fromVersion: string;
  toVersion: string;
  question: string;
  consistent?: boolean;
}

export interface DiffSide {
  bundleVersion: string;
  candidate?: Candidate;
  answerDigest?: string;
  reason?: NoCandidatesReason;
}

export interface DiffResponse {
  cacheId: string;
  encrypted: boolean;
  question: string;
  from: DiffSide;
  to: DiffSide;
  answerChanged?: boolean;
  /** Count of diff sides whose encrypted candidate could not be decrypted with the active keyring. */
  undecryptableCount?: number;
}

/**
 * Request body for `POST /v1/caches/{cache_id}/bundles/metadata`.
 *
 * Bundle catalog fields (`title`, `description`, `tags`, `ownerTeam`) are replaced together
 * as a complete record; omitting a catalog field clears its existing value.
 */
export interface UpsertBundleMetadataRequest {
  bundleId: string;
  title?: string;
  description?: string;
  tags?: string[];
  ownerTeam?: string;
  bundleVersion?: string;
  versionLabel?: string;
  changeNote?: string;
  documents?: DocumentManifestEntry[];
}

export interface BundleMetadataResponse {
  cacheId: string;
  bundleId: string;
  bundleVersion?: string;
  updated: boolean;
}

export interface GoldenLockRequest {
  bundleId: string;
  bundleVersion: string;
  expectedVersionHash?: string;
  reason?: string;
}

export interface GoldenLockRecord {
  cacheId: string;
  bundleId: string;
  locked: boolean;
  goldenVersion?: string;
  versionHash?: string;
  lockRevision: number;
  entryCount: number;
  lockedAt?: string;
  lockedBy?: Actor;
  reason?: string;
}

export interface GoldenFreezeRequest {
  bundleId: string;
  bundleVersion: string;
  reason?: string;
}

export interface GoldenFreezeResponse {
  cacheId: string;
  bundleId: string;
  bundleVersion: string;
  frozenForReview: boolean;
  versionHash: string;
  entryCount: number;
  frozenAt?: string;
}

export interface GoldenReviewRequest {
  bundleId: string;
  candidateVersion: string;
  statusFilter?: GoldenReviewStatus[];
  match?: string;
  includeAnswers?: boolean;
  limit?: number;
  cursor?: string;
  consistent?: boolean;
}

export interface GoldenReviewSummary {
  goldenVersion: string;
  goldenVersionHash: string;
  candidateVersion: string;
  candidateVersionHash: string;
  candidateFrozenForReview: boolean;
  goldenEntryCount: number;
  candidateEntryCount: number;
  unchangedCount: number;
  changedCount: number;
  missingInCandidateCount: number;
  addedInCandidateCount: number;
  readyToApprove: boolean;
}

export interface GoldenReviewSide {
  answer?: string;
  answerDigest: string;
  answerBytes: number;
  etag: string;
  revision: number;
  trustStatus: TrustStatus;
  updatedAt: string;
}

export interface TextDiffSegment {
  op: TextDiffOp;
  text: string;
}

export interface TextDiffPayload {
  changed: boolean;
  granularity: TextDiffGranularity;
  segments: TextDiffSegment[];
  insertedChars: number;
  deletedChars: number;
}

export interface GoldenReviewItem {
  question: string;
  status: GoldenReviewStatus;
  golden?: GoldenReviewSide;
  candidate?: GoldenReviewSide;
  textDiff?: TextDiffPayload;
}

export interface DocumentDiffItem {
  docKey: string;
  status: DocumentDiffStatus;
  from?: DocumentManifestEntry;
  to?: DocumentManifestEntry;
}

export interface GoldenReviewResponse {
  cacheId: string;
  encrypted: boolean;
  bundleId: string;
  summary: GoldenReviewSummary;
  documentDiffs: DocumentDiffItem[];
  items: GoldenReviewItem[];
  nextCursor?: string;
  /** Count of encrypted review sides whose answer could not be decrypted with the active keyring. */
  undecryptableCount?: number;
}

export interface GoldenCopyVersionRequest {
  bundleId: string;
  fromVersion: string;
  toVersion: string;
  questions?: string[];
  overwrite?: boolean;
}

export interface GoldenCopyVersionResponse {
  cacheId: string;
  bundleId: string;
  fromVersion: string;
  toVersion: string;
  copiedCount: number;
  skippedCount: number;
  toVersionHash: string;
}

export interface GoldenApproveRequest {
  bundleId: string;
  bundleVersion: string;
  expectedVersionHash: string;
  expectedGoldenVersion?: string;
  expectedLockRevision?: number;
  allowMissingKeys?: boolean;
  reason?: string;
}

export interface GoldenApproveResponse extends GoldenLockRecord {
  previousGoldenVersion: string;
  action: GoldenLockAction;
  missingKeysCount: number;
}

export interface GoldenUnlockRequest {
  bundleId: string;
  expectedGoldenVersion?: string;
  expectedLockRevision?: number;
  reason?: string;
}

export interface GoldenStatusRequest {
  bundleId: string;
  consistent?: boolean;
}

export interface PendingVersionSummary {
  bundleVersion: string;
  versionLabel?: string;
  changeNote?: string;
  entryCount: number;
  firstSeenAt: string;
  frozenForReview: boolean;
  versionHash: string;
}

export interface GoldenLockStatusResponse extends GoldenLockRecord {
  pendingVersions: PendingVersionSummary[];
  rollbackVersions: PendingVersionSummary[];
}

export interface GoldenListRequest {
  match?: string;
  pendingOnly?: boolean;
  limit?: number;
  cursor?: string;
  consistent?: boolean;
}

export interface GoldenLockStatusSummary {
  bundleId: string;
  title?: string;
  goldenVersion: string;
  lockRevision: number;
  entryCount: number;
  lockedAt: string;
  pendingVersionCount: number;
  newestPendingVersion?: PendingVersionSummary;
}

export interface GoldenHistoryRequest {
  bundleId: string;
  limit?: number;
  cursor?: string;
  consistent?: boolean;
}

export interface GoldenLockHistoryRecord {
  id: string;
  action: GoldenLockAction;
  fromVersion?: string;
  toVersion?: string;
  versionHash?: string;
  lockRevision: number;
  actor?: Actor;
  reason?: string;
  createdAt: string;
}

export interface ProducedAnswer {
  answer: string;
  /** Whether to store the produced answer in Semcache. Defaults to `true`. */
  cacheable?: boolean;
  expireInSeconds?: number;
  expireAt?: Date | string;
  provenance?: EntryProvenance;
}

export interface GetOrSetRequest {
  bundleId: string;
  bundleVersion?: string;
  question: string;
  consistent?: boolean;
  bypassGoldenLock?: boolean;
  documents?: DocumentManifestEntry[];
  /**
   * Optional opt-in background staging hook invoked on Golden-Locked hits when the server
   * signals `stageCandidate.needed === true`. Strictly a silent no-op if omitted.
   */
  stageCandidateProduce?: (
    canonicalQuestion: string,
    previousAnswer?: string,
  ) => ProducedAnswer | Promise<ProducedAnswer>;
  signal?: AbortSignal;
}

export interface GetOrSetOptions extends CallOptions {
  /** Override handle mode for this call (`"active"` or `"observe"`). */
  mode?: CacheMode;
  /** Optional callback invoked with shadow comparison details when `mode` is `"observe"`. */
  onObserve?: OnObserveCallback;
  /** Optional lifecycle hook (e.g. Next.js `after` or Cloudflare `ctx.waitUntil`) for background shadow work. */
  waitUntil?: WaitUntilFn;
}

export type GetOrSetOutcome =
  | {
      hit: true;
      degraded: false;
      answer: string;
      matchedQuestion: string;
      etag: string;
      revision: number;
      probability: number;
      matchedBy: MatchedBy;
    }
  | {
      hit: false;
      degraded: boolean;
      answer: string;
      stored: boolean;
      etag?: string;
      revision?: number;
      /** Count of encrypted lookup candidates that could not be decrypted with the active keyring. */
      undecryptableCount?: number;
      /** Present when `degraded` is `true` because cache lookup failed with a degradable error or undecryptable match. */
      degradeError?: SemcacheError;
      /** Present when storing the produced answer failed with a `SemcacheError`. */
      storeError?: SemcacheError;
      /** Present when executed in `"observe"` mode (unless deferred via `waitUntil`). */
      observed?: ObserveEvent;
    };

export interface BundleGetOptions extends CallOptions {
  k?: number;
  consistent?: boolean;
  bypassGoldenLock?: boolean;
}

export interface BundleSetOptions extends CallOptions {
  onlyIfNew?: boolean;
  ifMatch?: string;
  ifRevision?: number;
  expireInSeconds?: number;
  expireAt?: Date | string;
  provenance?: EntryProvenance;
  documents?: DocumentManifestEntry[];
}

export interface BundleDeleteOptions extends CallOptions {
  /** Optional optimistic-concurrency guard (`>= 1`). Deletes only if the live revision matches. */
  ifRevision?: number;
}

export interface BundleGetOrSetOptions extends GetOrSetOptions {
  consistent?: boolean;
  bypassGoldenLock?: boolean;
  documents?: DocumentManifestEntry[];
  stageCandidateProduce?: (
    canonicalQuestion: string,
    previousAnswer?: string,
  ) => ProducedAnswer | Promise<ProducedAnswer>;
}

export interface BundleDiffOptions extends CallOptions {
  consistent?: boolean;
}

export interface BundleListEntriesOptions extends CallOptions {
  match?: string;
  includeAnswers?: boolean;
  allVersions?: boolean;
  limit?: number;
  cursor?: string;
  consistent?: boolean;
}

export interface BundleVersionsOptions extends CallOptions {
  limit?: number;
  cursor?: string;
  consistent?: boolean;
}

export interface BundleUpsertMetadataOptions extends CallOptions {
  title?: string;
  description?: string;
  tags?: string[];
  ownerTeam?: string;
  bundleVersion?: string;
  versionLabel?: string;
  changeNote?: string;
  documents?: DocumentManifestEntry[];
}

export interface BundleGoldenLockOptions extends CallOptions {
  bundleVersion?: string;
  expectedVersionHash?: string;
  reason?: string;
}

export interface BundleGoldenApproveOptions extends CallOptions {
  bundleVersion?: string;
  expectedVersionHash: string;
  expectedGoldenVersion?: string;
  expectedLockRevision?: number;
  allowMissingKeys?: boolean;
  reason?: string;
}

export interface BundleGoldenUnlockOptions extends CallOptions {
  expectedGoldenVersion?: string;
  expectedLockRevision?: number;
  reason?: string;
}

export interface BundleGoldenFreezeOptions extends CallOptions {
  bundleVersion?: string;
  reason?: string;
}

export interface BundleGoldenStatusOptions extends CallOptions {
  consistent?: boolean;
}

export interface BundleGoldenReviewOptions extends CallOptions {
  statusFilter?: GoldenReviewStatus[];
  match?: string;
  includeAnswers?: boolean;
  limit?: number;
  cursor?: string;
  consistent?: boolean;
}

export interface BundleGoldenHistoryOptions extends CallOptions {
  limit?: number;
  cursor?: string;
  consistent?: boolean;
}

export interface BundleGoldenCopyVersionOptions extends CallOptions {
  questions?: string[];
  overwrite?: boolean;
}

export class SemcacheError extends Error {
  readonly kind: ErrorKind;
  readonly status: number;
  readonly detail: string;
  readonly fields: FieldError[];
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly region?: string;
  readonly endpoint?: string;
  readonly code?: string;

  constructor(params: {
    kind: ErrorKind;
    status: number;
    detail: string;
    fields?: FieldError[];
    requestId?: string;
    retryAfterMs?: number;
    region?: string;
    endpoint?: string;
    code?: string;
  }) {
    super(
      params.requestId
        ? `SemcacheError(${params.kind}, status=${params.status}): ${params.detail} [requestId=${params.requestId}]`
        : `SemcacheError(${params.kind}, status=${params.status}): ${params.detail}`,
    );
    this.name = "SemcacheError";
    this.kind = params.kind;
    this.status = params.status;
    this.detail = params.detail;
    this.fields = params.fields ?? [];
    this.requestId = params.requestId;
    this.retryAfterMs = params.retryAfterMs;
    this.region = params.region;
    this.endpoint = params.endpoint;
    this.code = params.code;
  }

  /** Returns `true` when this error is transient and safe to retry for idempotent operations. */
  isRetryable(): boolean {
    return RETRYABLE_KINDS.has(this.kind);
  }

  /** Returns `true` when `getOrSet` should degrade to the producer instead of failing the caller. */
  isDegradable(): boolean {
    return DEGRADABLE_KINDS.has(this.kind);
  }
}
