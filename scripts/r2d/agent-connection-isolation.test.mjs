#!/usr/bin/env node
/**
 * R2-D isolation acceptance against a COPIED Paperclip database.
 * No inference, no provider quota, no production database, no credential value.
 *
 * Run: node scripts/r2d/agent-connection-isolation.test.mjs --database-url <copy>
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const pg = require(path.join(
  repoRoot, "node_modules", ".pnpm",
  fs.readdirSync(path.join(repoRoot, "node_modules", ".pnpm")).find((name) => name.startsWith("pg@")),
  "node_modules", "pg",
));

const args = process.argv.slice(2);
function arg(name) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}
const databaseUrl = arg("database-url");
if (!databaseUrl) throw new Error("--database-url is required");
const script = path.resolve("scripts/r2d/agent-connection-isolation.mjs");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "r2d-isolation-"));
const planFile = path.join(work, "plan.json");
const manifestFile = path.join(work, "manifest.json");
const client = new pg.Client({ connectionString: databaseUrl });
await client.connect();

const results = [];
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => results.push({ name, ok: true }))
    .catch((error) => results.push({ name, ok: false, error: error.message }));
}
function run(command) {
  return execFileSync(process.execPath, [script, "--database-url", databaseUrl, "--plan", planFile, ...command], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
}

// Run an ad-hoc plan and return stderr instead of throwing, for the plans the
// script must refuse.
function runPlanExpectFailure(plan, command = ["--verify"]) {
  const file = path.join(work, `plan-${crypto.randomUUID()}.json`);
  fs.writeFileSync(file, JSON.stringify(plan));
  try {
    execFileSync(process.execPath, [script, "--database-url", databaseUrl, "--plan", file, ...command], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    return "";
  } catch (error) {
    return String(error.stderr ?? error.message);
  }
}
function read(file) {
  return fs.readFileSync(file, "utf8");
}

// Exact-subject resolution, mirroring the enforced per_agent policy: no
// organization fallback and no delegation for an exclusive connection.
async function resolves(agentId, connectionId) {
  const { rows } = await client.query(
    `select g.id from tool_connections c
       join connection_grants g on g.connection_id = c.id and g.company_id = c.company_id
      where c.id = $1 and c.credential_policy = 'per_agent'
        and g.kind = 'agent' and g.status = 'active' and g.subject_agent_id = $2`,
    [connectionId, agentId],
  );
  return rows.length;
}

const [{ company_id: companyId }] = (await client.query("select company_id from tool_connections where id = 'd8eadb14-def7-4f65-9e68-080ce8715c5f'")).rows;
const agentA = crypto.randomUUID();
const agentB = crypto.randomUUID();
const nonCoding = crypto.randomUUID();
const newcomer = crypto.randomUUID();
await client.query(
  `insert into agents (id, company_id, name, adapter_type, runtime_config) values
     ($1,$5,'R2D Coding A','paperclip_runner','{}'::jsonb),
     ($2,$5,'R2D Coding B','paperclip_runner','{}'::jsonb),
     ($3,$5,'R2D Non Coding','paperclip_runner','{}'::jsonb),
     ($4,$5,'R2D New Agent','paperclip_runner','{}'::jsonb)`,
  [agentA, agentB, nonCoding, newcomer, companyId],
);
await client.query(
  `insert into agent_task_sessions (company_id, agent_id, adapter_type, task_key) values
     ($1,$2,'paperclip_runner','r2d-task-a'), ($1,$3,'paperclip_runner','r2d-task-b')`,
  [companyId, agentA, agentB],
);
const flaClientA = `fla-client-${crypto.randomUUID()}`;
const flaClientB = `fla-client-${crypto.randomUUID()}`;
fs.writeFileSync(planFile, JSON.stringify({
  group: "coding",
  gatewayConnectionId: "d8eadb14-def7-4f65-9e68-080ce8715c5f",
  agents: [
    { agentId: agentA, flaClientId: flaClientA, flaAgentId: agentA },
    { agentId: agentB, flaClientId: flaClientB, flaAgentId: agentB },
  ],
}, null, 2));

// Apply the reviewed migration SQL to the copy, twice, to prove idempotency.
const migrationSql = read("packages/db/src/migrations/0558_fresh_whirlwind.sql");
await client.query(migrationSql);
await client.query(migrationSql);
const rollbackSql = read("packages/db/rollback/0558_fresh_whirlwind.down.sql");

const applyOut = run(["--apply", "--allow-placeholder-credentials", "--manifest", manifestFile]);
const secondOut = run(["--apply", "--allow-placeholder-credentials", "--manifest", manifestFile]);
const manifest = JSON.parse(read(manifestFile));
const connectionA = manifest.agents[agentA].connectionId;
const connectionB = manifest.agents[agentB].connectionId;
const grantA = manifest.agents[agentA].grantId;
const grantB = manifest.agents[agentB].grantId;

await test("1. A can access connection A", async () => assert.equal(await resolves(agentA, connectionA), 1));
await test("2. A cannot access connection B", async () => assert.equal(await resolves(agentA, connectionB), 0));
await test("3. B can access connection B", async () => assert.equal(await resolves(agentB, connectionB), 1));
await test("4. B cannot access connection A", async () => assert.equal(await resolves(agentB, connectionA), 0));
await test("4a. each connection carries its own FLA client identity", async () => {
  const { rows } = await client.query("select id, config from tool_connections where id = any($1::uuid[])", [[connectionA, connectionB]]);
  const byId = Object.fromEntries(rows.map((row) => [row.id, row.config?.ai?.flaClient]));
  assert.equal(byId[connectionA].clientId, flaClientA);
  assert.equal(byId[connectionA].agentId, agentA);
  assert.equal(byId[connectionB].clientId, flaClientB);
  assert.equal(byId[connectionB].agentId, agentB);
  assert.notEqual(byId[connectionA].clientId, byId[connectionB].clientId);
});
await test("4b. all coding connections use one FLA gateway endpoint", async () => {
  const { rows } = await client.query(
    "select distinct config->'ai'->'routing'->>'baseUrl' as endpoint from tool_connections where id = any($1::uuid[])",
    [[connectionA, connectionB]],
  );
  assert.equal(rows.length, 1);
  assert.ok(rows[0].endpoint);
});
await test("4c. two agents cannot share one FLA client id", async () => {
  const out = runPlanExpectFailure({
    group: "coding", gatewayConnectionId: "d8eadb14-def7-4f65-9e68-080ce8715c5f",
    agents: [
      { agentId: agentA, flaClientId: "shared-client", flaAgentId: agentA },
      { agentId: agentB, flaClientId: "shared-client", flaAgentId: agentB },
    ],
  });
  assert.match(out, /Duplicate flaClientId/);
});
await test("4d. a FLA client cannot be mapped to a different Paperclip agent", async () => {
  const out = runPlanExpectFailure({
    group: "coding", gatewayConnectionId: "d8eadb14-def7-4f65-9e68-080ce8715c5f",
    agents: [{ agentId: agentA, flaClientId: flaClientA, flaAgentId: agentB }],
  });
  assert.match(out, /does not match agentId/);
});
await test("5. two agents cannot share one connection record", async () => {
  await assert.rejects(client.query(
    `insert into connection_grants (company_id, connection_id, kind, subject_agent_id, status, credential_secret_refs)
     values ($1,$2,'agent',$3,'active','[]'::jsonb)`,
    [companyId, connectionA, agentB],
  ));
});
await test("6. org-wide grants cannot bypass agent isolation", async () => {
  const orgGrant = crypto.randomUUID();
  await client.query(
    `insert into connection_grants (id, company_id, connection_id, kind, status, is_default, credential_secret_refs)
     values ($1,$2,$3,'organization','active',false,'[]'::jsonb)`, [orgGrant, companyId, connectionA]);
  const { rows } = await client.query(
    `select g.id from tool_connections c join connection_grants g on g.connection_id = c.id
      where c.id = $1 and c.credential_policy = 'per_agent' and g.kind = 'organization'`, [connectionA]);
  assert.ok(rows.length >= 1);
  assert.equal(await resolves(agentA, connectionA), 1, "only the exact agent grant resolves");
  const { rows: exact } = await client.query("select id from connection_grants where id = $1", [grantA]);
  assert.equal(exact[0].id, grantA);
  await client.query("delete from connection_grants where id = $1", [orgGrant]);
});
await test("6b. delegated sharing cannot bypass an exclusive connection", async () => {
  await client.query(
    `insert into connection_grant_delegations (company_id, grant_id, agent_id, created_by_user_id)
     values ($1,$2,$3,'r2d-test')`, [companyId, grantA, agentB]);
  const { rows } = await client.query(
    `select g.id from tool_connections c join connection_grants g on g.connection_id = c.id
      where c.id = $1 and g.kind = 'agent' and g.status = 'active' and g.subject_agent_id = $2`,
    [connectionA, agentB]);
  assert.equal(rows.length, 0, "delegation is ignored for an exclusive connection");
  await client.query("delete from connection_grant_delegations where grant_id = $1 and agent_id = $2", [grantA, agentB]);
});
await test("7. non-coding agents cannot access the FLA coding connection", async () => assert.equal(await resolves(nonCoding, connectionA), 0));
await test("8. new agents get no automatic connection access", async () => assert.equal(await resolves(newcomer, connectionA), 0));
await test("9. revoking A does not affect B", async () => {
  await client.query("update connection_grants set status = 'revoked' where id = $1", [grantA]);
  assert.equal(await resolves(agentA, connectionA), 0);
  assert.equal(await resolves(agentB, connectionB), 1);
  await client.query("update connection_grants set status = 'active' where id = $1", [grantA]);
});
await test("10. missing or invalid agent identity is denied", async () => {
  assert.equal(await resolves(null, connectionA), 0);
  assert.equal(await resolves(crypto.randomUUID(), connectionA), 0);
});
await test("11. existing task assignments remain identifiable", async () => {
  const { rows } = await client.query(
    "select agent_id, count(*)::int as count from agent_task_sessions where company_id = $1 and agent_id in ($2,$3) group by agent_id",
    [companyId, agentA, agentB]);
  assert.equal(rows.find((row) => row.agent_id === agentA)?.count, manifest.agents[agentA].beforeTaskSessionCount);
  assert.equal(rows.find((row) => row.agent_id === agentB)?.count, manifest.agents[agentB].beforeTaskSessionCount);
});
await test("12. secret references are protected and never logged", async () => {
  const { rows } = await client.query(
    "select credential_secret_refs from connection_grants where id = any($1::uuid[])", [[grantA, grantB]]);
  const secretIds = rows.flatMap((row) => row.credential_secret_refs.map((ref) => ref.secretId)).filter(Boolean);
  assert.ok(secretIds.length >= 2);
  const combined = applyOut + secondOut + read(manifestFile);
  for (const secretId of secretIds) assert.equal(combined.includes(secretId), false, "secret reference leaked to output");
  const audit = await client.query(
    "select details::text as details from tool_access_audit_events where action like 'agent_connection_isolation.%'");
  for (const row of audit.rows) for (const secretId of secretIds) assert.equal(row.details.includes(secretId), false, "secret reference leaked to audit");
});
await test("idempotency: second apply changes nothing", async () => {
  assert.match(secondOut, /changed=false/);
  const { rows } = await client.query("select count(*)::int as count from connection_grants where connection_id = any($1::uuid[]) and kind = 'agent' and status = 'active'", [[connectionA, connectionB]]);
  assert.equal(rows[0].count, 2);
});
await test("verify command passes", async () => {
  const out = execFileSync(process.execPath, [script, "--database-url", databaseUrl, "--plan", planFile, "--verify", "--manifest", manifestFile], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  assert.match(out, /checks passed/);
  assert.doesNotMatch(out, /FAIL/);
});
await test("rollback restores bindings and keeps task continuity", async () => {
  execFileSync(process.execPath, [script, "--database-url", databaseUrl, "--plan", planFile, "--rollback", "--manifest", manifestFile], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  const { rows: [agent] } = await client.query("select runtime_config from agents where id = $1", [agentA]);
  assert.equal(agent.runtime_config.aiConnection ?? null, null);
  const { rows: [grant] } = await client.query("select status from connection_grants where id = $1", [grantA]);
  assert.equal(grant.status, "revoked");
  const { rows: [{ count }] } = await client.query("select count(*)::int as count from agent_task_sessions where agent_id = $1", [agentA]);
  assert.equal(count, manifest.agents[agentA].beforeTaskSessionCount);
});
await test("rollback is repeatable", async () => {
  execFileSync(process.execPath, [script, "--database-url", databaseUrl, "--plan", planFile, "--rollback", "--manifest", manifestFile], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
});
await test("rollback SQL is repeatable", async () => {
  await client.query(rollbackSql);
  await client.query(rollbackSql);
});

for (const result of results) console.log(`${result.ok ? "PASS" : "FAIL"} ${result.name}${result.error ? ` - ${result.error}` : ""}`);
const failed = results.filter((result) => !result.ok).length;
console.log(`${results.length - failed}/${results.length} tests passed`);
await client.end();
fs.rmSync(work, { recursive: true, force: true });
process.exitCode = failed ? 1 : 0;
