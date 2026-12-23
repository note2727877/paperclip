# Provider-recovery migrations: order and rollback

Forward order (matches `meta/_journal.json` idx 558-560):

1. `0558_fresh_whirlwind.sql` - partial unique index `connection_grants_active_agent_per_connection_uq`.
2. `0559_shallow_proemial_gods.sql` - provider recovery tables (`provider_recoveries`,
   `provider_recovery_checkpoints`, `provider_recovery_actions`, `provider_recovery_events`,
   `provider_recovery_leases`) and their FKs/indexes.
3. `0560_r2g_fla_client_bindings.sql` - `fla_client_bindings` projection and the deferred
   checkpoint -> recovery FK.

Rollback order is the exact reverse:

1. `0560_r2g_fla_client_bindings.down.sql`
2. `0559_shallow_proemial_gods.down.sql`
3. `0558_fresh_whirlwind.down.sql`

Each file is idempotent (`IF EXISTS`). Rolling back 0559 destroys recovery history, so only do
it on a verified backup or a disposable mirror. 0558 can be rolled back independently.
