import {
  DEFAULT_ENDPOINT,
  SemcacheError,
  type ErrorKind,
  type FieldError,
  type RetryPolicy,
} from "./types.js";

const STATUS_TO_KIND: Record<number, ErrorKind> = {
  400: "invalid_input",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  405: "method_not_allowed",
  408: "deadline_exceeded",
  409: "conflict",
  413: "payload_too_large",
  421: "wrong_region",
  422: "invalid_input",
  429: "rate_limited",
  502: "unavailable",
  503: "unavailable",
  504: "deadline_exceeded",
};

export interface ResolvedRetryPolicy {
  maxAttempts: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
}

export function resolveRetryPolicy(policy?: RetryPolicy): ResolvedRetryPolicy {
  const maxAttempts = policy?.maxAttempts ?? 3;
  const initialBackoffMs = policy?.initialBackoffMs ?? 100;
  const maxBackoffMs = policy?.maxBackoffMs ?? 1000;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error("retry.maxAttempts must be a finite integer >= 1");
  }
  if (!Number.isFinite(initialBackoffMs) || initialBackoffMs < 0) {
    throw new Error("retry.initialBackoffMs must be >= 0");
  }
  if (!Number.isFinite(maxBackoffMs) || maxBackoffMs < initialBackoffMs) {
    throw new Error("retry.maxBackoffMs must be >= initialBackoffMs");
  }
  return { maxAttempts, initialBackoffMs, maxBackoffMs };
}

export function validateEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, "");
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`invalid endpoint '${endpoint}': expected http:// or https://`);
  }
  if (!parsed.hostname) {
    throw new Error(`invalid endpoint '${endpoint}': missing hostname`);
  }
  return trimmed;
}

const REGION_SLUG_RE = /^[a-z][a-z0-9-]*[a-z0-9]$/;
const TRUSTED_REGION_APEXES = ["api.semcache.io", "api.staging.semcache.io"] as const;
const LOOPBACK_IPV4_RE = /^127\.(?:\d{1,3}\.){2}\d{1,3}$/;

export const DEFAULT_USER_AGENT = "@semcache/sdk/0.4.0";

function isBrowserRuntime(): boolean {
  return typeof globalThis === "object" && "window" in globalThis && "document" in globalThis;
}

function isValidRegionSlug(slug: string): boolean {
  return slug.length >= 2 && slug.length <= 32 && REGION_SLUG_RE.test(slug) && !slug.includes("--");
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "::1" || lower === "[::1]") return true;
  if (LOOPBACK_IPV4_RE.test(lower)) {
    return lower.split(".").every((octet) => Number(octet) <= 255);
  }
  return false;
}

function trustedRegionApex(hostname: string): string | null {
  const lower = hostname.toLowerCase();
  for (const apex of TRUSTED_REGION_APEXES) {
    if (lower === apex) return apex;
    const suffix = `.${apex}`;
    if (lower.endsWith(suffix)) {
      const prefix = lower.slice(0, -suffix.length);
      if (isValidRegionSlug(prefix)) return apex;
    }
  }
  return null;
}

/**
 * Validates an HTTP `421` (`wrong_region`) target endpoint before forwarding bearer credentials.
 * Returns the normalized origin (`https://<region>.api.semcache.io` or matching staging/loopback host),
 * or `null` when the target is untrusted, downgrades scheme, or carries unexpected path/query/userinfo.
 */
export function resolveTrustedRedirectEndpoint(
  candidate: string,
  configuredBaseUrl: string,
): string | null {
  let target: URL;
  let configured: URL;
  try {
    target = new URL(candidate.trim());
    configured = new URL(configuredBaseUrl.trim());
  } catch {
    return null;
  }
  if (target.username || target.password || target.search || target.hash) {
    return null;
  }
  if (target.pathname !== "" && target.pathname !== "/") {
    return null;
  }
  if (isLoopbackHost(configured.hostname)) {
    if (target.protocol !== configured.protocol || !isLoopbackHost(target.hostname)) {
      return null;
    }
    return target.origin;
  }
  if (target.protocol !== "https:" || target.port !== "") {
    return null;
  }
  const configuredApex = trustedRegionApex(configured.hostname);
  const targetApex = trustedRegionApex(target.hostname);
  if (!configuredApex || configuredApex !== targetApex) {
    return null;
  }
  return target.origin;
}

export function regionalEndpoint(region: string): string {
  const trimmed = region.trim();
  if (trimmed !== region || !isValidRegionSlug(trimmed)) {
    throw new Error(
      `invalid region '${region}': expected lowercase region identifier like 'eu-central-1'`,
    );
  }
  return `https://${trimmed}.api.semcache.io`;
}

export function resolveEndpoint(options: { endpoint?: string; region?: string }): string {
  const hasEndpoint = options.endpoint !== undefined;
  const hasRegion = options.region !== undefined;
  if (hasEndpoint && hasRegion) {
    throw new Error("specify either 'endpoint' or 'region', not both");
  }
  if (options.endpoint !== undefined) {
    return validateEndpoint(options.endpoint);
  }
  if (options.region !== undefined) {
    return regionalEndpoint(options.region);
  }
  return DEFAULT_ENDPOINT;
}

export function parseRetryAfterMs(raw: string | null, nowMs = Date.now()): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return undefined;
  return Math.max(0, parsed - nowMs);
}

export function isRetryable(err: SemcacheError): boolean {
  return err.isRetryable();
}

export function isDegradable(err: SemcacheError): boolean {
  return err.isDegradable();
}

function computeBackoffMs(
  attempt: number,
  policy: ResolvedRetryPolicy,
  retryAfterMs?: number,
): number {
  if (retryAfterMs !== undefined) return Math.max(0, retryAfterMs);
  const cap = Math.min(policy.maxBackoffMs, policy.initialBackoffMs * 2 ** Math.max(0, attempt - 1));
  if (cap <= 0) return 0;
  return Math.random() * cap;
}

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw new SemcacheError({
      kind: "deadline_exceeded",
      status: 504,
      detail: "request aborted by caller",
    });
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new SemcacheError({
          kind: "deadline_exceeded",
          status: 504,
          detail: "request aborted by caller",
        }),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.min(MAX_TIMER_MS, Math.max(0, Math.ceil(ms))));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const MAX_TIMER_MS = 2_147_483_647;

const VALID_ERROR_KINDS: ReadonlySet<string> = new Set<ErrorKind>([
  "invalid_input",
  "unauthorized",
  "forbidden",
  "not_found",
  "method_not_allowed",
  "conflict",
  "payload_too_large",
  "wrong_region",
  "rate_limited",
  "unavailable",
  "deadline_exceeded",
  "internal",
]);

async function decodeErrorResponse(resp: Response): Promise<SemcacheError> {
  const status = resp.status;
  const headerReqId = resp.headers.get("x-request-id") ?? undefined;

  if (resp.type === "opaqueredirect" || (status >= 300 && status < 400)) {
    return new SemcacheError({
      kind: "internal",
      status: status || 302,
      detail: `unexpected HTTP redirect (status ${status || 302})`,
      requestId: headerReqId,
    });
  }

  let retryAfterMs = parseRetryAfterMs(resp.headers.get("retry-after"));
  const contentType = resp.headers.get("content-type") ?? "";

  if (contentType.includes("json")) {
    try {
      const body = (await resp.json()) as Record<string, unknown>;
      const kind: ErrorKind =
        typeof body.kind === "string" && VALID_ERROR_KINDS.has(body.kind)
          ? (body.kind as ErrorKind)
          : STATUS_TO_KIND[status] ?? "internal";
      const detail =
        typeof body.detail === "string"
          ? body.detail
          : typeof body.title === "string"
            ? body.title
            : `HTTP ${status} error`;
      const fields: FieldError[] = [];
      if (Array.isArray(body.fields)) {
        for (const entry of body.fields) {
          if (entry && typeof entry === "object") {
            const rec = entry as Record<string, unknown>;
            if (typeof rec.field === "string" && typeof rec.message === "string") {
              fields.push({ field: rec.field, message: rec.message });
            }
          }
        }
      } else if (body.fields && typeof body.fields === "object") {
        for (const [field, msg] of Object.entries(body.fields as Record<string, unknown>)) {
          fields.push({ field, message: String(msg) });
        }
      }
      const requestId = typeof body.request_id === "string" ? body.request_id : headerReqId;
      if (typeof body.retry_after_ms === "number") {
        retryAfterMs = body.retry_after_ms;
      }
      const region = typeof body.region === "string" ? body.region : undefined;
      const endpoint = typeof body.endpoint === "string" ? body.endpoint : undefined;
      const code = typeof body.code === "string" ? body.code : undefined;
      return new SemcacheError({
        kind,
        status,
        detail,
        fields,
        requestId,
        retryAfterMs,
        region,
        endpoint,
        code,
      });
    } catch {
      // fall through to generic status error
    }
  }

  return new SemcacheError({
    kind: STATUS_TO_KIND[status] ?? "internal",
    status,
    detail: `HTTP ${status} error`,
    requestId: headerReqId,
    retryAfterMs,
  });
}

export async function requestJson<T>(params: {
  fetchImpl: typeof globalThis.fetch;
  baseUrl: string;
  configuredBaseUrl?: string;
  apiKey?: string;
  userAgent?: string;
  method: "GET" | "POST";
  path: string;
  body?: Record<string, unknown>;
  retryable: boolean;
  idempotencyKey?: string;
  timeoutMs: number;
  retry: ResolvedRetryPolicy;
  signal?: AbortSignal;
  followRegionRedirects?: boolean;
  onRegionRedirect?: (resolvedBaseUrl: string) => void;
  onRegionRedirectRejected?: () => void;
}): Promise<T> {
  if (!Number.isFinite(params.timeoutMs) || params.timeoutMs <= 0) {
    throw new SemcacheError({
      kind: "invalid_input",
      status: 400,
      detail: "timeoutMs must be a finite number > 0",
    });
  }
  const configuredBaseUrl = params.configuredBaseUrl ?? params.baseUrl;
  let activeBaseUrl = params.baseUrl;
  let followedRegionRedirect = false;
  const deadline = Date.now() + params.timeoutMs;
  const maxAttempts = params.retryable ? params.retry.maxAttempts : 1;
  const payload = params.method === "POST" ? JSON.stringify(params.body ?? {}) : undefined;

  let attempt = 1;
  while (attempt <= maxAttempts) {
    if (params.signal?.aborted) {
      throw new SemcacheError({
        kind: "deadline_exceeded",
        status: 504,
        detail: "request aborted by caller",
      });
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new SemcacheError({
        kind: "deadline_exceeded",
        status: 504,
        detail: "request deadline exceeded",
      });
    }

    const timeoutSignal = AbortSignal.timeout(
      Math.min(MAX_TIMER_MS, Math.max(1, Math.ceil(remaining))),
    );
    const combinedSignal = params.signal
      ? AbortSignal.any([params.signal, timeoutSignal])
      : timeoutSignal;

    const headers: Record<string, string> = {
      accept: "application/json",
    };
    if (!isBrowserRuntime()) {
      headers["user-agent"] = params.userAgent ?? DEFAULT_USER_AGENT;
    }
    if (params.method === "POST") {
      headers["content-type"] = "application/json";
    }
    if (params.apiKey) {
      headers.authorization = `Bearer ${params.apiKey}`;
    }
    if (params.idempotencyKey) {
      headers["Idempotency-Key"] = params.idempotencyKey;
    }

    let err: SemcacheError;
    try {
      const init: RequestInit = {
        method: params.method,
        headers,
        redirect: "manual",
        signal: combinedSignal,
      };
      if (payload !== undefined) {
        init.body = payload;
      }
      const resp = await params.fetchImpl(`${activeBaseUrl}${params.path}`, init);
      if (resp.ok) {
        // Read response body outside JSON-parse try/catch so mid-body socket drops
        // fall into the outer transport catch (retryable 503) instead of 500 (BB-291).
        const rawText = await resp.text();
        try {
          const decoded = JSON.parse(rawText) as unknown;
          if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
            throw new SemcacheError({
              kind: "internal",
              status: 500,
              detail: "unexpected non-object JSON response from server",
              requestId: resp.headers.get("x-request-id") ?? undefined,
            });
          }
          return decoded as T;
        } catch (decodeErr) {
          if (decodeErr instanceof SemcacheError) {
            throw decodeErr;
          }
          throw new SemcacheError({
            kind: "internal",
            status: 500,
            detail:
              decodeErr instanceof Error
                ? `failed decoding JSON response: ${decodeErr.message}`
                : "failed decoding JSON response",
            requestId: resp.headers.get("x-request-id") ?? undefined,
          });
        }
      }
      err = await decodeErrorResponse(resp);
    } catch (caught) {
      if (caught instanceof SemcacheError) {
        throw caught;
      }
      if (params.signal?.aborted) {
        throw new SemcacheError({
          kind: "deadline_exceeded",
          status: 504,
          detail: "request aborted by caller",
        });
      }
      const isTimeout =
        timeoutSignal.aborted ||
        (caught instanceof Error && (caught.name === "TimeoutError" || caught.name === "AbortError"));
      let detail = caught instanceof Error ? caught.message : String(caught);
      if (params.apiKey && detail.includes(params.apiKey)) {
        detail = detail.split(params.apiKey).join("[REDACTED]");
      }
      err = new SemcacheError({
        kind: isTimeout ? "deadline_exceeded" : "unavailable",
        status: isTimeout ? 504 : 503,
        detail,
      });
    }

    if (err.kind === "wrong_region" && params.followRegionRedirects) {
      if (!followedRegionRedirect && err.endpoint) {
        const trusted = resolveTrustedRedirectEndpoint(err.endpoint, configuredBaseUrl);
        if (trusted && trusted !== activeBaseUrl) {
          followedRegionRedirect = true;
          activeBaseUrl = trusted;
          params.onRegionRedirect?.(trusted);
          continue;
        }
      }
      params.onRegionRedirectRejected?.();
      throw err;
    }

    if (attempt >= maxAttempts || !err.isRetryable()) {
      throw err;
    }

    const waitMs = computeBackoffMs(attempt, params.retry, err.retryAfterMs);
    const left = deadline - Date.now();
    if (left <= 0 || waitMs >= left) {
      throw err;
    }
    await sleepWithSignal(waitMs, params.signal);
    attempt++;
  }

  throw new SemcacheError({ kind: "internal", status: 500, detail: "retry loop exhausted" });
}

export async function getJson<T>(params: {
  fetchImpl: typeof globalThis.fetch;
  baseUrl: string;
  configuredBaseUrl?: string;
  apiKey?: string;
  userAgent?: string;
  path: string;
  retryable: boolean;
  timeoutMs: number;
  retry: ResolvedRetryPolicy;
  signal?: AbortSignal;
}): Promise<T> {
  return requestJson<T>({ ...params, method: "GET" });
}

export async function postJson<T>(params: {
  fetchImpl: typeof globalThis.fetch;
  baseUrl: string;
  configuredBaseUrl?: string;
  apiKey?: string;
  userAgent?: string;
  path: string;
  body: Record<string, unknown>;
  retryable: boolean;
  idempotencyKey?: string;
  timeoutMs: number;
  retry: ResolvedRetryPolicy;
  signal?: AbortSignal;
  followRegionRedirects?: boolean;
  onRegionRedirect?: (resolvedBaseUrl: string) => void;
  onRegionRedirectRejected?: () => void;
}): Promise<T> {
  return requestJson<T>({ ...params, method: "POST" });
}
