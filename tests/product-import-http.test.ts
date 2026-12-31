import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("both product import HTTP endpoints and retry return durable background jobs", async () => {
  const root = mkdtempSync(join(tmpdir(), "product-http-"));
  const previous = { DB_PATH: process.env.DB_PATH, KNOWLEDGE_DB_PATH: process.env.KNOWLEDGE_DB_PATH };
  process.env.DB_PATH = join(root, "app.db"); process.env.KNOWLEDGE_DB_PATH = join(root, "knowledge.db");
  const { default: Fastify } = await import("fastify");
  const { db, runMigrations } = await import("../src/server/db/index.js");
  const { users } = await import("../src/server/db/schema.js");
  const { knowledgeRoutes } = await import("../src/server/routes/knowledge.js");
  const { getKnowledgeStore } = await import("../src/server/knowledge-context.js");
  const { runPendingIngestJobs } = await import("../src/knowledge/ingest-worker.js");
  runMigrations(); db.insert(users).values({ id: 1, username: "import-test", passwordHash: "not-used", isAdmin: true, knowledgeEnabled:true }).run();
  const source = join(root, "docs"); mkdirSync(source); writeFileSync(join(source, "guide.md"), "# Guide\nHello");
  const store = getKnowledgeStore();
  const app = Fastify();
  app.decorate("authenticate", async (req: any) => { req.user = { id: 1, isAdmin: !req.headers["x-nonadmin"] }; });
  const routes: string[] = [];
  app.addHook("onRoute", route => {
    if (route.method === "HEAD") return;
    assert.ok([route.onRequest].flat().includes(app.authenticate), route.url);
    routes.push([route.method, route.url, "auth", route.bodyLimit].filter(Boolean).join(" "));
  });
  await app.register(knowledgeRoutes);
  try {
    await app.ready();
    assert.deepEqual(routes, readFileSync(new URL("./fixtures/knowledge-routes.txt", import.meta.url), "utf8").trim().split(/\r?\n/));
    const payload = { root: source, sampleManagerVersion: "21.3", asynchronous: false, classification:"product" };
    assert.equal((await app.inject({method:"POST",url:"/api/knowledge/product-documents/import",payload:{root:source}})).statusCode,400);
    for (const endpoint of ["product-docs", "product-documents"]) {
      const request = { method: "POST" as const, url: `/api/knowledge/${endpoint}/import`, payload, headers: { "idempotency-key": endpoint } };
      const response = await app.inject(request);
      assert.equal(response.statusCode, 202, response.body);
      assert.equal(response.json().status, "queued");
      assert.equal((await app.inject(request)).json().id, response.json().id);
      await runPendingIngestJobs(store);
      const state = await app.inject({ url: `/api/knowledge/ingest-jobs/${response.json().id}` });
      assert.equal(state.json().job.status, "succeeded", state.body);
      const runId = state.json().job.result.runId;
      const jobs = new Set<string>();
      for (const [prefix, action] of [
        ["product-documents/imports", "knowledge.product_documents.retry"],
        ["operations/ingest-runs", "knowledge.operations.ingest_retry"],
      ]) {
        const base = "/api/knowledge/" + prefix;
        const detail = await app.inject({url: base + "/" + runId});
        assert.equal(detail.statusCode, 200, detail.body);
        assert.equal("diffs" in detail.json(), prefix.startsWith("operations"));
        assert.equal("batch_metadata_json" in detail.json().run, false);
        assert.equal("source_root" in detail.json().run, false);
        const retry = {method: "POST" as const, url: base + "/" + runId + "/retry", payload: {},
          headers: {"idempotency-key": "retry-" + endpoint}};
        assert.equal((await app.inject({...retry, url: base + "/missing/retry"})).statusCode, 404);
        const queued = await app.inject(retry);
        assert.equal(queued.statusCode, 202, queued.body);
        const jobId = queued.json().id;
        jobs.add(jobId);
        assert.equal((await app.inject(retry)).json().id, jobId);
        assert.equal((await app.inject({...retry, headers: {...retry.headers, "x-nonadmin":"1"}})).statusCode, 403);
        const audit = store.db.prepare("SELECT details_json FROM knowledge_audit WHERE entity_id=? AND action=? AND actor_id=1").get(runId, action) as {details_json:string};
        assert.equal(JSON.parse(audit.details_json).retryRunId, jobId);
      }
      assert.equal(jobs.size, 2, "the endpoints have distinct idempotency namespaces");
      await runPendingIngestJobs(store);
    }
    assert.equal((await app.inject({ method: "POST", url: "/api/knowledge/product-documents/import", payload, headers: { "x-nonadmin": "1" } })).statusCode, 403);
  } finally {
    await runPendingIngestJobs(store); await app.close(); store.close(); (db as any).session.client.close();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true });
  }
});
