import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("live administrator access, scoped MCP tokens and demotion", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-admin-permissions-"));
  const names = ["DB_PATH", "KNOWLEDGE_DB_PATH", "RELAY_STATE_ROOT", "WORKSPACE_ROOT"] as const;
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env.DB_PATH = join(root, "app.db"); process.env.KNOWLEDGE_DB_PATH = join(root, "knowledge.db");
  process.env.RELAY_STATE_ROOT = join(root, "state"); process.env.WORKSPACE_ROOT = root;
  const { default: Fastify } = await import("fastify");
  const { default: fastifyJwt } = await import("@fastify/jwt");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { eq } = await import("drizzle-orm");
  const { db, runMigrations } = await import("../src/server/db/index.js");
  const { users, projects, servers, projectServers, mcpTokens } = await import("../src/server/db/schema.js");
  const { registerSessionAuthentication } = await import("../src/server/session-auth.js");
  const { projectRoutes } = await import("../src/server/routes/projects.js");
  const { serverRoutes } = await import("../src/server/routes/servers.js");
  const { projectServerRoutes } = await import("../src/server/routes/project-servers.js");
  const { instanceRoutes } = await import("../src/server/routes/instances.js");
  const { tokenRoutes } = await import("../src/server/routes/tokens.js");
  const { agentTokenRoutes } = await import("../src/server/routes/agent-tokens.js");
  const { agentRoutes } = await import("../src/server/routes/agents.js");
  const { jobRoutes } = await import("../src/server/routes/jobs.js");
  const { uploadRoutes } = await import("../src/server/routes/uploads.js");
  const { knowledgeRoutes } = await import("../src/server/routes/knowledge.js");
  const { getKnowledgeStore } = await import("../src/server/knowledge-context.js");
  const { getAgentStore } = await import("../src/shared/agent-store.js");
  const { configureJobStore, saveJob, startJob, waitForJobRecord } = await import("../src/shared/job-store.js");
  const { authorizeTransfer } = await import("../src/server/transfer-auth.js");
  const { ProjectRegistry, closeSharedProjectRegistry } = await import("../src/mcp/project-registry.js");
  const { lookupStableProjectId } = await import("../src/mcp/project-identity.js");
  const { registerToolsForUser } = await import("../src/mcp/register-tools.js");
  const { submitMemory, reviewMemorySubmission } = await import("../src/knowledge/memory-v2.js");
  const { enqueueCandidateInsight } = await import("../src/knowledge/candidate-worker.js");
  runMigrations();
  db.insert(users).values([
    { id: 1, username: "admin", passwordHash: "unused", isAdmin: true, knowledgeEnabled: false },
    { id: 2, username: "owner", passwordHash: "unused", knowledgeEnabled: false },
    { id: 3, username: "other", passwordHash: "unused", knowledgeEnabled: false },
  ]).run();
  db.insert(projects).values([
    { id: 10, userId: 2, name: "SharedName", workspacePath: root },
    { id: 11, userId: 3, name: "SharedName", workspacePath: root },
  ]).run();
  db.insert(servers).values({ id: 20, userId: 2, name: "fixture-agent", host: "", sshUser: "", privateKeyPath: "", publicKey: "", connectionMode: "agent", agentId: "fixture-agent" }).run();
  db.insert(projectServers).values({ id: 30, projectId: 10, serverId: 20, remotePath: "", environment: "fixture", connectionMode: "agent" }).run();
  writeFileSync(join(root, "example.txt"), "fixture file");
  const store = getKnowledgeStore();
  const access = { actorId: 2, isAdmin: false, canReadGeneral: () => false, assertProject: () => undefined };
  const reviewer = { ...access, actorId: 1, isAdmin: true, canReadGeneral: () => true };
  const first = submitMemory(store, access, { idempotencyKey: "first", requestedScope: "project", projectId: "10", title: "Project ten", memoryType: "Fact", statement: "First project fixture" });
  const second = submitMemory(store, access, { idempotencyKey: "second", requestedScope: "project", projectId: "11", title: "Project eleven", memoryType: "Fact", statement: "Second project fixture" });
  reviewMemorySubmission(store, reviewer, { id: first.id, action: "approve", reason: "Reviewed" });
  reviewMemorySubmission(store, reviewer, { id: second.id, action: "approve", reason: "Reviewed" });
  const app = Fastify();
  await app.register(fastifyJwt, { secret: "admin-fixture-secret-with-at-least-32-characters" });
  registerSessionAuthentication(app);
  await app.register(projectRoutes); await app.register(serverRoutes); await app.register(projectServerRoutes); await app.register(instanceRoutes); await app.register(tokenRoutes);
  await app.register(agentTokenRoutes); await app.register(agentRoutes); await app.register(jobRoutes); await app.register(uploadRoutes); await app.register(knowledgeRoutes);
  const session = (id: number) => ({ authorization: `Bearer ${app.jwt.sign({ id })}` });
  const registry = new ProjectRegistry();
  const mcp = new McpServer({ name: "admin-scopes-fixture", version: "test" });
  try {
    assert.equal((await app.inject({ url: "/api/projects", headers: session(1) })).json().projects.length, 2);
    assert.equal((await app.inject({ url: "/api/projects/10", headers: session(3) })).statusCode, 404);
    assert.equal((await app.inject({ url: "/api/projects/10", headers: session(1) })).statusCode, 200);
    assert.equal((await app.inject({ url: "/api/projects/10/files/content?path=example.txt", headers: session(1) })).json().content, "fixture file");
    const upload = await app.inject({ method: "POST", url: "/api/projects/10/uploads", headers: session(1), payload: { path: "uploaded-fixture.txt" } });
    assert.equal(upload.statusCode, 201, upload.body);
    assert.equal((await app.inject({ method: "PUT", url: upload.json().uploadUrl, headers: { "content-type": "application/octet-stream", "x-relay-upload-token": upload.json().token }, payload: Buffer.from("fixture") })).statusCode, 200);
    const pendingUpload = await app.inject({ method: "POST", url: "/api/projects/10/uploads", headers: session(1), payload: { path: "pending-fixture.txt" } });
    assert.equal(pendingUpload.statusCode, 201, pendingUpload.body);
    assert.equal((await app.inject({ url: "/api/servers/20", headers: session(1) })).statusCode, 200);
    assert.equal((await app.inject({ url: "/api/projects/10/servers", headers: session(1) })).json().servers[0].id, 30);
    const serverEdit = await app.inject({ method: "PUT", url: "/api/servers/20", headers: session(1), payload: { name: "edited-agent" } });
    assert.equal(serverEdit.statusCode, 200, serverEdit.body); assert.equal(serverEdit.json().server.userId, 2);
    const instanceInput = { name: "synthetic", rootPath: "C:\\fixture", exePath: "C:\\fixture\\app.exe", formsPath: "C:\\fixture\\forms", formsBinPath: "C:\\fixture\\formsbin", solutionAssembliesPath: "C:\\fixture\\assemblies", logfilePath: "C:\\fixture\\logs", dataPath: "C:\\fixture\\data" };
    const instance = await app.inject({ method: "POST", url: "/api/servers/20/instances", headers: session(1), payload: instanceInput });
    assert.equal(instance.statusCode, 201, instance.body); assert.equal(instance.json().instance.userId, 2);
    const instanceEdit = await app.inject({ method: "PUT", url: `/api/instances/${instance.json().instance.id}`, headers: session(1), payload: { ...instanceInput, name: "synthetic-updated" } });
    assert.equal(instanceEdit.statusCode, 200, instanceEdit.body); assert.equal(instanceEdit.json().instance.userId, 2);
    assert.equal((await app.inject({ url: "/api/knowledge/product-documents", headers: session(1) })).statusCode, 200);
    assert.equal((await app.inject({ url: "/api/knowledge/product-classifications/report?summaryOnly=true", headers: session(1) })).statusCode, 200);
    assert.equal((await app.inject({ url: "/api/knowledge/confirmed-memories?scope=project&projectId=11", headers: session(1) })).statusCode, 200);
    assert.equal(store.db.prepare("SELECT 1 FROM knowledge_acl WHERE project_id='11' AND user_id=1").get(), undefined, "administrator access must not become a permanent ACL");
    const workSession = await app.inject({ method: "POST", url: "/api/knowledge/sessions", headers: session(2), payload: { idempotencyKey: "fixture-session", intent: { actions: ["understand"], phase: "explore", objective: "Fixture", constraints: [], acceptanceCriteria: [], projectId: "10", risk: "read_only", knowledgeMode: "retrieve" } } });
    assert.equal(workSession.statusCode, 201, workSession.body);
    const sessionId = workSession.json().session.id;
    const insightJob = enqueueCandidateInsight(store, { actorId: 2, sessionId, evidenceRefs: [], context: {} }).job;
    assert.equal((await app.inject({ url: `/api/knowledge/candidate-insight-jobs/${insightJob.id}`, headers: session(1) })).statusCode, 200);
    assert.equal((await app.inject({ url: `/api/knowledge/candidate-insight-jobs/${insightJob.id}`, headers: session(3) })).statusCode, 404);
    assert.ok((await app.inject({ url: "/api/knowledge/sessions", headers: session(1) })).json().sessions.some((item: any) => item.id === sessionId));
    assert.equal((await app.inject({ url: `/api/knowledge/sessions/${sessionId}`, headers: session(3) })).statusCode, 404);
    const updatedSession = await app.inject({ method: "PATCH", url: `/api/knowledge/sessions/${sessionId}`, headers: session(1), payload: { patch: { summary: "Reviewed by administrator" } } });
    assert.equal(updatedSession.statusCode, 200, updatedSession.body); assert.equal(updatedSession.json().session.intent.actorId, 2);

    const created = await app.inject({ method: "POST", url: "/api/tokens", headers: session(1), payload: { name: "Project ten only", projectIds: [10], serverIds: [20], canCreateProjects: true } });
    assert.equal(created.statusCode, 201, created.body);
    const tokenDbId = created.json().profile.id;
    assert.equal(lookupStableProjectId(1, "id:10", tokenDbId), 10);
    assert.equal(lookupStableProjectId(1, "id:11", tokenDbId), undefined);
    configureJobStore({ resolveProjectId: lookupStableProjectId });
    const started = startJob({ id: 1, username: "admin", tokenDbId }, "id:10", "fixture_read", {}, async () => "ok");
    assert.equal(started.projectIdSnapshot, "10", "a job on another owner's project records the scoped project ID");
    await waitForJobRecord(started.id, 1, { waitMs: 5000, pollMs: 50 });
    registerToolsForUser({ id: 1, username: "admin", tokenDbId }, { server: mcp, registry, knowledge: store });
    const call = (name: string, args: any = {}) => (mcp as any)._registeredTools[name].handler(args) as Promise<any>;
    assert.match((await call("memory_search", { scope: "project", projectId: "10" })).content[0].text, /Project ten/);
    await assert.rejects(() => call("memory_search", { scope: "project", projectId: "11" }), /not allowed/);
    await assert.rejects(() => call("memory_capture", { action: "status", id: second.id }), /not allowed/);
    assert.match((await call("project_create", { name: "AdminFixture" })).content[0].text, /AdminFixture/);
    db.update(mcpTokens).set({ canCreateProjects: false }).where(eq(mcpTokens.id, tokenDbId)).run();
    await assert.rejects(() => call("project_create", { name: "MustNotCreate" }), /not allowed to create/);
    assert.equal(authorizeTransfer(1, 10, tokenDbId, "mcp").id, 10);
    assert.throws(() => authorizeTransfer(1, 11, tokenDbId, "mcp"), /no longer available/);

    const allScoped = await app.inject({ method: "POST", url: "/api/tokens", headers: session(1), payload: { name: "Both projects", projectIds: [10, 11], serverIds: [] } });
    assert.equal(allScoped.statusCode, 201, allScoped.body);
    assert.throws(() => registry.getProject(1, "SharedName", allScoped.json().profile.id), /ambiguous/);
    assert.equal(registry.getProject(1, "id:11", allScoped.json().profile.id)?.id, 11);

    const ownerToken = await app.inject({ method: "POST", url: "/api/tokens", headers: session(2), payload: { name: "Owner token", projectIds: [10], serverIds: [] } });
    assert.equal(ownerToken.statusCode, 201, ownerToken.body);
    const ownerTokenId = ownerToken.json().profile.id;
    const escalation = await app.inject({ method: "PUT", url: `/api/tokens/${ownerTokenId}`, headers: session(1), payload: { name: "Owner token", projectIds: [11], serverIds: [] } });
    assert.equal(escalation.statusCode, 404, "editing someone else's token cannot grant projects its owner cannot access");
    assert.equal((await app.inject({ method: "DELETE", url: `/api/tokens/${ownerTokenId}`, headers: session(1) })).statusCode, 200);
    assert.equal((await app.inject({ method: "DELETE", url: `/api/tokens/${ownerTokenId}`, headers: session(2) })).statusCode, 404);

    const agent = await app.inject({ method: "POST", url: "/api/agent-tokens", headers: session(1), payload: { name: "Owner agent", serverId: 20 } });
    assert.equal(agent.statusCode, 201, agent.body); assert.equal(agent.json().profile.userId, 2);
    assert.equal((await app.inject({ method: "POST", url: "/api/agents/heartbeat", headers: { authorization: `Bearer ${agent.json().token}` }, payload: { agentId: "fixture-agent" } })).statusCode, 200);
    assert.equal((await app.inject({ url: "/api/servers", headers: session(1) })).json().servers.find((server: any) => server.id === 20).heartbeat, "online");
    saveJob({ id: "fixture-owner-job", userId: 2, username: "owner", project: "SharedName", projectIdSnapshot: "10", kind: "fixture", status: "succeeded", input: {}, startedAt: "2026-01-01T00:00:00.000Z" });
    saveJob({ id: "fixture-other-job", userId: 3, username: "other", project: "SharedName", projectIdSnapshot: "11", kind: "fixture", status: "succeeded", input: {}, startedAt: "2026-01-02T00:00:00.000Z" });
    saveJob({ id: "fixture-admin-other-scope", userId: 1, username: "admin", project: "SharedName", projectIdSnapshot: "11", kind: "fixture", status: "succeeded", input: {}, startedAt: "2026-01-03T00:00:00.000Z" });
    saveJob({ id: "fixture-other-legacy", userId: 3, username: "other", project: "SharedName", kind: "fixture", status: "succeeded", input: {}, startedAt: "2026-01-04T00:00:00.000Z" });
    assert.equal((await app.inject({ url: "/api/jobs/fixture-owner-job", headers: session(1) })).statusCode, 200);
    assert.equal((await app.inject({ url: "/api/jobs/fixture-owner-job", headers: session(3) })).statusCode, 404);
    assert.match((await call("job_status", { jobId: "fixture-owner-job" })).content[0].text, /fixture-owner-job/);
    assert.match((await call("job_wait", { jobId: "fixture-owner-job", waitMs: 0 })).content[0].text, /fixture-owner-job/);
    await assert.rejects(() => call("job_status", { jobId: "fixture-other-job" }), /not found/);
    await assert.rejects(() => call("job_status", { jobId: "fixture-admin-other-scope" }), /not found/, "a token cannot see its owner's job outside its project scope");
    await assert.rejects(() => call("job_status", { jobId: "fixture-other-legacy" }), /not found/, "a legacy job cannot be matched by a different owner's duplicate project name");
    const listedJobs = (await call("job_list", { limit: 10 })).content[0].text;
    assert.match(listedJobs, /fixture-owner-job/); assert.doesNotMatch(listedJobs, /fixture-other-job|fixture-admin-other-scope|fixture-other-legacy/);

    db.update(users).set({ isAdmin: false }).where(eq(users.id, 1)).run();
    assert.equal((await app.inject({ url: "/api/projects/10", headers: session(1) })).statusCode, 404);
    assert.equal((await app.inject({ url: pendingUpload.json().uploadUrl, headers: session(1) })).statusCode, 404);
    assert.equal((await app.inject({ method: "PUT", url: pendingUpload.json().uploadUrl, headers: { "content-type": "application/octet-stream", "x-relay-upload-token": pendingUpload.json().token }, payload: Buffer.from("fixture") })).statusCode, 400);
    assert.equal((await app.inject({ url: "/api/knowledge/product-documents", headers: session(1) })).statusCode, 403);
    assert.equal((await app.inject({ url: `/api/knowledge/sessions/${sessionId}`, headers: session(1) })).statusCode, 404);
    assert.equal((await app.inject({ url: `/api/knowledge/candidate-insight-jobs/${insightJob.id}`, headers: session(1) })).statusCode, 404);
    assert.equal((await app.inject({ url: "/api/jobs/fixture-owner-job", headers: session(1) })).statusCode, 404);
    assert.equal((await app.inject({ method: "DELETE", url: `/api/agent-tokens/${agent.json().profile.id}`, headers: session(1) })).statusCode, 404);
    await assert.rejects(() => call("memory_search", { scope: "project", projectId: "10" }), /not allowed/);
    await assert.rejects(() => call("job_status", { jobId: "fixture-owner-job" }), /not found/);
    assert.equal(lookupStableProjectId(1, "id:10", tokenDbId), undefined);
    assert.throws(() => authorizeTransfer(1, 10, tokenDbId, "mcp"), /no longer available/);
  } finally {
    await mcp.close(); await app.close(); registry.close(); closeSharedProjectRegistry(); getAgentStore().close(); store.close(); (db as any).session.client.close();
    for (const name of names) { if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name]; }
    rmSync(root, { recursive: true, force: true });
  }
});
