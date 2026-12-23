# R2-D agent connection isolation scripts

These scripts rehearse the agent-exclusive connection migration against a
**copied** Paperclip database. They never touch production.

## Files

- `agent-connection-isolation.mjs` - idempotent provisioning, verification and
  rollback. It refuses the production database names `paperclip`,
  `paperclip_phasec` and `postgres`.
- `agent-connection-isolation.test.mjs` - acceptance for the required isolation
  cases against a copy (no inference, no provider quota).
- `agent-connection-isolation.plan.example.json` - plan shape.

## Plan

```json
{
  "group": "coding",
  "gatewayConnectionId": "<the dedicated FLA AI connection id>",
  "agents": [
    { "agentId": "<coding agent id>", "flaClientId": "<FLA client id>", "flaAgentId": "<coding agent id>" },
    { "agentId": "<another coding agent id>", "credentialSecretId": "<its own FLA client key secret id>", "flaClientId": "<another FLA client id>", "flaAgentId": "<another coding agent id>" }
  ]
}
```

Each agent gets its own `tool_connections` row (a clone of the gateway, policy
`per_agent`, `config.ai.exclusiveAgent = true`), its own active agent grant and
its own `runtime_config.aiConnection` binding. A new agent is a new plan row; no
code change is needed.

`flaClientId` / `flaAgentId` (optional, non-secret) record which FLA client
identity the connection's vault credential belongs to. `flaAgentId` must equal
`agentId`, and no two agents may name the same `flaClientId`. The mapping is
stored in `config.ai.flaClient` and checked by `--verify`; all coding
connections must point at one gateway endpoint (no per-agent FLA installation).

`credentialSecretId` must be a real per-agent FLA client key in a real
deployment. On a disposable test copy only, `--allow-placeholder-credentials`
generates an opaque placeholder reference. No credential value is ever read or
printed.

## Commands

```sh
node scripts/r2d/agent-connection-isolation.mjs --database-url <copy> --plan <plan> --apply --manifest <manifest>
node scripts/r2d/agent-connection-isolation.mjs --database-url <copy> --plan <plan> --verify --manifest <manifest>
node scripts/r2d/agent-connection-isolation.mjs --database-url <copy> --plan <plan> --rollback --manifest <manifest>
node scripts/r2d/agent-connection-isolation.test.mjs --database-url <copy>
```

Rollback restores each previous binding, revokes grants this run created and
archives connections this run created. It never deletes a connection, grant or
task session, so identities and task continuity survive.
