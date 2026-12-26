import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { zipSync } from "fflate";
import sharp from "sharp";
import { eq } from "drizzle-orm";

test("import history backfills only the selected product batch through the durable worker", { timeout: 60_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-batch-images-"));
  const env = { WORKSPACE_ROOT: root, RELAY_STATE_ROOT: join(root, "state"), DB_PATH: join(root,"app.db"),
    KNOWLEDGE_DB_PATH: join(root,"knowledge.db") };
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const { db, runMigrations } = await import("../src/server/db/index.js");
  const { users, projects } = await import("../src/server/db/schema.js");
  const { getKnowledgeStore } = await import("../src/server/knowledge-context.js");
  const { knowledgeRoutes } = await import("../src/server/routes/knowledge.js");
  const { importKnowledgeProductsAsync } = await import("../src/knowledge/knowledge-products.js");
  const { runPendingIngestJobs } = await import("../src/knowledge/ingest-worker.js");
  runMigrations();
  db.insert(users).values([
    { id: 1, username: "admin", isAdmin: true, knowledgeEnabled: true, passwordHash: "fixture" },
    { id: 2, username: "reader", isAdmin: false, knowledgeEnabled: true, passwordHash: "fixture" },
    { id: 3, username: "other", isAdmin: true, knowledgeEnabled: true, passwordHash: "fixture" },
  ]).run();
  const workspace = join(root, "private-project");
  mkdirSync(workspace);
  db.insert(projects).values({ id: 10, userId: 1, name: "source", workspacePath: workspace }).run();
  const store = getKnowledgeStore();
  const app = Fastify();
  app.decorate("authenticate", async (req: any) => {
    const id = Number(req.headers["x-user"] ?? 1);
    req.user = { id, isAdmin: id !== 2 };
  });
  await app.register(knowledgeRoutes);
  try {
    const archive = join(workspace, "private-source.zip");
    const page = Buffer.from("# Setup\n![First](one.png)\n![Second](two.png)");
    const outside = Buffer.from("# Other\n![Other](two.png)");
    const image = (width: number) => sharp({ create: { width, height: 90, channels: 3, background: "#3688af" } }).png().toBuffer();
    const first = await image(200);
    const pack = async (width?: number) => {
      const extras = width ? { "two.png": await image(width), "other.md": outside } : {};
      writeFileSync(archive, zipSync({ "manual.zip": zipSync({ "guide.md": page, "one.png": first, ...extras }) }));
    };
    await pack();
    const options = { root: archive, sampleManagerVersion: "21.3", classification: "product" as const, sourceProjectId: "10" };
    const batch = await importKnowledgeProductsAsync(store, options);
    const another = join(workspace, "another.zip");
    writeFileSync(another, zipSync({ "manual.zip": zipSync({ "other.md": outside }) }));
    const otherBatch = await importKnowledgeProductsAsync(store, { ...options, root: another });
    for (const id of [...batch.documents, ...otherBatch.documents])
      store.db.prepare("INSERT INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES(?,'product','now')").run(id);
    const docs = () => store.db.prepare("SELECT id,document_id,sha256 FROM knowledge_product_images ORDER BY start_offset").all() as { id: string; document_id: string }[];
    const chunks = () => store.db.prepare("SELECT * FROM knowledge_chunks ORDER BY id").all();
    const before = chunks();
    const original = docs();
    assert.equal(original.length, 1);
    await pack(400);
    const imports = "/api/knowledge/product-documents/imports";
    const route = (id: string) => imports + "/" + id + "/backfill-images";
    const url = route(batch.runId);
    const send = (payload: Record<string, unknown>, id = 1, target = url, key = "") => app.inject({
      url: target, method: "POST", payload, headers: { "x-user": String(id), ...(key ? { "Idempotency-Key": key } : {}) } });
    const status = async (target = url) => {
      const response = await app.inject({ url: target });
      assert.equal(response.statusCode, 200, response.body);
      assert.doesNotMatch(response.body, /private-source|private-project|source_root|payload_json|sourceKey|"plan"/);
      return response.json().job;
    };
    const wait = async () => {
      await runPendingIngestJobs(store);
      return status();
    };
    const scan = { action: "scan" };
    await t.test("import summaries and two-step cleanup remain admin only and reject stale scans", async () => {
      const endpoint = imports + "/image-cleanup";
      assert.equal((await send(scan, 2, endpoint)).statusCode, 403);
      assert.equal((await send({action:"apply"}, 1, endpoint)).statusCode, 400);
      const detail = await app.inject({url: imports + "/" + batch.runId});
      assert.deepEqual(detail.json().run.imageUsage, batch.imageUsage);
      const list = await app.inject({url: imports});
      assert.equal(list.json().runs.find((r:any) => r.id === batch.runId).imageUsage.newFiles, 1);
      const initial = (await send(scan, 1, endpoint)).json();
      assert.equal(initial.files, 0);
      store.db.prepare("INSERT INTO knowledge_image_blobs SELECT 'unused', mime_type,width,height,bytes,content FROM knowledge_image_blobs LIMIT 1").run();
      assert.equal((await send({ action: "apply", scan: initial.scan }, 1, endpoint)).statusCode, 409);
      const current = (await send(scan, 1, endpoint)).json();
      assert.equal(current.files, 1);
      const apply = { action: "apply", scan: current.scan };
      assert.equal((await send(apply, 2, endpoint)).statusCode, 403);
      const completed = await send(apply, 1, endpoint, "cleanup-1");
      assert.equal(completed.statusCode, 200, completed.body);
      assert.deepEqual(completed.json(), current);
      assert.deepEqual((await send(apply, 1, endpoint, "cleanup-1")).json(), current);
      assert.equal((await send(scan, 1, endpoint)).json().files, 0);
      assert.deepEqual(docs(), original);
    });
    await t.test("administrator only, no client-supplied path, version or unsigned writes", async () => {
      const list = await app.inject({ url: imports });
      assert.equal(list.statusCode, 200);
      assert.equal(list.json().runs.find((run: any) => run.id === batch.runId).canBackfillImages, true);
      assert.doesNotMatch(list.body, /private-source|private-project|source_root/);
      assert.equal((await send(scan, 2)).statusCode, 403);
      assert.equal((await app.inject({ url, headers: { "x-user": "2" } })).statusCode, 403);
      assert.equal((await send({ ...scan, root: archive })).statusCode, 400);
      assert.equal((await send({ ...scan, version: "22" })).statusCode, 400);
      assert.equal((await send({ action: "apply" })).statusCode, 400);
      assert.equal((await send(scan, 1, route("unknown"))).statusCode, 404);
      assert.equal(await status(), null);
      store.db.prepare("INSERT INTO knowledge_ingest_runs(id,source_locator,source_root,status,started_at,batch_metadata_json) VALUES('private','source',?,'succeeded','now',?)")
        .run(archive, JSON.stringify({ classification: "project", sourceProjectId: "10" }));
      assert.equal((await send(scan, 1, route("private"))).statusCode, 409);
      assert.equal((await app.inject({url: imports})).json().runs.find((r:any) => r.id === "private").canBackfillImages, false);
    });
    await t.test("scans are durable and idempotent, without adding pixels or reindexing", async () => {
      const firstScan = await send(scan, 1, url, "scan-1");
      assert.equal(firstScan.statusCode, 202, firstScan.body);
      assert.equal((await send(scan, 1, url, "scan-1")).json().job.id, firstScan.json().job.id);
      assert.equal((await send(scan)).json().job.id, firstScan.json().job.id);
      const completed = await wait();
      assert.equal(completed.status, "succeeded", JSON.stringify(completed));
      assert.equal(completed.canApply, true);
      assert.equal(completed.result.linked, 1);
      assert.equal(completed.result.unmatched, 1);
      assert.deepEqual(docs(), original);
      assert.deepEqual(chunks(), before);
      const apply = { action: "apply", scanId: completed.id };
      assert.equal((await send(apply, 3)).statusCode, 409);
      assert.equal((await send(apply, 1, route(otherBatch.runId))).statusCode, 409);
      await pack(500);
      assert.equal((await send(apply)).statusCode, 202);
      const stale = await wait();
      assert.equal(stale.status, "failed");
      assert.match(stale.error, /changed/);
      assert.deepEqual(docs(), original);
    });
    await t.test("confirmation adds only missing occurrences in this batch and preserves the original records", async () => {
      await send(scan);
      const completed = await wait();
      const apply = { action: "apply", scanId: completed.id };
      const request = await send(apply);
      assert.equal(request.statusCode, 202, request.body);
      const result = await wait();
      assert.equal(result.status, "succeeded", JSON.stringify(result));
      assert.equal(result.result.linked, 1);
      assert.equal(result.canApply, false);
      assert.equal(store.db.prepare("SELECT 1 FROM knowledge_ingest_jobs WHERE json_extract(payload_json,'$.plan') IS NOT NULL").get(), undefined);
      assert.deepEqual(docs()[0], original[0]);
      assert.deepEqual(docs().map(item => item.document_id), [batch.documents[0], batch.documents[0]]);
      assert.deepEqual(chunks(), before);
      assert.equal((await send(apply)).statusCode, 409);
      await send(scan);
      const repeat = await wait();
      assert.equal(repeat.result.existing, 1);
      assert.equal(repeat.result.linked, 0);
      assert.equal(repeat.canApply, false);
      assert.equal(store.db.prepare("SELECT 1 FROM knowledge_ingest_jobs WHERE kind<>'product_image_backfill'").get(), undefined);
      const audit = store.db.prepare("SELECT * FROM knowledge_audit WHERE action LIKE 'knowledge.images.%'").all();
      assert.ok(audit.length >= 4);
      assert.doesNotMatch(JSON.stringify(audit), /private-source|private-project|sourceKey/);
    });
    await t.test("missing ZIP, live role revocation and changed workspace fail without exposing paths", async () => {
      renameSync(archive, archive + ".saved");
      await send(scan);
      const missing = await wait();
      assert.equal(missing.status, "failed");
      assert.match(missing.error, /Restore the original ZIP/);
      renameSync(archive + ".saved", archive);
      await send(scan);
      db.update(users).set({ isAdmin: false }).where(eq(users.id, 1)).run();
      await runPendingIngestJobs(store);
      assert.equal((await app.inject({ url })).statusCode, 403);
      db.update(users).set({ isAdmin: true }).where(eq(users.id, 1)).run();
      assert.equal((await status()).status, "failed");
      db.update(projects).set({workspacePath: join(root,"moved")}).where(eq(projects.id,10)).run();
      await send(scan);
      assert.equal((await wait()).status, "failed");
      assert.equal(docs().length, 2);
    });
  } finally {
    await runPendingIngestJobs(store);
    await app.close(); store.close(); (db as any).session.client.close();
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 60 });
  }
});
