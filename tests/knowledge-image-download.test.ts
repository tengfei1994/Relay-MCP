import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import sharp from "sharp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { eq } from "drizzle-orm";

test("read-only MCP client with no project can see previews and use revocable authenticated original downloads", async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-image-transfer-"));
  const env = { WORKSPACE_ROOT: root, RELAY_STATE_ROOT: join(root, "state"), DB_PATH: join(root, "app.db"),
    KNOWLEDGE_DB_PATH: join(root, "knowledge.db"), RELAY_PUBLIC_URL: "https://relay.example",
    KNOWLEDGE_IMAGE_PREVIEW_ENABLED: "true", KNOWLEDGE_IMAGE_DOWNLOAD_ENABLED: "true" };
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const { db, runMigrations } = await import("../src/server/db/index.js");
  const { users, mcpTokens } = await import("../src/server/db/schema.js");
  const { getKnowledgeStore } = await import("../src/server/knowledge-context.js");
  const { downloadRoutes } = await import("../src/server/routes/downloads.js");
  const { importKnowledgeProducts } = await import("../src/knowledge/knowledge-products.js");
  const { ProjectRegistry } = await import("../src/mcp/project-registry.js");
  const { registerToolsForUser } = await import("../src/mcp/register-tools.js");
  runMigrations();
  db.insert(users).values({ id: 7, username: "reviewer", passwordHash: "fixture", knowledgeEnabled: true }).run();
  db.insert(mcpTokens).values({ id: 9, userId: 7, name: "No projects", tokenId: "sample", allowAllProjects: false, permission: "read_only" }).run();
  const store = getKnowledgeStore(), registry = new ProjectRegistry(), app = Fastify();
  const server = new McpServer({ name: "image-test", version: "test" });
  const client = new Client({ name: "image-client", version: "test" });
  try {
    const docs = join(root, "docs");
    mkdirSync(docs);
    const original = await sharp({ create: { width: 400, height: 150, channels: 3, background: "#006687" } }).png().toBuffer();
    writeFileSync(join(docs, "dialog.png"), original);
    writeFileSync(join(docs, "user.md"), "# Manual\n\nCalibration ![Dialog](dialog.png)");
    const doc = importKnowledgeProducts(store, { root: docs, sampleManagerVersion: "21.3" }).documents[0];
    store.db.prepare("INSERT INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES(?,'product','now')").run(doc);
    await app.register(downloadRoutes);
    registerToolsForUser({ id: 7, username: "reviewer", tokenDbId: 9, allowAllProjects: false }, { server, registry, knowledge: store });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await server.connect(left);
    await client.connect(right);
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await client.callTool({ name, arguments: args });
      const content = response.content as any[];
      assert.ok(!response.isError, content[0].text);
      return { content, data: JSON.parse(content[0].text) };
    };
    const found = await call("knowledge_search", { query: "Calibration", imageMode: "refs" });
    const ref = found.data.references[0];
    assert.equal(found.content.length, 1);
    const args = { documentId: ref.documentId, chunkId: ref.chunkId, imageIds: [ref.images[0].imageId] };
    const preview = await call("knowledge_get", { ...args, imageMode: "preview" });
    assert.equal(preview.data.citations[0].documentId, doc);
    const block = preview.content[preview.data.images[0].contentIndex];
    assert.equal(block.type, "image");
    assert.equal((await sharp(Buffer.from(block.data, "base64")).metadata()).width, 400);
    assert.equal(preview.data.imageWarnings, undefined);
    await t.test("a corrupt image cannot hide a valid sibling, mislabel its block or remove the source text", async () => {
      const mixed = join(root, "mixed");
      mkdirSync(mixed);
      // Retain dimensions and chunk boundaries but corrupt the compressed pixels.
      const damaged = Buffer.from(original);
      const idat = damaged.indexOf("IDAT");
      assert.ok(idat > 0);
      damaged[idat + 4] ^= 0xff;
      writeFileSync(join(mixed, "bad.png"), damaged);
      writeFileSync(join(mixed, "good.png"), original);
      writeFileSync(join(mixed, "guide.md"), "# Panels\nCheck settings. ![Damaged](bad.png) ![Dialog](good.png)");
      const documentId = importKnowledgeProducts(store, { root: mixed, sampleManagerVersion: "21.3" }).documents[0];
      store.db.prepare("INSERT INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES(?,'product','now')").run(documentId);
      const source = { documentId, chunkId: documentId + ":chunk:0" };
      const refs = (await call("knowledge_get", { ...source, imageMode: "refs" })).data;
      const [broken, valid] = refs.images;
      assert.equal(broken.caption, "Damaged");
      for (const imageIds of [undefined, [valid.imageId, broken.imageId], [broken.imageId]]) {
        const result = await call("knowledge_get", { ...source, imageMode: "preview", imageIds });
        assert.deepEqual(result.data.citations, refs.citations);
        assert.equal(result.data.body, refs.body);
        assert.equal(result.data.imageCount, 2);
        assert.deepEqual(result.data.imageWarnings, [{ imageId: broken.imageId, code: "preview_unavailable" }]);
        assert.equal(result.content.length, imageIds?.length === 1 ? 1 : 2);
        if (imageIds?.length === 1) assert.deepEqual(result.data.images, []);
        else {
          assert.deepEqual(result.data.images, [{ ...valid, contentIndex: 1 }]);
          assert.deepEqual(result.content[1], block);
        }
      }
      const wrong = await client.callTool({ name: "knowledge_get", arguments: { ...source, imageMode: "preview",
        imageIds: [valid.imageId, args.imageIds[0]] } });
      assert.equal(wrong.isError, true);
      const bad = (await call("knowledge_get", { ...source, imageMode: "download", imageIds: [broken.imageId] })).data.download;
      const denied = await app.inject({ method: "GET", url: new URL(bad.downloadUrl).pathname, headers: { [bad.tokenHeader]: bad.token } });
      assert.equal(denied.statusCode, 404);
    });
    const invalid = await client.callTool({ name: "knowledge_get", arguments: { ...args, imageIds: [], imageMode: "download" } });
    assert.equal(invalid.isError, true);
    const { data: { download } } = await call("knowledge_get", { ...args, imageMode: "download" });
    assert.ok(download.downloadUrl.startsWith("https://relay.example/api/downloads/knowledge-images/"));
    assert.ok(!download.downloadUrl.includes(download.token));
    const fetchFile = (token = download.token) => app.inject({ method: "GET", url: new URL(download.downloadUrl).pathname,
      headers: { [download.tokenHeader]: token } });
    assert.equal((await fetchFile("wrong")).statusCode, 404);
    const ok = await fetchFile();
    assert.equal(ok.statusCode, 200, ok.statusCode !== 200 ? ok.body : "");
    assert.deepEqual(ok.rawPayload, original);
    assert.equal(ok.headers["x-relay-sha256"], createHash("sha256").update(original).digest("hex"));
    assert.match(ok.headers["cache-control"]!, /no-store/);
    assert.ok(!JSON.stringify(store.db.prepare("SELECT * FROM knowledge_image_downloads").all()).includes(download.token));
    assert.ok(!JSON.stringify(store.db.prepare("SELECT * FROM knowledge_audit").all()).includes(download.token));
    process.env.KNOWLEDGE_IMAGE_PREVIEW_ENABLED = "false";
    assert.equal((await client.callTool({ name: "knowledge_get", arguments: { ...args, imageMode: "preview" } })).isError, true);
    assert.equal((await fetchFile()).statusCode, 200);
    process.env.KNOWLEDGE_IMAGE_PREVIEW_ENABLED = "true";
    process.env.KNOWLEDGE_IMAGE_DOWNLOAD_ENABLED = "false";
    assert.equal((await client.callTool({ name: "knowledge_get", arguments: { ...args, imageMode: "download" } })).isError, true);
    assert.equal((await fetchFile()).statusCode, 404);
    assert.equal((await call("knowledge_get", { documentId: doc })).data.images, undefined);
    process.env.KNOWLEDGE_IMAGE_DOWNLOAD_ENABLED = "true";
    db.update(users).set({ knowledgeEnabled: false }).where(eq(users.id, 7)).run();
    assert.equal((await fetchFile()).statusCode, 404);
    db.update(users).set({ knowledgeEnabled: true }).where(eq(users.id, 7)).run();
    db.update(mcpTokens).set({ active: false }).where(eq(mcpTokens.id, 9)).run();
    assert.equal((await fetchFile()).statusCode, 404);
    db.update(mcpTokens).set({ active: true }).where(eq(mcpTokens.id, 9)).run();
    store.db.prepare("UPDATE knowledge_image_downloads SET expires_at=0").run();
    assert.equal((await fetchFile()).statusCode, 404);
  } finally {
    await client.close(); await server.close(); await app.close(); registry.close(); store.close();
    (db as any).session.client.close();
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true });
  }
});
