import { describe, expect, it } from "vitest";
import {
  CHECKPOINT_SCHEMA,
  canonicalJson,
  classifyProviderFailure,
  computeCheckpointHash,
  findSecretMaterial,
  sealCheckpoint,
  validateCheckpointShape,
  type CheckpointPayload,
} from "../services/provider-recovery/provider-recovery.js";

const basePayload: CheckpointPayload = {
  schema: CHECKPOINT_SCHEMA,
  version: 1 as const,
  taskId: "11111111-1111-4111-8111-111111111111",
  agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  connectionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  flaClient: { clientId: "fla-client-ref-A", agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
  openCodeSessionId: "ses_test",
  bridgeSessionId: "bridge-1",
  workspace: { path: "/tmp/ws", identity: "identity-1", identityKind: "paperclip_workspace_uuid" as const },
  repo: { root: "/tmp/ws", identity: "local-only", remoteNames: [] },
  git: { branch: "main", commit: "abc123", detached: false },
  tree: { dirty: false, modified: [], untracked: [], staged: [] },
  fileManifest: { modified: [], untracked: [], truncated: false },
  lastCompletedOperation: "edit",
  currentOperation: { name: "test", status: "in_progress", startedAt: null },
  completedActions: [],
  pendingActions: [],
  context: { transcriptPosition: 3, lastAcceptedMessageId: "msg-3" },
  exhaustion: { classification: "FREE_PROVIDERS_EXHAUSTED" as const, code: "free_providers_exhausted", httpStatus: 429, source: "fla" },
  exhaustedAt: "2026-12-22T00:00:00.000Z",
  resetInfo: { retryAt: null, retryAtMs: null, source: "unknown" as const },
  checkpoint: { version: 1, createdAt: "2026-12-22T00:00:00.000Z" },
};

describe("provider failure classification", () => {
  it("recognises FLA free_providers_exhausted", () => {
    const c = classifyProviderFailure({
      httpStatus: 429,
      body: { type: "rate_limit_error", code: "free_providers_exhausted", retryAtMs: 1_800_000_000_000 },
    }, 1000);
    expect(c.isExhaustion).toBe(true);
    expect(c.failureClass).toBe("FREE_PROVIDERS_EXHAUSTED");
    expect(c.retryAtMs).toBe(1_800_000_000_000);
    expect(c.retrySource).toBe("body");
  });

  it("prefers Retry-After over the body", () => {
    const c = classifyProviderFailure({
      httpStatus: 429,
      headers: { "retry-after": "120" },
      body: { type: "rate_limit_error", code: "free_providers_exhausted" },
    }, 1000);
    expect(c.retryAtMs).toBe(121_000);
    expect(c.retrySource).toBe("retry-after");
  });

  it("does not treat a generic 500 as exhaustion", () => {
    const c = classifyProviderFailure({ httpStatus: 500, body: { type: "server_error", code: "internal" } }, 0);
    expect(c.isExhaustion).toBe(false);
    expect(c.failureClass).toBe("TRANSIENT_UPSTREAM");
  });

  it("does not treat an ordinary 429 as exhaustion", () => {
    const c = classifyProviderFailure({ httpStatus: 429, body: { type: "rate_limit_error", code: "rate_limit_exceeded" } }, 0);
    expect(c.isExhaustion).toBe(false);
    expect(c.failureClass).toBe("RATE_LIMITED");
  });

  it("does not treat free_providers_exhausted with the wrong status/type as exhaustion", () => {
    expect(classifyProviderFailure({ httpStatus: 500, body: { type: "rate_limit_error", code: "free_providers_exhausted" } }, 0).isExhaustion).toBe(false);
    expect(classifyProviderFailure({ httpStatus: 429, body: { type: "server_error", code: "free_providers_exhausted" } }, 0).isExhaustion).toBe(false);
  });
});

describe("durable checkpoint", () => {
  it("seals and validates a checkpoint", () => {
    const cp = sealCheckpoint(basePayload);
    expect(cp.integrity.hash).toBe(computeCheckpointHash(basePayload));
    expect(validateCheckpointShape(cp)).toEqual({ valid: true, hashMatches: true, errors: [] });
  });

  it("rejects a tampered checkpoint", () => {
    const cp = sealCheckpoint(basePayload);
    const tampered = { ...cp, taskId: "22222222-2222-4222-8222-222222222222" };
    const result = validateCheckpointShape(tampered);
    expect(result.valid).toBe(false);
    expect(result.hashMatches).toBe(false);
    expect(result.errors).toContain("integrity hash mismatch");
  });

  it("rejects secret material and agent/client mismatches", () => {
    expect(findSecretMaterial({ apiKey: "x" }).length).toBeGreaterThan(0);
    expect(findSecretMaterial({ note: "Bearer abcdef" }).length).toBeGreaterThan(0);
    const cp = sealCheckpoint({ ...basePayload, flaClient: { clientId: "fla-client-ref-A", agentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" } });
    const result = validateCheckpointShape(cp);
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toMatch(/FLA client is bound to a different agent/);
  });

  it("canonical JSON is key-order independent", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe(canonicalJson({ a: [2, { c: 4, d: 3 }], b: 1 }));
  });
});
