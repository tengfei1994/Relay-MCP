import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { instanceFrom } from "../frontend/src/lib/instances.js";
import { pairingTarget, reduceSelection, cancelSetup, checkConnection, choicesForServer, linkedEnvironments, readSetup, recordScanReview, requiresReview, savedInstanceWarning, saveSetup, scanReview, scanSnapshot, setupEntry, setupWriter, suggestedTokenEnvironment } from "../frontend/src/lib/server-setup.js";

const candidate = {
  name: "SM_TEST", rootPath: "D:/test", runtimeKind: "dotnet", exePath: "D:/test/bin", formsPath: "D:/test/forms",
  formsBinPath: "D:/test/forms/bin", solutionAssembliesPath: "D:/test/solutions", logfilePath: "D:/test/log", dataPath: "D:/test/data",
};

test("discovery reuses imported settings and flags unverified or incomplete results", () => {
  const saved = { ...candidate, id: 14, serverId: 31, rootPath: "D:/custom" };
  const other = { ...candidate, name: "SM_DEV", databaseProbe: { status: "failed" } };
  assert.deepEqual(choicesForServer([saved], [candidate, { ...candidate, name: "sm_test " }, other]), [saved, other]);
  assert.match(savedInstanceWarning(saved, [candidate]), /D:\/test.*D:\/custom/);
  assert.equal(savedInstanceWarning(saved, [{ ...candidate, rootPath: "d:\\CUSTOM\\" }]), "");
  assert.match(savedInstanceWarning(saved, [saved, candidate]), /saved path/);
  assert.match(savedInstanceWarning(saved, [{ ...candidate, rootPath: saved.rootPath, databaseName: "NEW" }]), /database/);
  assert.match(savedInstanceWarning(saved, []), /did not find/);
  assert.equal(savedInstanceWarning(saved), "");
  const unverifiable = instanceFrom({ ...saved, status: "ready", discovery: { databaseProbe: { status: "failed" } } });
  assert.ok(unverifiable && savedInstanceWarning(unverifiable));
  const flagged = instanceFrom({ ...saved, discovery: { warnings: ["Check DB"], confidence: 75 } });
  assert.ok(flagged && savedInstanceWarning(flagged).includes("Check DB"));
  assert.equal(flagged.confidence, 75);
  for (const status of ["needs-review", "unavailable"]) {
    assert.ok(savedInstanceWarning({ ...saved, status }));
    assert.ok(savedInstanceWarning({ ...saved, status }, [saved]));
  }
  const db = { ...saved, databaseName: "Lab", databaseHost: "db-a" };
  const warning = savedInstanceWarning(db, [{ ...db, databaseHost: "db-b" }]);
  assert.match(warning, /Lab · db-b.*Lab · db-a/);
  assert.equal(savedInstanceWarning(db, [{ ...db, databaseHost: "DB-A" }]), "");
  assert.match(savedInstanceWarning(db, [{ ...db, databaseName: "LAB" }]), /saved database/);
  assert.ok(savedInstanceWarning(db, [{ ...db, databaseHost: "" }]));
  for (const key of ["exePath", "formsPath", "formsBinPath", "solutionAssembliesPath", "logfilePath", "dataPath"]) {
    assert.match(savedInstanceWarning(saved, [{ ...candidate, rootPath: saved.rootPath, [key]: "E:/override" }]), /path/);
  }
  assert.equal(savedInstanceWarning(saved, [{ ...saved, exePath: "d:\\TEST\\BIN\\" }]), "");
  assert.match(savedInstanceWarning(saved, [{ ...saved, buildProfile: { selectedPath: "E:/tool" } }]), /Tool path/);
  assert.match(savedInstanceWarning(saved, [{ ...saved, services: [{ name: "custom" }] }]), /Services/);
  assert.equal(requiresReview(other), true);
  assert.equal(requiresReview({ ...candidate, warnings: ["check DB"] }), true);
  assert.equal(requiresReview({ ...candidate, databaseProbe: { status: "verified" } }), false);
  assert.deepEqual([...linkedEnvironments([{ environment: " Test ", serverName: "host" }, null])], [["test", "host"]]);
});

test("a new token suggests the unique environment of the chosen server and project", () => {
  const scope = { serverIds: ["7"], projectIds: ["2"], defaultProjectId: "", defaultServerId: "", allowAllProjects: false };
  const link = { projectId: 2, projectName: "Atlas", instanceName: null, environment: "test" };
  const servers = [{ id: 7, links: [link, { ...link, projectId: 3, environment: "uat" }] },
    { id: 8, links: [{ ...link, environment: "production" }] }];
  assert.equal(suggestedTokenEnvironment(servers, scope), "test");
  assert.equal(suggestedTokenEnvironment(servers, { ...scope, allowAllProjects: true, defaultProjectId: "3" }), "uat");
  assert.equal(suggestedTokenEnvironment(servers, { ...scope, allowAllProjects: true }), "production");
  const legacy = [{ id: 7, links: [{ ...link, environment: "x".repeat(51) }] }];
  assert.equal(suggestedTokenEnvironment(legacy, scope), "");
  assert.equal(suggestedTokenEnvironment(legacy, { ...scope, projectIds: [] }), "production");
  assert.equal(suggestedTokenEnvironment(legacy, { ...scope, projectIds: [], allowAllProjects: true }), "");
});

test("a changed, replaced or offline agent cannot continue a previous setup", () => {
  const paired = { id: 1, userId: 1, name: "one", connectionMode: "agent", setupState: "online" as const, setupRef: "original" };
  assert.doesNotThrow(() => checkConnection(paired, paired));
  for (const change of [{ userId: 2 }, { setupRef: "new" }, { id: 12 }, { connectionMode: "ssh" }, { setupState: "offline" as const }]) {
    assert.throws(() => checkConnection(paired, { ...paired, ...change }));
  }
  const ssh = { id: 4, userId: 1, name: "ssh", connectionMode: "ssh", host: "example.test", port: 22, sshUser: "relay", status: "connected" };
  assert.doesNotThrow(() => checkConnection(ssh, ssh));
  for (const change of [{ host: "other.test" }, { sshUser: "other" }, { port: 2222 }, { status: "pending" }, { status: "failed" }]) {
    assert.throws(() => checkConnection(ssh, { ...ssh, ...change }));
  }
});

test("setup checkpoints remember IDs but neither credentials nor discovery data", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const store = new Map<string,string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  }});
  try {
    const device = { id: 9, userId: 4, setupRef: "setup" };
    const progress = { stage: "link" as const, instanceId: 5, projectId: 7, environment: "test" };
    const input = { ...progress, token: "secret", code: "secret", rootPath: "secret" };
    saveSetup(20, device, input);
    assert.deepEqual(readSetup(20, device), progress);
    assert.ok(![...store.values()].join("").includes("secret"));
    assert.equal(readSetup(21, device), undefined);
    assert.equal(readSetup(20, { ...device, setupRef: "replaced" }), undefined);
    saveSetup(20, device, { ...progress, projectId: "new" });
    assert.equal(readSetup(20, device)?.projectId, "new");
    saveSetup(20, device, { stage: "scan", chooseAgain: true, pathRequired: true });
    assert.equal(readSetup(20, device)?.chooseAgain, true);
    assert.equal(readSetup(20, device)?.pathRequired, true);
    const flagged = { ...progress, stage: "choose" as const, reviewRequired: true, instanceRevision: "version" };
    saveSetup(20, device, flagged);
    assert.deepEqual(readSetup(20, device), flagged);
    const direct = { stage: "link" as const, instanceId: 32 };
    assert.deepEqual(setupEntry(20, device, direct), { ...direct, reviewRequired: true });
    assert.deepEqual(setupEntry(20, { ...device, setupRef: "other" }, direct), direct);
    saveSetup(20, device, { ...flagged, stage: "scan" });
    assert.deepEqual(setupEntry(20, device, { stage: "choose", projectId: 8 }),
      { stage: "scan", projectId: 8, reviewRequired: true });
    assert.equal(setupEntry(20, device, direct).stage, "scan");
    assert.equal(setupEntry(20, device, { stage: "link" }).stage, "link");
    recordScanReview(20, device, "all");
    assert.equal(scanReview(20, device), "all");
    recordScanReview(20, device, [5]);
    saveSetup(20, device);
    assert.equal(readSetup(20, device), undefined);
    assert.deepEqual(scanReview(20, device), [5]);
    assert.deepEqual(scanReview(20, { ...device, setupRef: "replaced" }), []);
    const pending = { ...device, setupRef: "replacement" };
    recordScanReview(20, pending, "all");
    assert.equal(scanReview(20, pending), "all");
    assert.deepEqual(scanReview(20, device), [5]);
    recordScanReview(20, pending, []);
    assert.deepEqual(scanReview(20, device), [5]);
    assert.deepEqual(scanReview(21, device), []);
    recordScanReview(20, device, []);
    assert.deepEqual(scanReview(20, device), []);
    const clean = scanSnapshot(20, device);
    recordScanReview(20, device, []);
    assert.notEqual(scanSnapshot(20, device), clean);
    recordScanReview(20, device, null);
    assert.equal(scanSnapshot(20, device), null);
    const waiting = setupWriter(20, device);
    const firstTab = setupWriter(20, device);
    firstTab(progress);
    const otherTab = setupWriter(20, device);
    otherTab({ ...progress, projectId: 9 });
    firstTab(progress);
    firstTab();
    assert.equal(readSetup(20, device)?.projectId, 9);
    otherTab();
    waiting(progress);
    assert.equal(readSetup(20, device), undefined);
    const approval = setupWriter(20, device);
    const replacement = { ...device, setupRef: "new-connection" };
    approval(progress, replacement);
    assert.deepEqual(readSetup(20, replacement), progress);
    saveSetup(20, replacement, { ...progress, projectId: 12 });
    approval(progress, replacement);
    assert.equal(readSetup(20, replacement)?.projectId, 12);
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("server overview and instance import respect ownership, existing settings and project environments", async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-setup-"));
  process.env.DB_PATH = join(root, "app.db");
  process.env.RELAY_STATE_ROOT = root;
  const { default: Fastify } = await import("fastify");
  const { db, runMigrations } = await import("../src/server/db/index.js");
  const { projects, servers, users, agentTokens } = await import("../src/server/db/schema.js");
  const { serverRoutes } = await import("../src/server/routes/servers.js");
  const { instanceRoutes } = await import("../src/server/routes/instances.js");
  const { projectServerRoutes } = await import("../src/server/routes/project-servers.js");
  const app = Fastify();
  app.decorate("authenticate", async (request: any) => { request.user = { id: Number(request.headers["x-user"]), isAdmin: false }; });
  runMigrations();
  await app.register(serverRoutes);
  await app.register(instanceRoutes);
  await app.register(projectServerRoutes);
  t.after(async () => {
    await app.close();
    (await import("../src/shared/agent-store.js")).getAgentStore().close();
    (db as any).session.client.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (const id of [1, 2]) {
    db.insert(users).values({ id, username: "viewer" + id, passwordHash: "unused" }).run();
    db.insert(projects).values({ id, name: "project" + id, userId: id, workspacePath: join(root, String(id)) }).run();
    db.insert(servers).values({ id, userId: id, name: "host" + id, os: "windows", connectionMode: "agent",
      agentId: "agent" + id, host: "", sshUser: "", privateKeyPath: "private", publicKey: "" }).run();
  }
  const headers = { "x-user": "1" };
  const post = (url: string, payload: object) => app.inject({ method: "POST", url, headers, payload });
  const path = "/api/servers/1/instances?createOnly=1";
  const first = await post(path, candidate);
  assert.equal(first.statusCode, 201);
  const instance = first.json().instance;
  assert.equal((await post(path, { ...candidate, rootPath: "D:/overwrite" })).statusCode, 409);
  assert.equal((await post(path, { ...candidate, name: " sm_test " })).statusCode, 409);
  assert.equal((await post(path, { ...candidate, name: "SM_B", expectedSetupRef: "retired" })).statusCode, 409);
  assert.equal((await app.inject({ url: "/api/servers/1/instances", headers })).json().instances[0].rootPath, candidate.rootPath);
  assert.equal((await post("/api/servers/2/instances", candidate)).statusCode, 404);
  const link = { serverId: 1, limsInstanceId: instance.id, environment: "test" };
  assert.equal((await post("/api/projects/1/servers", { ...link, expectedSetupRef: "retired" })).statusCode, 409);
  assert.equal((await post("/api/projects/1/servers", link)).statusCode, 201);
  assert.equal((await post("/api/projects/1/servers", link)).statusCode, 409);
  assert.equal((await post("/api/projects/1/servers", { ...link, environment: " TEST " })).statusCode, 409);
  assert.equal((await post("/api/projects/1/servers", { ...link, environment: "  " })).statusCode, 400);
  assert.equal((await post("/api/projects/1/servers", { ...link, environment: "x".repeat(51) })).statusCode, 400);
  assert.equal((await post("/api/projects/2/servers", link)).statusCode, 404);
  const overview = (await app.inject({ url: "/api/servers?overview=1", headers })).json().servers;
  assert.equal(overview.length, 1);
  assert.equal(overview[0].privateKeyPath, undefined);
  assert.equal(overview[0].instanceCount, 1);
  assert.deepEqual(overview[0].links, [{ serverId: 1, projectId: 1, projectName: "project1", environment: "test", instanceName: candidate.name }]);
  const other = (await app.inject({ url: "/api/servers?overview=1", headers: { "x-user": "2" } })).json().servers;
  assert.equal(other[0].instanceCount, 0);
  assert.deepEqual(other[0].links, []);
  const plain = (await app.inject({ url: "/api/servers", headers })).json().servers;
  assert.equal(plain[0].links, undefined);
  const second = await post("/api/projects/1/servers", { ...link, environment: "uat" });
  const edit = (environment: string) => app.inject({ method: "PUT", url: "/api/projects/1/servers/" + second.json().link.id,
    headers, payload: { ...link, environment, connectionMode: "agent" } });
  assert.equal((await edit("TeSt")).statusCode, 409);
  assert.equal((await edit("x".repeat(51))).statusCode, 400);
  assert.equal((await edit("UAT")).statusCode, 200);
  assert.ok(instance.revision);
  const update = await app.inject({ method: "PUT", url: "/api/instances/" + instance.id, headers,
    payload: { ...candidate, rootPath: "D:/changed" } });
  assert.equal(update.statusCode, 200);
  const revised = update.json().instance;
  assert.notEqual(revised.revision, instance.revision);
  const bind = (expectedInstanceRevision: string) => post("/api/projects/1/servers",
    { ...link, environment: "revised", expectedInstanceRevision });
  assert.equal((await bind(instance.revision)).statusCode, 409);
  assert.equal((await bind(revised.revision)).statusCode, 201);
  const { eq } = await import("drizzle-orm");
  const credential = { userId: 1, serverId: 1, agentId: "agent1", name: "credential" };
  const agentRef = async () => (await app.inject({ url: "/api/servers/1", headers })).json().server.setupRef;
  db.insert(agentTokens).values({ ...credential, tokenId: "paired", setupRef: "pair-ref" }).run();
  assert.equal(await agentRef(), "pair-ref");
  db.insert(agentTokens).values({ ...credential, tokenId: "manual" }).run();
  assert.notEqual(await agentRef(), "pair-ref");
  db.update(agentTokens).set({ active: false }).where(eq(agentTokens.tokenId, "manual")).run();
  assert.equal(await agentRef(), "pair-ref");
  db.insert(servers).values({ id: 3, userId: 1, name: "ssh", os: "linux", connectionMode: null, port: null,
    host: "one.test", sshUser: "relay", privateKeyPath: "private", publicKey: "public" }).run();
  const sshRef = async () => (await app.inject({ url: "/api/servers/3", headers })).json().server.setupRef;
  const firstRef = await sshRef();
  assert.ok(firstRef);
  const legacy = (await app.inject({ url: "/api/servers/3", headers })).json().server;
  assert.equal(legacy.connectionMode, "ssh");
  assert.equal(legacy.port, 22);
  assert.equal((await post("/api/servers/3/instances?createOnly=1", candidate)).statusCode, 409);
  db.update(servers).set({ os: "windows", status: "connected" }).where(eq(servers.id, 3)).run();
  const imported = await post("/api/servers/3/instances?createOnly=1", { ...candidate, expectedSetupRef: firstRef });
  assert.equal(imported.statusCode, 201);
  assert.equal(instanceFrom(imported.json().instance)?.importedRef, firstRef);
  db.update(servers).set({ host: "two.test" }).where(eq(servers.id, 3)).run();
  assert.notEqual(await sshRef(), firstRef);
  const list = await app.inject({ url: "/api/servers/3/instances", headers });
  assert.notEqual(instanceFrom(list.json().instances[0])?.importedRef, await sshRef());
  const manualEdit = await app.inject({ method: "PUT", url: "/api/instances/" + imported.json().instance.id,
    headers, payload: { ...candidate, databaseHost: "another-db", warnings: ["Old database"], databaseProbe: { status: "failed" } } });
  assert.equal(manualEdit.statusCode, 200);
  assert.equal(instanceFrom(manualEdit.json().instance)?.importedRef, undefined);
  assert.equal(instanceFrom(manualEdit.json().instance)?.databaseProbe, undefined);
  assert.deepEqual(instanceFrom(manualEdit.json().instance)?.warnings, []);
  assert.equal(instanceFrom(manualEdit.json().instance)?.status, "needs-review");
  db.update(servers).set({ status: "connected" }).where(eq(servers.id, 3)).run();
  assert.equal((await post("/api/servers/3/test", { expectedSetupRef: firstRef })).statusCode, 409);
  for (const route of ["setup", "push-key"]) {
    const result = await post("/api/servers/3/" + route, { password: "test-only", expectedSetupRef: firstRef });
    assert.equal(result.statusCode, 409);
  }
  assert.equal((await post("/api/servers/3/instances/discover", { expectedSetupRef: firstRef })).statusCode, 409);
  assert.equal((await post("/api/projects/1/servers", { serverId: 3, expectedSetupRef: firstRef, remotePath: "/srv/example" })).statusCode, 409);

  // Simulate an edit in another tab while the original SSH handshake is in progress.
  const { NodeSSH } = await import("node-ssh");
  let replacement = "";
  let fail = false;
  t.mock.method(NodeSSH.prototype, "connect", async () => {
    if (replacement) {
      db.update(servers).set({ host: replacement, status: "pending" }).where(eq(servers.id, 3)).run();
      replacement = "";
    }
    if (fail) throw new Error("Connection failed");
  });
  t.mock.method(NodeSSH.prototype, "execCommand", async () => ({ code: 0, stdout: "KEY_ADDED SSH_OK", stderr: "" }));
  for (const failure of [false, true]) {
    replacement = failure ? "four.test" : "three.test";
    fail = failure;
    const setup = await post("/api/servers/3/setup", { password: "test-only" });
    assert.match(setup.body, /Server connection changed/);
    assert.equal(db.select().from(servers).where(eq(servers.id, 3)).get()?.status, "pending");
  }
  fail = false;
  assert.match((await post("/api/servers/3/setup", { password: "test-only" })).body, /Setup complete/);
  assert.equal(db.select().from(servers).where(eq(servers.id, 3)).get()?.status, "connected");
});

test("switching instances discards consent and a missing saved ID survives a scan without a choice", () => {
  const picked = reduceSelection({ chooseAgain: false, acknowledged: true, missingId: 9 }, { type: "pick", item: candidate });
  assert.equal(picked.acknowledged, false);
  assert.equal(picked.missingId, undefined);
  assert.equal(picked.chooseAgain, true);
  const consent = reduceSelection(picked, { type: "acknowledge", checked: true });
  const missing = reduceSelection(consent, { type: "missing", id: 12 });
  const empty = reduceSelection(missing, { type: "pick" });
  assert.equal(empty.missingId, 12);
  assert.equal(empty.acknowledged, false);
  const saved = reduceSelection(empty, { type: "pick", item: { ...candidate, id: 5, serverId: 2 } });
  assert.equal(saved.chooseAgain, false);
  assert.equal(saved.missingId, undefined);
});

test("reconnecting rechecks a saved instance and retains only the requirement for an unsaved path", () => {
  const prior = { stage: "link" as const, projectId: 4, instanceId: 8, pathRequired: true, path: "private" };
  const next = pairingTarget(prior, false, true, 9);
  assert.equal(next.stage, "choose");
  assert.equal(next.projectId, 9);
  assert.equal(next.pathRequired, true);
  assert.equal("path" in next, false);
  assert.equal(pairingTarget(next, true, false).stage, "scan");
  assert.deepEqual(cancelSetup(next, true), { ...next, reviewRequired: true });
  assert.equal(cancelSetup(undefined, false), undefined);
});
