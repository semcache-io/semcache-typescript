import { describe, expect, it } from "vitest";
import {
  Keyring,
  SemcacheClient,
  type ObserveEvent,
} from "../../src/index.js";

const CACHE_ID = "01960000-0000-7000-8000-000000000001";

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createMemoryFetch(options?: {
  encrypted?: boolean;
  failGetStatus?: number;
  failSetStatus?: number;
}) {
  const store = new Map<string, { question: string; answer: string; revision: number }>();
  const ops: Array<{ op: string; body: Record<string, unknown> }> = [];

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const op = url.split("/").pop()!;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    ops.push({ op, body });

    if (op === "get") {
      if (options?.failGetStatus) {
        return jsonResp(
          {
            title: "error",
            status: options.failGetStatus,
            detail: `forced ${options.failGetStatus}`,
            kind:
              options.failGetStatus === 401
                ? "unauthorized"
                : options.failGetStatus === 421
                  ? "wrong_region"
                  : "unavailable",
          },
          options.failGetStatus,
        );
      }
      const key = `${String(body.bundle_id)}|${String(body.bundle_version ?? "default")}`;
      const match = store.get(key);
      if (!match) {
        return jsonResp({
          cache_id: CACHE_ID,
          encrypted: Boolean(options?.encrypted),
          candidates: [],
          reason: "no_entries",
        });
      }
      return jsonResp({
        cache_id: CACHE_ID,
        encrypted: Boolean(options?.encrypted),
        candidates: [
          {
            question: match.question,
            answer: match.answer,
            etag: "ab".repeat(32),
            revision: match.revision,
            probability: 0.99,
            matched_by: match.question === body.question ? "exact_text" : "meaning",
          },
        ],
      });
    }

    if (op === "set") {
      if (options?.failSetStatus) {
        return jsonResp(
          { title: "error", status: options.failSetStatus, detail: "forced set error", kind: "unavailable" },
          options.failSetStatus,
        );
      }
      const key = `${String(body.bundle_id)}|${String(body.bundle_version ?? "default")}`;
      const prev = store.get(key);
      const revision = (prev?.revision ?? 0) + 1;
      store.set(key, {
        question: String(body.question),
        answer: String(body.answer),
        revision,
      });
      return jsonResp({
        cache_id: CACHE_ID,
        stored: true,
        etag: "cd".repeat(32),
        revision,
      });
    }

    throw new Error(`unexpected op: ${op}`);
  };

  return { fetchImpl, store, ops };
}

describe("@semcache/sdk observe-only (shadow) mode", () => {
  it("should always return the live answer while seeding misses and comparing shadow hits", async () => {
    const { fetchImpl, ops } = createMemoryFetch();
    const events: ObserveEvent[] = [];

    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      apiKey: "semc_test",
      fetch: fetchImpl,
    });
    const cache = client.cache(CACHE_ID, {
      defaultExpireInSeconds: 3600,
      mode: "observe",
      onObserve: (ev) => {
        events.push(ev);
      },
    });
    const bundle = cache.bundle("handbook", "v1");

    // 1. Shadow miss: calls produce, returns live answer, stores live answer for future lookups
    const first = await bundle.getOrSet("What is the refund window?", async () => ({
      answer: "30 days from purchase.",
    }));
    expect(first.hit).toBe(false);
    expect(first.answer).toBe("30 days from purchase.");
    if (!first.hit) {
      expect(first.stored).toBe(true);
      expect(first.observed?.hit).toBe(false);
      expect(first.observed?.stored).toBe(true);
    }

    // 2. Shadow hit (rephrased): STILL calls produce and returns live answer, does NOT overwrite cache
    let produceCalls = 0;
    const second = await bundle.getOrSet("How many days to request a refund?", async () => {
      produceCalls += 1;
      return { answer: "Live answer: 30 days." };
    });
    expect(produceCalls).toBe(1);
    expect(second.hit).toBe(false);
    expect(second.answer).toBe("Live answer: 30 days.");
    if (!second.hit) {
      expect(second.stored).toBe(false);
      expect(second.observed?.hit).toBe(true);
      expect(second.observed?.cachedAnswer).toBe("30 days from purchase.");
      expect(second.observed?.liveAnswer).toBe("Live answer: 30 days.");
      expect(second.observed?.matchedBy).toBe("meaning");
      expect(second.observed?.probability).toBe(0.99);
    }

    expect(events).toHaveLength(2);
    expect(events[0]!.hit).toBe(false);
    expect(events[1]!.hit).toBe(true);
    expect(ops.filter((o) => o.op === "set")).toHaveLength(1);
  });

  it("should never break live requests on shadow 401/503 errors or throwing onObserve callbacks", async () => {
    const { fetchImpl } = createMemoryFetch({ failGetStatus: 401 });
    const captured: ObserveEvent[] = [];

    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      apiKey: "semc_bad",
      fetch: fetchImpl,
    });
    const bundle = client.cache(CACHE_ID, { mode: "observe" }).bundle("docs", "v1");

    const outcome = await bundle.getOrSet(
      "What is the SLA?",
      async () => ({ answer: "99.9% uptime." }),
      {
        onObserve: (ev) => {
          captured.push(ev);
          throw new Error("telemetry sink down");
        },
      },
    );

    expect(outcome.hit).toBe(false);
    expect(outcome.answer).toBe("99.9% uptime.");
    expect(outcome.degraded).toBe(true);
    if (!outcome.hit) {
      expect(outcome.degradeError?.kind).toBe("unauthorized");
      expect(outcome.stored).toBe(false);
    }
    expect(captured).toHaveLength(1);
    expect(captured[0]!.degraded).toBe(true);
  });

  it("should defer shadow completion through waitUntil without blocking the live answer", async () => {
    const { fetchImpl } = createMemoryFetch();
    const backgroundTasks: Promise<unknown>[] = [];
    const observed: ObserveEvent[] = [];

    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      apiKey: "semc_test",
      fetch: fetchImpl,
    });
    const bundle = client
      .cache(CACHE_ID, {
        mode: "observe",
        waitUntil: (p) => {
          backgroundTasks.push(p);
        },
        onObserve: (ev) => {
          observed.push(ev);
        },
      })
      .bundle("docs", "v1");

    const res = await bundle.getOrSet("Q?", async () => ({ answer: "Fast live answer" }));
    expect(res.answer).toBe("Fast live answer");
    expect(backgroundTasks).toHaveLength(1);

    await Promise.all(backgroundTasks);
    expect(observed).toHaveLength(1);
    expect(observed[0]!.stored).toBe(true);
  });

  it("should decrypt shadow hits cleanly when client-side encryption is enabled", async () => {
    const keyring = new Keyring(Keyring.generateKey());
    const { fetchImpl } = createMemoryFetch({ encrypted: true });
    const events: ObserveEvent[] = [];

    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      apiKey: "semc_test",
      fetch: fetchImpl,
    });
    const bundle = client
      .cache(CACHE_ID, {
        keyring,
        mode: "observe",
        onObserve: (ev) => {
          events.push(ev);
        },
      })
      .bundle("contracts", "v1");

    await bundle.getOrSet("Notice period?", async () => ({ answer: "60 days written notice." }));
    await bundle.getOrSet("Termination notice?", async () => ({ answer: "60 days notice." }));

    expect(events).toHaveLength(2);
    expect(events[1]!.hit).toBe(true);
    expect(events[1]!.cachedAnswer).toBe("60 days written notice.");
    expect(events[1]!.liveAnswer).toBe("60 days notice.");
  });

  it("should reject invalid mode values loudly", () => {
    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      apiKey: "semc_test",
    });
    expect(() =>
      client.cache(CACHE_ID, { mode: "invalid" as unknown as "active" }),
    ).toThrow(/mode must be "active" or "observe"/);
  });

  it("should preserve live answer in observe mode when produced answer has invalid TTL", async () => {
    const { fetchImpl } = createMemoryFetch();
    const events: ObserveEvent[] = [];
    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      apiKey: "semc_test",
      fetch: fetchImpl,
    });
    const bundle = client
      .cache(CACHE_ID, {
        mode: "observe",
        onObserve: (ev) => {
          events.push(ev);
        },
      })
      .bundle("docs", "v1");

    const out = await bundle.getOrSet("Q?", async () => ({
      answer: "live-answer-preserved",
      expireInSeconds: 0,
    }));
    expect(out.answer).toBe("live-answer-preserved");
    if (!out.hit) {
      expect(out.stored).toBe(false);
      expect(out.storeError?.kind).toBe("invalid_input");
    }
    expect(events).toHaveLength(1);
    expect(events[0]!.storeError?.kind).toBe("invalid_input");
  });
});
