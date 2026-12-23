import { sql } from "drizzle-orm";
import {
  bigint, boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid,
} from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { issues } from "./issues.js";
import { heartbeatRuns } from "./heartbeat_runs.js";
import { toolConnections } from "./tool_access.js";

/**
 * R2-F durable same-task provider pause / resume.
 *
 * One active recovery per source issue (partial unique index). A recovery
 * always points at the original issue; it never creates a replacement.
 * The checkpoint is immutable and content-addressed.
 */
export const providerRecoveries = pgTable(
  "provider_recoveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    sourceIssueId: uuid("source_issue_id").notNull().references(() => issues.id),
    sourceRunId: uuid("source_run_id").references(() => heartbeatRuns.id, { onDelete: "set null" }),
    agentId: uuid("agent_id").notNull().references(() => agents.id),
    connectionId: uuid("connection_id").notNull().references(() => toolConnections.id),
    /** Opaque FLA client reference; never a key or token. */
    flaClientId: text("fla_client_id").notNull(),
    state: text("state").notNull(),
    reasonCode: text("reason_code").notNull(),
    exhaustedAt: timestamp("exhausted_at", { withTimezone: true }).notNull(),
    retryAt: timestamp("retry_at", { withTimezone: true }),
    checkpointId: uuid("checkpoint_id").notNull(),
    checkpointVersion: integer("checkpoint_version").notNull(),
    checkpointHash: text("checkpoint_hash").notNull(),
    attemptCount: integer("attempt_count").notNull().default(0),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => ({
    activeTaskIdx: uniqueIndex("provider_recoveries_active_task_uq")
      .on(table.companyId, table.sourceIssueId)
      .where(sql`${table.state} in ('WAITING_FOR_PROVIDER','READY_TO_RESUME','RESUMING','RUNNING')`),
    companyStateIdx: index("provider_recoveries_company_state_idx").on(table.companyId, table.state),
    agentStateIdx: index("provider_recoveries_agent_state_idx").on(table.agentId, table.state),
    retryIdx: index("provider_recoveries_retry_idx").on(table.retryAt).where(sql`${table.state} = 'WAITING_FOR_PROVIDER'`),
  }),
);

export const providerRecoveryCheckpoints = pgTable(
  "provider_recovery_checkpoints",
  {
    id: uuid("id").primaryKey(),
    recoveryId: uuid("recovery_id").notNull().references(() => providerRecoveries.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    hash: text("hash").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
  },
  (table) => ({
    versionUq: uniqueIndex("provider_recovery_checkpoints_version_uq").on(table.recoveryId, table.version),
    currentIdx: index("provider_recovery_checkpoints_current_idx").on(table.recoveryId, table.version.desc()),
  }),
);

export const providerRecoveryLeases = pgTable(
  "provider_recovery_leases",
  {
    recoveryId: uuid("recovery_id").primaryKey().references(() => providerRecoveries.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").notNull(),
    generation: bigint("generation", { mode: "number" }).notNull().default(1),
    acquiredAt: timestamp("acquired_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => ({
    expiryIdx: index("provider_recovery_leases_expiry_idx").on(table.expiresAt),
  }),
);

export const providerRecoveryEvents = pgTable(
  "provider_recovery_events",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    recoveryId: uuid("recovery_id").notNull().references(() => providerRecoveries.id, { onDelete: "cascade" }),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    actor: text("actor").notNull(),
    fromState: text("from_state"),
    toState: text("to_state").notNull(),
    reason: text("reason").notNull(),
    evidence: jsonb("evidence").$type<Record<string, unknown>>(),
  },
  (table) => ({
    recoveryAtIdx: index("provider_recovery_events_recovery_at_idx").on(table.recoveryId, table.at),
  }),
);

export const providerRecoveryActions = pgTable(  "provider_recovery_actions",
  {
    id: uuid("id").primaryKey(),
    recoveryId: uuid("recovery_id").notNull().references(() => providerRecoveries.id, { onDelete: "cascade" }),
    actionKey: text("action_key").notNull(),
    seq: integer("seq").notNull(),
    toolName: text("tool_name").notNull(),
    idempotencyKey: text("idempotency_key"),
    status: text("status").notNull(),
    request: jsonb("request").$type<Record<string, unknown>>().notNull(),
    result: jsonb("result").$type<Record<string, unknown>>(),
    intentAt: timestamp("intent_at", { withTimezone: true }).notNull(),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    reconciledAt: timestamp("reconciled_at", { withTimezone: true }),
    reconciliation: text("reconciliation"),
  },
  (table) => ({
    actionUq: uniqueIndex("provider_recovery_actions_key_uq").on(table.recoveryId, table.actionKey),
    seqUq: uniqueIndex("provider_recovery_actions_seq_uq").on(table.recoveryId, table.seq),
    uncertainIdx: index("provider_recovery_actions_uncertain_idx").on(table.status).where(sql`${table.status} in ('dispatched','uncertain')`),
  }),
);

/**
 * R2-G: Paperclip-side projection of the FLA Coding Group client identity.
 *
 * Paperclip never stores an FLA credential. This row maps an opaque FLA client
 * reference to the one Paperclip agent it is bound to, so the transactional
 * resume recheck can refuse a revoked client without a network call. It is
 * written only from an authenticated FLA status read (or an owner action),
 * never from a request header.
 */
export const flaClientBindings = pgTable(
  "fla_client_bindings",
  {
    clientId: text("client_id").primaryKey(),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(true),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    scope: text("scope").notNull().default("coding_group"),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    agentIdx: index("fla_client_bindings_agent_idx").on(table.agentId),
  }),
);
