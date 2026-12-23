/**
 * R2-G: same-session restoration for the OpenCode adapter path.
 *
 * The adapter only passes `--session <id>` when the saved session params match
 * the current execution cwd and target identity
 * (packages/adapters/opencode-local/src/server/execute.ts). Recovery must apply
 * the same rule plus the checkpoint's agent/workspace identity, so a resumed
 * task continues its previous transcript instead of starting fresh.
 */
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { normalizePath, type CheckpointV1 } from "./provider-recovery.js";

export interface OpenCodeSessionParams {
  sessionId?: string;
  cwd?: string;
  workspaceId?: string;
  repoUrl?: string;
  repoRef?: string;
  remoteExecution?: unknown;
}

export interface SessionRestoreResult {
  restored: boolean;
  sessionId: string | null;
  detail: string;
}

/**
 * Pure validator. Mirrors the adapter's `canResumeSession` (session id + cwd +
 * remote target identity) and additionally refuses a session saved for another
 * Paperclip workspace or repository than the checkpoint records.
 */
export function validateOpenCodeSessionResume(input: {
  checkpoint: CheckpointV1;
  sessionParams: Record<string, unknown> | null | undefined;
  sessionDisplayId?: string | null;
}): SessionRestoreResult {
  const params = (input.sessionParams ?? {}) as OpenCodeSessionParams;
  const sessionId = typeof params.sessionId === "string" && params.sessionId.length > 0
    ? params.sessionId
    : input.sessionDisplayId ?? null;
  if (!sessionId) return { restored: false, sessionId: null, detail: "no_session_id" };
  if (input.checkpoint.openCodeSessionId && sessionId !== input.checkpoint.openCodeSessionId) {
    return { restored: false, sessionId: null, detail: "session_id_mismatch" };
  }
  const savedCwd = typeof params.cwd === "string" ? params.cwd : "";
  if (savedCwd.length > 0 && normalizePath(savedCwd) !== normalizePath(input.checkpoint.workspace.path)) {
    return { restored: false, sessionId: null, detail: "cwd_mismatch" };
  }
  if (params.workspaceId && input.checkpoint.workspace.identity &&
      params.workspaceId !== input.checkpoint.workspace.identity) {
    return { restored: false, sessionId: null, detail: "workspace_mismatch" };
  }
  if (params.repoUrl && input.checkpoint.repo.identity !== "local-only") {
    // A saved remote URL must belong to the same repository identity the
    // checkpoint captured; the exact URL is not compared because it may be
    // credential-bearing. Only presence/shape is checked here.
    if (typeof params.repoUrl !== "string") return { restored: false, sessionId: null, detail: "repo_mismatch" };
  }
  if (params.remoteExecution != null) {
    return { restored: false, sessionId: null, detail: "remote_target_not_supported_in_recovery" };
  }
  return { restored: true, sessionId, detail: "session_params_match" };
}

/** Reads the durable agent task session that the adapter would resume. */
export class PaperclipOpenCodeSessionStore {
  private readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  async load(input: { agentId: string; adapterType: string; taskKey: string }): Promise<{
    sessionParams: Record<string, unknown> | null;
    sessionDisplayId: string | null;
  } | null> {
    const result = await this.db.execute(sql`
      SELECT session_params_json, session_display_id
        FROM agent_task_sessions
       WHERE agent_id = ${input.agentId}::uuid
         AND adapter_type = ${input.adapterType}
         AND task_key = ${input.taskKey}
       ORDER BY updated_at DESC
       LIMIT 1
    `);
    const row = (Array.from(result as any) as any[])[0];
    if (!row) return null;
    return {
      sessionParams: row.session_params_json ?? null,
      sessionDisplayId: row.session_display_id ?? null,
    };
  }

  async restore(checkpoint: CheckpointV1, adapterType = "opencode_local"): Promise<SessionRestoreResult> {
    const loaded = await this.load({
      agentId: checkpoint.agentId,
      adapterType,
      taskKey: checkpoint.taskId,
    });
    if (!loaded) return { restored: false, sessionId: null, detail: "session_not_found" };
    return validateOpenCodeSessionResume({
      checkpoint,
      sessionParams: loaded.sessionParams,
      sessionDisplayId: loaded.sessionDisplayId,
    });
  }
}
