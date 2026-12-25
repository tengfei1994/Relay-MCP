import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import jwt from "@fastify/jwt";
import { eq, sql } from "drizzle-orm";

test("Windows device pairing, rotation, manual setup and project ownership", async t => {
  const dir = mkdtempSync(join(tmpdir(), "relay-pairing-"));
  process.env.DB_PATH = join(dir, "app.db");
  process.env.RELAY_STATE_ROOT = dir;
  const { db, runMigrations } = await import("../src/server/db/index.js");
  const { agentPairings, agentTokens, projects, servers, users } = await import("../src/server/db/schema.js");
  const { registerSessionAuthentication } = await import("../src/server/session-auth.js");
  const { agentPairingRoutes } = await import("../src/server/routes/agent-pairings.js");
  const { agentRoutes } = await import("../src/server/routes/agents.js");
  const { serverRoutes } = await import("../src/server/routes/servers.js");
  const { agentTokenRoutes } = await import("../src/server/routes/agent-tokens.js");
  const { projectServerRoutes } = await import("../src/server/routes/project-servers.js");
  runMigrations();
  // Exercise the upgrade from a pre-pairing database as well as a clean install.
  db.run(sql`ALTER TABLE agent_tokens DROP COLUMN setup_pending`);
  db.run(sql`ALTER TABLE agent_tokens DROP COLUMN setup_ref`);
  runMigrations();
  runMigrations();
  const app = Fastify();
  await app.register(jwt, { secret: "test-pairing-sessions-on-an-isolated-database" });
  registerSessionAuthentication(app);
  for (const route of [agentRoutes, agentPairingRoutes, serverRoutes, agentTokenRoutes, projectServerRoutes]) await app.register(route);
  t.after(async () => {
    await app.close();
    (await import("../src/shared/agent-store.js")).getAgentStore().close();
    // The app database is a process singleton. Windows releases its file lock at exit.
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  const [a, b, admin] = ["owner", "other", "admin"].map((username, index) => {
    const row = db.insert(users).values({ username, passwordHash: "unused", isAdmin: index === 2 }).returning().get();
    return { ...row, session: app.jwt.sign({ id: row.id, username, isAdmin: index === 2 }) };
  });
  const project = db.insert(projects).values({ userId: a.id, name: "lab", workspacePath: dir }).returning().get();
  const headers = (token: string) => ({ authorization: "Bearer " + token });
  const post = (url: string, payload: object, token?: string) => app.inject({
    method: "POST", url, payload, headers: token ? headers(token) : {},
  });
  const pairing = (path: string, payload: object, token?: string) => post("/api/agent-pairings/" + path, payload, token);
  const machine = "LAB-WINDOWS";
  const begin = async () => {
    const res = await pairing("start", { machine });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.headers["cache-control"], "no-store");
    const { code, deviceSecret } = res.json();
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    return { code, deviceSecret };
  };
  const status = async (id: number) => (await app.inject({ url: "/api/servers/" + id, headers: headers(a.session) })).json().server;
  const heartbeat = (token: string, agentId: string) => post("/api/agents/heartbeat", { agentId, machine }, token);
  const checkIn = (token: string, agentId: string, path = "") => app.inject({
    url: "/api/agents/" + encodeURIComponent(agentId) + path, headers: headers(token),
  });

  const first = await begin();
  const data = { code: first.code.toLowerCase().replace("-", ""), machine, name: "Lab agent", projectId: project.id };
  const persisted = JSON.stringify(db.select().from(agentPairings).all());
  assert.ok(!persisted.includes(first.code) && !persisted.includes(first.deviceSecret));
  assert.equal((await pairing("review", data)).statusCode, 401);
  const review = (await pairing("review", data, a.session)).json();
  assert.equal(review.machine, machine);
  assert.equal(review.deviceSecret, undefined);
  assert.equal((await pairing("approve", { ...data, machine: "wrong" }, a.session)).statusCode, 409);
  assert.equal((await pairing("approve", data, b.session)).statusCode, 404);
  assert.equal((await pairing("poll", { deviceSecret: first.code })).statusCode, 400);
  assert.equal((await pairing("poll", first)).json().state, "pending");
  const approved = await pairing("approve", data, admin.session);
  assert.equal(approved.statusCode, 200, approved.body);
  assert.equal(approved.json().token, undefined);
  const server = approved.json().server;
  assert.equal(server.userId, a.id);
  assert.equal((await status(server.id)).setupState, "approved");
  assert.equal((await status(server.id)).setupRef, approved.json().setupRef);
  assert.equal((await pairing("approve", data, a.session)).statusCode, 404);
  assert.equal(db.select().from(servers).all().length, 1);
  assert.equal(db.select().from(agentTokens).all().length, 0);
  const results = await Promise.all([pairing("poll", first), pairing("poll", first)]);
  assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 410]);
  const grant = results.find(r => r.statusCode === 200)!.json();
  assert.equal(grant.agentId, server.agentId);
  assert.equal(grant.state, "approved");
  assert.equal((await status(server.id)).setupState, "waiting");
  assert.equal((await pairing("manual", { name: "new" }, grant.token)).statusCode, 401);
  assert.equal((await heartbeat(grant.token, "unrelated")).statusCode, 401);
  assert.equal((await checkIn(grant.token, server.agentId, "/jobs/next")).statusCode, 401);
  assert.equal((await heartbeat(grant.token, server.agentId)).statusCode, 200);
  assert.equal((await checkIn(grant.token, server.agentId, "/jobs/next")).statusCode, 204);
  assert.equal((await status(server.id)).setupState, "online");
  assert.equal((await status(server.id)).setupRef, approved.json().setupRef);
  const edit = await app.inject({ method: "PUT", url: "/api/servers/" + server.id, headers: headers(a.session),
    payload: { name: "Renamed agent", os: "windows", connectionMode: "agent", agentId: server.agentId } });
  assert.equal(edit.statusCode, 200, edit.body);
  assert.equal(edit.json().server.name, "Renamed agent");
  assert.equal(edit.json().server.setupState, "online");
  assert.equal(edit.json().server.privateKeyPath, undefined);
  assert.equal((await post("/api/projects/" + project.id + "/servers", {
    serverId: server.id, connectionMode: "agent", environment: "test",
  }, a.session)).statusCode, 201);
  assert.equal((await post("/api/servers", { name: "dupe", connectionMode: "agent", agentId: server.agentId.toUpperCase() }, a.session)).statusCode, 409);

  const target = { serverId: server.id, replace: true };
  const interrupted = await begin();
  const attempt = await pairing("approve", { ...target, code: interrupted.code, machine }, a.session);
  assert.equal(attempt.statusCode, 200);
  await pairing("cancel", interrupted);
  assert.notEqual((await status(server.id)).setupRef, attempt.json().setupRef);
  assert.equal((await status(server.id)).setupState, "online", "the old agent stays available");
  assert.equal((await pairing("manual", target, b.session)).statusCode, 404);
  assert.equal((await pairing("manual", { serverId: server.id }, a.session)).statusCode, 409);
  const next = await begin();
  assert.equal((await pairing("approve", { ...target, code: next.code, machine }, a.session)).statusCode, 200);
  assert.equal((await heartbeat(grant.token, server.agentId)).statusCode, 200);
  assert.equal((await status(server.id)).setupState, "approved");
  const replacement = (await pairing("poll", next)).json();
  assert.equal((await heartbeat(grant.token, server.agentId)).statusCode, 200);
  assert.equal((await status(server.id)).setupState, "waiting");
  assert.equal((await checkIn(replacement.token, server.agentId)).statusCode, 404, "old heartbeat must not satisfy the new credential");
  assert.equal((await checkIn(grant.token, server.agentId)).statusCode, 200);
  assert.equal((await heartbeat(replacement.token, server.agentId)).statusCode, 200);
  assert.equal((await checkIn(replacement.token, server.agentId)).statusCode, 200);
  assert.equal((await heartbeat(grant.token, server.agentId)).statusCode, 401);
  assert.equal((await status(server.id)).setupState, "online");

  const manual = (await pairing("manual", { name: "Other PC" }, a.session)).json();
  assert.ok(manual.token && manual.server.agentId);
  const retry = (await pairing("manual", { serverId: manual.server.id, replace: true }, a.session)).json();
  assert.equal((await heartbeat(manual.token, manual.server.agentId)).statusCode, 401);
  assert.equal((await heartbeat(retry.token, manual.server.agentId)).statusCode, 200);
  assert.equal(db.select().from(servers).all().length, 2);
  const foreignProject = db.insert(projects).values({ userId: b.id, name: "other-lab", workspacePath: dir }).returning().get();
  assert.equal((await pairing("manual", { ...target, projectId: foreignProject.id }, admin.session)).statusCode, 404);
  const demoted = await begin();
  assert.equal((await pairing("approve", { ...target, code: demoted.code, machine }, admin.session)).statusCode, 200);
  db.update(users).set({ isAdmin: false }).where(eq(users.id, admin.id)).run();
  assert.equal((await pairing("poll", demoted)).statusCode, 403);
  await pairing("cancel", demoted);

  const cancelled = await begin();
  await pairing("cancel", cancelled);
  assert.equal((await pairing("poll", cancelled)).statusCode, 410);
  const expired = await begin();
  db.update(agentPairings).set({ expiresAt: Date.now() - 1 }).run();
  assert.equal((await pairing("review", expired, a.session)).statusCode, 404);
  assert.equal((await pairing("poll", expired)).statusCode, 410);
  const disabled = await begin();
  await pairing("approve", { ...target, code: disabled.code, machine }, a.session);
  db.update(users).set({ accountStatus: "disabled" }).where(eq(users.id, a.id)).run();
  assert.equal((await pairing("poll", disabled)).statusCode, 403);
  const audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
  assert.match(audit, /agent_setup_connected/);
  for (const secret of [first.code, first.deviceSecret, grant.token, manual.token]) assert.ok(!audit.includes(secret));
  for (let i = 0; i < 20; i++) await pairing("review", { code: "INVALID" }, b.session);
  assert.equal((await pairing("review", { code: first.code }, b.session)).statusCode, 429);
});
