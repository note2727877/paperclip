/**
 * R3-H: delivery-queue registration for the provider recovery scheduler.
 *
 * The recovery tick is ordinary durable background work: it joins the existing
 * delivery coordinator, runs one pass at a time in this process, is woken by
 * database work notifications, and stops with the coordinator during shutdown.
 * Cross-process ownership stays with the recovery lease, so two servers running
 * the tick can never create two executions for one task.
 */
import type { Db } from "@paperclipai/db";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { logger } from "../middleware/logger.js";
import {
  createProviderRecoveryScheduler,
  type FlaAvailabilityResolver,
  type ProviderRecoveryScheduler,
} from "./provider-recovery/scheduler.js";

/** Bounded polling when FLA reports no reset time. */
export const PROVIDER_RECOVERY_POLL_MS = 30_000;

export interface ProviderRecoveryWorkOptions {
  resolveAvailability: FlaAvailabilityResolver;
  unknownPollMs?: number;
  leaseTtlMs?: number;
  workerId?: string;
}

export function registerProviderRecoveryWork(
  db: Db,
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  options: ProviderRecoveryWorkOptions,
  canRun: () => boolean = () => true,
) {
  const scheduler: ProviderRecoveryScheduler = createProviderRecoveryScheduler({
    db,
    resolveAvailability: options.resolveAvailability,
    unknownPollMs: options.unknownPollMs ?? PROVIDER_RECOVERY_POLL_MS,
    leaseTtlMs: options.leaseTtlMs,
    workerId: options.workerId,
  });
  let nextDueAt: number | null = null;
  const worker = coordinator.register(DELIVERY_QUEUES.providerRecovery, {
    retryMs: PROVIDER_RECOVERY_POLL_MS,
    run: async () => {
      if (!canRun()) return;
      const result = await scheduler.tick();
      if (result.considered > 0 || result.reconciled.reclaimed.length > 0) {
        logger.info({
          considered: result.considered,
          deferred: result.deferred,
          reclaimed: result.reconciled.reclaimed.length,
          outcomes: result.outcomes.map((outcome) => ({
            recoveryId: outcome.recoveryId, taskId: outcome.taskId,
            outcome: outcome.outcome, detail: outcome.detail ?? null,
          })),
        }, "provider recovery tick");
      }
      nextDueAt = await scheduler.nextDueAt();
    },
    hasPending: async (runAllowed = true) => {
      if (!runAllowed || !canRun()) return false;
      const waiting = await scheduler.hasWaiting();
      nextDueAt = waiting ? await scheduler.nextDueAt() : null;
      return waiting;
    },
    // The coordinator reads this synchronously; it is refreshed by run/hasPending.
    nextRunAt: () => nextDueAt,
  });
  return { ready: worker.ready, wake: worker.wake, stop: worker.stop, scheduler };
}
