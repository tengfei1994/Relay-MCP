import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("unlinking a project server requires the link to belong to that project", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-project-server-auth-"));
  const previousDbPath = process.env.DB_PATH;
  process.env.DB_PATH = join(root, "app.db");
  const { default: Fastify } = await import("fastify");
  const { eq } = await import("drizzle-orm");
  const { db, runMigrations } = await import("../src/server/db/index.js");
  const { users, projects, servers, projectServers } = await import("../src/server/db/schema.js");
  const { projectServerRoutes } = await import("../src/server/routes/project-servers.js");
  runMigrations();
  db.insert(users).values([{ id: 1, username: "first", passwordHash: "unused" }, { id: 2, username: "second", passwordHash: "unused" }]).run();
  db.insert(projects).values([{ id: 1, userId: 1, name: "first", workspacePath: root }, { id: 2, userId: 2, name: "second", workspacePath: root }]).run();
  db.insert(servers).values({ id: 1, userId: 2, name: "second-server", host: "", sshUser: "", privateKeyPath: "", publicKey: "" }).run();
  const link = db.insert(projectServers).values({ projectId: 2, serverId: 1, remotePath: "fixture", environment: "test" }).returning().get();
  const app = Fastify();
  app.decorate("authenticate", async (request: any) => { request.user = { id: Number(request.headers["x-user"]), isAdmin: false }; });
  await app.register(projectServerRoutes);
  try {
    const otherUsersLink = await app.inject({ method: "DELETE", url: `/api/projects/1/servers/${link.id}`, headers: { "x-user": "1" } });
    assert.equal(otherUsersLink.statusCode, 404);
    assert.ok(db.select().from(projectServers).where(eq(projectServers.id, link.id)).get(), "a link from another project must remain intact");
    const ownLink = await app.inject({ method: "DELETE", url: `/api/projects/2/servers/${link.id}`, headers: { "x-user": "2" } });
    assert.equal(ownLink.statusCode, 200);
    assert.equal(db.select().from(projectServers).where(eq(projectServers.id, link.id)).get(), undefined);
  } finally {
    await app.close();
    (db as any).session.client.close();
    if (previousDbPath === undefined) delete process.env.DB_PATH; else process.env.DB_PATH = previousDbPath;
    rmSync(root, { recursive: true, force: true });
  }
});
