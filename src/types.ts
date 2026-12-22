import type { Keyring } from "./crypto.js";

/** Canonical `bundle_version` applied by the server when omitted on `/get`, `/set`, or `/delete`. */
export const DEFAULT_BUNDLE_VERSION = "default";

/** Default global Semcache API base URL (`https://api.semcache.io`). */
export const DEFAULT_ENDPOINT = "https://api.semcache.io";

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
  "deadline_exceeded",
]);

const DEGRADABLE_KINDS: ReadonlySet<ErrorKind> = new Set<ErrorKind>([
  "unavailable",
  "rate_limited",
  "deadline_exceeded",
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
}

export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Optional keyring override for this call (takes precedence over client default keyring). */
  keyring?: Keyring;
}

export interface CacheOptions {
  /** Optional keyring override for this cache handle. */
  keyring?: Keyring;
  /** Default relative TTL in seconds applied by `set` and `getOrSet` when no explicit TTL is provided. */
  defaultExpireInSeconds?: number;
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
export type NoCandidatesReason = "no_entries" | "no_match";

export interface Candidate {
  question: string;
  answer: string;
  etag: string;
  revision: number;
  probability: number;
  matchedBy: MatchedBy;
}

export interface GetRequest {
  bundleId: string;
  bundleVersion?: string;
  question: string;
  k?: number;
  consistent?: boolean;
}

export interface GetResponse {
  cacheId: string;
  encrypted: boolean;
  candidates: Candidate[];
  reason?: NoCandidatesReason;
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
}

export interface SetResponse {
  cacheId: string;
  stored: boolean;
  etag?: string;
  revision?: number;
}

export interface DeleteRequest {
  bundleId: string;
  bundleVersion?: string;
  question: string;
}

export interface DeleteResponse {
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
}

export interface BundleVersionRecord {
  bundleVersion: string;
  previousVersion?: string;
  firstSeenAt: string;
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
}

export interface ListEntriesResponse {
  cacheId: string;
  encrypted: boolean;
  items: EntryRecord[];
  nextCursor?: string;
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
}

export interface DiffRequest {
  bundleId: string;
  fromVersion: string;
  toVersion: string;
  question: string;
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
}

export interface ProducedAnswer {
  answer: string;
  /** Whether to store the produced answer in Semcache. Defaults to `true`. */
  cacheable?: boolean;
  expireInSeconds?: number;
  expireAt?: Date | string;
}

export interface GetOrSetRequest {
  bundleId: string;
  bundleVersion?: string;
  question: string;
  consistent?: boolean;
  signal?: AbortSignal;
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
      /** Present when `degraded` is `true` because cache lookup failed with a degradable error. */
      degradeError?: SemcacheError;
      /** Present when storing the produced answer failed with a `SemcacheError`. */
      storeError?: SemcacheError;
    };

export interface BundleGetOptions extends CallOptions {
  k?: number;
  consistent?: boolean;
}

export interface BundleSetOptions extends CallOptions {
  onlyIfNew?: boolean;
  ifMatch?: string;
  ifRevision?: number;
  expireInSeconds?: number;
  expireAt?: Date | string;
}

export interface BundleGetOrSetOptions extends CallOptions {
  consistent?: boolean;
}

export type BundleDiffOptions = CallOptions;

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

  constructor(params: {
    kind: ErrorKind;
    status: number;
    detail: string;
    fields?: FieldError[];
    requestId?: string;
    retryAfterMs?: number;
    region?: string;
    endpoint?: string;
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
