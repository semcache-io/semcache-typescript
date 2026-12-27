import { describe, expect, it } from "vitest";
import {
  DEFAULT_BUNDLE_VERSION,
  Keyring,
  SemcacheClient,
  SemcacheError,
  decodeBase64,
  decryptAnswer,
  encodeBase64,
  encryptAnswer,
  type DocumentManifestEntry,
  type EntryProvenance,
} from "../../src/index.js";

const CID = "01960000-0000-7000-8000-000000000001";

function jsonResp(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function problemResp(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/problem+json", ...headers },
  });
}

describe("@semcache/sdk Answer Store and Golden Lock", () => {
  it("should decrypt Golden-Locked v1 answers queried as v2 and merged bundle aliases using served AAD", async () => {
    const ring = new Keyring(Keyring.generateKey());
    const wrongRing = new Keyring(Keyring.generateKey());
    const canonicalBundle = "sop/refund-policy";
    const aliasBundle = "legacy/returns";
    const canonicalQuestion = "What is the refund window?";

    const lockedCipher = encodeBase64(
      await encryptAnswer(
        ring,
        {
          cacheId: CID,
          bundleId: canonicalBundle,
          bundleVersion: "v1",
          question: canonicalQuestion,
        },
        "30 days locked answer",
      ),
    );
    const defaultCipher = encodeBase64(
      await encryptAnswer(
        ring,
        {
          cacheId: CID,
          bundleId: "docs/faq",
          bundleVersion: DEFAULT_BUNDLE_VERSION,
          question: "Hours?",
        },
        "9am-5pm UTC",
      ),
    );

    let mode: "alias_and_lock" | "lock_only" | "legacy_no_served_fields" = "alias_and_lock";
    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      apiKey: "semc_test",
      keyring: ring,
      fetch: async () => {
        if (mode === "alias_and_lock") {
          return jsonResp({
            cache_id: CID,
            encrypted: true,
            served_bundle_id: canonicalBundle,
            served_bundle_version: "v1",
            golden_lock: { golden_version: "v1", bypassed: false },
            stage_candidate: {
              bundle_version: "v2",
              canonical_question: canonicalQuestion,
              needed: true,
            },
            candidates: [
              {
                question: canonicalQuestion,
                answer: lockedCipher,
                etag: "aa".repeat(32),
                revision: 4,
                probability: 0.99,
                matched_by: "meaning",
                trust_status: "human_verified",
                provenance: {
                  agent: "support-bot",
                  model: "gpt-4o",
                  prompt_version: "p3",
                  citations: [{ doc: "refunds.pdf", section: "2.1", page: "4" }],
                  trace_id: "trace-123",
                  custom: { reviewed: true, score: 0 },
                },
              },
            ],
          });
        }
        if (mode === "lock_only") {
          return jsonResp({
            cache_id: CID,
            encrypted: true,
            served_bundle_id: null,
            served_bundle_version: "v1",
            golden_lock: { golden_version: "v1", bypassed: false },
            candidates: [
              {
                question: canonicalQuestion,
                answer: lockedCipher,
                etag: "aa".repeat(32),
                revision: 4,
                probability: 1,
                matched_by: "exact_text",
                trust_status: "human_edited",
              },
            ],
          });
        }
        return jsonResp({
          cache_id: CID,
          encrypted: true,
          served_bundle_version: "",
          served_bundle_id: "",
          candidates: [
            {
              question: "Hours?",
              answer: defaultCipher,
              etag: "bb".repeat(32),
              revision: 1,
              probability: 1,
              matched_by: "exact_text",
            },
          ],
        });
      },
    });

    // 1. Merged bundle alias + Golden Lock (queried as legacy/returns@v2, served from sop/refund-policy@v1)
    const aliased = await client.get(CID, {
      bundleId: aliasBundle,
      bundleVersion: "v2",
      question: "How long for a refund?",
    });
    expect(aliased.servedBundleId).toBe(canonicalBundle);
    expect(aliased.servedBundleVersion).toBe("v1");
    expect(aliased.goldenLock).toEqual({ goldenVersion: "v1", bypassed: false });
    expect(aliased.stageCandidate).toEqual({
      bundleVersion: "v2",
      canonicalQuestion,
      needed: true,
    });
    expect(aliased.candidates).toHaveLength(1);
    expect(aliased.candidates[0]).toEqual({
      question: canonicalQuestion,
      answer: "30 days locked answer",
      etag: "aa".repeat(32),
      revision: 4,
      probability: 0.99,
      matchedBy: "meaning",
      trustStatus: "human_verified",
      provenance: {
        agent: "support-bot",
        model: "gpt-4o",
        promptVersion: "p3",
        citations: [{ doc: "refunds.pdf", section: "2.1", page: "4" }],
        traceId: "trace-123",
        custom: { reviewed: true, score: 0 },
      },
    });

    // 2. Golden Lock without alias (served_bundle_id is null -> uses req.bundleId)
    mode = "lock_only";
    const lockOnly = await client.get(CID, {
      bundleId: canonicalBundle,
      bundleVersion: "v2",
      question: canonicalQuestion,
    });
    expect(lockOnly.servedBundleId).toBeUndefined();
    expect(lockOnly.servedBundleVersion).toBe("v1");
    expect(lockOnly.candidates[0]?.answer).toBe("30 days locked answer");
    expect(lockOnly.candidates[0]?.trustStatus).toBe("human_edited");

    // 3. Wrong keyring still fails decryption cleanly and reports undecryptableCount
    const wrongKeyRes = await client.get(
      CID,
      { bundleId: canonicalBundle, bundleVersion: "v2", question: canonicalQuestion },
      { keyring: wrongRing },
    );
    expect(wrongKeyRes.candidates).toEqual([]);
    expect(wrongKeyRes.undecryptableCount).toBe(1);

    // 4. Empty served_bundle_version / served_bundle_id fall back to req.bundleId and DEFAULT_BUNDLE_VERSION
    mode = "legacy_no_served_fields";
    const fallbackRes = await client.get(CID, { bundleId: "docs/faq", question: "Hours?" });
    expect(fallbackRes.servedBundleId).toBeUndefined();
    expect(fallbackRes.servedBundleVersion).toBe(DEFAULT_BUNDLE_VERSION);
    expect(fallbackRes.candidates[0]?.answer).toBe("9am-5pm UTC");
  });

  it("should decode RFC 9457 error.code into SemcacheError and omit code when absent", async () => {
    const codes = [
      "golden_locked",
      "version_frozen",
      "candidate_changed",
      "missing_golden_keys",
      "lock_conflict",
      undefined,
    ] as const;

    for (const expectedCode of codes) {
      let calls = 0;
      const client = new SemcacheClient({
        endpoint: "http://localhost:8080",
        retry: { maxAttempts: 3, initialBackoffMs: 1, maxBackoffMs: 5 },
        fetch: async () => {
          calls++;
          return problemResp(
            {
              type: "https://semcache.io/problems/conflict",
              title: "Conflict",
              status: 409,
              kind: "conflict",
              detail: expectedCode ? `${expectedCode}: cannot mutate` : "plain conflict",
              ...(expectedCode ? { code: expectedCode } : {}),
              request_id: "req-409",
            },
            409,
          );
        },
      });

      let caught: SemcacheError | undefined;
      try {
        await client.goldenApprove(CID, {
          bundleId: "sop/refunds",
          bundleVersion: "v2",
          expectedVersionHash: "sha256:22",
        });
      } catch (err) {
        caught = err as SemcacheError;
      }

      expect(caught).toBeInstanceOf(SemcacheError);
      expect(caught?.kind).toBe("conflict");
      expect(caught?.status).toBe(409);
      expect(caught?.code).toBe(expectedCode);
      expect(caught?.requestId).toBe("req-409");
      expect(caught?.isRetryable()).toBe(false);
      expect(caught?.isDegradable()).toBe(false);
      expect(calls).toBe(1);
    }
  });

  it("should serialize and deserialize all 12 new endpoints and additive wire fields accurately", async () => {
    const prefix = `/v1/caches/${CID}/`;
    const captured: Record<
      string,
      Array<{ body: Record<string, unknown>; idempotencyKey?: string }>
    > = {};
    let deleteVersionAttempts = 0;
    let statusAttempts = 0;

    const sampleDoc: DocumentManifestEntry = {
      docId: "policy",
      title: "Refund Policy",
      filename: "refund-policy.pdf",
      hash: "sha256:1111",
      sizeBytes: 4096,
      description: "Primary policy",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
      mimeType: "application/pdf",
      sourceUrl: "https://docs.example.com/refund-policy.pdf",
    };

    const sampleProvenance: EntryProvenance = {
      agent: "support-agent",
      model: "gpt-4o",
      promptVersion: "v4",
      citations: [{ doc: "refund-policy.pdf", section: "1.2", page: "3" }],
      traceId: "tr-99",
      custom: { env: "prod" },
    };

    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      apiKey: "semc_test",
      retry: { maxAttempts: 2, initialBackoffMs: 1, maxBackoffMs: 5 },
      fetch: async (input, init) => {
        const url = String(input);
        const op = url.slice(url.indexOf(prefix) + prefix.length);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        captured[op] ??= [];
        captured[op]!.push({ body, idempotencyKey: headers["Idempotency-Key"] });

        if (op === "set") {
          return jsonResp({ cache_id: CID, stored: true, etag: "ee".repeat(32), revision: 1 });
        }
        if (op === "get") {
          return jsonResp({
            cache_id: CID,
            encrypted: false,
            served_bundle_version: "v2",
            golden_lock: { golden_version: "v1", bypassed: true },
            candidates: [],
            reason: "no_entries",
          });
        }
        if (op === "delete-version") {
          deleteVersionAttempts++;
          if (deleteVersionAttempts === 1) {
            return problemResp({ kind: "unavailable", detail: "retry me" }, 503);
          }
          return jsonResp({ cache_id: CID, deleted: true });
        }
        if (op === "bundles/metadata") {
          return jsonResp({
            cache_id: CID,
            bundle_id: "b1",
            bundle_version: "v1",
            updated: true,
          });
        }
        if (op === "golden-lock/lock") {
          return jsonResp({
            cache_id: CID,
            bundle_id: "b1",
            locked: true,
            golden_version: "v1",
            version_hash: "sha256:11",
            lock_revision: 1,
            entry_count: 10,
            locked_at: "2026-06-01T00:00:00Z",
            locked_by: { kind: "api_key", id: "key_1", label: "release-bot" },
            reason: "initial lock",
          });
        }
        if (op === "golden-lock/freeze" || op === "golden-lock/unfreeze") {
          const isFreeze = op.endsWith("/freeze");
          return jsonResp({
            cache_id: CID,
            bundle_id: "b1",
            bundle_version: "v2",
            frozen_for_review: isFreeze,
            version_hash: "sha256:22",
            entry_count: 10,
            frozen_at: isFreeze ? "2026-06-02T00:00:00Z" : null,
          });
        }
        if (op === "golden-lock/review") {
          return jsonResp({
            cache_id: CID,
            encrypted: false,
            bundle_id: "b1",
            summary: {
              golden_version: "v1",
              golden_version_hash: "sha256:11",
              candidate_version: "v2",
              candidate_version_hash: "sha256:22",
              candidate_frozen_for_review: true,
              golden_entry_count: 2,
              candidate_entry_count: 2,
              unchanged_count: 1,
              changed_count: 1,
              missing_in_candidate_count: 0,
              added_in_candidate_count: 0,
              ready_to_approve: true,
            },
            document_diffs: [
              {
                doc_key: "policy",
                status: "modified",
                from: {
                  doc_id: "policy",
                  filename: "refund-policy.pdf",
                  hash: "sha256:1111",
                  size_bytes: 4096,
                },
                to: {
                  doc_id: "policy",
                  filename: "refund-policy.pdf",
                  hash: "sha256:2222",
                  size_bytes: 4200,
                },
              },
            ],
            items: [
              {
                question: "Refund window?",
                status: "changed",
                golden: {
                  answer: "30 days",
                  answer_digest: "sha256:g1",
                  answer_bytes: 7,
                  etag: "11".repeat(32),
                  revision: 1,
                  trust_status: "human_verified",
                  updated_at: "2026-06-01T00:00:00Z",
                },
                candidate: {
                  answer: "14 days",
                  answer_digest: "sha256:c2",
                  answer_bytes: 7,
                  etag: "22".repeat(32),
                  revision: 1,
                  trust_status: "auto_cached",
                  updated_at: "2026-06-02T00:00:00Z",
                },
                text_diff: {
                  changed: true,
                  granularity: "word",
                  segments: [
                    { op: "delete", text: "30" },
                    { op: "insert", text: "14" },
                    { op: "equal", text: " days" },
                  ],
                  inserted_chars: 2,
                  deleted_chars: 2,
                },
              },
            ],
            next_cursor: "rev-next",
          });
        }
        if (op === "golden-lock/copy-version") {
          return jsonResp({
            cache_id: CID,
            bundle_id: "b1",
            from_version: "v1",
            to_version: "v2",
            copied_count: 9,
            skipped_count: 1,
            to_version_hash: "sha256:22",
          });
        }
        if (op === "golden-lock/approve") {
          return jsonResp({
            cache_id: CID,
            bundle_id: "b1",
            locked: true,
            golden_version: "v2",
            version_hash: "sha256:22",
            lock_revision: 2,
            entry_count: 10,
            locked_at: "2026-06-03T00:00:00Z",
            locked_by: { kind: "user", id: "usr_1", label: "reviewer@example.com" },
            reason: "compliance sign-off",
            previous_golden_version: "v1",
            action: "approved",
            missing_keys_count: 0,
          });
        }
        if (op === "golden-lock/unlock") {
          return jsonResp({
            cache_id: CID,
            bundle_id: "b1",
            locked: false,
            golden_version: null,
            version_hash: null,
            lock_revision: 3,
            entry_count: 10,
            locked_at: null,
            locked_by: null,
            reason: "maintenance",
          });
        }
        if (op === "golden-lock/status") {
          statusAttempts++;
          if (statusAttempts === 1) {
            return problemResp({ kind: "unavailable", detail: "retry read" }, 503);
          }
          return jsonResp({
            cache_id: CID,
            bundle_id: "b1",
            locked: true,
            golden_version: "v1",
            version_hash: "sha256:11",
            lock_revision: 1,
            entry_count: 10,
            locked_at: "2026-06-01T00:00:00Z",
            locked_by: { kind: "system", label: "scheduler" },
            pending_versions: [
              {
                bundle_version: "v2",
                version_label: "Q3 draft",
                change_note: "Updated refund window",
                entry_count: 10,
                first_seen_at: "2026-06-02T00:00:00Z",
                frozen_for_review: true,
                version_hash: "sha256:22",
              },
            ],
          });
        }
        if (op === "golden-lock/list") {
          const cursor = typeof body.cursor === "string" ? body.cursor : "";
          if (cursor === "") {
            return jsonResp({
              items: [
                {
                  bundle_id: "b1",
                  title: "Refund Policy",
                  golden_version: "v1",
                  lock_revision: 1,
                  entry_count: 10,
                  locked_at: "2026-06-01T00:00:00Z",
                  pending_version_count: 1,
                  newest_pending_version: {
                    bundle_version: "v2",
                    entry_count: 10,
                    first_seen_at: "2026-06-02T00:00:00Z",
                    frozen_for_review: false,
                    version_hash: "sha256:22",
                  },
                },
              ],
              next_cursor: "gl-2",
            });
          }
          return jsonResp({
            items: [
              {
                bundle_id: "b2",
                title: null,
                golden_version: "v1",
                lock_revision: 1,
                entry_count: 3,
                locked_at: "2026-06-01T00:00:00Z",
                pending_version_count: 0,
                newest_pending_version: null,
              },
            ],
          });
        }
        if (op === "golden-lock/history") {
          const cursor = typeof body.cursor === "string" ? body.cursor : "";
          if (cursor === "") {
            return jsonResp({
              items: [
                {
                  id: "h1",
                  action: "locked",
                  from_version: null,
                  to_version: "v1",
                  version_hash: "sha256:11",
                  lock_revision: 1,
                  actor: { kind: "api_key", id: "key_1", label: "ci" },
                  reason: "lock v1",
                  created_at: "2026-06-01T00:00:00Z",
                },
              ],
              next_cursor: "gh-2",
            });
          }
          return jsonResp({
            items: [
              {
                id: "h2",
                action: "approved",
                from_version: "v1",
                to_version: "v2",
                version_hash: "sha256:22",
                lock_revision: 2,
                actor: { kind: "user", id: "u1", label: "alice" },
                reason: "signed off",
                created_at: "2026-06-03T00:00:00Z",
              },
            ],
          });
        }
        if (op === "versions") {
          return jsonResp({
            items: [
              {
                bundle_version: "v2",
                previous_version: "v1",
                first_seen_at: "2026-06-02T00:00:00Z",
                version_label: "Q3",
                change_note: "Policy update",
                frozen_for_review: true,
                is_golden: false,
                entry_count: 10,
                version_hash: "sha256:22",
                documents: [
                  {
                    doc_id: "policy",
                    filename: "refund-policy.pdf",
                    hash: "sha256:1111",
                    size_bytes: 4096,
                  },
                ],
              },
            ],
          });
        }
        if (op === "entries") {
          return jsonResp({
            cache_id: CID,
            encrypted: false,
            items: [
              {
                id: "e1",
                bundle_id: "b1",
                bundle_version: "v1",
                question: "Refund window?",
                answer: "30 days",
                answer_bytes: 7,
                etag: "11".repeat(32),
                revision: 2,
                created_at: "2026-06-01T00:00:00Z",
                updated_at: "2026-06-01T00:01:00Z",
                trust_status: "human_verified",
                verified_at: "2026-06-01T00:02:00Z",
                verified_by: { kind: "user", id: "u1", label: "alice" },
                verification_reason: "checked against policy",
                provenance: {
                  agent: "support-agent",
                  citations: [{ doc: "refund-policy.pdf", section: "1.2" }],
                },
                hits_30d: 42,
                pending_v2_update: true,
              },
            ],
          });
        }
        if (op === "bundles") {
          return jsonResp({
            items: [
              {
                bundle_id: "b1",
                created_at: "2026-06-01T00:00:00Z",
                version_count: 2,
                entry_count: 20,
                title: "Refund Policy",
                description: "Customer returns",
                owner_team: "Compliance",
                tags: ["legal", "refunds"],
                golden_version: "v1",
                pending_version_count: 1,
                verified_entry_count: 10,
                documents: [
                  {
                    doc_id: "policy",
                    filename: "refund-policy.pdf",
                    hash: "sha256:1111",
                    size_bytes: 4096,
                  },
                ],
              },
            ],
          });
        }
        if (op === "diff") {
          return jsonResp({
            cache_id: CID,
            encrypted: false,
            question: "Refund window?",
            from: { bundle_version: "v1", reason: "no_entries" },
            to: { bundle_version: "v2", reason: "no_entries" },
          });
        }
        throw new Error(`unexpected op: ${op}`);
      },
    });

    // set with provenance & documents
    await client.set(CID, {
      bundleId: "b1",
      bundleVersion: "v1",
      question: "Refund window?",
      answer: "30 days",
      provenance: sampleProvenance,
      documents: [sampleDoc],
    });
    expect(captured.set?.[0]?.body).toEqual({
      bundle_id: "b1",
      bundle_version: "v1",
      question: "Refund window?",
      answer: "30 days",
      provenance: {
        agent: "support-agent",
        model: "gpt-4o",
        prompt_version: "v4",
        citations: [{ doc: "refund-policy.pdf", section: "1.2", page: "3" }],
        trace_id: "tr-99",
        custom: { env: "prod" },
      },
      documents: [
        {
          doc_id: "policy",
          title: "Refund Policy",
          filename: "refund-policy.pdf",
          hash: "sha256:1111",
          size_bytes: 4096,
          description: "Primary policy",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-02T00:00:00Z",
          mime_type: "application/pdf",
          source_url: "https://docs.example.com/refund-policy.pdf",
        },
      ],
    });

    // get with bypassGoldenLock
    const getRes = await client.get(CID, {
      bundleId: "b1",
      bundleVersion: "v2",
      question: "Refund window?",
      bypassGoldenLock: true,
    });
    expect(captured.get?.[0]?.body.bypass_golden_lock).toBe(true);
    expect(getRes.servedBundleVersion).toBe("v2");
    expect(getRes.goldenLock).toEqual({ goldenVersion: "v1", bypassed: true });

    // deleteVersion retries on 503 with stable Idempotency-Key
    const delVer = await client.deleteVersion(CID, { bundleId: "b1", bundleVersion: "v0" });
    expect(delVer).toEqual({ cacheId: CID, deleted: true });
    expect(captured["delete-version"]).toHaveLength(2);
    expect(captured["delete-version"]![0]?.body).toEqual({
      bundle_id: "b1",
      bundle_version: "v0",
    });
    expect(captured["delete-version"]![0]?.idempotencyKey).toBeTruthy();
    expect(captured["delete-version"]![0]?.idempotencyKey).toBe(
      captured["delete-version"]![1]?.idempotencyKey,
    );

    // upsertBundleMetadata
    const meta = await client.upsertBundleMetadata(CID, {
      bundleId: "b1",
      title: "Refund Policy",
      description: "Customer returns",
      tags: ["legal", "refunds"],
      ownerTeam: "Compliance",
      bundleVersion: "v1",
      versionLabel: "Q2",
      changeNote: "Initial release",
      documents: [sampleDoc],
    });
    expect(meta).toEqual({ cacheId: CID, bundleId: "b1", bundleVersion: "v1", updated: true });
    expect(captured["bundles/metadata"]?.[0]?.body).toMatchObject({
      bundle_id: "b1",
      title: "Refund Policy",
      description: "Customer returns",
      tags: ["legal", "refunds"],
      owner_team: "Compliance",
      bundle_version: "v1",
      version_label: "Q2",
      change_note: "Initial release",
    });

    // goldenLock
    const locked = await client.goldenLock(CID, {
      bundleId: "b1",
      bundleVersion: "v1",
      expectedVersionHash: "sha256:11",
      reason: "initial lock",
    });
    expect(locked).toEqual({
      cacheId: CID,
      bundleId: "b1",
      locked: true,
      goldenVersion: "v1",
      versionHash: "sha256:11",
      lockRevision: 1,
      entryCount: 10,
      lockedAt: "2026-06-01T00:00:00Z",
      lockedBy: { kind: "api_key", id: "key_1", label: "release-bot" },
      reason: "initial lock",
    });
    expect(captured["golden-lock/lock"]?.[0]?.body).toEqual({
      bundle_id: "b1",
      bundle_version: "v1",
      expected_version_hash: "sha256:11",
      reason: "initial lock",
    });

    // goldenFreeze & goldenUnfreeze
    const frozen = await client.goldenFreeze(CID, {
      bundleId: "b1",
      bundleVersion: "v2",
      reason: "ready for review",
    });
    expect(frozen).toEqual({
      cacheId: CID,
      bundleId: "b1",
      bundleVersion: "v2",
      frozenForReview: true,
      versionHash: "sha256:22",
      entryCount: 10,
      frozenAt: "2026-06-02T00:00:00Z",
    });

    const unfrozen = await client.goldenUnfreeze(CID, {
      bundleId: "b1",
      bundleVersion: "v2",
      reason: "needs edit",
    });
    expect(unfrozen.frozenForReview).toBe(false);
    expect(unfrozen.frozenAt).toBeUndefined();

    // goldenReview
    const review = await client.goldenReview(CID, {
      bundleId: "b1",
      candidateVersion: "v2",
      statusFilter: ["changed"],
      match: "*Refund*",
      includeAnswers: true,
      limit: 50,
      cursor: "c0",
      consistent: true,
    });
    expect(captured["golden-lock/review"]?.[0]?.body).toEqual({
      bundle_id: "b1",
      candidate_version: "v2",
      status_filter: ["changed"],
      match: "*Refund*",
      include_answers: true,
      limit: 50,
      cursor: "c0",
      consistent: true,
    });
    expect(review.summary.readyToApprove).toBe(true);
    expect(review.summary.changedCount).toBe(1);
    expect(review.documentDiffs).toHaveLength(1);
    expect(review.documentDiffs[0]?.status).toBe("modified");
    expect(review.items[0]?.textDiff).toEqual({
      changed: true,
      granularity: "word",
      segments: [
        { op: "delete", text: "30" },
        { op: "insert", text: "14" },
        { op: "equal", text: " days" },
      ],
      insertedChars: 2,
      deletedChars: 2,
    });
    expect(review.nextCursor).toBe("rev-next");

    // goldenCopyVersion
    const copied = await client.goldenCopyVersion(CID, {
      bundleId: "b1",
      fromVersion: "v1",
      toVersion: "v2",
      questions: ["Refund window?"],
      overwrite: true,
    });
    expect(copied).toEqual({
      cacheId: CID,
      bundleId: "b1",
      fromVersion: "v1",
      toVersion: "v2",
      copiedCount: 9,
      skippedCount: 1,
      toVersionHash: "sha256:22",
    });
    expect(captured["golden-lock/copy-version"]?.[0]?.body).toEqual({
      bundle_id: "b1",
      from_version: "v1",
      to_version: "v2",
      questions: ["Refund window?"],
      overwrite: true,
    });

    // goldenApprove
    const approved = await client.goldenApprove(CID, {
      bundleId: "b1",
      bundleVersion: "v2",
      expectedVersionHash: "sha256:22",
      expectedGoldenVersion: "v1",
      expectedLockRevision: 1,
      allowMissingKeys: true,
      reason: "compliance sign-off",
    });
    expect(approved).toEqual({
      cacheId: CID,
      bundleId: "b1",
      locked: true,
      goldenVersion: "v2",
      versionHash: "sha256:22",
      lockRevision: 2,
      entryCount: 10,
      lockedAt: "2026-06-03T00:00:00Z",
      lockedBy: { kind: "user", id: "usr_1", label: "reviewer@example.com" },
      reason: "compliance sign-off",
      previousGoldenVersion: "v1",
      action: "approved",
      missingKeysCount: 0,
    });
    expect(captured["golden-lock/approve"]?.[0]?.body).toEqual({
      bundle_id: "b1",
      bundle_version: "v2",
      expected_version_hash: "sha256:22",
      expected_golden_version: "v1",
      expected_lock_revision: 1,
      allow_missing_keys: true,
      reason: "compliance sign-off",
    });

    // goldenUnlock (normalizes JSON null to undefined)
    const unlocked = await client.goldenUnlock(CID, {
      bundleId: "b1",
      expectedGoldenVersion: "v2",
      expectedLockRevision: 2,
      reason: "maintenance",
    });
    expect(unlocked.locked).toBe(false);
    expect(unlocked.goldenVersion).toBeUndefined();
    expect(unlocked.lockedAt).toBeUndefined();
    expect(unlocked.lockedBy).toBeUndefined();

    // goldenStatus retries on 503
    const status = await client.goldenStatus(CID, { bundleId: "b1", consistent: true });
    expect(statusAttempts).toBe(2);
    expect(status.lockedBy).toEqual({ kind: "system", label: "scheduler" });
    expect(status.pendingVersions).toHaveLength(1);
    expect(status.pendingVersions[0]?.versionLabel).toBe("Q3 draft");

    // goldenList + iterGoldenList
    const listedIds: string[] = [];
    for await (const item of client.iterGoldenList(CID, {
      match: "b*",
      pendingOnly: true,
      consistent: true,
    })) {
      listedIds.push(item.bundleId);
    }
    expect(listedIds).toEqual(["b1", "b2"]);
    expect(captured["golden-lock/list"]?.[0]?.body).toEqual({
      match: "b*",
      pending_only: true,
      consistent: true,
    });

    // goldenHistory + iterGoldenHistory
    const historyIds: string[] = [];
    for await (const item of client.iterGoldenHistory(CID, { bundleId: "b1", consistent: true })) {
      historyIds.push(`${item.id}:${item.action}:${item.actor?.label}`);
    }
    expect(historyIds).toEqual(["h1:locked:ci", "h2:approved:alice"]);

    // Additive fields on bundleVersions, listEntries, listBundles, diff
    const versionsPage = await client.bundleVersions(CID, { bundleId: "b1", consistent: true });
    expect(captured.versions?.[0]?.body.consistent).toBe(true);
    expect(versionsPage.items[0]).toMatchObject({
      bundleVersion: "v2",
      versionLabel: "Q3",
      changeNote: "Policy update",
      frozenForReview: true,
      isGolden: false,
      entryCount: 10,
      versionHash: "sha256:22",
    });
    expect(versionsPage.items[0]?.documents).toHaveLength(1);

    const entriesPage = await client.listEntries(CID, { bundleId: "b1", includeAnswers: true });
    expect(entriesPage.items[0]).toMatchObject({
      trustStatus: "human_verified",
      verifiedAt: "2026-06-01T00:02:00Z",
      verifiedBy: { kind: "user", id: "u1", label: "alice" },
      verificationReason: "checked against policy",
      hits30d: 42,
      pendingV2Update: true,
    });
    expect(entriesPage.items[0]?.provenance?.citations).toEqual([
      { doc: "refund-policy.pdf", section: "1.2" },
    ]);

    const bundlesPage = await client.listBundles(CID);
    expect(bundlesPage.items[0]).toMatchObject({
      bundleId: "b1",
      title: "Refund Policy",
      description: "Customer returns",
      ownerTeam: "Compliance",
      tags: ["legal", "refunds"],
      goldenVersion: "v1",
      pendingVersionCount: 1,
      verifiedEntryCount: 10,
    });
    expect(bundlesPage.items[0]?.documents).toHaveLength(1);

    await client.diff(CID, {
      bundleId: "b1",
      fromVersion: "v1",
      toVersion: "v2",
      question: "Refund window?",
      consistent: true,
    });
    expect(captured.diff?.[0]?.body.consistent).toBe(true);
  });

  it("should never retry non-idempotent Golden Lock and metadata mutations on 503", async () => {
    let calls = 0;
    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      retry: { maxAttempts: 3, initialBackoffMs: 1, maxBackoffMs: 5 },
      fetch: async () => {
        calls++;
        return problemResp({ kind: "unavailable", detail: "temporarily down" }, 503);
      },
    });

    const ops: Array<() => Promise<unknown>> = [
      () => client.upsertBundleMetadata(CID, { bundleId: "b1", title: "T" }),
      () => client.goldenLock(CID, { bundleId: "b1", bundleVersion: "v1" }),
      () =>
        client.goldenApprove(CID, {
          bundleId: "b1",
          bundleVersion: "v2",
          expectedVersionHash: "sha256:22",
        }),
      () => client.goldenUnlock(CID, { bundleId: "b1" }),
      () => client.goldenFreeze(CID, { bundleId: "b1", bundleVersion: "v2" }),
      () => client.goldenUnfreeze(CID, { bundleId: "b1", bundleVersion: "v2" }),
      () =>
        client.goldenCopyVersion(CID, {
          bundleId: "b1",
          fromVersion: "v1",
          toVersion: "v2",
        }),
    ];

    for (const op of ops) {
      const before = calls;
      await expect(op()).rejects.toMatchObject({ kind: "unavailable", status: 503 });
      expect(calls - before).toBe(1);
    }
  });

  it("should decrypt encrypted goldenReview sides under per-side version AAD and enforce fail-closed encryption rules", async () => {
    const ring = new Keyring(Keyring.generateKey());
    const bundleId = "sop/refund-policy";
    const question = "Refund window?";
    const goldenCipher = encodeBase64(
      await encryptAnswer(
        ring,
        { cacheId: CID, bundleId, bundleVersion: "v1", question },
        "30 days locked",
      ),
    );
    const candidateCipher = encodeBase64(
      await encryptAnswer(
        ring,
        { cacheId: CID, bundleId, bundleVersion: "v2", question },
        "14 days candidate",
      ),
    );

    let mode: "ok" | "corrupt_candidate" | "no_answers" | "plaintext" | "missing_summary" = "ok";
    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      keyring: ring,
      fetch: async () => {
        if (mode === "missing_summary") {
          return jsonResp({ cache_id: CID, encrypted: true, bundle_id: bundleId, items: [] });
        }
        const encrypted = mode !== "plaintext";
        return jsonResp({
          cache_id: CID,
          encrypted,
          bundle_id: bundleId,
          summary: {
            golden_version: "v1",
            golden_version_hash: "sha256:11",
            candidate_version: "v2",
            candidate_version_hash: "sha256:22",
            candidate_frozen_for_review: true,
            golden_entry_count: 1,
            candidate_entry_count: 1,
            unchanged_count: 0,
            changed_count: 1,
            missing_in_candidate_count: 0,
            added_in_candidate_count: 0,
            ready_to_approve: true,
          },
          items: [
            {
              question,
              status: "changed",
              golden: {
                answer:
                  mode === "no_answers" ? null : encrypted ? goldenCipher : "30 days plaintext",
                answer_digest: "sha256:g1",
                answer_bytes: 14,
                etag: "11".repeat(32),
                revision: 1,
                trust_status: "human_verified",
                updated_at: "2026-06-01T00:00:00Z",
              },
              candidate: {
                answer:
                  mode === "no_answers"
                    ? null
                    : mode === "corrupt_candidate"
                      ? "!!!corrupt!!!"
                      : encrypted
                        ? candidateCipher
                        : "14 days plaintext",
                answer_digest: "sha256:c2",
                answer_bytes: 17,
                etag: "22".repeat(32),
                revision: 1,
                trust_status: "auto_cached",
                updated_at: "2026-06-02T00:00:00Z",
              },
            },
          ],
        });
      },
    });

    // 1. Encrypted review decrypts both sides under v1 and v2 AADs
    const decrypted = await client.goldenReview(CID, {
      bundleId,
      candidateVersion: "v2",
    });
    expect(decrypted.items[0]?.golden?.answer).toBe("30 days locked");
    expect(decrypted.items[0]?.candidate?.answer).toBe("14 days candidate");
    expect(decrypted.undecryptableCount).toBeUndefined();

    // 2. Corrupt candidate side keeps metadata, clears answer, increments undecryptableCount
    mode = "corrupt_candidate";
    const partial = await client.goldenReview(CID, { bundleId, candidateVersion: "v2" });
    expect(partial.items[0]?.golden?.answer).toBe("30 days locked");
    expect(partial.items[0]?.candidate?.answer).toBeUndefined();
    expect(partial.undecryptableCount).toBe(1);

    // 3. Encrypted cache without keyring fails closed when includeAnswers is true (or omitted)
    mode = "ok";
    await expect(
      client.goldenReview(CID, { bundleId, candidateVersion: "v2" }, { keyring: null }),
    ).rejects.toMatchObject({ kind: "invalid_input", status: 400 });

    // 4. Metadata-only review (includeAnswers: false) works without keyring on encrypted cache
    mode = "no_answers";
    const metaOnly = await client.goldenReview(
      CID,
      { bundleId, candidateVersion: "v2", includeAnswers: false },
      { keyring: null },
    );
    expect(metaOnly.summary.changedCount).toBe(1);
    expect(metaOnly.items[0]?.golden?.answer).toBeUndefined();

    // 5. Plaintext response fails closed when keyring is active, succeeds with keyring: null
    mode = "plaintext";
    await expect(
      client.goldenReview(CID, { bundleId, candidateVersion: "v2" }),
    ).rejects.toMatchObject({ kind: "invalid_input", status: 400 });
    const plainRes = await client.goldenReview(
      CID,
      { bundleId, candidateVersion: "v2" },
      { keyring: null },
    );
    expect(plainRes.items[0]?.golden?.answer).toBe("30 days plaintext");

    // 6. Malformed response missing summary fails with internal error
    mode = "missing_summary";
    await expect(
      client.goldenReview(CID, { bundleId, candidateVersion: "v2" }),
    ).rejects.toMatchObject({ kind: "internal", status: 500 });
  });

  it("should keep stageCandidateProduce a strict no-op when omitted and stage encrypted/plaintext v2 safely when provided", async () => {
    const ring = new Keyring(Keyring.generateKey());
    const canonicalBundle = "sop/refund-policy";
    const aliasBundle = "legacy/returns";
    const canonicalQuestion = "What is the refund window?";

    const lockedCipher = encodeBase64(
      await encryptAnswer(
        ring,
        {
          cacheId: CID,
          bundleId: canonicalBundle,
          bundleVersion: "v1",
          question: canonicalQuestion,
        },
        "30 days locked",
      ),
    );

    const stagedPayloads: Array<Record<string, unknown>> = [];
    let needed = true;
    let return409 = false;

    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      apiKey: "semc_test",
      keyring: ring,
      retry: { maxAttempts: 2, initialBackoffMs: 1, maxBackoffMs: 5 },
      fetch: async (input, init) => {
        const op = String(input).split("/").pop()!;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (op === "get") {
          return jsonResp({
            cache_id: CID,
            encrypted: true,
            served_bundle_id: canonicalBundle,
            served_bundle_version: "v1",
            golden_lock: { golden_version: "v1", bypassed: false },
            stage_candidate: {
              bundle_version: "v2",
              canonical_question: canonicalQuestion,
              needed,
            },
            candidates: [
              {
                question: canonicalQuestion,
                answer: lockedCipher,
                etag: "aa".repeat(32),
                revision: 2,
                probability: 0.99,
                matched_by: "meaning",
              },
            ],
          });
        }
        if (op === "set") {
          stagedPayloads.push(body);
          if (return409) {
            return problemResp(
              { kind: "conflict", code: "version_frozen", detail: "version is frozen" },
              409,
            );
          }
          return jsonResp({ cache_id: CID, stored: true, etag: "bb".repeat(32), revision: 1 });
        }
        throw new Error(`unexpected op: ${op}`);
      },
    });

    const bgTasks: Promise<unknown>[] = [];
    const cache = client.cache(CID, {
      defaultExpireInSeconds: 3600,
      waitUntil: (p) => bgTasks.push(p),
    });
    const bundle = cache.bundle(aliasBundle, "v2");

    // 1. Omitted stageCandidateProduce -> strict silent no-op (zero /set calls, zero waitUntil tasks)
    const noopOut = await bundle.getOrSet("Refund window?", async () => {
      throw new Error("produce must not run on hit");
    });
    expect(noopOut.hit).toBe(true);
    expect(noopOut.answer).toBe("30 days locked");
    expect(bgTasks).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 20));
    expect(stagedPayloads).toHaveLength(0);

    // 2. stageCandidate.needed === false -> silent no-op even when hook provided
    needed = false;
    let hookCalls = 0;
    await bundle.getOrSet(
      "Refund window?",
      async () => {
        throw new Error("produce must not run on hit");
      },
      {
        stageCandidateProduce: async () => {
          hookCalls++;
          return { answer: "should not run" };
        },
      },
    );
    expect(hookCalls).toBe(0);
    expect(bgTasks).toHaveLength(0);

    // 3. Provided stageCandidateProduce when needed === true -> stages encrypted v2 via waitUntil
    needed = true;
    const seenArgs: Array<[string, string | undefined]> = [];
    const docs: DocumentManifestEntry[] = [
      { docId: "policy", filename: "refund-policy.pdf", hash: "sha256:2222", sizeBytes: 4200 },
    ];
    const stagedOut = await bundle.getOrSet(
      "Refund window?",
      async () => {
        throw new Error("produce must not run on hit");
      },
      {
        documents: docs,
        stageCandidateProduce: async (canonQ, prevAns) => {
          seenArgs.push([canonQ, prevAns]);
          return {
            answer: "14 days staged",
            provenance: { agent: "staging-worker" },
          };
        },
      },
    );
    expect(stagedOut.hit).toBe(true);
    expect(stagedOut.answer).toBe("30 days locked");
    expect(bgTasks).toHaveLength(1);
    await Promise.all(bgTasks.splice(0));

    expect(seenArgs).toEqual([[canonicalQuestion, "30 days locked"]]);
    expect(stagedPayloads).toHaveLength(1);
    expect(stagedPayloads[0]).toMatchObject({
      bundle_id: canonicalBundle,
      bundle_version: "v2",
      question: canonicalQuestion,
      answer_encrypted: true,
      only_if_new: true,
      expire_in_seconds: 3600,
      provenance: { agent: "staging-worker" },
    });
    // Verify background staged payload was encrypted under (CID, canonicalBundle, "v2", canonicalQuestion)
    const decryptedStaged = await decryptAnswer(
      ring,
      {
        cacheId: CID,
        bundleId: canonicalBundle,
        bundleVersion: "v2",
        question: canonicalQuestion,
      },
      decodeBase64(String(stagedPayloads[0]?.answer)),
    );
    expect(decryptedStaged).toBe("14 days staged");

    // 4. cacheable: false or blank answer skips /set
    await bundle.getOrSet(
      "Refund window?",
      async () => {
        throw new Error("produce must not run on hit");
      },
      {
        stageCandidateProduce: async () => ({ answer: "skip me", cacheable: false }),
      },
    );
    await bundle.getOrSet(
      "Refund window?",
      async () => {
        throw new Error("produce must not run on hit");
      },
      {
        stageCandidateProduce: async () => ({ answer: "   " }),
      },
    );
    await Promise.all(bgTasks.splice(0));
    expect(stagedPayloads).toHaveLength(1);

    // 5. Synchronous throw, async rejection, and 409 version_frozen are swallowed cleanly
    await bundle.getOrSet(
      "Refund window?",
      async () => {
        throw new Error("produce must not run on hit");
      },
      {
        stageCandidateProduce: () => {
          throw new Error("sync boom");
        },
      },
    );
    await bundle.getOrSet(
      "Refund window?",
      async () => {
        throw new Error("produce must not run on hit");
      },
      {
        stageCandidateProduce: async () => {
          throw new Error("async boom");
        },
      },
    );
    return409 = true;
    await bundle.getOrSet(
      "Refund window?",
      async () => {
        throw new Error("produce must not run on hit");
      },
      {
        stageCandidateProduce: async () => ({ answer: "frozen write" }),
      },
    );
    await Promise.all(bgTasks.splice(0));
    expect(stagedPayloads).toHaveLength(2);
  });

  it("should expose all new methods ergonomically on CacheHandle and BundleHandle and follow verified 421 redirects", async () => {
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    const client = new SemcacheClient({
      endpoint: "https://api.semcache.io",
      apiKey: "semc_test",
      followRegionRedirects: true,
      fetch: async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seen.push({ url, body });

        if (url.startsWith("https://api.semcache.io/")) {
          return problemResp(
            {
              status: 421,
              kind: "wrong_region",
              detail: "Hosted in eu-central-1",
              region: "eu-central-1",
              endpoint: "https://eu-central-1.api.semcache.io",
            },
            421,
          );
        }

        const prefix = `/v1/caches/${CID}/`;
        const op = url.slice(url.indexOf(prefix) + prefix.length);
        if (op === "delete-version") return jsonResp({ cache_id: CID, deleted: true });
        if (op === "bundles/metadata") {
          return jsonResp({
            cache_id: CID,
            bundle_id: String(body.bundle_id),
            bundle_version: body.bundle_version ?? null,
            updated: true,
          });
        }
        if (op === "golden-lock/lock" || op === "golden-lock/unlock") {
          return jsonResp({
            cache_id: CID,
            bundle_id: String(body.bundle_id),
            locked: op.endsWith("/lock"),
            golden_version: op.endsWith("/lock") ? String(body.bundle_version) : null,
            lock_revision: 1,
            entry_count: 1,
          });
        }
        if (op === "golden-lock/freeze" || op === "golden-lock/unfreeze") {
          return jsonResp({
            cache_id: CID,
            bundle_id: String(body.bundle_id),
            bundle_version: String(body.bundle_version),
            frozen_for_review: op.endsWith("/freeze"),
            version_hash: "sha256:22",
            entry_count: 1,
          });
        }
        if (op === "golden-lock/approve") {
          return jsonResp({
            cache_id: CID,
            bundle_id: String(body.bundle_id),
            locked: true,
            golden_version: String(body.bundle_version),
            lock_revision: 2,
            entry_count: 1,
            previous_golden_version: "v1",
            action: "approved",
            missing_keys_count: 0,
          });
        }
        if (op === "golden-lock/status") {
          return jsonResp({
            cache_id: CID,
            bundle_id: String(body.bundle_id),
            locked: true,
            golden_version: "v1",
            lock_revision: 1,
            entry_count: 1,
            pending_versions: [],
          });
        }
        if (op === "golden-lock/list") {
          return jsonResp({
            items: [
              {
                bundle_id: "handbook",
                golden_version: "v1",
                lock_revision: 1,
                entry_count: 1,
                locked_at: "2026-06-01T00:00:00Z",
                pending_version_count: 0,
              },
            ],
          });
        }
        if (op === "golden-lock/review") {
          return jsonResp({
            cache_id: CID,
            encrypted: false,
            bundle_id: String(body.bundle_id),
            summary: {
              golden_version: "v1",
              golden_version_hash: "sha256:11",
              candidate_version: String(body.candidate_version),
              candidate_version_hash: "sha256:22",
              candidate_frozen_for_review: true,
              golden_entry_count: 1,
              candidate_entry_count: 1,
              unchanged_count: 1,
              changed_count: 0,
              missing_in_candidate_count: 0,
              added_in_candidate_count: 0,
              ready_to_approve: true,
            },
            items: [],
          });
        }
        if (op === "golden-lock/history") {
          return jsonResp({
            items: [
              {
                id: "h1",
                action: "locked",
                to_version: "v1",
                lock_revision: 1,
                actor: { kind: "api_key", label: "sdk" },
                created_at: "2026-06-01T00:00:00Z",
              },
            ],
          });
        }
        if (op === "golden-lock/copy-version") {
          return jsonResp({
            cache_id: CID,
            bundle_id: String(body.bundle_id),
            from_version: String(body.from_version),
            to_version: String(body.to_version),
            copied_count: 1,
            skipped_count: 0,
            to_version_hash: "sha256:22",
          });
        }
        throw new Error(`unexpected op: ${op}`);
      },
    });

    const cache = client.cache(CID);
    const unversioned = cache.bundle("handbook");
    const v1 = unversioned.version("v1");
    const v2 = v1.version("v2");

    // Unversioned BundleHandle rejects version-required operations before making HTTP calls
    expect(() => unversioned.deleteVersion()).toThrow(/bundleVersion/);
    expect(() => unversioned.goldenLock()).toThrow(/bundleVersion/);
    expect(() => unversioned.goldenFreeze()).toThrow(/bundleVersion/);
    expect(() => unversioned.goldenUnfreeze()).toThrow(/bundleVersion/);
    expect(() => unversioned.goldenApprove({ expectedVersionHash: "sha256:22" })).toThrow(
      /bundleVersion/,
    );
    expect(seen).toHaveLength(0);

    // First call triggers verified 421 redirect -> cached eu-central-1 endpoint for all subsequent calls
    const metaRes = await unversioned.upsertMetadata({ title: "Employee Handbook" });
    expect(metaRes.updated).toBe(true);
    expect(seen[0]?.url).toBe(`https://api.semcache.io/v1/caches/${CID}/bundles/metadata`);
    expect(seen[1]?.url).toBe(
      `https://eu-central-1.api.semcache.io/v1/caches/${CID}/bundles/metadata`,
    );

    expect((await v1.goldenLock({ reason: "lock v1" })).goldenVersion).toBe("v1");
    expect((await v2.goldenFreeze({ reason: "freeze v2" })).frozenForReview).toBe(true);
    expect((await v2.goldenUnfreeze({ reason: "unfreeze v2" })).frozenForReview).toBe(false);
    expect((await v1.goldenReview("v2")).summary.readyToApprove).toBe(true);
    expect((await v1.goldenCopyVersion("v1", "v2")).copiedCount).toBe(1);
    expect(
      (await v2.goldenApprove({ expectedVersionHash: "sha256:22", reason: "ship" })).action,
    ).toBe("approved");
    expect((await v2.goldenStatus({ consistent: true })).locked).toBe(true);
    expect((await cache.goldenList()).items[0]?.bundleId).toBe("handbook");

    const listIter: string[] = [];
    for await (const item of cache.iterGoldenList()) {
      listIter.push(item.bundleId);
    }
    expect(listIter).toEqual(["handbook"]);

    expect((await v2.goldenHistory({ consistent: true })).items[0]?.id).toBe("h1");
    const histIter: string[] = [];
    for await (const h of v2.iterGoldenHistory()) {
      histIter.push(h.id);
    }
    expect(histIter).toEqual(["h1"]);

    expect((await v2.goldenUnlock({ reason: "cleanup" })).locked).toBe(false);
    expect((await v1.deleteVersion()).deleted).toBe(true);
    // Explicit override version on unversioned handle works too
    expect((await unversioned.deleteVersion("v2")).deleted).toBe(true);
    expect(seen.at(-1)?.body).toEqual({ bundle_id: "handbook", bundle_version: "v2" });
  });

  it("should forward provenance, documents, and bypassGoldenLock on getOrSet misses and stage fire-and-forget without waitUntil", async () => {
    const ops: Array<{ op: string; body: Record<string, unknown> }> = [];
    let mode: "miss" | "hit_stage" = "miss";
    let resolveStaged: (() => void) | undefined;

    const client = new SemcacheClient({
      endpoint: "http://localhost:8080",
      apiKey: "semc_test",
      fetch: async (input, init) => {
        const op = String(input).split("/").pop()!;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        ops.push({ op, body });
        if (op === "get") {
          if (mode === "miss") {
            return jsonResp({
              cache_id: CID,
              encrypted: false,
              candidates: [],
              reason: "no_entries",
            });
          }
          return jsonResp({
            cache_id: CID,
            encrypted: false,
            served_bundle_version: "v1",
            golden_lock: { golden_version: "v1", bypassed: false },
            stage_candidate: {
              bundle_version: "v2",
              canonical_question: "Refund window?",
              needed: true,
            },
            candidates: [
              {
                question: "Refund window?",
                answer: "30 days",
                etag: "aa".repeat(32),
                revision: 1,
                probability: 1,
                matched_by: "exact_text",
              },
            ],
          });
        }
        resolveStaged?.();
        return jsonResp({ cache_id: CID, stored: true, etag: "bb".repeat(32), revision: 1 });
      },
    });

    const docs: DocumentManifestEntry[] = [
      { docId: "policy", filename: "policy.pdf", hash: "sha256:abcd", sizeBytes: 1024 },
    ];

    // 1. Active miss forwards bypassGoldenLock, provenance, and documents
    await client.cache(CID).bundle("sop", "v2").getOrSet(
      "Refund window?",
      async () => ({
        answer: "14 days",
        provenance: { agent: "support-bot", citations: [{ doc: "policy.pdf" }] },
      }),
      { bypassGoldenLock: true, documents: docs },
    );
    expect(ops[0]?.body.bypass_golden_lock).toBe(true);
    expect(ops[1]?.body.provenance).toEqual({
      agent: "support-bot",
      citations: [{ doc: "policy.pdf" }],
    });
    expect(ops[1]?.body.documents).toEqual([
      { doc_id: "policy", filename: "policy.pdf", hash: "sha256:abcd", size_bytes: 1024 },
    ]);

    // 2. Observe miss also forwards bypassGoldenLock, provenance, and documents
    await client.cache(CID, { mode: "observe" }).bundle("sop", "v2").getOrSet(
      "Refund window?",
      async () => ({
        answer: "14 days live",
        provenance: { model: "gpt-4o" },
      }),
      { bypassGoldenLock: true, documents: docs },
    );
    expect(ops[2]?.body.bypass_golden_lock).toBe(true);
    expect(ops[3]?.body.provenance).toEqual({ model: "gpt-4o" });
    expect(ops[3]?.body.documents).toEqual([
      { doc_id: "policy", filename: "policy.pdf", hash: "sha256:abcd", size_bytes: 1024 },
    ]);

    // 3. Fire-and-forget stageCandidateProduce without waitUntil via direct client.getOrSet
    mode = "hit_stage";
    const stagedDone = new Promise<void>((resolve) => {
      resolveStaged = resolve;
    });
    const out = await client.getOrSet(
      CID,
      {
        bundleId: "sop",
        bundleVersion: "v2",
        question: "How long for refunds?",
        documents: docs,
        stageCandidateProduce: async (canonQ, prevAns) => ({
          answer: `Updated from ${prevAns} for ${canonQ}`,
        }),
      },
      async () => {
        throw new Error("produce must not run on hit");
      },
    );
    expect(out.hit).toBe(true);
    expect(out.answer).toBe("30 days");
    await stagedDone;
    expect(ops.at(-1)?.op).toBe("set");
    expect(ops.at(-1)?.body).toMatchObject({
      bundle_id: "sop",
      bundle_version: "v2",
      question: "Refund window?",
      answer: "Updated from 30 days for Refund window?",
      only_if_new: true,
    });
  });
});
