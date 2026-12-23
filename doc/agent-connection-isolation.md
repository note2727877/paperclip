# Agent connection isolation (R2-D)

An AI connection can be dedicated to exactly one agent. The native primitives are
`tool_connections.credential_policy = 'per_agent'`, `connection_grants.kind = 'agent'`
with `subject_agent_id`, and `agents.runtime_config.aiConnection` with
`mode: 'agent'`.

## Invariants

1. A `per_agent` AI connection resolves only for the exact subject agent of its
   one active agent grant. Organization and user grants are never a fallback,
   in any binding mode.
2. An agent grant never authorizes a connection whose policy is not
   `per_agent`.
3. Missing agent identity is denied for a `per_agent` connection.
4. A connection has at most one active agent grant (database partial unique
   index `connection_grants_active_agent_per_connection_uq`).
5. A connection marked `config.ai.exclusiveAgent = true` ignores grant
   delegations and cannot be shared through the shared-agents endpoint.
6. A new agent receives no connection automatically: access exists only when an
   operator provisions an agent grant and binding.

## Provisioning

`scripts/r2d/agent-connection-isolation.mjs` applies a declarative plan
(`--plan`), verifies it (`--verify`) and reverses it (`--rollback`). It is
idempotent and writes a manifest with the previous bindings. It refuses the
production database names. Run it against a verified copy first.

Each plan agent gets its own `tool_connections` row, its own active agent grant
and its own binding. The row is a clone of the shared gateway (same endpoint and
provider) with `per_agent` policy and `exclusiveAgent: true`. The credential
reference on the clone is a placeholder unless the plan supplies a real
`credentialSecretId`; a real deployment must issue a separate FLA client key
through the supported secret API.

## FLA client identity mapping (R2-E)

The credential behind each dedicated connection is the agent's own FreeLLMAPI
client key (`sk-ag-...`, managed by FLA's Coding Group agent-client admin). The
plan records the non-secret mapping so it can be audited and verified:

```json
{ "agentId": "<agent>", "flaClientId": "<FLA client id>", "flaAgentId": "<agent>" }
```

- `flaAgentId` must equal `agentId`: a FLA client belongs to exactly one
  Paperclip agent.
- No two agents may name the same `flaClientId`.
- The mapping is stored in `config.ai.flaClient` and checked by `--verify`.
- All coding connections must use the same FLA gateway endpoint; a FLA client is
  an identity on the one gateway, never a separate FLA installation.
- The secret itself stays in the vault and is referenced only by
  `credentialSecretId`; the mapping contains no credential material.

## Boundaries

Separate Paperclip connection records isolate *Paperclip grant identity* only.
They do not create separate FreeLLMAPI upstream accounts, provider credentials
or quota pools. FreeLLMAPI keeps one set of upstream provider keys and one
active routing profile per instance. See the R2-B/R2-C reports.
