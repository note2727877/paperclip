/**
 * R2-F Paperclip wiring points.
 *
 * The storage-agnostic state machine lives in `provider-recovery.ts`. This
 * module holds the Paperclip-facing ports so the core stays testable without a
 * database, and documents where each Paperclip lifecycle mechanism is used.
 */
export * from "./provider-recovery.js";
export * from "./postgres-store.js";
export * from "./service.js";
export * from "./opencode-session.js";
export * from "./fla-availability-client.js";

/**
 * Read-only FLA availability contract.
 *
 * R2-C remains the routing authority. This port only projects the registry's
 * decision; it must never send an inference request or consume quota. FLA does
 * not yet expose a read-only eligibility endpoint, so the production
 * implementation of this port is a remaining integration step (see
 * doc/provider-recovery.md).
 */
export interface FlaEligibilityReadout {
  approvedFreeRouteAvailable: boolean;
  retryAtMs: number | null;
  /** Non-secret explanation, e.g. "approved free route count=1". */
  detail?: string;
}

export interface FlaEligibilityPort {
  /** Reads eligibility for exactly this agent/connection/FLA client. */
  read(input: { agentId: string; connectionId: string; flaClientId: string }): Promise<FlaEligibilityReadout>;
}

export class PaperclipProviderAvailability {
  private readonly port: FlaEligibilityPort;
  private readonly nowMs: () => number;
  constructor(port: FlaEligibilityPort, nowMs: () => number = Date.now) {
    this.port = port;
    this.nowMs = nowMs;
  }

  async snapshot(input: { companyId: string; agentId: string; connectionId: string; flaClientId: string }) {
    try {
      const readout = await this.port.read({
        agentId: input.agentId,
        connectionId: input.connectionId,
        flaClientId: input.flaClientId,
      });
      return {
        approvedFreeRouteAvailable: readout.approvedFreeRouteAvailable === true,
        retryAtMs: readout.retryAtMs ?? null,
        source: "eligibility_registry" as const,
        checkedAt: this.nowMs(),
        detail: readout.detail,
      };
    } catch (err) {
      // Fail closed: an unavailable registry is not evidence of a free route.
      return {
        approvedFreeRouteAvailable: false,
        retryAtMs: null,
        source: "eligibility_registry" as const,
        checkedAt: this.nowMs(),
        detail: `eligibility read failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}

/**
 * Existing Paperclip mechanisms this feature reuses:
 *  - issues: the SAME issue id, assignee_agent_id and execution_workspace_id are
 *    retained; pause only clears checkout_run_id/execution_run_id.
 *  - heartbeat_runs: a resume is a new execution attempt for the same issue.
 *  - agent_task_sessions: session_params_json holds the OpenCode session id and
 *    cwd that the OpenCode adapter already validates before `--session`.
 *  - tool_connections / connection_grants: per-agent authorization is re-read on
 *    every resume; a revoked grant is never bypassed.
 *  - issue_recovery_actions: the board-facing recovery trail; R2-F keeps its own
 *    provider_recoveries record so the provider pause is explicit and durable.
 *  - tool_access_audit_events / activity log: recovery events are auditable.
 */
export const PAPERCLIP_RECOVERY_MECHANISMS = {
  task: "issues",
  executionAttempt: "heartbeat_runs",
  session: "agent_task_sessions.session_params_json",
  authorization: "tool_connections + connection_grants",
  audit: "provider_recovery_events (append-only)",
} as const;
