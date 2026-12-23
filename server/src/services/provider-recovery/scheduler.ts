/**
 * R3-H: server-side wiring for the R2-F/R2-G provider recovery service.
 *
 * This composes the existing pieces - the PostgreSQL recovery store, the
 * durable state machine, the authenticated read-only FLA availability client,
 * the OpenCode session validator and the recovery service - into one object
 * the server lifecycle can start and stop. It is deliberately thin: it adds no
 * recovery semantics of its own.
 *
 * Availability is resolved per recovery, because the FLA credential belongs to
 * one agent/client. A resolver that cannot find a credential returns null; the
 * availability port then reports "unknown", which fails closed and leaves the
 * task waiting.
 */
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { Db } from "@paperclipai/db";
import {
  systemClock,
  type Clock,
  type RecoveryIds,
  type RecoveryRow,
} from "./provider-recovery.js";
import { PaperclipProviderAvailability, type FlaEligibilityPort, type FlaEligibilityReadout } from "./index.js";
import { PostgresRecoveryStore } from "./postgres-store.js";
import { PaperclipOpenCodeSessionStore } from "./opencode-session.js";
import { ProviderRecoveryService } from "./service.js";
import { FlaAvailabilityClient } from "./fla-availability-client.js";

/** Endpoint plus the agent client's own credential. Never persisted or logged. */
export interface FlaAvailabilityTarget {
  baseUrl: string;
  token: string;
}

export type FlaAvailabilityResolver = (input: {
  agentId: string;
  connectionId: string;
  flaClientId: string;
}) => Promise<FlaAvailabilityTarget | null>;

export interface ProviderRecoverySchedulerOptions {
  db: Db;
  resolveAvailability: FlaAvailabilityResolver;
  workerId?: string;
  unknownPollMs?: number;
  leaseTtlMs?: number;
  nowMs?: () => number;
  /** Adapter whose saved session identity the OpenCode resume rule validates. */
  sessionAdapterType?: string;
  ids?: RecoveryIds;
}

/** Unique per process: a restart becomes a new lease owner, never a duplicate. */
export function defaultRecoveryWorkerId(): string {
  return `provider-recovery:${hostname()}:${process.pid}`;
}

export function uuidRecoveryIds(): RecoveryIds {
  return { next: () => randomUUID() };
}

export interface ProviderRecoveryScheduler {
  service: ProviderRecoveryService;
  store: PostgresRecoveryStore;
  tick(): ReturnType<ProviderRecoveryService["tick"]>;
  waiting(): Promise<RecoveryRow[]>;
  hasWaiting(): Promise<boolean>;
  /** Earliest durable deadline, or null when nothing is waiting. */
  nextDueAt(): Promise<number | null>;
}

export function createProviderRecoveryScheduler(options: ProviderRecoverySchedulerOptions): ProviderRecoveryScheduler {
  const clock: Clock = options.nowMs ? { nowMs: options.nowMs } : systemClock;
  const store = new PostgresRecoveryStore(options.db, clock);
  const sessionStore = new PaperclipOpenCodeSessionStore(options.db);
  const unknownPollMs = options.unknownPollMs ?? 30_000;

  const availability = new PaperclipProviderAvailability({
    async read(input): Promise<FlaEligibilityReadout> {
      const target = await options.resolveAvailability(input);
      if (!target) {
        // No credential is not evidence of a free route: stay waiting.
        return { approvedFreeRouteAvailable: false, retryAtMs: null, detail: "fla_availability_unconfigured" };
      }
      return new FlaAvailabilityClient({ baseUrl: target.baseUrl, token: target.token }).read(input);
    },
  } satisfies FlaEligibilityPort, clock.nowMs);

  const service = new ProviderRecoveryService({
    store,
    ids: options.ids ?? uuidRecoveryIds(),
    availability,
    sessions: { restore: (checkpoint) => sessionStore.restore(checkpoint, options.sessionAdapterType) },
    workerId: options.workerId ?? defaultRecoveryWorkerId(),
    unknownPollMs,
    leaseTtlMs: options.leaseTtlMs,
  });

  const waiting = () => service.waiting();

  return {
    service,
    store,
    tick: () => service.tick(),
    waiting,
    async hasWaiting() {
      return (await waiting()).length > 0;
    },
    async nextDueAt() {
      const rows = await waiting();
      if (rows.length === 0) return null;
      const now = clock.nowMs();
      const deadlines = rows.map((row) => {
        if (row.state === "READY_TO_RESUME") return now;
        if (row.retryAt != null) return row.retryAt;
        // No authoritative reset: bounded polling, matching the service.
        return Math.max(row.updatedAt, now) + unknownPollMs;
      });
      return Math.min(...deadlines);
    },
  };
}
