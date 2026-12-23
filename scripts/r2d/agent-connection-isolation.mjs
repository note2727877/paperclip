#!/usr/bin/env node
/**
 * R2-D agent connection isolation migration.
 *
 * Provisions one dedicated AI connection per coding agent using the native
 * Paperclip mechanisms:
 *   - tool_connections.credential_policy = 'per_agent'
 *   - connection_grants.kind = 'agent' + subject_agent_id
 *   - agents.runtime_config.aiConnection = { mode: 'agent', connectionId, grantId }
 *
 * The script only touches the database given by --database-url. It must be run
 * against a verified COPY first. It never prints credential references or
 * secret values.
 *
 * Usage:
 *   node agent-connection-isolation.mjs --database-url <url> --plan <file> --apply [--allow-placeholder-credentials] [--manifest <file>]
 *   node agent-connection-isolation.mjs --database-url <url> --plan <file> --verify [--manifest <file>]
 *   node agent-connection-isolation.mjs --database-url <url> --plan <file> --rollback [--manifest <file>]
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
function loadPg() {
  const pnpm = path.join(repoRoot, "node_modules", ".pnpm");
  const dir = fs.readdirSync(pnpm).find((name) => name.startsWith("pg@"));
  if (!dir) throw new Error("pg is not installed");
  return require(path.join(pnpm, dir, "node_modules", "pg"));
}
const pg = loadPg();

const EXCLUSIVE_UID_PREFIX = "ai-r2d-agent-";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (["apply", "verify", "rollback", "allow-placeholder-credentials", "help"].includes(key)) {
      out[key] = true;
    } else {
      const value = argv[++i];
      if (value === undefined) throw new Error(`Missing value for --${key}`);
      out[key] = value;
    }
  }
  return out;
}

function required(args, key) {
  if (!args[key]) throw new Error(`--${key} is required`);
  return args[key];
}

function manifestPath(args, planPath) {
  return args.manifest ? path.resolve(args.manifest) : path.resolve(`${planPath}.manifest.json`);
}

function readManifest(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
}

function writeManifest(file, manifest) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
}

function log(line) {
  process.stdout.write(`${line}\n`);
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

function sameJson(left, right) {
  return JSON.stringify(canonical(left ?? null)) === JSON.stringify(canonical(right ?? null));
}

function fail(message) {
  const error = new Error(message);
  error.userMessage = true;
  throw error;
}

async function audit(client, { companyId, connectionId, action, reasonCode, details }) {
  await client.query(
    `insert into tool_access_audit_events
       (company_id, connection_id, actor_type, actor_id, action, outcome, reason_code, details)
     values ($1, $2, 'system', 'r2d-migration', $3, 'success', $4, $5::jsonb)`,
    [companyId, connectionId, action, reasonCode, JSON.stringify(details)],
  );
}

async function loadPlan(file) {
  const plan = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!plan.group || !plan.gatewayConnectionId || !Array.isArray(plan.agents) || plan.agents.length === 0) {
    fail("Plan needs group, gatewayConnectionId and a non-empty agents array");
  }
  const seen = new Set();
  const seenFlaClients = new Set();
  for (const entry of plan.agents) {
    if (!entry.agentId) fail("Every plan entry needs agentId");
    if (seen.has(entry.agentId)) fail(`Duplicate agentId in plan: ${entry.agentId}`);
    seen.add(entry.agentId);
    if (entry.flaClientId !== undefined) {
      if (typeof entry.flaClientId !== "string" || !entry.flaClientId.trim()) {
        fail(`flaClientId must be a non-empty string for ${entry.agentId}`);
      }
      if (seenFlaClients.has(entry.flaClientId)) fail(`Duplicate flaClientId in plan: ${entry.flaClientId}`);
      seenFlaClients.add(entry.flaClientId);
    }
    if (entry.flaAgentId !== undefined && entry.flaAgentId !== entry.agentId) {
      fail(`flaAgentId ${entry.flaAgentId} does not match agentId ${entry.agentId}; a FLA client may belong to only one Paperclip agent`);
    }
  }
  return plan;
}

async function apply(client, plan, args, manifestFile) {
  const manifest = readManifest(manifestFile) ?? {
    version: 1,
    runId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    group: plan.group,
    planHash: crypto.createHash("sha256").update(JSON.stringify(plan)).digest("hex"),
    agents: {},
  };
  await client.query("begin");
  try {
    const { rows: [gateway] } = await client.query(
      "select * from tool_connections where company_id = (select company_id from tool_connections where id = $1) and id = $1",
      [plan.gatewayConnectionId],
    );
    if (!gateway) fail("Gateway connection not found");
    if (gateway.connection_purpose !== "ai") fail("Gateway connection is not an AI connection");
    const metadata = gateway.config?.ai ?? {};
    if (!metadata.provider || !metadata.method) fail("Gateway connection has no AI provider metadata");

    const seenConnections = new Set();
    const seenGrants = new Set();
    for (const entry of plan.agents) {
      const { rows: [agent] } = await client.query(
        "select id, company_id, name, status, runtime_config from agents where id = $1",
        [entry.agentId],
      );
      if (!agent) fail(`Agent not found: ${entry.agentId}`);
      if (agent.company_id !== gateway.company_id) fail(`Agent ${agent.name} is outside the gateway company`);
      if (agent.status === "terminated") fail(`Agent ${agent.name} is terminated`);

      const uid = `${EXCLUSIVE_UID_PREFIX}${agent.id}`;
      let { rows: [connection] } = await client.query(
        "select * from tool_connections where company_id = $1 and uid = $2",
        [gateway.company_id, uid],
      );
      let createdConnection = false;
      let mappingChanged = false;
      if (!connection) {
        const placeholderSecretId = crypto.randomUUID();
        const secretId = entry.credentialSecretId ?? (args["allow-placeholder-credentials"] ? placeholderSecretId : null);
        if (!secretId) fail(`No credentialSecretId for ${agent.name}; refusing to invent one outside a test copy`);
        const config = structuredClone(gateway.config);
        config.ai = { ...(config.ai ?? {}), exclusiveAgent: true };
        // Non-secret mapping metadata: which FLA client identity this
        // Paperclip connection uses. The credential itself stays in the vault.
        if (entry.flaClientId) config.ai.flaClient = { clientId: entry.flaClientId, agentId: agent.id };
        ({ rows: [connection] } = await client.query(
          `insert into tool_connections
             (company_id, application_id, name, transport, status, enabled, config, credential_refs,
              health_status, connection_kind, transport_config, credential_secret_refs, uid, ownership,
              auth_kind, credential_policy, credential_source, connection_purpose, created_by_user_id)
           values ($1,$2,$3,$4,'active',true,$5::jsonb,'[]'::jsonb,'ok',$6,$7::jsonb,$8::jsonb,$9,'customer',$10,'per_agent','paperclip_vault','ai','r2d-migration')
           returning *`,
          [
            gateway.company_id, gateway.application_id,
            entry.connectionName ?? `${gateway.name} [${agent.name}]`,
            gateway.transport, JSON.stringify(config), gateway.connection_kind,
            JSON.stringify(gateway.transport_config ?? {}),
            JSON.stringify([{ secretId, configPath: "ai.credential", required: true, versionSelector: "latest" }]),
            uid, gateway.auth_kind,
          ],
        ));
        createdConnection = true;
      } else if (connection.credential_policy !== "per_agent") {
        fail(`Existing connection ${connection.id} is not per_agent`);
      } else if (entry.flaClientId) {
        const mapped = connection.config?.ai?.flaClient;
        if (mapped && mapped.agentId !== agent.id) {
          fail(`Connection ${connection.id} is already mapped to FLA client of another agent`);
        }
        if (!sameJson(mapped, { clientId: entry.flaClientId, agentId: agent.id })) {
          await client.query(
            "update tool_connections set config = jsonb_set(config, '{ai,flaClient}', $2::jsonb, true), updated_at = now() where id = $1",
            [connection.id, JSON.stringify({ clientId: entry.flaClientId, agentId: agent.id })],
          );
          connection.config = {
            ...connection.config,
            ai: { ...(connection.config?.ai ?? {}), flaClient: { clientId: entry.flaClientId, agentId: agent.id } },
          };
          mappingChanged = true;
        }
      }
      if (seenConnections.has(connection.id)) fail("Two plan agents resolved to the same connection");
      seenConnections.add(connection.id);

      const { rows: grants } = await client.query(
        "select id, kind, subject_agent_id, status from connection_grants where company_id = $1 and connection_id = $2 order by created_at",
        [gateway.company_id, connection.id],
      );
      const activeAgentGrants = grants.filter((grant) => grant.kind === "agent" && grant.status === "active");
      if (activeAgentGrants.some((grant) => grant.subject_agent_id !== agent.id)) {
        fail(`Connection ${connection.id} already belongs to another agent`);
      }
      let grant = activeAgentGrants[0];
      let createdGrant = false;
      if (!grant) {
        ({ rows: [grant] } = await client.query(
          `insert into connection_grants
             (company_id, connection_id, kind, subject_user_id, subject_agent_id, credential_secret_refs,
              status, is_default, created_by_user_id)
           values ($1,$2,'agent',null,$3,$4::jsonb,'active',false,'r2d-migration')
           returning id, kind, subject_agent_id, status`,
          [gateway.company_id, connection.id, agent.id, JSON.stringify(connection.credential_secret_refs)],
        ));
        createdGrant = true;
      }
      if (seenGrants.has(grant.id)) fail("Two plan agents resolved to the same grant");
      seenGrants.add(grant.id);

      const { rows: [install] } = await client.query(
        "select id from tool_connection_installs where company_id = $1 and connection_id = $2 and target_type = 'agent' and target_id = $3",
        [gateway.company_id, connection.id, agent.id],
      );
      let createdInstall = false;
      if (!install) {
        await client.query(
          `insert into tool_connection_installs (company_id, connection_id, target_type, target_id, created_by_user_id)
           values ($1,$2,'agent',$3,'r2d-migration')`,
          [gateway.company_id, connection.id, agent.id],
        );
        createdInstall = true;
      }

      const previousBinding = agent.runtime_config?.aiConnection ?? null;
      const nextBinding = {
        mode: "agent", method: metadata.method, provider: metadata.provider,
        connectionId: connection.id, grantId: grant.id,
      };
      const changed = !sameJson(previousBinding, nextBinding);
      if (changed) {
        await client.query(
          "update agents set runtime_config = jsonb_set(runtime_config, '{aiConnection}', $2::jsonb, true), updated_at = now() where id = $1",
          [agent.id, JSON.stringify(nextBinding)],
        );
      }
      if (!manifest.agents[agent.id]) {
        const { rows: [{ count }] } = await client.query("select count(*)::int as count from agent_task_sessions where agent_id = $1", [agent.id]);
        manifest.agents[agent.id] = {
          beforeBinding: previousBinding,
          beforeTaskSessionCount: count,
          connectionId: connection.id,
          grantId: grant.id,
          flaClientId: entry.flaClientId ?? null,
          createdConnection,
          createdGrant,
          createdInstall,
        };
      }
      if (createdConnection || createdGrant || createdInstall || changed || mappingChanged) {
        await audit(client, {
          companyId: gateway.company_id, connectionId: connection.id,
          action: "agent_connection_isolation.provisioned",
          reasonCode: plan.group,
          details: { agentId: agent.id, grantId: grant.id, flaClientId: entry.flaClientId ?? null, createdConnection, createdGrant, createdInstall, rebinding: changed, flaMapping: mappingChanged },
        });
      }
      log(`agent ${agent.id} -> connection ${connection.id} grant ${grant.id} changed=${createdConnection || createdGrant || createdInstall || changed || mappingChanged}`);
    }
    await client.query("commit");
    writeManifest(manifestFile, manifest);
    log(`manifest written to ${manifestFile}`);
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
}

async function verify(client, plan, manifestFile) {
  const checks = [];
  const add = (name, ok, detail = "") => checks.push({ name, ok, detail });
  const manifest = readManifest(manifestFile);
  const { rows: [gateway] } = await client.query("select company_id from tool_connections where id = $1", [plan.gatewayConnectionId]);
  add("gateway connection exists", Boolean(gateway));
  const connections = [];
  const grants = [];
  const flaClients = [];
  const gatewayEndpoints = new Set();
  const agentIds = plan.agents.map((entry) => entry.agentId);
  for (const entry of plan.agents) {
    const { rows: [agent] } = await client.query("select id, name, status, runtime_config from agents where id = $1", [entry.agentId]);
    add(`agent ${entry.agentId} exists`, Boolean(agent));
    if (!agent) continue;
    add(`agent ${agent.name} not terminated`, agent.status !== "terminated");
    const binding = agent.runtime_config?.aiConnection;
    add(`agent ${agent.name} binding mode agent`, binding?.mode === "agent");
    add(`agent ${agent.name} binding has connection and grant`, Boolean(binding?.connectionId && binding?.grantId));
    const { rows: [connection] } = await client.query("select * from tool_connections where id = $1 and company_id = $2", [binding?.connectionId, gateway.company_id]);
    add(`agent ${agent.name} connection exists`, Boolean(connection));
    if (connection) {
      connections.push(connection.id);
      add(`agent ${agent.name} connection per_agent`, connection.credential_policy === "per_agent");
      add(`agent ${agent.name} connection exclusive`, connection.config?.ai?.exclusiveAgent === true);
      const flaClient = connection.config?.ai?.flaClient;
      if (entry.flaClientId) {
        add(`agent ${agent.name} uses its own FLA client`, flaClient?.clientId === entry.flaClientId);
        add(`agent ${agent.name} FLA client bound to this agent`, flaClient?.agentId === agent.id);
        if (flaClient?.clientId) flaClients.push(flaClient.clientId);
      }
      const baseUrl = connection.config?.ai?.routing?.baseUrl;
      if (baseUrl) gatewayEndpoints.add(baseUrl);
    }
    const { rows: [grant] } = await client.query("select * from connection_grants where id = $1 and company_id = $2", [binding?.grantId, gateway.company_id]);
    add(`agent ${agent.name} grant exists`, Boolean(grant));
    if (grant) {
      grants.push(grant.id);
      add(`agent ${agent.name} grant is agent kind`, grant.kind === "agent");
      add(`agent ${agent.name} grant subject is exact`, grant.subject_agent_id === agent.id);
      add(`agent ${agent.name} grant active`, grant.status === "active");
      add(`agent ${agent.name} grant on bound connection`, grant.connection_id === binding?.connectionId);
      const { rows: [{ count }] } = await client.query("select count(*)::int as count from connection_grants where connection_id = $1 and kind = 'agent' and status = 'active'", [binding.connectionId]);
      add(`agent ${agent.name} connection has exactly one active agent grant`, count === 1);
      const { rows: [{ count: delegated }] } = await client.query("select count(*)::int as count from connection_grant_delegations where grant_id = $1", [grant.id]);
      add(`agent ${agent.name} grant has no delegations`, delegated === 0);
      const { rows: [{ count: installs }] } = await client.query("select count(*)::int as count from tool_connection_installs where connection_id = $1 and target_type = 'agent' and target_id = $2", [binding.connectionId, agent.id]);
      add(`agent ${agent.name} has an agent install`, installs === 1);
      const { rows: [{ count: org }] } = await client.query("select count(*)::int as count from connection_grants where connection_id = $1 and kind = 'organization'", [binding.connectionId]);
      add(`agent ${agent.name} connection has no organization grant`, org === 0);
    }
    if (manifest?.agents?.[agent.id]) {
      const { rows: [{ count }] } = await client.query("select count(*)::int as count from agent_task_sessions where agent_id = $1", [agent.id]);
      add(`agent ${agent.name} task sessions preserved`, count === manifest.agents[agent.id].beforeTaskSessionCount);
    }
  }
  add("every agent has a distinct connection", new Set(connections).size === connections.length);
  add("every agent has a distinct grant", new Set(grants).size === grants.length);
  add("every agent has a distinct FLA client", new Set(flaClients).size === flaClients.length);
  add("all agents share one FLA gateway endpoint (no per-agent installation)", gatewayEndpoints.size <= 1, [...gatewayEndpoints].join(","));
  for (const connectionId of connections) {
    const { rows } = await client.query(
      "select distinct subject_agent_id from connection_grants where connection_id = $1 and kind = 'agent' and status = 'active' and subject_agent_id is not null",
      [connectionId],
    );
    add(`connection ${connectionId} is not shared`, rows.length === 1 && agentIds.includes(rows[0].subject_agent_id));
  }
  const { rows: outsiders } = await client.query(
    `select distinct a.id, a.name from agents a
       join connection_grants g on g.subject_agent_id = a.id
      where g.connection_id = any($1::uuid[]) and g.status = 'active' and not (a.id = any($2::uuid[]))`,
    [connections, agentIds],
  );
  add("no agent outside the plan has access", outsiders.length === 0, outsiders.map((row) => row.name).join(","));
  const { rows: delegatedOutsiders } = await client.query(
    "select count(*)::int as count from connection_grant_delegations where grant_id = any($1::uuid[])",
    [grants],
  );
  add("no delegated sharing", delegatedOutsiders[0].count === 0);

  let failed = 0;
  for (const check of checks) {
    if (!check.ok) failed += 1;
    log(`${check.ok ? "PASS" : "FAIL"} ${check.name}${check.detail ? ` (${check.detail})` : ""}`);
  }
  log(`${checks.length - failed}/${checks.length} checks passed`);
  if (failed > 0) process.exitCode = 1;
}

async function rollback(client, plan, manifestFile) {
  const manifest = readManifest(manifestFile);
  if (!manifest) fail("No manifest to roll back");
  await client.query("begin");
  try {
    for (const [agentId, record] of Object.entries(manifest.agents)) {
      const { rows: [agent] } = await client.query("select runtime_config from agents where id = $1", [agentId]);
      if (!agent) continue;
      const current = agent.runtime_config?.aiConnection ?? null;
      if (sameJson(current, record.beforeBinding)) continue;
      await client.query(
        `update agents set runtime_config = case when $2::jsonb is null then runtime_config - 'aiConnection'
           else jsonb_set(runtime_config, '{aiConnection}', $2::jsonb, true) end, updated_at = now() where id = $1`,
        [agentId, record.beforeBinding === null ? null : JSON.stringify(record.beforeBinding)],
      );
      if (record.createdGrant) {
        await client.query(
          "update connection_grants set status = 'revoked', revoked_at = now(), updated_at = now() where id = $1 and status = 'active'",
          [record.grantId],
        );
      }
      if (record.createdConnection) {
        await client.query(
          "update tool_connections set status = 'archived', enabled = false, updated_at = now() where id = $1 and status <> 'archived'",
          [record.connectionId],
        );
      }
      if (record.createdInstall) {
        await client.query(
          "delete from tool_connection_installs where connection_id = $1 and target_type = 'agent' and target_id = $2",
          [record.connectionId, agentId],
        );
      }
      const { rows: [{ company_id }] } = await client.query("select company_id from agents where id = $1", [agentId]);
      await audit(client, {
        companyId: company_id, connectionId: record.connectionId,
        action: "agent_connection_isolation.rolled_back",
        reasonCode: manifest.group,
        details: { agentId, grantId: record.grantId, createdConnection: record.createdConnection, createdGrant: record.createdGrant },
      });
      log(`rolled back agent ${agentId}`);
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    log("See the file header for usage.");
    return;
  }
  const databaseUrl = required(args, "database-url");
  const planFile = path.resolve(required(args, "plan"));
  const plan = await loadPlan(planFile);
  const manifestFile = manifestPath(args, planFile);
  const client = new pg.Client({ connectionString: databaseUrl });
  // A copy is mandatory: refuse the known production database names.
  const dbName = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ""));
  if (["paperclip", "paperclip_phasec"].includes(dbName) && !args["allow-placeholder-credentials"]) {
    fail(`Refusing to mutate database "${dbName}"; point --database-url at a verified copy`);
  }
  await client.connect();
  try {
    if (args.apply) await apply(client, plan, args, manifestFile);
    else if (args.verify) await verify(client, plan, manifestFile);
    else if (args.rollback) await rollback(client, plan, manifestFile);
    else fail("Choose one of --apply, --verify or --rollback");
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  process.stderr.write(`error: ${error.userMessage ? error.message : error.stack}\n`);
  process.exitCode = 1;
});
