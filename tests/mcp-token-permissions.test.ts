import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import jwt from "jsonwebtoken";
import { TOOL_CATALOG } from "../src/shared/tool-catalog.ts";
import {
  assertToolAllowedForPermission,
  DEFAULT_MCP_TOKEN_PERMISSION,
  getToolAccess,
  isToolAllowedForPermission,
  normalizeMcpTokenPermission,
} from "../src/shared/mcp-permissions.ts";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitForHealth(url: string, child: ChildProcess, output: () => string): Promise<void> {
  const deadline = Date.now() + 15_000;
  let lastError = "";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`MCP server exited early: ${output()}`);
    try {
      const response = await fetch(`${url}/mcp/health/live`);
      if (response.status === 200) return;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`MCP server did not become healthy: ${lastError}\n${output()}`);
}

async function readRpc(response: Response): Promise<any> {
  const raw = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const data = raw.split(/\r?\n/).find((line) => line.startsWith("data:"));
    if (!data) throw new Error(`MCP response missing SSE data event: ${raw}`);
    return JSON.parse(data.slice("data:".length).trim());
  }
  return JSON.parse(raw);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  const exited = await Promise.race([
    once(child, "exit").then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000)),
  ]);
  if (!exited) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
}

async function callMcpHttpTool(
  base: string,
  token: string,
  id: number,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ response: Response; rpc: any }> {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
  });
  return { response, rpc: await readRpc(response) };
}

function rpcText(rpc: any): string {
  return rpc?.result?.content?.map((item: { text?: string }) => item.text ?? "").join("\n") ?? "";
}

test("tool access classification is explicit, fail-closed, and covers all read/write categories", () => {
  assert.equal(DEFAULT_MCP_TOKEN_PERMISSION, "read_write");
  assert.equal(normalizeMcpTokenPermission("read_only"), "read_only");
  assert.equal(normalizeMcpTokenPermission("read_write"), "read_write");
  assert.equal(normalizeMcpTokenPermission("admin"), "read_only", "unknown permission must fail closed");
  assert.equal(normalizeMcpTokenPermission(null), "read_only");
  assert.equal(normalizeMcpTokenPermission(""), "read_only");

  const expectedReadOnly = [
    "list_projects",
    "project_server_links_list",
    "relay_project_server_links_list",
    "relay_mcp_info",
    "relay_core_tools",
    "relay_route_check",
    "relay_unicode_check",
    "playwright_runtime_status",
    "playwright_suite_list",
    "playwright_run_status",
    "playwright_artifact_list",
    "fetch_logs",
    "read_remote_file",
    "list_remote_files",
    "read_local_file",
    "workspace_info",
    "list_workspace_files",
    "workspace_file_stat",
    "job_status",
    "job_wait",
    "job_list",
    "knowledge_search",
    "knowledge_get",
    "memory_search",
    "knowledge_confirmed_memory_get",
    "samplemanager_diagnose",
    "samplemanager_impact_analysis",
    "samplemanager_table_schema",
    "samplemanager_entity_schema",
    "samplemanager_deployment_status",
    "samplemanager_discover_build_tools",
  ];

  const expectedWriteOrSideEffect = [
    "project_create",
    "exec_remote",
    "exec_remote_powershell",
    "exec_remote_script",
    "relay_exec_remote",
    "relay_exec_remote_powershell",
    "relay_exec_remote_script",
    "playwright_suite_upload",
    "playwright_run_suite",
    "playwright_artifact_download",
    "deploy",
    "restart_service",
    "download_remote_file",
    "write_remote_file",
    "patch_remote_file",
    "write_local_file",
    "write_local_binary",
    "move_workspace_file",
    "delete_workspace_file",
    "create_workspace_upload",
    "cleanup_workspace_staging",
    "sync_workspace",
    "upload_workspace_file",
    "job_cancel",
    "memory_capture",
    "samplemanager_create_deployment_manifest",
    "samplemanager_restart_instance",
    "samplemanager_deployment_start",
    "samplemanager_clear_form_cache",
    "samplemanager_sql_query",
    "samplemanager_sql_execute_file",
    "samplemanager_sql_mutation",
    "samplemanager_apply_change_set",
    "samplemanager_run_command",
    "samplemanager_create_entity_definition",
    "samplemanager_convert_tables",
    "samplemanager_table_loader",
    "samplemanager_deploy_table_loader_package",
    "samplemanager_run_utility",
    "samplemanager_build_dotnet",
    "samplemanager_build_deploy_assembly",
    "samplemanager_deployment_finish",
    "samplemanager_deploy_file",
    "samplemanager_restore_backup",
  ];

  for (const name of expectedReadOnly) {
    assert.equal(getToolAccess(name), "read-only", `${name} must be classified as read-only`);
    assert.equal(isToolAllowedForPermission(name, "read_only"), true);
    assert.equal(isToolAllowedForPermission(name, "read_write"), true);
  }
  for (const name of expectedWriteOrSideEffect) {
    assert.equal(getToolAccess(name), "mutation", `${name} must be classified as mutation/write`);
    assert.equal(isToolAllowedForPermission(name, "read_only"), false);
    assert.equal(isToolAllowedForPermission(name, "read_write"), true);
    assert.throws(() => assertToolAllowedForPermission(name, "read_only"), /Permission denied.*read_write.*read_only/);
  }

  // Fail closed on uncatalogued/ambiguous tools.
  for (const unknown of ["", "unregistered_tool", "custom_exec_anything"]) {
    assert.equal(getToolAccess(unknown), "mutation", `unknown tool '${unknown}' must default to write`);
    assert.equal(isToolAllowedForPermission(unknown, "read_only"), false);
    assert.equal(isToolAllowedForPermission(unknown, "read_write"), true);
  }

  // Every catalog entry must carry an explicit access classification.
  for (const entry of TOOL_CATALOG) {
    assert.ok(entry.access === "read-only" || entry.access === "mutation");
  }
});

test("legacy migration, token CRUD API, live permission changes, transfer auth, and MCP enforcement", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-token-permissions-"));
  const allowedDir = join(root, "allowed-project");
  const forbiddenDir = join(root, "forbidden-project");
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(forbiddenDir, { recursive: true });
  writeFileSync(join(allowedDir, "existing.txt"), "hello-allowed", "utf8");
  writeFileSync(join(forbiddenDir, "secret.txt"), "hello-forbidden", "utf8");

  const envNames = ["DB_PATH", "KNOWLEDGE_DB_PATH", "RELAY_STATE_ROOT", "WORKSPACE_ROOT"] as const;
  const previousEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  process.env.DB_PATH = join(root, "app.db");
  process.env.KNOWLEDGE_DB_PATH = join(root, "knowledge.db");
  process.env.RELAY_STATE_ROOT = join(root, "state");
  process.env.WORKSPACE_ROOT = root;

  // Seed a legacy database BEFORE the permission column existed.
  const legacyDb = new Database(process.env.DB_PATH);
  legacyDb.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      is_admin INTEGER DEFAULT 0,
      knowledge_enabled INTEGER NOT NULL DEFAULT 0,
      account_status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      workspace_path TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE mcp_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token_id TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      project_id INTEGER,
      project_server_id INTEGER,
      default_server_id INTEGER,
      environment TEXT DEFAULT 'production',
      allow_all_projects INTEGER DEFAULT 0,
      can_create_projects INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')),
      last_used_at TEXT
    );
    CREATE TABLE mcp_token_project_scopes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_id INTEGER NOT NULL,
      project_id INTEGER NOT NULL
    );
  `);
  legacyDb.prepare("INSERT INTO users (id, username, password_hash, is_admin, knowledge_enabled) VALUES (1, 'admin', 'unused', 1, 1)").run();
  legacyDb.prepare("INSERT INTO users (id, username, password_hash, is_admin, knowledge_enabled) VALUES (2, 'operator', 'unused', 0, 0)").run();
  legacyDb.prepare("INSERT INTO projects (id, user_id, name, workspace_path) VALUES (10, 2, 'AllowedProject', ?)").run(allowedDir);
  legacyDb.prepare("INSERT INTO projects (id, user_id, name, workspace_path) VALUES (11, 2, 'ForbiddenProject', ?)").run(forbiddenDir);
  legacyDb.prepare("INSERT INTO mcp_tokens (id, user_id, token_id, name, project_id, environment, allow_all_projects, can_create_projects, active) VALUES (50, 2, 'legacy-token-id', 'Legacy Token', 10, 'production', 0, 0, 1)").run();
  legacyDb.prepare("INSERT INTO mcp_token_project_scopes (token_id, project_id) VALUES (50, 10)").run();
  legacyDb.close();

  const { default: Fastify } = await import("fastify");
  const { default: fastifyJwt } = await import("@fastify/jwt");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { eq } = await import("drizzle-orm");
  const { db, runMigrations } = await import("../src/server/db/index.js");
  const { mcpTokens, servers } = await import("../src/server/db/schema.js");
  const { registerSessionAuthentication } = await import("../src/server/session-auth.js");
  const { tokenRoutes } = await import("../src/server/routes/tokens.js");
  const { toolRoutes } = await import("../src/server/routes/tools.js");
  const { uploadRoutes } = await import("../src/server/routes/uploads.js");
  const { agentTokenRoutes } = await import("../src/server/routes/agent-tokens.js");
  const { agentRoutes } = await import("../src/server/routes/agents.js");
  const { authorizeTransfer } = await import("../src/server/transfer-auth.js");
  const { getKnowledgeStore } = await import("../src/server/knowledge-context.js");
  const { getAgentStore } = await import("../src/shared/agent-store.js");
  const { saveJob, getJob } = await import("../src/shared/job-store.js");
  const { createUploadSession } = await import("../src/shared/upload-store.js");
  const { ProjectRegistry, closeSharedProjectRegistry } = await import("../src/mcp/project-registry.js");
  const { registerToolsForUser } = await import("../src/mcp/register-tools.js");

  // Run migrations twice to verify repeatability and legacy token backfill.
  runMigrations();
  runMigrations();

  const legacyRow = db.select().from(mcpTokens).where(eq(mcpTokens.id, 50)).get();
  assert.equal(legacyRow?.permission, "read_write", "existing tokens must migrate to read_write for compatibility");

  const app = Fastify();
  await app.register(fastifyJwt, { secret: "token-permissions-test-secret-at-least-32-chars" });
  registerSessionAuthentication(app);
  await app.register(tokenRoutes);
  await app.register(toolRoutes);
  await app.register(uploadRoutes);
  await app.register(agentTokenRoutes);
  await app.register(agentRoutes);

  const authHeader = (userId: number) => ({ authorization: `Bearer ${app.jwt.sign({ id: userId })}` });
  const registry = new ProjectRegistry();
  const store = getKnowledgeStore();
  const mcpServersToClose: Array<InstanceType<typeof McpServer>> = [];

  try {
    // /api/tools must match the authoritative TOOL_CATALOG access classification.
    const toolsRes = await app.inject({ url: "/api/tools", headers: authHeader(2) });
    assert.equal(toolsRes.statusCode, 200);
    const apiTools = toolsRes.json().tools as Array<{ name: string; access: string }>;
    assert.equal(apiTools.length, TOOL_CATALOG.length);
    for (const tool of apiTools) {
      assert.equal(tool.access, getToolAccess(tool.name), `/api/tools access for ${tool.name} must match getToolAccess`);
    }

    // Legacy token appears with permission: "read_write" in GET /api/tokens.
    const initialList = await app.inject({ url: "/api/tokens", headers: authHeader(2) });
    assert.equal(initialList.statusCode, 200);
    const legacyListed = initialList.json().tokens.find((item: any) => item.id === 50);
    assert.equal(legacyListed?.permission, "read_write");

    // Create a read-only token, a default (read_write) token, and reject invalid combinations.
    const invalidPermission = await app.inject({
      method: "POST",
      url: "/api/tokens",
      headers: authHeader(2),
      payload: { name: "Bad", projectIds: [10], serverIds: [], permission: "super_admin" },
    });
    assert.equal(invalidPermission.statusCode, 400);

    const conflictingCreate = await app.inject({
      method: "POST",
      url: "/api/tokens",
      headers: authHeader(2),
      payload: { name: "Bad RO", projectIds: [10], serverIds: [], permission: "read_only", canCreateProjects: true },
    });
    assert.equal(conflictingCreate.statusCode, 400);
    assert.match(conflictingCreate.json().error, /Read-only tokens cannot be granted project creation/);

    const createdRo = await app.inject({
      method: "POST",
      url: "/api/tokens",
      headers: authHeader(2),
      payload: { name: "RO Token", projectId: 10, projectIds: [10], serverIds: [], permission: "read_only" },
    });
    assert.equal(createdRo.statusCode, 201, createdRo.body);
    assert.equal(createdRo.json().profile.permission, "read_only");
    const roTokenDbId = createdRo.json().profile.id as number;

    const createdDefault = await app.inject({
      method: "POST",
      url: "/api/tokens",
      headers: authHeader(2),
      payload: { name: "Default RW Token", projectId: 10, projectIds: [10], serverIds: [] },
    });
    assert.equal(createdDefault.statusCode, 201, createdDefault.body);
    assert.equal(createdDefault.json().profile.permission, "read_write");
    const rwTokenDbId = createdDefault.json().profile.id as number;

    // Updating a read_only token without passing permission must preserve read_only (no silent escalation).
    const preserveRo = await app.inject({
      method: "PUT",
      url: `/api/tokens/${roTokenDbId}`,
      headers: authHeader(2),
      payload: { name: "RO Token Renamed", projectId: 10, projectIds: [10], serverIds: [] },
    });
    assert.equal(preserveRo.statusCode, 200, preserveRo.body);
    assert.equal(preserveRo.json().profile.permission, "read_only");

    // Reject PUT combining read_only + canCreateProjects: true.
    const invalidPut = await app.inject({
      method: "PUT",
      url: `/api/tokens/${roTokenDbId}`,
      headers: authHeader(2),
      payload: { name: "RO Token Renamed", projectId: 10, projectIds: [10], serverIds: [], permission: "read_only", canCreateProjects: true },
    });
    assert.equal(invalidPut.statusCode, 400);

    // Seed a running job so we can verify job_status works for RO while job_cancel is blocked without mutating job state.
    saveJob({
      id: "running-job-10",
      userId: 2,
      username: "operator",
      project: "AllowedProject",
      projectIdSnapshot: "10",
      kind: "fixture",
      status: "running",
      phase: "running",
      input: {},
      startedAt: "2026-12-10T00:00:00.000Z",
    });

    // Register MCP server for the read-only token.
    const roMcp = new McpServer({ name: "ro-fixture", version: "test" });
    mcpServersToClose.push(roMcp);
    registerToolsForUser(
      { id: 2, username: "operator", tokenDbId: roTokenDbId, defaultProjectId: 10, defaultProject: "AllowedProject", permission: "read_only" },
      { server: roMcp, registry, knowledge: store },
    );
    const callRoDirect = (name: string, args: any = {}) => (roMcp as any)._registeredTools[name].handler(args) as Promise<any>;
    const callRoRpc = (name: string, args: any = {}) =>
      ((roMcp.server as any)._requestHandlers.get("tools/call") as (req: any) => Promise<any>)({
        method: "tools/call",
        params: { name, arguments: args },
      });

    // Read-only token CAN call allowed read tools in scope.
    assert.match((await callRoDirect("list_projects")).content[0].text, /AllowedProject/);
    assert.equal((await callRoDirect("read_local_file", { project: "AllowedProject", path: "existing.txt" })).content[0].text, "hello-allowed");
    assert.match((await callRoDirect("job_status", { jobId: "running-job-10" })).content[0].text, /running-job-10/);
    assert.match((await callRoDirect("relay_mcp_info")).content[0].text, /relay_mcp/);

    // Read-only token STILL respects existing project scope boundaries.
    await assert.rejects(() => callRoDirect("read_local_file", { project: "ForbiddenProject", path: "secret.txt" }), /not allowed/);

    // Read-only token is blocked from write / side-effect / arbitrary-command tools BEFORE any side effect happens.
    await assert.rejects(
      () => callRoDirect("write_local_file", { project: "AllowedProject", path: "blocked.txt", content: "should-not-exist" }),
      /Permission denied.*write_local_file.*read_write.*read_only/,
    );
    assert.equal(existsSync(join(allowedDir, "blocked.txt")), false, "blocked write_local_file must not create file");

    await assert.rejects(
      () => callRoDirect("delete_workspace_file", { project: "AllowedProject", path: "existing.txt" }),
      /Permission denied.*delete_workspace_file/,
    );
    assert.equal(existsSync(join(allowedDir, "existing.txt")), true, "blocked delete_workspace_file must not delete file");

    await assert.rejects(() => callRoDirect("create_workspace_upload", { project: "AllowedProject", path: "up.bin" }), /Permission denied.*create_workspace_upload/);
    await assert.rejects(() => callRoDirect("relay_exec_remote", { project: "AllowedProject", command: "echo hi" }), /Permission denied.*relay_exec_remote/);
    await assert.rejects(() => callRoDirect("exec_remote", { project: "AllowedProject", command: "echo hi" }), /Permission denied.*exec_remote/);
    await assert.rejects(() => callRoDirect("samplemanager_sql_query", { project: "AllowedProject", sql: "SELECT 1" }), /Permission denied.*samplemanager_sql_query/);
    await assert.rejects(() => callRoDirect("memory_capture", { action: "submit", idempotencyKey: "k1", requestedScope: "project", projectId: "10", title: "T", memoryType: "Fact", statement: "S" }), /Permission denied.*memory_capture/);
    await assert.rejects(() => callRoDirect("job_cancel", { jobId: "running-job-10" }), /Permission denied.*job_cancel/);
    assert.equal(getJob("running-job-10")?.status, "running", "blocked job_cancel must not cancel job");

    // Through tools/call, permission denial happens BEFORE input schema validation (even with missing args).
    const rpcDeniedInvalidArgs = await callRoRpc("write_local_file", {});
    assert.equal(rpcDeniedInvalidArgs.isError, true);
    assert.match(rpcDeniedInvalidArgs.content[0].text, /Permission denied.*write_local_file/);

    // Even an administrator's read_only token MUST obey read_only!
    const adminRoRes = await app.inject({
      method: "POST",
      url: "/api/tokens",
      headers: authHeader(1),
      payload: { name: "Admin RO", projectIds: [10], serverIds: [], permission: "read_only" },
    });
    assert.equal(adminRoRes.statusCode, 201, adminRoRes.body);
    const adminRoMcp = new McpServer({ name: "admin-ro-fixture", version: "test" });
    mcpServersToClose.push(adminRoMcp);
    registerToolsForUser(
      { id: 1, username: "admin", isAdmin: true, tokenDbId: adminRoRes.json().profile.id },
      { server: adminRoMcp, registry, knowledge: store },
    );
    await assert.rejects(
      () => (adminRoMcp as any)._registeredTools.write_local_file.handler({ project: "AllowedProject", path: "admin-blocked.txt", content: "no" }),
      /Permission denied.*write_local_file/,
    );
    assert.equal(existsSync(join(allowedDir, "admin-blocked.txt")), false);

    // Read-write token CAN write within scope, CANNOT escape scope, and respects live permission downgrade.
    const rwMcp = new McpServer({ name: "rw-fixture", version: "test" });
    mcpServersToClose.push(rwMcp);
    registerToolsForUser(
      { id: 2, username: "operator", tokenDbId: rwTokenDbId, defaultProjectId: 10, defaultProject: "AllowedProject" },
      { server: rwMcp, registry, knowledge: store },
    );
    const callRwDirect = (name: string, args: any = {}) => (rwMcp as any)._registeredTools[name].handler(args) as Promise<any>;

    await callRwDirect("write_local_file", { project: "AllowedProject", path: "created-by-rw.txt", content: "rw-ok" });
    assert.equal(readFileSync(join(allowedDir, "created-by-rw.txt"), "utf8"), "rw-ok");
    await assert.rejects(
      () => callRwDirect("write_local_file", { project: "ForbiddenProject", path: "escape.txt", content: "no" }),
      /not allowed/,
    );
    assert.equal(existsSync(join(forbiddenDir, "escape.txt")), false);
    await assert.rejects(() => callRwDirect("project_create", { name: "NoCreatePerm" }), /not allowed to create projects/);

    // Create a pending MCP upload session while the token is read_write.
    const uploadSession = createUploadSession({
      userId: 2,
      projectId: 10,
      origin: "mcp",
      mcpTokenDbId: rwTokenDbId,
      project: "AllowedProject",
      path: "streamed.bin",
    });
    assert.equal(authorizeTransfer(2, 10, rwTokenDbId, "mcp", "write").id, 10);

    // Live downgrade rwTokenDbId from read_write -> read_only via PUT /api/tokens/:id.
    const downgrade = await app.inject({
      method: "PUT",
      url: `/api/tokens/${rwTokenDbId}`,
      headers: authHeader(2),
      payload: { name: "Default RW Token", projectId: 10, projectIds: [10], serverIds: [], permission: "read_only" },
    });
    assert.equal(downgrade.statusCode, 200, downgrade.body);
    assert.equal(downgrade.json().profile.permission, "read_only");

    // Next write call on the SAME MCP server / token is immediately rejected; reads still work!
    await assert.rejects(
      () => callRwDirect("write_local_file", { project: "AllowedProject", path: "after-downgrade.txt", content: "no" }),
      /Permission denied.*write_local_file/,
    );
    assert.equal(existsSync(join(allowedDir, "after-downgrade.txt")), false);
    assert.equal((await callRwDirect("read_local_file", { project: "AllowedProject", path: "created-by-rw.txt" })).content[0].text, "rw-ok");

    // Pending MCP upload URL is ALSO immediately rejected when token becomes read_only.
    assert.throws(() => authorizeTransfer(2, 10, rwTokenDbId, "mcp", "write"), /Permission denied.*read-only/);
    const deniedUploadPut = await app.inject({
      method: "PUT",
      url: `/api/uploads/${uploadSession.session.id}`,
      headers: { "content-type": "application/octet-stream", "x-relay-upload-token": uploadSession.token },
      payload: Buffer.from("should-not-write"),
    });
    assert.equal(deniedUploadPut.statusCode, 400);
    assert.match(deniedUploadPut.json().error, /read-only/i);
    assert.equal(existsSync(join(allowedDir, "streamed.bin")), false);

    // Upgrade back to read_write -> next write call succeeds immediately.
    const upgrade = await app.inject({
      method: "PUT",
      url: `/api/tokens/${rwTokenDbId}`,
      headers: authHeader(2),
      payload: { name: "Default RW Token", projectId: 10, projectIds: [10], serverIds: [], permission: "read_write" },
    });
    assert.equal(upgrade.statusCode, 200, upgrade.body);
    await callRwDirect("write_local_file", { project: "AllowedProject", path: "after-upgrade.txt", content: "restored" });
    assert.equal(readFileSync(join(allowedDir, "after-upgrade.txt"), "utf8"), "restored");

    // Corrupted DB permission value fails closed to read_only.
    db.update(mcpTokens).set({ permission: "corrupted_value" }).where(eq(mcpTokens.id, rwTokenDbId)).run();
    assert.equal(registry.getMcpPrincipal(2, rwTokenDbId)?.permission, "read_only");
    await assert.rejects(
      () => callRwDirect("write_local_file", { project: "AllowedProject", path: "corrupted.txt", content: "no" }),
      /Permission denied.*write_local_file/,
    );

    // Legacy migrated token (id=50) continues working with read_write access.
    const legacyMcp = new McpServer({ name: "legacy-fixture", version: "test" });
    mcpServersToClose.push(legacyMcp);
    registerToolsForUser(
      { id: 2, username: "operator", tokenDbId: 50, defaultProjectId: 10, defaultProject: "AllowedProject" },
      { server: legacyMcp, registry, knowledge: store },
    );
    await (legacyMcp as any)._registeredTools.write_local_file.handler({ project: "AllowedProject", path: "legacy-ok.txt", content: "compat" });
    assert.equal(readFileSync(join(allowedDir, "legacy-ok.txt"), "utf8"), "compat");

    // Windows Agent Token creation and heartbeat remain completely unaffected.
    const agentServer = db.insert(servers).values({
      userId: 2,
      name: "win-agent",
      host: "",
      sshUser: "",
      privateKeyPath: "",
      publicKey: "",
      connectionMode: "agent",
      agentId: "win-agent-1",
      os: "windows",
    }).returning().get();
    const agentTokenRes = await app.inject({
      method: "POST",
      url: "/api/agent-tokens",
      headers: authHeader(2),
      payload: { name: "Agent Cred", serverId: agentServer.id },
    });
    assert.equal(agentTokenRes.statusCode, 201, agentTokenRes.body);
    assert.equal("permission" in agentTokenRes.json().profile, false, "Agent tokens must not be altered by MCP token permission");
    const heartbeatRes = await app.inject({
      method: "POST",
      url: "/api/agents/heartbeat",
      headers: { authorization: `Bearer ${agentTokenRes.json().token}` },
      payload: { agentId: "win-agent-1" },
    });
    assert.equal(heartbeatRes.statusCode, 200);

    // Audit log records permission denials and permission changes.
    const auditLog = readFileSync(join(root, "state", "audit.jsonl"), "utf8");
    assert.match(auditLog, /"event":"tool_permission_denied".*"tool":"write_local_file"/);
    assert.match(auditLog, /"event":"mcp_token_scope_changed".*"previousPermission":"read_write".*"permission":"read_only"/);
  } finally {
    for (const mcp of mcpServersToClose) await mcp.close();
    await app.close();
    registry.close();
    closeSharedProjectRegistry();
    getAgentStore().close();
    store.close();
    (db as any).session.client.close();
    for (const name of envNames) {
      if (previousEnv[name] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[name];
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
  }
});

test("real MCP HTTP server enforces read_only and live permission changes end-to-end", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-mcp-http-perm-"));
  const allowedDir = join(root, "ws-allowed");
  const forbiddenDir = join(root, "ws-forbidden");
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(forbiddenDir, { recursive: true });
  writeFileSync(join(allowedDir, "readme.txt"), "read-content", "utf8");

  const appDbPath = join(root, "app.db");
  const secret = "http-token-permission-secret-at-least-32-characters";
  const seedDb = new Database(appDbPath);
  seedDb.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      is_admin INTEGER DEFAULT 0,
      knowledge_enabled INTEGER DEFAULT 0,
      account_status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE projects (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      workspace_path TEXT NOT NULL
    );
    CREATE TABLE servers (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER DEFAULT 22,
      ssh_user TEXT NOT NULL,
      private_key_path TEXT NOT NULL,
      public_key TEXT NOT NULL,
      connection_mode TEXT DEFAULT 'ssh',
      agent_id TEXT,
      os TEXT DEFAULT 'linux',
      status TEXT DEFAULT 'connected'
    );
    CREATE TABLE lims_instances (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL,
      server_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      version TEXT DEFAULT '',
      runtime_kind TEXT DEFAULT 'unknown',
      root_path TEXT NOT NULL,
      exe_path TEXT NOT NULL,
      forms_path TEXT NOT NULL,
      forms_bin_path TEXT NOT NULL,
      solution_assemblies_path TEXT NOT NULL,
      logfile_path TEXT NOT NULL,
      data_path TEXT NOT NULL,
      database_host TEXT DEFAULT '',
      database_name TEXT DEFAULT '',
      database_auth_type TEXT DEFAULT 'unknown',
      services_json TEXT DEFAULT '[]',
      build_profile_json TEXT DEFAULT '{}'
    );
    CREATE TABLE project_servers (
      id INTEGER PRIMARY KEY,
      project_id INTEGER NOT NULL,
      server_id INTEGER NOT NULL,
      remote_path TEXT NOT NULL,
      environment TEXT DEFAULT 'production',
      connection_mode TEXT DEFAULT 'ssh',
      lims_instance_id INTEGER
    );
    CREATE TABLE mcp_tokens (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL,
      token_id TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      project_id INTEGER,
      project_server_id INTEGER,
      default_server_id INTEGER,
      environment TEXT DEFAULT 'production',
      allow_all_projects INTEGER DEFAULT 0,
      can_create_projects INTEGER DEFAULT 0,
      permission TEXT NOT NULL DEFAULT 'read_write',
      active INTEGER DEFAULT 1,
      last_used_at TEXT
    );
    CREATE TABLE mcp_token_project_scopes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_id INTEGER NOT NULL,
      project_id INTEGER NOT NULL
    );
    CREATE TABLE mcp_token_server_scopes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_id INTEGER NOT NULL,
      server_id INTEGER NOT NULL
    );
  `);
  seedDb.prepare("INSERT INTO users (id, username, password_hash) VALUES (7, 'reader', 'unused')").run();
  seedDb.prepare("INSERT INTO projects (id, user_id, name, workspace_path) VALUES (101, 7, 'allowed', ?)").run(allowedDir);
  seedDb.prepare("INSERT INTO projects (id, user_id, name, workspace_path) VALUES (102, 7, 'forbidden', ?)").run(forbiddenDir);
  seedDb.prepare("INSERT INTO mcp_tokens (id, user_id, token_id, name, project_id, environment, allow_all_projects, can_create_projects, permission, active) VALUES (1, 7, 'live-perm-token', 'Live Token', 101, 'production', 0, 0, 'read_only', 1)").run();
  seedDb.prepare("INSERT INTO mcp_token_project_scopes (token_id, project_id) VALUES (1, 101)").run();
  seedDb.close();

  const port = await freePort();
  const child = spawn(process.execPath, ["--import", "tsx", "src/mcp/index.ts"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: {
      ...process.env,
      NODE_ENV: "test",
      JWT_SECRET: secret,
      MCP_PORT: String(port),
      DB_PATH: appDbPath,
      WORKSPACE_ROOT: root,
      RELAY_STATE_ROOT: join(root, "state"),
      KNOWLEDGE_CAPTURE_INTERVAL_MS: "60000",
      KNOWLEDGE_OUTBOX_PRUNE_INTERVAL_MS: "86400000",
      RELAY_MCP_SHUTDOWN_GRACE_MS: "250",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => { output += String(chunk); });
  child.stderr?.on("data", (chunk) => { output += String(chunk); });
  const base = `http://127.0.0.1:${port}`;
  const token = jwt.sign({ id: 7, username: "reader", tokenKind: "mcp", tokenId: "live-perm-token" }, secret);

  try {
    await waitForHealth(base, child, () => output);

    // 1. Read-only mode: read tools work within scope, write/exec tools fail before side effects.
    const readRes = await callMcpHttpTool(base, token, 1, "read_local_file", { project: "allowed", path: "readme.txt" });
    assert.equal(readRes.response.status, 200, output);
    assert.notEqual(readRes.rpc.result?.isError, true);
    assert.equal(rpcText(readRes.rpc), "read-content");

    const writeDenied = await callMcpHttpTool(base, token, 2, "write_local_file", { project: "allowed", path: "denied.txt", content: "nope" });
    assert.equal(writeDenied.response.status, 200, output);
    assert.equal(writeDenied.rpc.result?.isError, true);
    assert.match(rpcText(writeDenied.rpc), /Permission denied.*write_local_file.*read_write.*read_only/);
    assert.equal(existsSync(join(allowedDir, "denied.txt")), false);

    const execDenied = await callMcpHttpTool(base, token, 3, "relay_exec_remote", {});
    assert.equal(execDenied.rpc.result?.isError, true);
    assert.match(rpcText(execDenied.rpc), /Permission denied.*relay_exec_remote/);

    const sqlDenied = await callMcpHttpTool(base, token, 4, "samplemanager_sql_query", { sql: "SELECT 1" });
    assert.equal(sqlDenied.rpc.result?.isError, true);
    assert.match(rpcText(sqlDenied.rpc), /Permission denied.*samplemanager_sql_query/);

    // 2. Flip token permission live in DB to read_write: same JWT immediately gains scoped write access.
    const liveDb = new Database(appDbPath);
    liveDb.prepare("UPDATE mcp_tokens SET permission = 'read_write' WHERE id = 1").run();
    liveDb.close();

    const writeAllowed = await callMcpHttpTool(base, token, 5, "write_local_file", { project: "allowed", path: "created.txt", content: "ok-now" });
    assert.equal(writeAllowed.response.status, 200, output);
    assert.notEqual(writeAllowed.rpc.result?.isError, true);
    assert.equal(readFileSync(join(allowedDir, "created.txt"), "utf8"), "ok-now");

    const outOfScopeWrite = await callMcpHttpTool(base, token, 6, "write_local_file", { project: "forbidden", path: "nope.txt", content: "no" });
    assert.equal(outOfScopeWrite.rpc.result?.isError, true);
    assert.match(rpcText(outOfScopeWrite.rpc), /not allowed/i);
    assert.equal(existsSync(join(forbiddenDir, "nope.txt")), false);

    // 3. Flip token back to read_only: next write is immediately rejected again.
    const liveDb2 = new Database(appDbPath);
    liveDb2.prepare("UPDATE mcp_tokens SET permission = 'read_only' WHERE id = 1").run();
    liveDb2.close();

    const writeDeniedAgain = await callMcpHttpTool(base, token, 7, "write_local_file", { project: "allowed", path: "blocked2.txt", content: "no" });
    assert.equal(writeDeniedAgain.rpc.result?.isError, true);
    assert.match(rpcText(writeDeniedAgain.rpc), /Permission denied.*write_local_file/);
    assert.equal(existsSync(join(allowedDir, "blocked2.txt")), false);

    const audit = readFileSync(join(root, "state", "audit.jsonl"), "utf8");
    assert.match(audit, /"event":"tool_permission_denied".*"tool":"write_local_file"/);
  } finally {
    await stopChild(child);
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
  }
});
