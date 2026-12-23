CREATE TABLE "fla_client_bindings" (
	"client_id" text PRIMARY KEY NOT NULL,
	"agent_id" uuid NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"revoked_at" timestamp with time zone,
	"scope" text DEFAULT 'coding_group' NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "fla_client_bindings" ADD CONSTRAINT "fla_client_bindings_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "fla_client_bindings_agent_idx" ON "fla_client_bindings" USING btree ("agent_id");
--> statement-breakpoint
-- The R2-F pause writes the immutable checkpoint before the recovery row in one
-- transaction. Defer the FK so it is checked at commit instead of per statement.
ALTER TABLE "provider_recovery_checkpoints" DROP CONSTRAINT "provider_recovery_checkpoints_recovery_id_provider_recoveries_id_fk";
--> statement-breakpoint
ALTER TABLE "provider_recovery_checkpoints" ADD CONSTRAINT "provider_recovery_checkpoints_recovery_id_provider_recoveries_id_fk" FOREIGN KEY ("recovery_id") REFERENCES "public"."provider_recoveries"("id") ON DELETE cascade ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;
