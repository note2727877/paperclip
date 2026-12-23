import { describe, expect, it } from "vitest";
import path from "node:path";
import {
  FlaAvailabilityClient,
  parseAvailabilityReport,
  FLA_AVAILABILITY_SCHEMA,
} from "../services/provider-recovery/fla-availability-client.js";
import { validateOpenCodeSessionResume } from "../services/provider-recovery/opencode-session.js";
import {
  canResumeOpenCodeSession,
  detectProviderExhaustion,
} from "../../../packages/adapters/opencode-local/src/server/provider-recovery.js";
import type { CheckpointV1 } from "../services/provider-recovery/provider-recovery.js";

const AGENT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function report(overrides: Record<string, unknown> = {}) {
  return {
    schema: FLA_AVAILABILITY_SCHEMA,
    checkedAt: "2026-12-22T00:00:00.000Z",
    agentRef: `agent:${AGENT}`,
    clientRef: "client:1",
    connectionRef: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    approvedFreeRouteAvailable: true,
    availabilityKnown: true,
    retryAtMs: null,
    routes: [{
      routeId: "mock/coding-model@default", platform: "mock", modelId: "coding-model", routeKind: "chat",
      eligibilityState: "APPROVED_FOR_CODING", accountRef: "mock:key:1", approvedForCoding: true,
      exhausted: false, resetAtMs: null, lastEvaluatedAt: "2026-12-22T00:00:00.000Z", availabilityKnown: true,
    }],
    ...overrides,
  };
}

function fakeFetch(body: unknown, status = 200): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as typeof fetch;
}

describe("R2-G FLA availability client", () => {
  it("accepts a well-formed read-only report", () => {
    const parsed = parseAvailabilityReport(report());
    expect(parsed.approvedFreeRouteAvailable).toBe(true);
    expect(parsed.routes[0].routeId).toBe("mock/coding-model@default");
  });

  it("rejects an unknown schema or malformed route", () => {
    expect(() => parseAvailabilityReport(report({ schema: "other" }))).toThrow(/schema/);
    expect(() => parseAvailabilityReport(report({ routes: [{ routeId: 1 }] }))).toThrow(/route/);
  });

  it("fails closed when availability is unknown", async () => {
    const client = new FlaAvailabilityClient({
      baseUrl: "http://fla.test", token: "sk-ag-not-printed",
      fetchImpl: fakeFetch(report({ availabilityKnown: false, approvedFreeRouteAvailable: false, routes: [] })),
    });
    const out = await client.read({ agentId: AGENT, connectionId: "c", flaClientId: "client:1" });
    expect(out.approvedFreeRouteAvailable).toBe(false);
    expect(out.detail).toBe("availability_unknown");
  });

  it("refuses a report for a different agent or client", async () => {
    const otherAgent = new FlaAvailabilityClient({
      baseUrl: "http://fla.test", token: "t", fetchImpl: fakeFetch(report({ agentRef: "agent:someone-else" })),
    });
    await expect(otherAgent.read({ agentId: AGENT, connectionId: "c", flaClientId: "client:1" }))
      .rejects.toThrow(/different agent/);
    const otherClient = new FlaAvailabilityClient({
      baseUrl: "http://fla.test", token: "t", fetchImpl: fakeFetch(report({ clientRef: "client:2" })),
    });
    await expect(otherClient.read({ agentId: AGENT, connectionId: "c", flaClientId: "client:1" }))
      .rejects.toThrow(/different client/);
  });

  it("never treats an HTTP error as availability", async () => {
    const client = new FlaAvailabilityClient({
      baseUrl: "http://fla.test", token: "t", fetchImpl: fakeFetch({ error: "x" }, 503),
    });
    await expect(client.read({ agentId: AGENT, connectionId: "c", flaClientId: "client:1" }))
      .rejects.toThrow(/HTTP 503/);
  });
});

describe("R2-G OpenCode adapter exhaustion detection", () => {
  it("recognises only FLA's explicit free_providers_exhausted", () => {
    const line = JSON.stringify({ type: "rate_limit_error", code: "free_providers_exhausted", retryAtMs: 1_800_000_000_000 });
    const hit = detectProviderExhaustion({ stderr: `error: ${line}`, exitCode: 1 });
    expect(hit.exhausted).toBe(true);
    expect(hit.code).toBe("free_providers_exhausted");
    expect(hit.retryAtMs).toBe(1_800_000_000_000);

    expect(detectProviderExhaustion({ stderr: "HTTP 500 server_error", exitCode: 1 }).exhausted).toBe(false);
    const ordinary = JSON.stringify({ type: "rate_limit_error", code: "rate_limit_exceeded" });
    expect(detectProviderExhaustion({ stderr: ordinary, exitCode: 1 }).exhausted).toBe(false);
    const wrongType = JSON.stringify({ type: "server_error", code: "free_providers_exhausted" });
    expect(detectProviderExhaustion({ stderr: wrongType, exitCode: 1 }).exhausted).toBe(false);
  });

  it("applies the adapter's session resume rule (id + cwd)", () => {
    // Use real, platform-resolved paths: the rule compares path.resolve(cwd), so
    // the same directory in different letter case must match and a different
    // directory must not, on every platform.
    const executionCwd = path.resolve("ws");
    const otherCwd = path.resolve("other");
    expect(canResumeOpenCodeSession({ sessionId: "ses_1", sessionCwd: executionCwd.toUpperCase(), executionCwd })).toBe(true);
    expect(canResumeOpenCodeSession({ sessionId: "ses_1", sessionCwd: otherCwd, executionCwd })).toBe(false);
    expect(canResumeOpenCodeSession({ sessionId: null, sessionCwd: executionCwd, executionCwd })).toBe(false);
  });
});

describe("R2-G OpenCode same-session restore", () => {
  const checkpoint = {
    taskId: "11111111-1111-4111-8111-111111111111",
    agentId: AGENT,
    openCodeSessionId: "ses_1",
    workspace: { path: "C:\\work\\ws", identity: "ws-1", identityKind: "paperclip_workspace_uuid" },
    repo: { root: "C:\\work\\ws", identity: "local-only", remoteNames: [] },
  } as unknown as CheckpointV1;

  it("restores the same session when id, cwd and workspace match", () => {
    const out = validateOpenCodeSessionResume({
      checkpoint,
      sessionParams: { sessionId: "ses_1", cwd: "c:/work/ws", workspaceId: "ws-1" },
    });
    expect(out).toEqual({ restored: true, sessionId: "ses_1", detail: "session_params_match" });
  });

  it("refuses a different session, cwd or workspace", () => {
    expect(validateOpenCodeSessionResume({ checkpoint, sessionParams: { sessionId: "ses_2", cwd: "C:\\work\\ws" } }).detail)
      .toBe("session_id_mismatch");
    expect(validateOpenCodeSessionResume({ checkpoint, sessionParams: { sessionId: "ses_1", cwd: "C:\\other" } }).detail)
      .toBe("cwd_mismatch");
    expect(validateOpenCodeSessionResume({ checkpoint, sessionParams: { sessionId: "ses_1", cwd: "C:\\work\\ws", workspaceId: "ws-2" } }).detail)
      .toBe("workspace_mismatch");
    expect(validateOpenCodeSessionResume({ checkpoint, sessionParams: null }).detail).toBe("no_session_id");
  });
});
