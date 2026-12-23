/**
 * R2-G: Paperclip recovery service and scheduler.
 *
 * This is the operational wiring around the R2-F state machine:
 *
 *   FLA free_providers_exhausted
 *     -> Bridge -> OpenCode adapter (classifies the failure)
 *     -> this service (durable checkpoint, WAITING_FOR_PROVIDER)
 *   scheduler tick
 *     -> authenticated read-only FLA availability
 *     -> route + account eligibility, reset time
 *     -> exclusive lease, checkpoint/workspace/agent/connection recheck
 *     -> resume the ORIGINAL issue (new heartbeat run, same session/workspace)
 *
 * It never creates a replacement issue. A tick is caller-driven; there is no
 * internal polling loop.
 */
import {
  prepareResume,
  reconcileAfterRestart,
  recordProviderExhaustion,
  resumeTask,
  DEFAULT_LEASE_TTL_MS,
  type CheckpointSource,
  type CheckpointV1,
  type ProviderAvailability,
  type ProviderFailureSignal,
  type RecordExhaustionResult,
  type RecoveryIds,
  type RecoveryRow,
  type RecoveryState,
  type RecoveryStore,
  type ResumeResult,
} from "./provider-recovery.js";
import type { SessionRestoreResult } from "./opencode-session.js";

export interface RecoverySessionPort {
  restore(checkpoint: CheckpointV1): Promise<SessionRestoreResult>;
}

export interface ProviderRecoveryServiceDeps {
  store: RecoveryStore;
  ids: RecoveryIds;
  availability: ProviderAvailability;
  sessions: RecoverySessionPort;
  workerId: string;
  /** Minimum delay before asking again when no reset time is known. */
  unknownPollMs?: number;
  leaseTtlMs?: number;
}

export interface TickOutcome {
  recoveryId: string;
  taskId: string;
  outcome: string;
  detail?: string;
}

export interface TickResult {
  reconciled: { reclaimed: string[]; stillRunning: string[] };
  considered: number;
  deferred: number;
  outcomes: TickOutcome[];
}

export interface ExhaustionInput {
  companyId: string;
  sourceIssueId: string;
  sourceRunId: string | null;
  actor: string;
  failure: ProviderFailureSignal;
  checkpoint: CheckpointSource;
}

export class ProviderRecoveryService {
  private readonly deps: ProviderRecoveryServiceDeps;
  /** Process-local backoff when no authoritative reset time is known. */
  private readonly lastChecked = new Map<string, number>();
  constructor(deps: ProviderRecoveryServiceDeps) {
    this.deps = deps;
  }

  /**
   * Called from the adapter/runner failure path after the Bridge body was
   * classified. Ordinary provider errors are handled by normal FLA failover
   * and return `not_exhaustion`; only an explicit FLA exhaustion pauses.
   */
  async handleExhaustion(input: ExhaustionInput): Promise<RecordExhaustionResult> {
    return recordProviderExhaustion(this.deps.store, this.deps.ids, {
      companyId: input.companyId,
      sourceIssueId: input.sourceIssueId,
      sourceRunId: input.sourceRunId,
      actor: input.actor,
      failure: input.failure,
      checkpoint: input.checkpoint,
    });
  }

  /** Reclaims interrupted RESUMING rows after a worker/Paperclip restart. */
  async reconcile(): Promise<{ reclaimed: string[]; stillRunning: string[] }> {
    return reconcileAfterRestart(this.deps.store);
  }

  /**
   * One scheduler pass. Safe to run from several workers at once: ownership is
   * the lease CAS, so a duplicate pass observes `busy`/`already_resumed` and
   * never creates a second execution attempt.
   */
  async tick(): Promise<TickResult> {
    const now = this.deps.store.nowMs();
    const reconciled = await this.reconcile();
    const rows = await this.deps.store.transaction((tx) =>
      tx.listRecoveries(["WAITING_FOR_PROVIDER", "READY_TO_RESUME"]),
    );
    const outcomes: TickOutcome[] = [];
    let deferred = 0;
    for (const row of rows) {
      if (!this.isDue(row, now)) {
        deferred++;
        continue;
      }
      const prepared = await prepareResume(this.deps.store, this.deps.availability, row.id);
      this.lastChecked.set(row.id, now);
      if (prepared.outcome === "no_route") {
        outcomes.push({
          recoveryId: row.id,
          taskId: row.sourceIssueId,
          outcome: "no_route",
          detail: prepared.retryAtMs == null ? "availability_unknown" : `retryAt=${prepared.retryAtMs}`,
        });
        continue;
      }
      if (prepared.outcome === "not_waiting") {
        outcomes.push({ recoveryId: row.id, taskId: row.sourceIssueId, outcome: `not_waiting:${prepared.state}` });
        continue;
      }
      const resumed = await this.resumeOne(row.id);
      outcomes.push({
        recoveryId: row.id,
        taskId: row.sourceIssueId,
        outcome: resumed.outcome,
        detail: resumed.outcome === "resumed" ? `attempt=${resumed.executionAttemptId}` : undefined,
      });
    }
    return { reconciled, considered: rows.length, deferred, outcomes };
  }

  private isDue(row: RecoveryRow, now: number): boolean {
    if (row.state === "READY_TO_RESUME") return true;
    if (row.retryAt != null) return row.retryAt <= now;
    // No authoritative reset time: do not poll in a tight loop. A caller may
    // still force a check with an explicit wake event.
    const last = Math.max(row.updatedAt, this.lastChecked.get(row.id) ?? 0);
    return now - last >= (this.deps.unknownPollMs ?? 30_000);
  }

  /** Claims and resumes exactly one recovery; duplicates lose the lease CAS. */
  async resumeOne(recoveryId: string): Promise<ResumeResult> {
    return resumeTask(this.deps.store, this.deps.ids, {
      recoveryId,
      ownerId: this.deps.workerId,
      restoreSession: (checkpoint) => this.deps.sessions.restore(checkpoint),
    }, this.deps.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS);
  }

  /** Read-only status projection for the board/operator surface. */
  async status(recoveryId: string): Promise<RecoveryRow | null> {
    return this.deps.store.transaction((tx) => tx.getRecovery(recoveryId));
  }

  async waiting(): Promise<RecoveryRow[]> {
    return this.deps.store.transaction((tx) => tx.listRecoveries(["WAITING_FOR_PROVIDER", "READY_TO_RESUME"]));
  }
}

export function isActiveRecoveryState(state: RecoveryState): boolean {
  return state === "WAITING_FOR_PROVIDER" || state === "READY_TO_RESUME" || state === "RESUMING" || state === "RUNNING";
}
