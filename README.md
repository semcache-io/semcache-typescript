# @semcache/sdk

[![CI](https://github.com/semcache-io/semcache-typescript/actions/workflows/ci.yml/badge.svg)](https://github.com/semcache-io/semcache-typescript/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40semcache%2Fsdk.svg)](https://www.npmjs.com/package/@semcache/sdk)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Official zero-dependency TypeScript SDK for [Semcache](https://semcache.io) — semantic and exact caching for LLM, RAG, and AI agent responses.

- **Zero runtime dependencies** — built on standard Web `fetch`, `AbortSignal`, `ReadableStream`, and WebCrypto (`crypto.subtle`). Works in Node.js (>= 22), edge runtimes, and modern browsers.
- **Ergonomic Porcelain handles** — bind your `cacheId`, `bundleId`, `bundleVersion`, default TTL, `mode` (`"active"` or `"observe"`), and encryption keyring once with `client.cache(...).bundle(...)`.
- **Vercel AI SDK middleware (`@semcache/sdk/ai-sdk`)** — zero-dependency `wrapLanguageModel` middleware supporting AI SDK v7 (`v4`) and v6 (`v3`), streaming, structured JSON outputs, and shadow mode.
- **Full Plumbing API** — direct typed access to core cache, bundle metadata, and Golden Lock HTTP endpoints with automatic retries, bounded timeouts, and client-side validation.
- **Client-side AES-256-GCM encryption** — encrypt answers locally before they leave your application with seamless key rotation.

## Install

```bash
npm install @semcache/sdk
# or
pnpm add @semcache/sdk
```

## Copyable Prompt for Your AI Coding Agent

Paste this into Claude Code, Cursor, Codex, or your coding agent to integrate `@semcache/sdk` cleanly into an existing TypeScript or JavaScript app:

```text
Integrate the official Semcache TypeScript SDK (`@semcache/sdk`) to cache our repetitive LLM/RAG answers:

1. Install `@semcache/sdk` (zero runtime dependencies, Node >= 22).
2. Read `SEMCACHE_API_KEY` and `SEMCACHE_CACHE_ID` from environment variables (and optional `SEMCACHE_REGION` or `SEMCACHE_ENCRYPTION_KEY`); never hardcode keys.
3. Create one shared `SemcacheClient`, scope a `CacheHandle` with `client.cache(cacheId, { defaultExpireInSeconds, keyring })`, and pin document/knowledge scopes via `cache.bundle(bundleId, bundleVersion)`.
4. Wrap our LLM generation call with `bundle.getOrSet(question, async () => ({ answer }))` so cache hits return immediately and transient cache errors fail open to the live model call without breaking user requests.
5. For RAG or document Q&A, compute a deterministic `bundleVersion` from `[name, content]` pairs using `bundleVersion(...)` instead of overwriting old versions in place.
6. Return `{ answer, cacheable: false }` from the `produce` callback for errors, fallback responses, or user-specific private answers that must not be shared across callers.
7. Respect SDK invariants: pass either `region` or `endpoint` (never both), and either `expireInSeconds` or `expireAt` (never both). Do not swallow `unauthorized`, `forbidden`, or `wrong_region` errors.
8. Add/update unit tests covering cache hit, miss + store, `cacheable: false`, and graceful degradation, then run the project's test suite.
```

## Quickstart (Porcelain API)

Scope a `CacheHandle` and `BundleHandle` once, then wrap your LLM call with `getOrSet`:

```ts
import { SemcacheClient } from "@semcache/sdk";

const client = new SemcacheClient({
  apiKey: process.env.SEMCACHE_API_KEY,
});

const cache = client.cache("01960000-0000-7000-8000-000000000001", {
  defaultExpireInSeconds: 3600,
});

const handbook = cache.bundle("employee-handbook", "v2026.1");

const result = await handbook.getOrSet(
  "How many days do I have to submit travel expenses?",
  async () => {
    const answer = await callYourLLM("How many days do I have to submit travel expenses?");
    return { answer }; // cacheable defaults to true; uses cache's defaultExpireInSeconds
  },
);

console.log(result.answer, { hit: result.hit, degraded: result.degraded });
```

## Observe-Only (Shadow Mode) Rollout

Verify hit rate and answer quality on real traffic before serving a single cached answer to users. In `"observe"` mode, your model is always called and its live answer is always returned; Semcache runs lookups in parallel, seeds misses, and reports both `cachedAnswer` and `liveAnswer` to `onObserve`:

```ts
const cache = client.cache(process.env.SEMCACHE_CACHE_ID!, {
  defaultExpireInSeconds: 86_400,
  mode: process.env.SEMCACHE_MODE === "active" ? "active" : "observe",
  onObserve: (ev) => {
    console.log({
      shadowHit: ev.hit,
      matchedBy: ev.matchedBy,
      lookupLatencyMs: ev.lookupLatencyMs,
      stored: ev.stored,
    });
  },
  // Optional: pass Next.js `after` or Cloudflare `ctx.waitUntil` for zero added latency:
  // waitUntil: (promise) => after(() => promise),
});
```

Flip `SEMCACHE_MODE=active` when you are ready to serve hits directly in under 100 ms and skip repeat LLM calls.

## Vercel AI SDK Middleware (`@semcache/sdk/ai-sdk`)

Wrap any Vercel AI SDK language model with `semcacheMiddleware` (zero runtime dependencies; supports AI SDK v7 `specificationVersion: "v4"` by default and AI SDK v6 via `specificationVersion: "v3"`):

```ts
import { generateText, streamText, wrapLanguageModel } from "ai";
import { openai } from "@ai-sdk/openai";
import { SemcacheClient } from "@semcache/sdk";
import { semcacheMiddleware } from "@semcache/sdk/ai-sdk";

const client = new SemcacheClient({ apiKey: process.env.SEMCACHE_API_KEY });
const cache = client.cache(process.env.SEMCACHE_CACHE_ID!, {
  defaultExpireInSeconds: 86_400,
});

const model = wrapLanguageModel({
  model: openai("gpt-4o"),
  middleware: semcacheMiddleware({
    cache,
    // mode: "observe", // start in shadow mode, then switch to "active" (default)
    onHit: (ev) => console.log("Semcache hit", ev.bundleId, ev.matchedBy, ev.lookupLatencyMs),
  }),
});

const { text, providerMetadata } = await generateText({
  model,
  prompt: "What is the termination notice period?",
  providerOptions: {
    semcache: {
      bundleId: "contracts/acme",
      bundleVersion: "v2026.1",
      // Optional: explicit question when the prompt includes RAG document chunks:
      // question: "What is the termination notice period?",
      // cacheable: true,
    },
  },
});

console.log(text, { cached: providerMetadata?.semcache?.hit === true });
```

`semcacheMiddleware` automatically:
- Streams misses through in real time and replays cached `streamText` hits via native `ReadableStream`.
- Targets single-turn Q&A by default: multi-turn chats (>1 user turn or any assistant turn) bypass the cache unless an explicit `question` or `resolveContext` is supplied.
- Scopes cached entries by exact system prompt text (disable with `scopeBySystemPrompt: false`), tool definitions, and structured JSON outputs (`responseFormat.type === "json"`).
- Skips caching tool calls, non-`stop` finish reasons, multimodal prompts without explicit `question`, and cancelled streams (while caching text answers alongside reasoning parts).
- Fails open on transient lookup errors (`5xx`, `429`, timeouts) and never breaks live responses in `"observe"` mode.

## TTL & Caching Control

Set a default TTL on a `CacheHandle`, override it per answer with `expireInSeconds` or `expireAt` (mutually exclusive), or skip storing an answer by returning `cacheable: false`:

```ts
const outcome = await handbook.getOrSet(
  "What is today's exchange rate?",
  async () => ({
    answer: await fetchLiveAnswer(),
    cacheable: false, // return the answer to the user without caching it
  }),
);

// Explicit per-answer expiration overrides defaultExpireInSeconds:
await handbook.getOrSet("Summarize Q1 results", async () => ({
  answer: "$42.5M revenue",
  expireAt: new Date("2026-07-01T00:00:00Z"),
}));
```

## Versioning, Diffs & Auto-Pagination

Use `bundleVersion` to compute a deterministic, order-independent fingerprint across one or more documents. Pin handles to new versions with `.version()`, compare answers across versions with `.diff()`, and stream paginated results with async iterators:

```ts
import { bundleVersion } from "@semcache/sdk";

const v1 = await bundleVersion([
  ["policy.md", policyV1Text],
  ["faq.md", faqV1Text],
]);
const v2 = await bundleVersion([
  ["faq.md", faqV2Text],
  ["policy.md", policyV2Text],
]);

const bundleV1 = cache.bundle("support-docs", v1);
const bundleV2 = bundleV1.version(v2);

await bundleV2.set("What is the refund window?", "30 days from purchase.");

const diff = await bundleV2.diff(v1, v2, "What is the refund window?");
console.log("Answer changed:", diff.answerChanged);

for await (const entry of bundleV2.iterEntries({ includeAnswers: true })) {
  console.log(entry.question, "->", entry.answer);
}

for await (const ver of bundleV2.iterVersions()) {
  console.log(ver.bundleVersion, ver.firstSeenAt);
}

// Delete only a reviewed entry revision (returns { deleted: false } if stale):
const del = await bundleV2.delete("What is the refund window?", { ifRevision: 2 });

// Batch-delete multiple bundles with bounded concurrency:
const deletions = await cache.deleteBundles(["old-doc-1", "old-doc-2"], {
  concurrency: 4,
});
```

## Client-Side Encryption

Semcache supports client-side answer encryption (AES-256-GCM): answers are encrypted locally before reaching Semcache, and encryption keys never leave your application. Semcache still sees question text, bundle IDs, versions, encrypted answer size, and a per-cache equality digest (used to check whether two answers in the same cache match without reading them).

```ts
import { Keyring, SemcacheClient } from "@semcache/sdk";

// Generate a new 256-bit key once and store it in your secret manager:
const keyBase64 = Keyring.generateKeyBase64();

// Rotate keys seamlessly by passing previous keys for decryption:
const keyring = new Keyring(process.env.SEMCACHE_KEY_CURRENT!, [
  process.env.SEMCACHE_KEY_PREVIOUS!,
]);

// Configure on the client or per CacheHandle:
const client = new SemcacheClient({ apiKey: process.env.SEMCACHE_API_KEY });
const encryptedCache = client.cache("01960000-0000-7000-8000-000000000001", {
  keyring,
});

await encryptedCache.bundle("contracts", "v1").set(
  "What is the termination notice period?",
  "60 days written notice.",
);
```

Low-level helpers (`Keyring`, `deriveKeyId`, `encryptAnswer`, `decryptAnswer`, `bundleVersion`, `encodeBase64`, `decodeBase64`) are also available via the dedicated `@semcache/sdk/crypto` entrypoint.

## Multi-Region

By default `SemcacheClient` connects to `https://api.semcache.io`. Pin requests to a specific region with `region` (mutually exclusive with `endpoint`), or discover available regions dynamically:

```ts
import { SemcacheClient } from "@semcache/sdk";

const discovery = new SemcacheClient({ apiKey: process.env.SEMCACHE_API_KEY });
const { globalEndpoint, regions } = await discovery.listRegions();
console.log(globalEndpoint, regions.map((r) => r.id));

const euClient = new SemcacheClient({
  region: "eu-central-1",
  apiKey: process.env.SEMCACHE_API_KEY,
});
```

If a cache lives in a different region, Semcache returns HTTP `421` (`error.kind === "wrong_region"`) with `error.region` and `error.endpoint`. By default this error is neither retried nor silently degraded so misrouted clients fail loudly.

For multi-region apps connecting through the global endpoint (`https://api.semcache.io`), opt in to `followRegionRedirects: true` to automatically follow verified regional `421` redirects (at most once per call) and cache the resolved endpoint per `cacheId` on the client instance:

```ts
const multiRegionClient = new SemcacheClient({
  apiKey: process.env.SEMCACHE_API_KEY,
  followRegionRedirects: true,
});
```

## Graceful Degradation & Error Handling

All API and transport failures throw `SemcacheError` with structured metadata (`kind`, `status`, `detail`, `fields`, `requestId`, `retryAfterMs`, `region`, `endpoint`) plus `isRetryable()` and `isDegradable()` helpers.

During `getOrSet`:
- Transient lookup failures (`unavailable`, `rate_limited`, `deadline_exceeded`, `internal` when not aborted by the caller) degrade cleanly to your `produce` callback, returning `{ hit: false, degraded: true, stored: false, answer, degradeError }`.
- Non-degradable errors (`unauthorized`, `forbidden`, `wrong_region`, `invalid_input`) and caller `AbortSignal` cancellations propagate immediately.
- Best-effort `set` failures after producing an answer return your produced answer with `{ stored: false, storeError }`.

```ts
const outcome = await handbook.getOrSet("Q?", async () => ({ answer: "Fresh answer" }));
if (!outcome.hit && outcome.degraded) {
  console.warn("Cache lookup degraded:", outcome.degradeError?.kind);
} else if (!outcome.hit && outcome.storeError) {
  console.warn("Cache write failed:", outcome.storeError.kind);
}
```

## Plumbing API

`SemcacheClient` exposes direct typed methods for core cache, bundle metadata, and Golden Lock endpoints when you want explicit control over every request:

| Method | Endpoint |
| --- | --- |
| `client.listRegions(opts?)` | `GET /v1/regions` |
| `client.get(cacheId, req, opts?)` | `POST /v1/caches/{cache_id}/get` |
| `client.set(cacheId, req, opts?)` | `POST /v1/caches/{cache_id}/set` |
| `client.delete(cacheId, req, opts?)` | `POST /v1/caches/{cache_id}/delete` |
| `client.deleteBundle(cacheId, bundleId, opts?)` | `POST /v1/caches/{cache_id}/delete-bundle` |
| `client.deleteVersion(cacheId, req, opts?)` | `POST /v1/caches/{cache_id}/delete-version` |
| `client.diff(cacheId, req, opts?)` | `POST /v1/caches/{cache_id}/diff` |
| `client.listEntries(cacheId, req?, opts?)` | `POST /v1/caches/{cache_id}/entries` |
| `client.listBundles(cacheId, req?, opts?)` | `POST /v1/caches/{cache_id}/bundles` |
| `client.bundleVersions(cacheId, req, opts?)` | `POST /v1/caches/{cache_id}/versions` |
| `client.upsertBundleMetadata(cacheId, req, opts?)` | `POST /v1/caches/{cache_id}/bundles/metadata` |
| `client.goldenLock`, `goldenApprove`, `goldenUnlock`, `goldenFreeze`, `goldenUnfreeze`, `goldenStatus`, `goldenList`, `goldenReview`, `goldenHistory`, `goldenCopyVersion` | `/v1/caches/{cache_id}/golden-lock/*` |

Client-side auto-pagination (`iterEntries`, `iterBundles`, `iterBundleVersions`), `deleteBundles`, and `getOrSet` are also available directly on `SemcacheClient`.

## Official Semcache Packages

| Package | Registry | Repo |
| --- | --- | --- |
| TypeScript SDK (`@semcache/sdk`) | [npm](https://www.npmjs.com/package/@semcache/sdk) | [semcache-io/semcache-typescript](https://github.com/semcache-io/semcache-typescript) |
| Python SDK (`semcache-sdk`) | [PyPI](https://pypi.org/project/semcache-sdk/) | [semcache-io/semcache-python](https://github.com/semcache-io/semcache-python) |
| Rust SDK (`semcache-sdk`) | [crates.io](https://crates.io/crates/semcache-sdk) | [semcache-io/semcache-rust](https://github.com/semcache-io/semcache-rust) |
| Go SDK (`semcache-go`) | [pkg.go.dev](https://pkg.go.dev/github.com/semcache-io/semcache-go) | [semcache-io/semcache-go](https://github.com/semcache-io/semcache-go) |
| MCP Server (`@semcache/mcp`) | [npm](https://www.npmjs.com/package/@semcache/mcp) | [semcache-io/semcache-mcp](https://github.com/semcache-io/semcache-mcp) |

For full API documentation, see [semcache.io/docs](https://semcache.io/docs).

## License

MIT © 2026 Oonga Studio LTD
