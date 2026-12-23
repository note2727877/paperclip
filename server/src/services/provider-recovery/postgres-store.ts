/**
 * R2-G: PostgreSQL driver for the R2-F recovery state machine.
 *
 * Every method runs inside the transaction opened by `transaction()`, like the
 * SQLite harness driver. The recovery tables are the ones from the real
 * Paperclip migration (0558/0559); task, authorization, workspace and
 * execution-attempt data are the real Paperclip tables:
 *
 *   tasks               -> issues
 *   execution attempts  -> heartbeat_runs (a resume is a new run for the SAME issue)
 *   agent connection    -> tool_connections + connection_grants
 *   workspace identity  -> execution_workspaces (+ metadata.workspaceIdentity)
 *   FLA client binding  -> fla_client_bindings (R2-G read-only projection)
 *
 * No credentials are read or written here.
 */
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  ACTIVE_RECOVERY_STATES,
  type ActionRow,
  type ActionStatus,
  type AgentConnectionRow,
  type CheckpointRow,
  type Clock,
  type ExecutionAttemptRow,
  type FlaClientRow,
  type InsertRecoveryInput,
  type LeaseRow,
  type RecoveryEventInput,
  type RecoveryRow,
  type RecoveryState,
  type RecoveryStore,
  type RecoveryTx,
  type TaskRow,
  type WorkspaceRow,
} from "./provider-recovery.js";

function ms(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}
function ts(value: number | null | undefined): string | null {
  // ISO text is cast by PostgreSQL to timestamptz; the driver's Date
  // serialization is not guaranteed for every parameter position.
  return value == null ? null : new Date(value).toISOString();
}

function mapRecovery(r: any): RecoveryRow {
  return {
    id: r.id,
    companyId: r.company_id,
    sourceIssueId: r.source_issue_id,
    sourceRunId: r.source_run_id,
    agentId: r.agent_id,
    connectionId: r.connection_id,
    flaClientId: r.fla_client_id,
    state: r.state as RecoveryState,
    reasonCode: r.reason_code,
    exhaustedAt: ms(r.exhausted_at) ?? 0,
    retryAt: ms(r.retry_at),
    checkpointId: r.checkpoint_id,
    checkpointVersion: r.checkpoint_version,
    checkpointHash: r.checkpoint_hash,
    attemptCount: r.attempt_count,
    lastError: r.last_error,
    createdAt: ms(r.created_at) ?? 0,
    updatedAt: ms(r.updated_at) ?? 0,
    resolvedAt: ms(r.resolved_at),
  };
}
function mapCheckpoint(r: any): CheckpointRow {
  return {
    id: r.id,
    recoveryId: r.recovery_id,
    version: r.version,
    hash: r.hash,
    payload: typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload,
    createdAt: ms(r.created_at) ?? 0,
    supersededAt: ms(r.superseded_at),
  };
}
function mapLease(r: any): LeaseRow {
  return {
    recoveryId: r.recovery_id,
    ownerId: r.owner_id,
    generation: Number(r.generation),
    acquiredAt: ms(r.acquired_at) ?? 0,
    expiresAt: ms(r.expires_at) ?? 0,
  };
}
function mapAction(r: any): ActionRow {
  return {
    id: r.id,
    recoveryId: r.recovery_id,
    actionKey: r.action_key,
    seq: r.seq,
    toolName: r.tool_name,
    idempotencyKey: r.idempotency_key,
    status: r.status as ActionStatus,
    request: r.request ?? {},
    result: r.result ?? null,
    intentAt: ms(r.intent_at) ?? 0,
    dispatchedAt: ms(r.dispatched_at),
    completedAt: ms(r.completed_at),
    reconciledAt: ms(r.reconciled_at),
    reconciliation: r.reconciliation,
  };
}

type Executor = Pick<Db, "execute">;

export class PostgresRecoveryStore implements RecoveryStore {
  private readonly db: Db;
  private readonly clock: Clock;

  constructor(db: Db, clock: Clock) {
    this.db = db;
    this.clock = clock;
  }

  nowMs(): number {
    return this.clock.nowMs();
  }

  /**
   * Reads an issue with its execution binding. The Paperclip lifecycle keeps
   * `assignee_agent_id` and `execution_workspace_id`; a pause only clears the
   * run binding, a resume sets a new run on the same issue.
   */
  private taskQuery(ex: Executor, issueId: string, forUpdate: boolean) {
    return ex.execute(sql`
      SELECT id, company_id, status, assignee_agent_id, execution_run_id, checkout_run_id, execution_workspace_id
        FROM issues WHERE id = ${issueId}::uuid ${forUpdate ? sql`FOR UPDATE` : sql``}
    `);
  }

  async transaction<T>(fn: (tx: RecoveryTx) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => fn(this.tx(tx as unknown as Executor)));
  }

  private tx(ex: Executor): RecoveryTx {
    const store = this;
    const rows = async (query: any): Promise<any[]> => {
      const result = await ex.execute(query);
      return Array.from(result as any) as any[];
    };
    const one = async (query: any): Promise<any | null> => (await rows(query))[0] ?? null;
    return {
      async getTask(issueId) {
        const r = await one(store.taskQuery(ex, issueId, true));
        if (!r) return null;
        return {
          id: r.id, companyId: r.company_id, status: r.status, assigneeAgentId: r.assignee_agent_id,
          executionRunId: r.execution_run_id, checkoutRunId: r.checkout_run_id,
          executionWorkspaceId: r.execution_workspace_id,
        } as TaskRow;
      },
      async setTaskWaiting(issueId, recoveryId, at) {
        await ex.execute(sql`
          UPDATE issues SET execution_run_id = NULL, checkout_run_id = NULL, updated_at = now()
           WHERE id = ${issueId}::uuid AND status NOT IN ('done', 'cancelled')
        `);
        await ex.execute(sql`
          INSERT INTO provider_recovery_events (recovery_id, at, actor, from_state, to_state, reason, evidence)
          VALUES (${recoveryId}::uuid, ${ts(at)}, 'system', 'RUNNING', 'WAITING_FOR_PROVIDER',
                  'task_execution_released', ${JSON.stringify({ taskId: issueId })}::jsonb)
        `);
      },
      async findActiveRecovery(companyId, issueId) {
        const r = await one(sql`
          SELECT * FROM provider_recoveries
           WHERE company_id = ${companyId}::uuid AND source_issue_id = ${issueId}::uuid
             AND state IN (${sql.join(ACTIVE_RECOVERY_STATES.map((s) => sql`${s}`), sql`, `)})
           ORDER BY created_at LIMIT 1
        `);
        return r ? mapRecovery(r) : null;
      },
      async getRecovery(recoveryId, forUpdate) {
        const r = await one(sql`
          SELECT * FROM provider_recoveries WHERE id = ${recoveryId}::uuid
          ${forUpdate ? sql`FOR UPDATE` : sql``}
        `);
        return r ? mapRecovery(r) : null;
      },
      async insertRecovery(input: InsertRecoveryInput) {
        const now = store.nowMs();
        const r = await one(sql`
          INSERT INTO provider_recoveries
            (id, company_id, source_issue_id, source_run_id, agent_id, connection_id, fla_client_id,
             state, reason_code, exhausted_at, retry_at, checkpoint_id, checkpoint_version, checkpoint_hash,
             attempt_count, last_error, created_at, updated_at, resolved_at)
          VALUES (${input.id}::uuid, ${input.companyId}::uuid, ${input.sourceIssueId}::uuid,
             ${input.sourceRunId}::uuid, ${input.agentId}::uuid, ${input.connectionId}::uuid, ${input.flaClientId},
             ${input.state}, ${input.reasonCode}, ${ts(input.exhaustedAt)}, ${ts(input.retryAt)},
             ${input.checkpointId}::uuid, ${input.checkpointVersion}, ${input.checkpointHash},
             ${input.attemptCount ?? 0}, ${input.lastError ?? null}, ${ts(now)}, ${ts(now)}, NULL)
          RETURNING *
        `);
        return mapRecovery(r);
      },
      async casRecovery(recoveryId, expected, patch) {
        const sets = [];
        if (patch.state !== undefined) sets.push(sql`state = ${patch.state}`);
        if (patch.reasonCode !== undefined) sets.push(sql`reason_code = ${patch.reasonCode}`);
        if (patch.retryAt !== undefined) sets.push(sql`retry_at = ${ts(patch.retryAt)}`);
        if (patch.attemptCount !== undefined) sets.push(sql`attempt_count = ${patch.attemptCount}`);
        if (patch.lastError !== undefined) sets.push(sql`last_error = ${patch.lastError}`);
        if (patch.resolvedAt !== undefined) sets.push(sql`resolved_at = ${ts(patch.resolvedAt)}`);
        if (patch.checkpointId !== undefined) sets.push(sql`checkpoint_id = ${patch.checkpointId}::uuid`);
        if (patch.checkpointVersion !== undefined) sets.push(sql`checkpoint_version = ${patch.checkpointVersion}`);
        if (patch.checkpointHash !== undefined) sets.push(sql`checkpoint_hash = ${patch.checkpointHash}`);
        if (patch.updatedAt !== undefined) sets.push(sql`updated_at = ${ts(patch.updatedAt)}`);
        if (sets.length === 0) throw new Error("casRecovery: empty patch");
        const r = await one(sql`
          UPDATE provider_recoveries SET ${sql.join(sets, sql`, `)}
           WHERE id = ${recoveryId}::uuid AND state = ${expected.state}
             ${expected.checkpointId !== undefined ? sql`AND checkpoint_id = ${expected.checkpointId}::uuid` : sql``}
          RETURNING *
        `);
        return r ? mapRecovery(r) : null;
      },
      async getCheckpoint(id) {
        const r = await one(sql`SELECT * FROM provider_recovery_checkpoints WHERE id = ${id}::uuid`);
        return r ? mapCheckpoint(r) : null;
      },
      async getLatestCheckpoint(recoveryId) {
        const r = await one(sql`
          SELECT * FROM provider_recovery_checkpoints
           WHERE recovery_id = ${recoveryId}::uuid ORDER BY version DESC LIMIT 1
        `);
        return r ? mapCheckpoint(r) : null;
      },
      async insertCheckpoint(row) {
        await ex.execute(sql`
          INSERT INTO provider_recovery_checkpoints (id, recovery_id, version, hash, payload, created_at, superseded_at)
          VALUES (${row.id}::uuid, ${row.recoveryId}::uuid, ${row.version}, ${row.hash},
                  ${JSON.stringify(row.payload)}::jsonb, ${ts(row.createdAt)}, NULL)
        `);
      },
      async supersedeCheckpoints(recoveryId, exceptId, at) {
        await ex.execute(sql`
          UPDATE provider_recovery_checkpoints SET superseded_at = ${ts(at)}
           WHERE recovery_id = ${recoveryId}::uuid AND id <> ${exceptId}::uuid AND superseded_at IS NULL
        `);
      },
      async getLease(recoveryId) {
        const r = await one(sql`SELECT * FROM provider_recovery_leases WHERE recovery_id = ${recoveryId}::uuid`);
        return r ? mapLease(r) : null;
      },
      async acquireLease(recoveryId, ownerId, now, ttlMs) {
        const r = await one(sql`
          INSERT INTO provider_recovery_leases (recovery_id, owner_id, generation, acquired_at, expires_at)
          VALUES (${recoveryId}::uuid, ${ownerId}, 1, ${ts(now)}, ${ts(now + ttlMs)})
          ON CONFLICT (recovery_id) DO UPDATE
             SET owner_id = EXCLUDED.owner_id,
                 generation = provider_recovery_leases.generation + 1,
                 acquired_at = EXCLUDED.acquired_at,
                 expires_at = EXCLUDED.expires_at
           WHERE provider_recovery_leases.owner_id IS NULL OR provider_recovery_leases.expires_at <= ${ts(now)}
          RETURNING *
        `);
        return r ? mapLease(r) : null;
      },
      async renewLease(recoveryId, ownerId, generation, now, ttlMs) {
        const r = await ex.execute(sql`
          UPDATE provider_recovery_leases SET expires_at = ${ts(now + ttlMs)}
           WHERE recovery_id = ${recoveryId}::uuid AND owner_id = ${ownerId} AND generation = ${generation}
        `);
        return Number((r as any).count ?? (r as any).rowCount ?? 0) === 1;
      },
      async releaseLease(recoveryId, ownerId, generation) {
        const r = await ex.execute(sql`
          DELETE FROM provider_recovery_leases
           WHERE recovery_id = ${recoveryId}::uuid AND owner_id = ${ownerId} AND generation = ${generation}
        `);
        return Number((r as any).count ?? (r as any).rowCount ?? 0) === 1;
      },
      async appendEvent(e: RecoveryEventInput) {
        await ex.execute(sql`
          INSERT INTO provider_recovery_events (recovery_id, at, actor, from_state, to_state, reason, evidence)
          VALUES (${e.recoveryId}::uuid, ${ts(e.at)}, ${e.actor}, ${e.fromState}, ${e.toState}, ${e.reason},
                  ${e.evidence ? JSON.stringify(e.evidence) : null}::jsonb)
        `);
      },
      async getAgentConnection(agentId) {
        const r = await one(sql`
          SELECT g.subject_agent_id AS agent_id, g.id AS grant_id, g.connection_id, g.status AS grant_status,
                 tc.connection_kind AS connection_policy, tc.status AS connection_status
            FROM connection_grants g
            JOIN tool_connections tc ON tc.company_id = g.company_id AND tc.id = g.connection_id
           WHERE g.subject_agent_id = ${agentId}::uuid AND g.status = 'active'
           ORDER BY g.created_at DESC LIMIT 1
        `);
        if (!r) return null;
        return {
          agentId: r.agent_id, connectionId: r.connection_id, grantId: r.grant_id,
          grantStatus: r.grant_status === "active" ? "active" : "revoked",
          connectionPolicy: r.connection_policy, connectionStatus: r.connection_status,
        } as AgentConnectionRow;
      },
      async getFlaClient(clientId) {
        const r = await one(sql`
          SELECT client_id, agent_id, enabled, revoked_at, scope FROM fla_client_bindings WHERE client_id = ${clientId}
        `);
        return r ? {
          clientId: r.client_id, agentId: r.agent_id, enabled: Boolean(r.enabled),
          revokedAt: ms(r.revoked_at), scope: r.scope,
        } as FlaClientRow : null;
      },
      async getWorkspace(workspaceId) {
        const r = await one(sql`
          SELECT id, source_issue_id AS task_id, cwd AS path,
                 coalesce(metadata->>'workspaceIdentity', provider_ref, '') AS identity
            FROM execution_workspaces WHERE id = ${workspaceId}::uuid
        `);
        return r ? { id: r.id, taskId: r.task_id, path: r.path, identity: r.identity } as WorkspaceRow : null;
      },
      async insertActionIntent(input) {
        const r = await one(sql`
          INSERT INTO provider_recovery_actions
            (id, recovery_id, action_key, seq, tool_name, idempotency_key, status, request,
             result, intent_at, dispatched_at, completed_at, reconciled_at, reconciliation)
          VALUES (${input.id}::uuid, ${input.recoveryId}::uuid, ${input.actionKey}, ${input.seq},
             ${input.toolName}, ${input.idempotencyKey}, 'intended', ${JSON.stringify(input.request)}::jsonb,
             NULL, ${ts(input.at)}, NULL, NULL, NULL, NULL)
          ON CONFLICT (recovery_id, action_key) DO NOTHING
          RETURNING *
        `);
        if (r) return { created: true, action: mapAction(r) };
        const existing = await one(sql`
          SELECT * FROM provider_recovery_actions
           WHERE recovery_id = ${input.recoveryId}::uuid AND action_key = ${input.actionKey}
        `);
        return { created: false, action: mapAction(existing) };
      },
      async getAction(recoveryId, actionKey, forUpdate) {
        const r = await one(sql`
          SELECT * FROM provider_recovery_actions
           WHERE recovery_id = ${recoveryId}::uuid AND action_key = ${actionKey}
           ${forUpdate ? sql`FOR UPDATE` : sql``}
        `);
        return r ? mapAction(r) : null;
      },
      async getActionById(actionId, forUpdate) {
        const r = await one(sql`
          SELECT * FROM provider_recovery_actions WHERE id = ${actionId}::uuid
          ${forUpdate ? sql`FOR UPDATE` : sql``}
        `);
        return r ? mapAction(r) : null;
      },
      async casAction(actionId, from: ActionStatus[], patch) {
        const sets = [];
        if (patch.status !== undefined) sets.push(sql`status = ${patch.status}`);
        if (patch.dispatchedAt !== undefined) sets.push(sql`dispatched_at = ${ts(patch.dispatchedAt)}`);
        if (patch.completedAt !== undefined) sets.push(sql`completed_at = ${ts(patch.completedAt)}`);
        if (patch.reconciledAt !== undefined) sets.push(sql`reconciled_at = ${ts(patch.reconciledAt)}`);
        if (patch.reconciliation !== undefined) sets.push(sql`reconciliation = ${patch.reconciliation}`);
        if (patch.result !== undefined) sets.push(sql`result = ${JSON.stringify(patch.result)}::jsonb`);
        if (sets.length === 0) throw new Error("casAction: empty patch");
        const r = await one(sql`
          UPDATE provider_recovery_actions SET ${sql.join(sets, sql`, `)}
           WHERE id = ${actionId}::uuid AND status IN (${sql.join(from.map((s) => sql`${s}`), sql`, `)})
          RETURNING *
        `);
        return r ? mapAction(r) : null;
      },
      async listActions(recoveryId) {
        const rs = await rows(sql`
          SELECT * FROM provider_recovery_actions WHERE recovery_id = ${recoveryId}::uuid ORDER BY seq
        `);
        return rs.map(mapAction);
      },
      async listRecoveries(states) {
        if (states.length === 0) return [];
        const rs = await rows(sql`
          SELECT * FROM provider_recoveries
           WHERE state IN (${sql.join(states.map((s) => sql`${s}`), sql`, `)})
           ORDER BY created_at
        `);
        return rs.map(mapRecovery);
      },
      async insertExecutionAttempt(row: ExecutionAttemptRow) {
        // A resume is a new heartbeat run for the SAME issue. The issue keeps
        // its identity, assignee and workspace; only the run binding changes.
        await ex.execute(sql`
          INSERT INTO heartbeat_runs
            (id, company_id, agent_id, scope_kind, issue_id, invocation_source, status, context_snapshot, started_at)
          SELECT ${row.id}::uuid, i.company_id, ${row.agentId}::uuid, 'issue', i.id,
                 'provider_recovery', 'queued',
                 ${JSON.stringify({
                   providerRecovery: {
                     kind: row.kind, recoveryRunId: row.runId, connectionId: row.connectionId,
                     sessionId: row.sessionId, workspaceId: row.workspaceId, resumedAt: row.createdAt,
                   },
                 })}::jsonb,
                 ${ts(row.createdAt)}
            FROM issues i WHERE i.id = ${row.issueId}::uuid
        `);
        await ex.execute(sql`
          UPDATE issues SET execution_run_id = ${row.id}::uuid, checkout_run_id = ${row.id}::uuid,
                            updated_at = now()
           WHERE id = ${row.issueId}::uuid
        `);
      },
      async countExecutionAttempts(issueId) {
        const r = await one(sql`
          SELECT count(*)::int AS n FROM heartbeat_runs
           WHERE issue_id = ${issueId}::uuid
             AND context_snapshot->'providerRecovery'->>'kind' = 'resume'
        `);
        return Number(r?.n ?? 0);
      },
    };
  }
}

/** Raw query helper used by the acceptance harness; not part of the runtime contract. */
export async function pgRows(db: Db, query: any): Promise<any[]> {
  const result = await db.execute(query);
  return Array.from(result as any) as any[];
}
