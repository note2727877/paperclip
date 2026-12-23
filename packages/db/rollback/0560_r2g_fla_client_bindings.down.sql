-- Reverse of 0560_r2g_fla_client_bindings.sql. Safe to run more than once.
-- Run BEFORE 0559's down migration (0560 depends on provider_recovery_checkpoints).
-- 1. Restore the original non-deferrable checkpoint -> recovery FK.
ALTER TABLE "provider_recovery_checkpoints" DROP CONSTRAINT IF EXISTS "provider_recovery_checkpoints_recovery_id_provider_recoveries_id_fk";
--> statement-breakpoint
ALTER TABLE "provider_recovery_checkpoints" ADD CONSTRAINT "provider_recovery_checkpoints_recovery_id_provider_recoveries_id_fk" FOREIGN KEY ("recovery_id") REFERENCES "public"."provider_recoveries"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- 2. Drop the client-binding projection.
DROP INDEX IF EXISTS "fla_client_bindings_agent_idx";
--> statement-breakpoint
DROP TABLE IF EXISTS "fla_client_bindings";
