-- Reverse of 0559_shallow_proemial_gods.sql. Safe to run more than once.
-- Run AFTER 0560's down migration. Child tables are dropped before the parent.
DROP TABLE IF EXISTS "provider_recovery_actions";
--> statement-breakpoint
DROP TABLE IF EXISTS "provider_recovery_checkpoints";
--> statement-breakpoint
DROP TABLE IF EXISTS "provider_recovery_events";
--> statement-breakpoint
DROP TABLE IF EXISTS "provider_recovery_leases";
--> statement-breakpoint
DROP TABLE IF EXISTS "provider_recoveries";
