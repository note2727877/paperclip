/**
 * R2-F durable same-task pause / checkpoint / resume.
 *
 * Storage-agnostic core: the state machine, checkpoint schema + integrity,
 * FLA exhaustion classification and the action journal. A driver supplies
 * transactions (Postgres in Paperclip, SQLite/Postgres in the R2-F harness).
 *
 * Invariants:
 *  - The same Paperclip task id is retained. A resume creates an execution
 *    attempt, never a replacement issue.
 *  - One active recovery record per task (enforced by the store's partial
 *    unique index), one execution owner (lease + generation CAS).
 *  - A checkpoint is immutable once written and is validated by content hash
 *    and identity before it is trusted.
 *  - A completed tool action is never executed again; an uncertain one is
 *    reconciled first.
 */
import { createHash } from "node:crypto";

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export const RECOVERY_STATES = [
  "WAITING_FOR_PROVIDER",
  "READY_TO_RESUME",
  "RESUMING",
  "RUNNING",
  "BLOCKED_AUTH",
  "DENIED",
  "CANCELLED",
  "RESOLVED",
] as const;
export type RecoveryState = (typeof RECOVERY_STATES)[number];

/** States in which a recovery record is still the one execution owner. */
export const ACTIVE_RECOVERY_STATES: readonly RecoveryState[] = [
  "WAITING_FOR_PROVIDER",
  "READY_TO_RESUME",
  "RESUMING",
  "RUNNING",
];

export const CHECKPOINT_SCHEMA = "paperclip.provider-recovery-checkpoint.v1";

export const EXHAUSTION_CODE = "free_providers_exhausted";
export const EXHAUSTION_TYPE = "rate_limit_error";

export type FailureClass =
  | "FREE_PROVIDERS_EXHAUSTED"
  | "RATE_LIMITED"
  | "TRANSIENT_UPSTREAM"
  | "AUTHENTICATION"
  | "REQUEST_ERROR"
  | "UNKNOWN";

export interface ProviderFailureSignal {
  httpStatus?: number;
  /** Parsed JSON response body, if any. Never a raw prompt or credential. */
  body?: unknown;
  /** Response headers (lower-case names preferred). */
  headers?: Record<string, string | undefined>;
  /** Transport-level error code/message (no secrets). */
  transportError?: string;
}

export interface ExhaustionClassification {
  failureClass: FailureClass;
  isExhaustion: boolean;
  code?: string;
  status?: number;
  type?: string;
  retryAtMs: number | null;
  retrySource: "retry-after" | "body" | "unknown";
  reason: string;
}

// ---------------------------------------------------------------------------
// Canonical JSON + hashing
// ---------------------------------------------------------------------------

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  throw new Error(`canonicalJson: unsupported value ${typeof value}`);
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Exhaustion classification
// ---------------------------------------------------------------------------

function headerValue(headers: Record<string, string | undefined> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === wanted && typeof v === "string") return v;
  }
  return undefined;
}

function parseRetryAfter(raw: string | undefined, nowMs: number): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) return nowMs + Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  return Number.isFinite(date) ? date : null;
}

/**
 * Classify a provider failure. Only FLA's explicitly distinguishable
 * `429 / rate_limit_error / free_providers_exhausted` body is exhaustion.
 * A generic 500, a timeout, an auth error or an ordinary 429 never is.
 */
export function classifyProviderFailure(
  signal: ProviderFailureSignal,
  nowMs: number,
): ExhaustionClassification {
  const base = (failureClass: FailureClass, reason: string): ExhaustionClassification => ({
    failureClass,
    isExhaustion: false,
    retryAtMs: null,
    retrySource: "unknown",
    reason,
  });

  if (signal.transportError) {
    return base("TRANSIENT_UPSTREAM", `transport error: ${signal.transportError}`);
  }

  const status = signal.httpStatus;
  const body = (signal.body ?? null) as Record<string, unknown> | null;
  const code = body && typeof body.code === "string" ? body.code : undefined;
  const type = body && typeof body.type === "string" ? body.type : undefined;

  if (status === 429 && code === EXHAUSTION_CODE) {
    if (type !== EXHAUSTION_TYPE) {
      return {
        ...base("RATE_LIMITED", `free_providers_exhausted with unexpected type ${String(type)}`),
        code,
        status,
        type,
      };
    }
    const bodyRetry = typeof body?.retryAtMs === "number" && Number.isFinite(body.retryAtMs)
      ? body.retryAtMs
      : typeof body?.retryAt === "string" && Number.isFinite(Date.parse(body.retryAt))
        ? Date.parse(body.retryAt)
        : null;
    const headerRetry = parseRetryAfter(headerValue(signal.headers, "retry-after"), nowMs);
    const retryAtMs = headerRetry ?? bodyRetry;
    return {
      failureClass: "FREE_PROVIDERS_EXHAUSTED",
      isExhaustion: true,
      code,
      status,
      type,
      retryAtMs,
      retrySource: retryAtMs == null ? "unknown" : headerRetry != null ? "retry-after" : "body",
      reason: "FLA reported that no approved free provider route remains",
    };
  }

  if (status === 429) {
    return { ...base("RATE_LIMITED", `ordinary rate limit (${code ?? type ?? "no code"})`), code, status, type };
  }
  if (status === 401 || status === 403) {
    return { ...base("AUTHENTICATION", `authentication/authorization failure (HTTP ${status})`), code, status, type };
  }
  if (status != null && status >= 500) {
    return { ...base("TRANSIENT_UPSTREAM", `upstream error HTTP ${status}`), code, status, type };
  }
  if (status != null && [400, 404, 405, 409, 413, 422].includes(status)) {
    return { ...base("REQUEST_ERROR", `request error HTTP ${status}`), code, status, type };
  }
  return { ...base("UNKNOWN", `unclassified provider failure${status != null ? ` HTTP ${status}` : ""}`), code, status, type };
}

// ---------------------------------------------------------------------------
// Checkpoint (fields A-T)
// ---------------------------------------------------------------------------

export interface FlAClientIdentityRef {
  /** Opaque FLA client id. Never a key or token. */
  clientId: string;
  /** Paperclip agent UUID the client is bound to. */
  agentId: string;
}

export interface WorkspaceIdentity {
  /** Absolute workspace path. */
  path: string;
  /** Stable identity (e.g. paperclip workspace UUID + identity file hash). */
  identity: string;
  identityKind: "paperclip_workspace_uuid" | "workspace_identity_file_sha256";
}

export interface RepoIdentity {
  root: string;
  /** Hash of remote URLs with credentials stripped, or "local-only". */
  identity: string;
  remoteNames: string[];
}

export interface GitState {
  branch: string | null;
  commit: string | null;
  detached: boolean;
}

export interface TreeState {
  dirty: boolean;
  modified: string[];
  untracked: string[];
  staged: string[];
}

export interface ActionSummary {
  actionKey: string;
  seq: number;
  toolName: string;
  status: ActionStatus;
  /** Hash of the stored result, not the result itself. */
  resultHash: string | null;
}

export interface PendingAction {
  actionKey: string;
  seq: number;
  toolName: string;
  status: ActionStatus;
  idempotencyKey: string | null;
}

export const ACTION_STATUSES = ["intended", "dispatched", "completed", "failed", "uncertain", "reconciled"] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];

export interface CheckpointV1 {
  schema: typeof CHECKPOINT_SCHEMA;
  version: 1;
  /** A */ taskId: string;
  /** B */ agentId: string;
  /** C */ connectionId: string;
  /** D */ flaClient: FlAClientIdentityRef;
  /** E */ openCodeSessionId: string | null;
  /** F */ bridgeSessionId: string | null;
  /** G */ workspace: WorkspaceIdentity;
  /** H */ repo: RepoIdentity;
  /** I */ git: GitState;
  /** J */ tree: TreeState;
  /** K - untracked/modified files are in tree; this is the bounded manifest. */
  fileManifest: { modified: string[]; untracked: string[]; truncated: boolean };
  /** L */ lastCompletedOperation: string | null;
  /** M */ currentOperation: { name: string; status: string; startedAt: string | null };
  /** N */ completedActions: ActionSummary[];
  /** O */ pendingActions: PendingAction[];
  /** P */ context: { transcriptPosition: number; lastAcceptedMessageId: string | null };
  /** Q */ exhaustion: { classification: FailureClass; code: string; httpStatus: number; source: string };
  /** R */ exhaustedAt: string;
  /** S */ resetInfo: { retryAt: string | null; retryAtMs: number | null; source: "retry-after" | "body" | "unknown" };
  /** T */ checkpoint: { version: number; createdAt: string };
  integrity: { algorithm: "sha256"; hash: string };
}

export type CheckpointPayload = Omit<CheckpointV1, "integrity">;

export function computeCheckpointHash(payload: CheckpointPayload): string {
  return sha256Hex(canonicalJson(payload));
}

export function sealCheckpoint(payload: CheckpointPayload): CheckpointV1 {
  return { ...payload, integrity: { algorithm: "sha256", hash: computeCheckpointHash(payload) } };
}

const SECRET_KEY_RE = /(api[_-]?key|apikey|secret|password|passwd|token|authorization|bearer|credential|private[_-]?key)/i;
const SECRET_VALUE_RE = /(sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+|gh[pousr]_[A-Za-z0-9]{10,}|xox[baprs]-|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

/** Returns paths that look secret-bearing; the checkpoint must never carry them. */
export function findSecretMaterial(value: unknown, path = "$"): string[] {
  const hits: string[] = [];
  if (typeof value === "string") {
    if (SECRET_VALUE_RE.test(value)) hits.push(path);
    return hits;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => hits.push(...findSecretMaterial(v, `${path}[${i}]`)));
    return hits;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // Allowed non-secret identity fields by exact path.
      const allowed = path === "$" && k === "flaClient";
      if (!allowed && SECRET_KEY_RE.test(k)) hits.push(`${path}.${k}`);
      hits.push(...findSecretMaterial(v, `${path}.${k}`));
    }
  }
  return hits;
}

export interface CheckpointValidation {
  valid: boolean;
  hashMatches: boolean;
  errors: string[];
}

export function validateCheckpointShape(value: unknown): CheckpointValidation {
  const errors: string[] = [];
  const ck = value as CheckpointV1 | null;
  if (!ck || typeof ck !== "object") {
    return { valid: false, hashMatches: false, errors: ["checkpoint is not an object"] };
  }
  if (ck.schema !== CHECKPOINT_SCHEMA) errors.push(`schema mismatch: ${String(ck.schema)}`);
  if (ck.version !== 1) errors.push(`unsupported version: ${String(ck.version)}`);

  const requiredStrings: Array<[keyof CheckpointV1, string]> = [
    ["taskId", "task id"],
    ["agentId", "agent id"],
    ["connectionId", "connection id"],
    ["exhaustedAt", "exhaustion time"],
  ];
  for (const [key, label] of requiredStrings) {
    if (typeof ck[key] !== "string" || (ck[key] as string).length === 0) errors.push(`missing ${label}`);
  }
  if (!ck.flaClient || typeof ck.flaClient.clientId !== "string" || typeof ck.flaClient.agentId !== "string") {
    errors.push("missing FLA client identity reference");
  } else if (ck.flaClient.agentId !== ck.agentId) {
    errors.push("FLA client is bound to a different agent");
  }
  if (!ck.workspace || typeof ck.workspace.path !== "string" || typeof ck.workspace.identity !== "string") {
    errors.push("missing workspace identity");
  }
  if (!ck.repo || typeof ck.repo.identity !== "string") errors.push("missing repo identity");
  if (!ck.git || !("branch" in ck.git) || !("commit" in ck.git)) errors.push("missing git state");
  if (!ck.tree || !Array.isArray(ck.tree.modified) || !Array.isArray(ck.tree.untracked)) errors.push("missing tree state");
  if (!Array.isArray(ck.completedActions) || !Array.isArray(ck.pendingActions)) errors.push("missing action journal");
  if (!ck.context || typeof ck.context.transcriptPosition !== "number") errors.push("missing context position");
  if (!ck.exhaustion || ck.exhaustion.code !== EXHAUSTION_CODE) errors.push("missing exhaustion classification");
  if (!ck.resetInfo || !("retryAtMs" in ck.resetInfo)) errors.push("missing reset info");
  if (!ck.checkpoint || typeof ck.checkpoint.version !== "number") errors.push("missing checkpoint version");

  const secrets = findSecretMaterial(ck);
  if (secrets.length > 0) errors.push(`secret-bearing fields: ${secrets.join(", ")}`);

  let hashMatches = false;
  if (ck.integrity && ck.integrity.algorithm === "sha256" && typeof ck.integrity.hash === "string") {
    const { integrity: _ignored, ...payload } = ck;
    hashMatches = computeCheckpointHash(payload as CheckpointPayload) === ck.integrity.hash;
    if (!hashMatches) errors.push("integrity hash mismatch");
  } else {
    errors.push("missing integrity hash");
  }
  return { valid: errors.length === 0, hashMatches, errors };
}

// ---------------------------------------------------------------------------
// Store contract (drivers: Postgres in Paperclip, SQLite/Postgres in harness)
// ---------------------------------------------------------------------------

export interface Clock {
  nowMs(): number;
}

export const systemClock: Clock = { nowMs: () => Date.now() };

export interface TaskRow {
  id: string;
  companyId: string;
  status: string;
  assigneeAgentId: string | null;
  executionRunId: string | null;
  checkoutRunId: string | null;
  executionWorkspaceId: string | null;
}

export interface RecoveryRow {
  id: string;
  companyId: string;
  sourceIssueId: string;
  sourceRunId: string | null;
  agentId: string;
  connectionId: string;
  flaClientId: string;
  state: RecoveryState;
  reasonCode: string;
  exhaustedAt: number;
  retryAt: number | null;
  checkpointId: string;
  checkpointVersion: number;
  checkpointHash: string;
  attemptCount: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
}

export interface CheckpointRow {
  id: string;
  recoveryId: string;
  version: number;
  hash: string;
  payload: CheckpointV1;
  createdAt: number;
  supersededAt: number | null;
}

export interface LeaseRow {
  recoveryId: string;
  ownerId: string;
  generation: number;
  acquiredAt: number;
  expiresAt: number;
}

export interface ActionRow {
  id: string;
  recoveryId: string;
  actionKey: string;
  seq: number;
  toolName: string;
  idempotencyKey: string | null;
  status: ActionStatus;
  request: Record<string, unknown>;
  result: Record<string, unknown> | null;
  intentAt: number;
  dispatchedAt: number | null;
  completedAt: number | null;
  reconciledAt: number | null;
  reconciliation: string | null;
}

export interface AgentConnectionRow {
  agentId: string;
  connectionId: string;
  grantId: string;
  grantStatus: "active" | "revoked";
  connectionPolicy: string;
  connectionStatus: string;
}

export interface FlaClientRow {
  clientId: string;
  agentId: string;
  enabled: boolean;
  revokedAt: number | null;
  scope: string;
}

export interface WorkspaceRow {
  id: string;
  taskId: string;
  path: string;
  identity: string;
}

export interface ExecutionAttemptRow {
  id: string;
  issueId: string;
  runId: string;
  agentId: string;
  connectionId: string;
  sessionId: string | null;
  workspaceId: string | null;
  kind: "resume";
  createdAt: number;
}

export interface RecoveryEventInput {
  recoveryId: string;
  at: number;
  actor: string;
  fromState: RecoveryState | null;
  toState: RecoveryState;
  reason: string;
  evidence?: Record<string, unknown>;
}

export interface InsertRecoveryInput extends Omit<RecoveryRow, "createdAt" | "updatedAt" | "resolvedAt" | "attemptCount"> {
  attemptCount?: number;
}

/**
 * Transactional driver. Every method runs inside the transaction opened by
 * `RecoveryStore.transaction`. Implementations must serialize writers
 * (Postgres row locks / SQLite BEGIN IMMEDIATE) and enforce:
 *   unique active recovery per (company_id, source_issue_id)
 *   unique checkpoint (recovery_id, version)
 *   unique action (recovery_id, action_key)
 *   primary key lease (recovery_id)
 */
export interface RecoveryTx {
  getTask(issueId: string): Promise<TaskRow | null>;
  setTaskWaiting(issueId: string, recoveryId: string, at: number): Promise<void>;
  findActiveRecovery(companyId: string, issueId: string): Promise<RecoveryRow | null>;
  getRecovery(recoveryId: string, forUpdate?: boolean): Promise<RecoveryRow | null>;
  insertRecovery(input: InsertRecoveryInput): Promise<RecoveryRow>;
  casRecovery(
    recoveryId: string,
    expected: { state: RecoveryState; checkpointId?: string; leaseGeneration?: number },
    patch: Partial<Pick<RecoveryRow,
      "state" | "reasonCode" | "retryAt" | "attemptCount" | "lastError" | "resolvedAt" | "checkpointId" | "checkpointVersion" | "checkpointHash" | "updatedAt">>,
  ): Promise<RecoveryRow | null>;

  getCheckpoint(id: string): Promise<CheckpointRow | null>;
  getLatestCheckpoint(recoveryId: string): Promise<CheckpointRow | null>;
  insertCheckpoint(row: Omit<CheckpointRow, "supersededAt">): Promise<void>;
  supersedeCheckpoints(recoveryId: string, exceptId: string, at: number): Promise<void>;

  getLease(recoveryId: string): Promise<LeaseRow | null>;
  acquireLease(recoveryId: string, ownerId: string, now: number, ttlMs: number): Promise<LeaseRow | null>;
  renewLease(recoveryId: string, ownerId: string, generation: number, now: number, ttlMs: number): Promise<boolean>;
  releaseLease(recoveryId: string, ownerId: string, generation: number): Promise<boolean>;

  appendEvent(event: RecoveryEventInput): Promise<void>;

  getAgentConnection(agentId: string): Promise<AgentConnectionRow | null>;
  getFlaClient(clientId: string): Promise<FlaClientRow | null>;
  getWorkspace(workspaceId: string): Promise<WorkspaceRow | null>;

  insertActionIntent(input: {
    id: string; recoveryId: string; actionKey: string; seq: number; toolName: string;
    idempotencyKey: string | null; request: Record<string, unknown>; at: number;
  }): Promise<{ created: boolean; action: ActionRow }>;
  getAction(recoveryId: string, actionKey: string, forUpdate?: boolean): Promise<ActionRow | null>;
  getActionById(actionId: string, forUpdate?: boolean): Promise<ActionRow | null>;
  casAction(actionId: string, from: ActionStatus[], patch: Partial<Pick<ActionRow,
    "status" | "dispatchedAt" | "completedAt" | "reconciledAt" | "reconciliation" | "result">>): Promise<ActionRow | null>;
  listActions(recoveryId: string): Promise<ActionRow[]>;

  listRecoveries(states: RecoveryState[]): Promise<RecoveryRow[]>;

  insertExecutionAttempt(row: ExecutionAttemptRow): Promise<void>;
  countExecutionAttempts(issueId: string): Promise<number>;
}

export interface RecoveryStore {
  transaction<T>(fn: (tx: RecoveryTx) => Promise<T>): Promise<T>;
  nowMs(): number;
}

export interface AvailabilitySnapshot {
  approvedFreeRouteAvailable: boolean;
  retryAtMs: number | null;
  source: "eligibility_registry";
  checkedAt: number;
  /** Non-inference evidence only; never a provider call. */
  detail?: string;
}

export interface ProviderAvailability {
  /** Reads R2-C eligibility state. Must never send an inference request. */
  snapshot(input: { companyId: string; agentId: string; connectionId: string; flaClientId: string }): Promise<AvailabilitySnapshot>;
}

export interface RecoveryIds {
  next(): string;
}

export function counterIds(prefix: string): RecoveryIds {
  let n = 0;
  return { next: () => `${prefix}-${String(++n).padStart(4, "0")}` };
}

// ---------------------------------------------------------------------------
// Inputs / results
// ---------------------------------------------------------------------------

export interface CheckpointSource {
  taskId: string;
  agentId: string;
  connectionId: string;
  flaClient: FlAClientIdentityRef;
  openCodeSessionId: string | null;
  bridgeSessionId: string | null;
  workspace: WorkspaceIdentity;
  repo: RepoIdentity;
  git: GitState;
  tree: TreeState;
  fileManifest: { modified: string[]; untracked: string[]; truncated: boolean };
  lastCompletedOperation: string | null;
  currentOperation: { name: string; status: string; startedAt: string | null };
  completedActions: ActionSummary[];
  pendingActions: PendingAction[];
  context: { transcriptPosition: number; lastAcceptedMessageId: string | null };
}

export interface RecordExhaustionInput {
  companyId: string;
  sourceIssueId: string;
  sourceRunId: string | null;
  actor: string;
  failure: ProviderFailureSignal;
  checkpoint: CheckpointSource;
}

export type RecordExhaustionResult =
  | { outcome: "not_exhaustion"; classification: ExhaustionClassification }
  | { outcome: "duplicate"; recoveryId: string; state: RecoveryState }
  | { outcome: "task_terminal"; taskId: string; status: string }
  | { outcome: "task_missing"; taskId: string }
  | { outcome: "checkpoint_invalid"; errors: string[] }
  | { outcome: "paused"; recoveryId: string; checkpointId: string; checkpointHash: string; duplicateRace?: boolean };

export type ResumeResult =
  | { outcome: "no_route"; recoveryId: string; retryAtMs: number | null }
  | { outcome: "busy"; recoveryId: string; ownerId: string | null }
  | { outcome: "already_resumed"; recoveryId: string; state: RecoveryState }
  | { outcome: "denied"; recoveryId: string; reason: string; evidencePreserved: boolean }
  | { outcome: "blocked_auth"; recoveryId: string; reason: string }
  | { outcome: "resumed"; recoveryId: string; originalTaskId: string; resumedTaskId: string; executionAttemptId: string; sessionId: string | null; workspacePath: string; agentId: string; connectionId: string; leaseGeneration: number };

// ---------------------------------------------------------------------------
// Pause
// ---------------------------------------------------------------------------

export async function recordProviderExhaustion(
  store: RecoveryStore,
  ids: RecoveryIds,
  input: RecordExhaustionInput,
): Promise<RecordExhaustionResult> {
  const now = store.nowMs();
  const classification = classifyProviderFailure(input.failure, now);
  if (!classification.isExhaustion) return { outcome: "not_exhaustion", classification };

  const cp = input.checkpoint;
  const version = 1;
  const payload: CheckpointPayload = {
    schema: CHECKPOINT_SCHEMA,
    version: 1,
    taskId: cp.taskId,
    agentId: cp.agentId,
    connectionId: cp.connectionId,
    flaClient: { clientId: cp.flaClient.clientId, agentId: cp.flaClient.agentId },
    openCodeSessionId: cp.openCodeSessionId,
    bridgeSessionId: cp.bridgeSessionId,
    workspace: cp.workspace,
    repo: cp.repo,
    git: cp.git,
    tree: cp.tree,
    fileManifest: cp.fileManifest,
    lastCompletedOperation: cp.lastCompletedOperation,
    currentOperation: cp.currentOperation,
    completedActions: cp.completedActions,
    pendingActions: cp.pendingActions,
    context: cp.context,
    exhaustion: {
      classification: classification.failureClass,
      code: classification.code ?? EXHAUSTION_CODE,
      httpStatus: classification.status ?? 429,
      source: "fla->bridge->opencode->paperclip-runner",
    },
    exhaustedAt: new Date(now).toISOString(),
    resetInfo: {
      retryAt: classification.retryAtMs == null ? null : new Date(classification.retryAtMs).toISOString(),
      retryAtMs: classification.retryAtMs,
      source: classification.retrySource,
    },
    checkpoint: { version, createdAt: new Date(now).toISOString() },
  };

  if (payload.taskId !== input.sourceIssueId) {
    return { outcome: "task_missing", taskId: payload.taskId };
  }
  const sealed = sealCheckpoint(payload);
  const validation = validateCheckpointShape(sealed);
  if (!validation.valid) return { outcome: "checkpoint_invalid", errors: validation.errors };

  try {
    return await store.transaction(async (tx) => {
      const task = await tx.getTask(input.sourceIssueId);
      if (!task) return { outcome: "task_missing", taskId: input.sourceIssueId };
      if (task.status === "done" || task.status === "cancelled") {
        return { outcome: "task_terminal", taskId: task.id, status: task.status };
      }
      const existing = await tx.findActiveRecovery(input.companyId, task.id);
      if (existing) {
        await tx.appendEvent({
          recoveryId: existing.id, at: now, actor: input.actor,
          fromState: existing.state, toState: existing.state,
          reason: "duplicate_exhaustion_ignored",
          evidence: { code: classification.code, retryAtMs: classification.retryAtMs },
        });
        return { outcome: "duplicate", recoveryId: existing.id, state: existing.state };
      }

      const recoveryId = ids.next();
      const checkpointId = ids.next();
      await tx.insertCheckpoint({
        id: checkpointId,
        recoveryId,
        version,
        hash: sealed.integrity.hash,
        payload: sealed,
        createdAt: now,
      });
      const recovery = await tx.insertRecovery({
        id: recoveryId,
        companyId: input.companyId,
        sourceIssueId: task.id,
        sourceRunId: input.sourceRunId,
        agentId: cp.agentId,
        connectionId: cp.connectionId,
        flaClientId: cp.flaClient.clientId,
        state: "WAITING_FOR_PROVIDER",
        reasonCode: EXHAUSTION_CODE,
        exhaustedAt: now,
        retryAt: classification.retryAtMs,
        checkpointId,
        checkpointVersion: version,
        checkpointHash: sealed.integrity.hash,
        lastError: null,
      });
      await tx.appendEvent({
        recoveryId: recovery.id, at: now, actor: input.actor,
        fromState: null, toState: "WAITING_FOR_PROVIDER",
        reason: "provider_exhausted",
        evidence: {
          code: classification.code,
          retryAtMs: classification.retryAtMs,
          checkpointHash: sealed.integrity.hash,
          taskId: task.id,
          agentId: cp.agentId,
          connectionId: cp.connectionId,
          openCodeSessionId: cp.openCodeSessionId,
        },
      });
      await tx.setTaskWaiting(task.id, recovery.id, now);
      return {
        outcome: "paused",
        recoveryId: recovery.id,
        checkpointId,
        checkpointHash: sealed.integrity.hash,
      };
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      const existing = await store.transaction((tx) => tx.findActiveRecovery(input.companyId, input.sourceIssueId));
      if (existing) return { outcome: "duplicate", recoveryId: existing.id, state: existing.state };
    }
    throw err;
  }
}

export function isUniqueViolation(err: unknown): boolean {
  const anyErr = err as { code?: string; message?: string } | null;
  return Boolean(anyErr && (anyErr.code === "23505" || anyErr.code === "SQLITE_CONSTRAINT_UNIQUE" ||
    /UNIQUE constraint failed|duplicate key value violates unique constraint/i.test(anyErr.message ?? "")));
}

// ---------------------------------------------------------------------------
// Resume
// ---------------------------------------------------------------------------

export const DEFAULT_LEASE_TTL_MS = 60_000;

export interface ResumeInput {
  recoveryId: string;
  ownerId: string;
  /** Performs the real OpenCode session reconnect; must be idempotent. */
  restoreSession: (checkpoint: CheckpointV1) => Promise<{ restored: boolean; sessionId: string | null; detail?: string }>;
}

export async function prepareResume(
  store: RecoveryStore,
  availability: ProviderAvailability,
  recoveryId: string,
): Promise<{ outcome: "no_route"; retryAtMs: number | null } | { outcome: "route_available"; snapshot: AvailabilitySnapshot } | { outcome: "not_waiting"; state: RecoveryState }> {
  const rec = await store.transaction((tx) => tx.getRecovery(recoveryId));
  if (!rec) return { outcome: "not_waiting", state: "DENIED" };
  if (rec.state !== "WAITING_FOR_PROVIDER" && rec.state !== "READY_TO_RESUME") {
    return { outcome: "not_waiting", state: rec.state };
  }
  const snapshot = await availability.snapshot({
    companyId: rec.companyId,
    agentId: rec.agentId,
    connectionId: rec.connectionId,
    flaClientId: rec.flaClientId,
  });
  if (!snapshot.approvedFreeRouteAvailable) {
    await store.transaction(async (tx) => {
      const current = await tx.getRecovery(recoveryId, true);
      if (!current) return;
      if (current.state === "WAITING_FOR_PROVIDER") {
        await tx.casRecovery(recoveryId, { state: "WAITING_FOR_PROVIDER" }, {
          retryAt: snapshot.retryAtMs ?? current.retryAt,
          updatedAt: store.nowMs(),
        });
      } else if (current.state === "READY_TO_RESUME") {
        const moved = await tx.casRecovery(recoveryId, { state: "READY_TO_RESUME" }, {
          state: "WAITING_FOR_PROVIDER",
          reasonCode: "free_providers_exhausted_again",
          retryAt: snapshot.retryAtMs ?? current.retryAt,
          updatedAt: store.nowMs(),
        });
        if (moved) {
          await tx.appendEvent({
            recoveryId, at: store.nowMs(), actor: "recovery-worker",
            fromState: "READY_TO_RESUME", toState: "WAITING_FOR_PROVIDER",
            reason: "free_providers_exhausted_again",
            evidence: { source: snapshot.source, retryAtMs: snapshot.retryAtMs },
          });
        }
      }
    });
    return { outcome: "no_route", retryAtMs: snapshot.retryAtMs };
  }
  await store.transaction(async (tx) => {
    const current = await tx.getRecovery(recoveryId, true);
    if (current && current.state === "WAITING_FOR_PROVIDER") {
      await tx.casRecovery(recoveryId, { state: "WAITING_FOR_PROVIDER" }, {
        state: "READY_TO_RESUME",
        retryAt: snapshot.retryAtMs,
        updatedAt: store.nowMs(),
      });
      await tx.appendEvent({
        recoveryId, at: store.nowMs(), actor: "recovery-worker",
        fromState: "WAITING_FOR_PROVIDER", toState: "READY_TO_RESUME",
        reason: "approved_free_route_available",
        evidence: { source: snapshot.source, checkedAt: snapshot.checkedAt },
      });
    }
  });
  return { outcome: "route_available", snapshot };
}

export async function resumeTask(
  store: RecoveryStore,
  ids: RecoveryIds,
  input: ResumeInput,
  leaseTtlMs = DEFAULT_LEASE_TTL_MS,
): Promise<ResumeResult> {
  const now = store.nowMs();

  // Phase 1: durable admission + exclusive ownership + state CAS.
  const admission = await store.transaction(async (tx) => {
    const rec = await tx.getRecovery(input.recoveryId, true);
    if (!rec) return { kind: "denied" as const, reason: "recovery_missing", evidencePreserved: false };
    if (rec.state === "RESUMING" || rec.state === "RUNNING") {
      const lease = await tx.getLease(rec.id);
      return { kind: "already" as const, state: rec.state, owner: lease?.ownerId ?? null };
    }
    if (rec.state !== "READY_TO_RESUME" && rec.state !== "WAITING_FOR_PROVIDER") {
      return { kind: "denied" as const, reason: `state_${rec.state}`, evidencePreserved: true };
    }

    const task = await tx.getTask(rec.sourceIssueId);
    if (!task) {
      await tx.casRecovery(rec.id, { state: rec.state }, { state: "DENIED", reasonCode: "original_task_missing", resolvedAt: now, updatedAt: now });
      await tx.appendEvent({ recoveryId: rec.id, at: now, actor: input.ownerId, fromState: rec.state, toState: "DENIED", reason: "original_task_missing" });
      return { kind: "denied" as const, reason: "original_task_missing", evidencePreserved: true };
    }
    if (task.status === "done" || task.status === "cancelled") {
      await tx.casRecovery(rec.id, { state: rec.state }, { state: "CANCELLED", reasonCode: "original_task_terminal", resolvedAt: now, updatedAt: now });
      await tx.appendEvent({ recoveryId: rec.id, at: now, actor: input.ownerId, fromState: rec.state, toState: "CANCELLED", reason: "original_task_terminal" });
      return { kind: "denied" as const, reason: "original_task_terminal", evidencePreserved: true };
    }
    if (task.assigneeAgentId !== rec.agentId) {
      await tx.casRecovery(rec.id, { state: rec.state }, { state: "DENIED", reasonCode: "agent_identity_mismatch", resolvedAt: now, updatedAt: now });
      await tx.appendEvent({ recoveryId: rec.id, at: now, actor: input.ownerId, fromState: rec.state, toState: "DENIED", reason: "agent_identity_mismatch" });
      return { kind: "denied" as const, reason: "agent_identity_mismatch", evidencePreserved: true };
    }

    const conn = await tx.getAgentConnection(rec.agentId);
    if (!conn || conn.grantStatus !== "active" || conn.connectionId !== rec.connectionId) {
      // Authorization is never bypassed: stay in an explicit blocked state.
      await tx.casRecovery(rec.id, { state: rec.state }, { state: "BLOCKED_AUTH", reasonCode: "agent_connection_revoked", updatedAt: now });
      await tx.appendEvent({ recoveryId: rec.id, at: now, actor: input.ownerId, fromState: rec.state, toState: "BLOCKED_AUTH", reason: "agent_connection_revoked",
        evidence: { expectedConnectionId: rec.connectionId, observedConnectionId: conn?.connectionId ?? null, grantStatus: conn?.grantStatus ?? null } });
      return { kind: "blocked_auth" as const, reason: "agent_connection_revoked" };
    }
    const fla = await tx.getFlaClient(rec.flaClientId);
    if (!fla || !fla.enabled || fla.revokedAt != null || fla.agentId !== rec.agentId) {
      await tx.casRecovery(rec.id, { state: rec.state }, { state: "BLOCKED_AUTH", reasonCode: "fla_client_revoked", updatedAt: now });
      await tx.appendEvent({ recoveryId: rec.id, at: now, actor: input.ownerId, fromState: rec.state, toState: "BLOCKED_AUTH", reason: "fla_client_revoked",
        evidence: { clientId: rec.flaClientId, enabled: fla?.enabled ?? null, revoked: fla?.revokedAt != null } });
      return { kind: "blocked_auth" as const, reason: "fla_client_revoked" };
    }

    const ckpt = await tx.getCheckpoint(rec.checkpointId);
    if (!ckpt || ckpt.supersededAt != null || ckpt.recoveryId !== rec.id) {
      await tx.casRecovery(rec.id, { state: rec.state }, { state: "DENIED", reasonCode: "checkpoint_superseded", resolvedAt: now, updatedAt: now });
      await tx.appendEvent({ recoveryId: rec.id, at: now, actor: input.ownerId, fromState: rec.state, toState: "DENIED", reason: "checkpoint_superseded" });
      return { kind: "denied" as const, reason: "checkpoint_superseded", evidencePreserved: true };
    }
    const validation = validateCheckpointShape(ckpt.payload);
    if (!validation.valid || ckpt.hash !== rec.checkpointHash || ckpt.payload.integrity.hash !== rec.checkpointHash) {
      // Evidence is preserved: the checkpoint row is not deleted or rewritten.
      await tx.casRecovery(rec.id, { state: rec.state }, { state: "DENIED", reasonCode: "checkpoint_invalid", resolvedAt: now, updatedAt: now });
      await tx.appendEvent({ recoveryId: rec.id, at: now, actor: input.ownerId, fromState: rec.state, toState: "DENIED", reason: "checkpoint_invalid",
        evidence: { errors: validation.errors, storedHash: ckpt.hash, recoveryHash: rec.checkpointHash } });
      return { kind: "denied" as const, reason: "checkpoint_invalid", evidencePreserved: true };
    }
    const cp = ckpt.payload;
    if (cp.taskId !== rec.sourceIssueId || cp.agentId !== rec.agentId || cp.connectionId !== rec.connectionId ||
        cp.flaClient.clientId !== rec.flaClientId) {
      await tx.casRecovery(rec.id, { state: rec.state }, { state: "DENIED", reasonCode: "checkpoint_identity_mismatch", resolvedAt: now, updatedAt: now });
      await tx.appendEvent({ recoveryId: rec.id, at: now, actor: input.ownerId, fromState: rec.state, toState: "DENIED", reason: "checkpoint_identity_mismatch" });
      return { kind: "denied" as const, reason: "checkpoint_identity_mismatch", evidencePreserved: true };
    }

    if (task.executionWorkspaceId) {
      const ws = await tx.getWorkspace(task.executionWorkspaceId);
      if (!ws) {
        await tx.casRecovery(rec.id, { state: rec.state }, { state: "DENIED", reasonCode: "workspace_missing", resolvedAt: now, updatedAt: now });
        await tx.appendEvent({ recoveryId: rec.id, at: now, actor: input.ownerId, fromState: rec.state, toState: "DENIED", reason: "workspace_missing" });
        return { kind: "denied" as const, reason: "workspace_missing", evidencePreserved: true };
      }
      if (normalizePath(ws.path) !== normalizePath(cp.workspace.path) || ws.identity !== cp.workspace.identity) {
        // Detect a changed workspace; never overwrite it.
        await tx.casRecovery(rec.id, { state: rec.state }, { state: "DENIED", reasonCode: "workspace_identity_mismatch", resolvedAt: now, updatedAt: now });
        await tx.appendEvent({ recoveryId: rec.id, at: now, actor: input.ownerId, fromState: rec.state, toState: "DENIED", reason: "workspace_identity_mismatch",
          evidence: { checkpointPath: cp.workspace.path, currentPath: ws.path, checkpointIdentity: cp.workspace.identity, currentIdentity: ws.identity } });
        return { kind: "denied" as const, reason: "workspace_identity_mismatch", evidencePreserved: true };
      }
    }

    const lease = await tx.acquireLease(rec.id, input.ownerId, now, leaseTtlMs);
    if (!lease) return { kind: "busy" as const, owner: (await tx.getLease(rec.id))?.ownerId ?? null };

    const updated = await tx.casRecovery(rec.id, { state: rec.state, checkpointId: rec.checkpointId }, {
      state: "RESUMING", attemptCount: rec.attemptCount + 1, updatedAt: now,
    });
    if (!updated) {
      await tx.releaseLease(rec.id, input.ownerId, lease.generation);
      return { kind: "busy" as const, owner: null };
    }
    await tx.appendEvent({ recoveryId: rec.id, at: now, actor: input.ownerId, fromState: rec.state, toState: "RESUMING", reason: "resume_claimed",
      evidence: { leaseGeneration: lease.generation, checkpointId: rec.checkpointId, taskId: rec.sourceIssueId } });
    return { kind: "claimed" as const, recovery: updated, checkpoint: cp, lease };
  });

  if (admission.kind === "denied") {
    return { outcome: "denied", recoveryId: input.recoveryId, reason: admission.reason, evidencePreserved: admission.evidencePreserved };
  }
  if (admission.kind === "blocked_auth") {
    return { outcome: "blocked_auth", recoveryId: input.recoveryId, reason: admission.reason };
  }
  if (admission.kind === "busy") {
    return { outcome: "busy", recoveryId: input.recoveryId, ownerId: admission.owner };
  }
  if (admission.kind === "already") {
    return { outcome: "already_resumed", recoveryId: input.recoveryId, state: admission.state };
  }

  // Phase 2: external session restore (outside the transaction, never repeated
  // by another owner because the lease is held).
  let restored: { restored: boolean; sessionId: string | null; detail?: string };
  try {
    restored = await input.restoreSession(admission.checkpoint);
  } catch (err) {
    restored = { restored: false, sessionId: null, detail: err instanceof Error ? err.message : String(err) };
  }

  // Phase 3: settle. On success create an execution attempt for the SAME issue.
  const settled = await store.transaction(async (tx) => {
    const rec = await tx.getRecovery(input.recoveryId, true);
    if (!rec || rec.state !== "RESUMING" || rec.checkpointId !== admission.recovery.checkpointId) {
      return { kind: "lost" as const };
    }
    const lease = await tx.getLease(input.recoveryId);
    if (!lease || lease.ownerId !== input.ownerId || lease.generation !== admission.lease.generation) {
      return { kind: "lost" as const };
    }
    if (!restored.restored) {
      await tx.casRecovery(rec.id, { state: "RESUMING", checkpointId: rec.checkpointId }, {
        state: "WAITING_FOR_PROVIDER", reasonCode: "session_restore_failed", lastError: restored.detail ?? "restore failed", updatedAt: store.nowMs(),
      });
      await tx.releaseLease(rec.id, input.ownerId, lease.generation);
      await tx.appendEvent({ recoveryId: rec.id, at: store.nowMs(), actor: input.ownerId, fromState: "RESUMING", toState: "WAITING_FOR_PROVIDER",
        reason: "session_restore_failed", evidence: { detail: restored.detail ?? null } });
      return { kind: "restore_failed" as const };
    }
    const attemptId = ids.next();
    await tx.insertExecutionAttempt({
      id: attemptId,
      issueId: rec.sourceIssueId,
      runId: ids.next(),
      agentId: rec.agentId,
      connectionId: rec.connectionId,
      sessionId: restored.sessionId,
      workspaceId: admission.checkpoint.workspace.identity,
      kind: "resume",
      createdAt: store.nowMs(),
    });
    await tx.casRecovery(rec.id, { state: "RESUMING", checkpointId: rec.checkpointId }, {
      state: "RUNNING", reasonCode: "resumed", updatedAt: store.nowMs(),
    });
    await tx.releaseLease(rec.id, input.ownerId, lease.generation);
    await tx.appendEvent({ recoveryId: rec.id, at: store.nowMs(), actor: input.ownerId, fromState: "RESUMING", toState: "RUNNING",
      reason: "resumed_same_task",
      evidence: { taskId: rec.sourceIssueId, agentId: rec.agentId, connectionId: rec.connectionId,
        openCodeSessionId: restored.sessionId, workspacePath: admission.checkpoint.workspace.path } });
    return { kind: "resumed" as const, attemptId, taskId: rec.sourceIssueId, agentId: rec.agentId, connectionId: rec.connectionId,
      sessionId: restored.sessionId, workspacePath: admission.checkpoint.workspace.path, leaseGeneration: lease.generation };
  });

  if (settled.kind === "lost") {
    return { outcome: "busy", recoveryId: input.recoveryId, ownerId: null };
  }
  if (settled.kind === "restore_failed") {
    return { outcome: "no_route", recoveryId: input.recoveryId, retryAtMs: null };
  }
  return {
    outcome: "resumed",
    recoveryId: input.recoveryId,
    originalTaskId: settled.taskId,
    resumedTaskId: settled.taskId,
    executionAttemptId: settled.attemptId,
    sessionId: settled.sessionId,
    workspacePath: settled.workspacePath,
    agentId: settled.agentId,
    connectionId: settled.connectionId,
    leaseGeneration: settled.leaseGeneration,
  };
}

export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

// ---------------------------------------------------------------------------
// Action journal
// ---------------------------------------------------------------------------

export interface ActionIntentInput {
  recoveryId: string;
  actionKey: string;
  toolName: string;
  request: Record<string, unknown>;
  idempotencyKey: string | null;
}

export type IntentResult =
  | { decision: "execute"; actionId: string }
  | { decision: "reuse_result"; actionId: string; result: Record<string, unknown> | null }
  | { decision: "reconcile_first"; actionId: string; status: ActionStatus };

/**
 * Records the intent in a committed transaction BEFORE any external side
 * effect. A repeated key never dispatches twice.
 */
export async function recordActionIntent(
  store: RecoveryStore,
  ids: RecoveryIds,
  input: ActionIntentInput,
): Promise<IntentResult> {
  return store.transaction(async (tx) => {
    const existing = await tx.getAction(input.recoveryId, input.actionKey, true);
    if (existing) {
      if (existing.status === "completed" || existing.status === "reconciled") {
        return { decision: "reuse_result", actionId: existing.id, result: existing.result };
      }
      if (existing.status === "dispatched" || existing.status === "uncertain") {
        return { decision: "reconcile_first", actionId: existing.id, status: existing.status };
      }
      return { decision: "execute", actionId: existing.id };
    }
    const actions = await tx.listActions(input.recoveryId);
    const seq = actions.length + 1;
    const { action } = await tx.insertActionIntent({
      id: ids.next(), recoveryId: input.recoveryId, actionKey: input.actionKey, seq,
      toolName: input.toolName, idempotencyKey: input.idempotencyKey, request: input.request, at: store.nowMs(),
    });
    return { decision: "execute", actionId: action.id };
  });
}

export async function markActionDispatched(store: RecoveryStore, actionId: string): Promise<boolean> {
  return store.transaction(async (tx) => Boolean(await tx.casAction(actionId, ["intended"], { status: "dispatched", dispatchedAt: store.nowMs() })));
}

export async function completeAction(
  store: RecoveryStore,
  actionId: string,
  result: Record<string, unknown>,
): Promise<boolean> {
  return store.transaction(async (tx) => Boolean(await tx.casAction(actionId, ["dispatched", "uncertain"], {
    status: "completed", completedAt: store.nowMs(), result,
  })));
}

export type ReconcileProbe = (action: ActionRow) => Promise<
  { observed: "completed"; result: Record<string, unknown> } |
  { observed: "not_executed" } |
  { observed: "unknown"; detail: string }
>;

/**
 * Reconciles an in-doubt action after a crash. Only a positive probe result
 * completes it; `not_executed` may safely retry; `unknown` stays blocked.
 */
export async function reconcileAction(
  store: RecoveryStore,
  actionId: string,
  probe: ReconcileProbe,
): Promise<{ outcome: "completed" | "safe_to_retry" | "still_uncertain"; action: ActionRow | null }> {
  const action = await store.transaction((tx) => tx.getActionById(actionId));
  if (!action) return { outcome: "still_uncertain", action: null };
  if (action.status === "completed" || action.status === "reconciled") return { outcome: "completed", action };
  const observed = await probe(action);
  return store.transaction(async (tx) => {
    if (observed.observed === "completed") {
      const next = await tx.casAction(actionId, ["dispatched", "uncertain"], {
        status: "reconciled", reconciledAt: store.nowMs(), reconciliation: "observed_completed", result: observed.result,
      });
      return { outcome: "completed" as const, action: next };
    }
    if (observed.observed === "not_executed") {
      const next = await tx.casAction(actionId, ["dispatched", "uncertain"], {
        status: "intended", reconciledAt: store.nowMs(), reconciliation: "observed_not_executed",
      });
      return { outcome: "safe_to_retry" as const, action: next };
    }
    const next = await tx.casAction(actionId, ["dispatched", "uncertain"], {
      status: "uncertain", reconciledAt: store.nowMs(), reconciliation: `unknown: ${observed.detail}`,
    });
    return { outcome: "still_uncertain" as const, action: next };
  });
}

// ---------------------------------------------------------------------------
// Recovery after service restart
// ---------------------------------------------------------------------------

export async function reconcileAfterRestart(
  store: RecoveryStore,
): Promise<{ reclaimed: string[]; stillRunning: string[] }> {
  const now = store.nowMs();
  return store.transaction(async (tx) => {
    const rows = await tx.listRecoveries(["RESUMING", "READY_TO_RESUME", "WAITING_FOR_PROVIDER"]);
    const reclaimed: string[] = [];
    const stillRunning: string[] = [];
    for (const rec of rows) {
      const lease = await tx.getLease(rec.id);
      if (rec.state === "RESUMING") {
        if (lease && lease.expiresAt > now) {
          stillRunning.push(rec.id);
          continue;
        }
        if (lease) await tx.releaseLease(rec.id, lease.ownerId, lease.generation);
        await tx.casRecovery(rec.id, { state: "RESUMING" }, { state: "READY_TO_RESUME", reasonCode: "resume_interrupted", updatedAt: now });
        await tx.appendEvent({ recoveryId: rec.id, at: now, actor: "recovery-worker", fromState: "RESUMING", toState: "READY_TO_RESUME",
          reason: "lease_expired_after_restart" });
        reclaimed.push(rec.id);
      }
    }
    return { reclaimed, stillRunning };
  });
}
