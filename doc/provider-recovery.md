# Provider exhaustion: durable same-task pause, checkpoint and resume (R2-F)

When every approved free provider is exhausted, FLA returns a distinguishable
`429 rate_limit_error / free_providers_exhausted`. Paperclip must pause the
existing task, keep everything needed to continue it, and later resume the
**same** task. It must never create a replacement task.

Source of truth: `server/src/services/provider-recovery/`.

## State machine

```
RUNNING (issue in_progress, heartbeat run active)
  -> WAITING_FOR_PROVIDER      exhaustion classified; checkpoint committed; execution released
  -> READY_TO_RESUME          eligibility says an approved free route is available again
  -> RESUMING                 one worker owns the recovery lease and is restoring the session
  -> RUNNING                  same issue, same agent, same session/workspace; new execution attempt
  -> RESOLVED                 execution finished

Side states: BLOCKED_AUTH (grant or FLA client revoked), DENIED (checkpoint/workspace/task
invalid), CANCELLED (task terminal).
```

The issue keeps its id, assignee, agent-scoped connection, FLA client identity,
workspace id/path, git branch/commit and history. Pause clears only
`checkout_run_id` / `execution_run_id`; resume inserts a new `heartbeat_runs`
execution attempt for the same issue.

## Checkpoint (fields A-T)

Immutable, versioned, content-addressed. Stored in
`provider_recovery_checkpoints.payload` with its SHA-256 `hash`.

| Field | Content |
|---|---|
| A | `taskId` - original issue id |
| B | `agentId` |
| C | `connectionId` |
| D | `flaClient` - opaque `clientId` + `agentId` only (never a key) |
| E | `openCodeSessionId` |
| F | `bridgeSessionId` |
| G | `workspace` - absolute path + stable identity |
| H | `repo` - root + identity hash of credential-stripped remotes |
| I | `git` - branch, commit, detached |
| J | `tree` - dirty, staged, modified, untracked |
| K | `fileManifest` - bounded modified/untracked list + truncation flag |
| L | `lastCompletedOperation` |
| M | `currentOperation` - name, status, startedAt |
| N | `completedActions` - journal summaries (result hash only) |
| O | `pendingActions` |
| P | `context` - transcript position, last accepted message id |
| Q | `exhaustion` - classification, code, HTTP status, source |
| R | `exhaustedAt` |
| S | `resetInfo` - retry time and its source (`retry-after`, `body`, `unknown`) |
| T | `checkpoint` version/createdAt + `integrity` SHA-256 |

`validateCheckpointShape` checks schema/version, required fields, the FLA
client-to-agent binding, and rejects secret-looking keys or values. Approval and
credential references live in their existing secure stores; the checkpoint
carries only opaque references.

## Storage and migration

Migration `packages/db/src/migrations/0559_shallow_proemial_gods.sql`
(generated from `packages/db/src/schema/provider_recoveries.ts`):

- `provider_recoveries` - one active row per `(company_id, source_issue_id)`
  via partial unique index over `WAITING_FOR_PROVIDER, READY_TO_RESUME,
  RESUMING, RUNNING`; `source_issue_id` references `issues` (no cascade), so a
  task with recovery evidence cannot be silently deleted.
- `provider_recovery_checkpoints` - unique `(recovery_id, version)`,
  `superseded_at` marks stale checkpoints (never deleted).
- `provider_recovery_leases` - primary key `recovery_id`, `owner_id`,
  monotonically increasing `generation`, `expires_at`.
- `provider_recovery_events` - append-only audit.
- `provider_recovery_actions` - tool-action journal, unique
  `(recovery_id, action_key)` and `(recovery_id, seq)`.

## Exhaustion propagation

```
FLA eligibility gate (R2-C) -> 429 free_providers_exhausted
  -> HTTPS bridge (R1: forwards x-session-id unchanged)
  -> OpenCode (session id in X-Session-Id)
  -> Paperclip OpenCode adapter / agent runner
  -> classifyProviderFailure() -> recordProviderExhaustion()
```

Only `HTTP 429` with `type: rate_limit_error` and
`code: free_providers_exhausted` is exhaustion. A generic 500, a transport
error, an ordinary 429, an auth error, or a malformed body is not. R2-C is the
only eligibility authority; this feature reads its decision and never
re-implements provider selection.

## Ownership and duplicate prevention

- Pause runs in one transaction: re-check task, reject terminal tasks, detect an
  existing active recovery (append `duplicate_exhaustion_ignored`), insert
  checkpoint, insert recovery, append event, release execution. The partial
  unique index is the final fence; a concurrent loser re-reads and reports a
  duplicate.
- Resume acquires `provider_recovery_leases` with a conditional upsert
  (`WHERE owner IS NULL OR expires_at <= now`) and CASes the recovery state in
  the same transaction. Only the generation owner may settle.
- Duplicate resume notifications see `RESUMING`/`RUNNING` and return
  `busy`/`already_resumed`; they never create a second execution attempt.
- A superseded or hash-mismatched checkpoint, a changed workspace identity, a
  missing task or a mismatched agent denies recovery and preserves evidence.

## Resume authorization

Before a lease is granted the worker re-reads, inside the transaction:

1. the task exists, is not done/cancelled, and still belongs to the same agent;
2. the agent's connection grant is active for exactly the checkpoint's connection;
3. the FLA client is enabled, unrevoked and bound to the same agent;
4. the checkpoint is current, not superseded, hash-valid and identity-matched;
5. the workspace path and stable identity match the checkpoint.

A revoked grant or client moves the recovery to `BLOCKED_AUTH`; it never resumes.

## Session continuity

Paperclip's OpenCode adapter already resumes with `--session <id>` only when the
saved `session_params_json.sessionId` matches the execution cwd and target
identity (`packages/adapters/opencode-local/src/server/execute.ts`). R2-F stores
that id in the checkpoint and restores through the same rule. The bridge
forwards `x-session-id` byte-for-byte (R1 source repair), and FLA scopes sticky
sessions by the authenticated client (R2-E), so two agents cannot share a
session key.

## Tool-action journal

Intent is committed before dispatch. A repeated action key returns the stored
result, never a second dispatch. After a crash, `dispatched`/`uncertain`
actions are reconciled by an external probe:

- probe proves completion -> mark reconciled, do not re-execute;
- probe proves it never ran -> safe to retry once;
- probe is inconclusive -> stays `uncertain` and blocks.

This is **not** universal exactly-once. It is exactly-once for tools with an
idempotency key or an observable outcome; otherwise uncertainty is recorded and
a human/next probe must resolve it.

## Restart recovery

`reconcileAfterRestart` reclaims `RESUMING` rows whose lease expired, moving
them back to `READY_TO_RESUME` with an audit event. Live leases are left alone.
The recovery row, checkpoint and journal live in the database, so a runner,
Paperclip, FLA, bridge, OpenCode or worker restart cannot lose them.

## Availability check

`PaperclipProviderAvailability` projects a read-only eligibility read and fails
closed. It never sends inference to check availability. FLA does not yet expose
a read-only eligibility endpoint; until it does, resume should be driven by the
recorded reset time and immediately re-pause on another
`free_providers_exhausted` (same task, no replacement).

## Verification

- Isolated integration workspace: `D:\Paperclip-Runner\isolation\r2f-durable-resume`.
- Harness (`harness/run-tests.ts`): 28 cases including the 22 required
  fault-injection cases, on durable SQLite with separate worker processes,
  real disposable git workspaces and crash points.
- `harness/lib/pg-check.ts`: the generated migration applied to disposable
  Postgres 18, with unique-active, lease CAS, state CAS and rollback checks.
- `server/src/__tests__/provider-recovery.test.ts`: 9 unit tests.

## Server scheduler (R3-H)

`server/src/services/provider-recovery-work.ts` registers the recovery tick on
the existing delivery coordinator (`DELIVERY_QUEUES.providerRecovery`), and
`server/src/index.ts` starts it with the heartbeat scheduler's housekeeping. It
stops with `deliveryWork.stop()` during shutdown. One tick at a time runs per
process; the lease CAS is the cross-process fence.

`server/src/services/provider-recovery/scheduler.ts` composes the existing
store, state machine, FLA availability port, OpenCode session validator and
`ProviderRecoveryService`. Availability credentials are resolved per recovery:
`PAPERCLIP_FLA_AVAILABILITY_URL` plus `PAPERCLIP_FLA_CLIENT_TOKENS` (JSON
`clientId -> token`) or `PAPERCLIP_FLA_AVAILABILITY_TOKEN`. Missing
configuration, an unknown availability response, or a read error all report
"not available", so the task keeps waiting. Set
`PAPERCLIP_PROVIDER_RECOVERY_SCHEDULER_ENABLED=false` to disable the worker.

## Remaining production work

1. Wire the pause into the OpenCode adapter's failure path (the adapter already
   classifies the exhaustion signal and records the recovery session identity).
2. Resolve FLA client credentials from the AI connection vault instead of
   process environment configuration.
3. Board/UI surface and API validators for recovery state.
4. Back up and apply migration 0559, deploy FLA R2-C/R2-E and the R1 bridge.
5. Re-run the R2-F acceptance matrix against the deployed build.
