import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

test("Wiki generation status exposes normalized progress and admin controls", async () => {
  const root = mkdtempSync(join(process.cwd(), ".tmp-wiki-controls-http-"));
  const previous = { DB_PATH: process.env.DB_PATH, KNOWLEDGE_DB_PATH: process.env.KNOWLEDGE_DB_PATH, KNOWLEDGE_ENGINE_HOME: process.env.KNOWLEDGE_ENGINE_HOME, WEKNORA_BASE_URL: process.env.WEKNORA_BASE_URL, WEKNORA_KNOWLEDGE_BASE_ID: process.env.WEKNORA_KNOWLEDGE_BASE_ID };
  process.env.DB_PATH = join(root, "app.db"); process.env.KNOWLEDGE_DB_PATH = join(root, "knowledge.db"); process.env.KNOWLEDGE_ENGINE_HOME = join(root, "engine"); process.env.WEKNORA_BASE_URL = "http://127.0.0.1:1"; process.env.WEKNORA_KNOWLEDGE_BASE_ID = "fixture-kb";
  const { default: Fastify } = await import("fastify");
  const { db, runMigrations } = await import("../src/server/db/index.js");
  const { users } = await import("../src/server/db/schema.js");
  const { knowledgeRoutes } = await import("../src/server/routes/knowledge.js");
  const { getKnowledgeStore } = await import("../src/server/knowledge-context.js");
  const { enqueueWikiGeneration } = await import("../src/knowledge/ingest-worker.js");
  runMigrations();
  db.insert(users).values([{id:7,username:"admin",passwordHash:"unused",knowledgeEnabled:true},{id:8,username:"reader",passwordHash:"unused",knowledgeEnabled:true}]).run();
  const store = getKnowledgeStore();
  const app = Fastify();
  app.decorate("authenticate", async (request: any) => { request.user = request.headers["x-nonadmin"] ? { id: 8, isAdmin: false } : { id: 7, isAdmin: true }; });
  await app.register(knowledgeRoutes);
  try {
    const job = enqueueWikiGeneration(store, { topicGroupIds: ["topic-a", "topic-b", "topic-c", "topic-d"], triggerId: "manual-http", triggerKind: "manual" });
    assert.ok(job);
    store.db.prepare("UPDATE knowledge_ingest_jobs SET result_json=? WHERE id=?").run(JSON.stringify({ processed: 2, total: 4, generatedTotal: 2, failureTotal: 0, generated: [], failures: [] }), job!.id);
    store.db.prepare("UPDATE knowledge_ingest_jobs SET status='running',control_state='active',updated_at=? WHERE id=?").run("2020-01-01T00:00:00.000Z", job!.id);
    const historyAt = "2026-01-02T00:00:00.000Z";
    store.db.prepare(`INSERT INTO knowledge_ingest_jobs
      (id,kind,payload_json,status,available_at,result_json,created_at,updated_at,finished_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(
      "wiki-history-newer", "wiki_generation", JSON.stringify({ projectId: "", environment: "", topicGroupIds: [] }),
      "succeeded", historyAt, "{}", historyAt, historyAt, historyAt,
    );
    const status = await app.inject({ method: "GET", url: "/api/knowledge/wiki/generation?limit=1&offset=0&topicLimit=1&topicOffset=0" });
    assert.equal(status.statusCode, 200, status.body);
    assert.equal(status.json().jobsPage.limit, 1);
    assert.equal(status.json().jobsPage.offset, 0);
    assert.ok(status.json().jobsPage.total >= 1);
    assert.equal(status.json().topicsPage.limit, 1);
    assert.ok(Array.isArray(status.json().topics));
    assert.equal(status.json().jobs[0]?.id, job!.id);
    assert.equal(status.json().activeJobs[0]?.id, job!.id);
    const listed = status.json().jobs.find((entry: any) => entry.id === job!.id);
    assert.equal(listed.percent, 50); assert.equal(listed.processed, 2); assert.equal(listed.total, 4); assert.equal(listed.generated, 2); assert.equal(listed.controlState, "active"); assert.equal(listed.triggerKind, "manual");
    const paused = await app.inject({ method: "POST", url: `/api/knowledge/ingest-jobs/${encodeURIComponent(job!.id)}/control`, payload: { action: "pause" } });
    assert.equal(paused.statusCode, 200, paused.body); assert.ok(["paused", "pause_requested"].includes(paused.json().job.controlState));
    const resumed = await app.inject({ method: "POST", url: `/api/knowledge/ingest-jobs/${encodeURIComponent(job!.id)}/control`, payload: { action: "resume" } });
    assert.equal(resumed.statusCode, 200, resumed.body); assert.equal(resumed.json().job.controlState, "active"); assert.equal(resumed.json().job.percent, 50);
    const denied = await app.inject({ method: "POST", url: `/api/knowledge/ingest-jobs/${encodeURIComponent(job!.id)}/control`, headers: { "x-nonadmin": "1" }, payload: { action: "pause" } });
    assert.equal(denied.statusCode, 403);
    store.db.prepare("UPDATE knowledge_ingest_jobs SET status='succeeded' WHERE id=?").run(job!.id);
    const terminal = await app.inject({ method: "POST", url: `/api/knowledge/ingest-jobs/${encodeURIComponent(job!.id)}/control`, payload: { action: "pause" } });
    assert.equal(terminal.statusCode, 409);
    const { WikiGenerationService } = await import("../src/knowledge/wiki-generation.js");
    const { WikiService } = await import("../src/knowledge/wiki.js");
    for (const [id,title] of [["r","Reports overview"],["s","Report Settings"],["b","Batches"]]) {
      store.upsertDocument({ id, kind:"product_document", title, body:title, lifecycle:"approved", locator:id, sha256:id, createdAt:historyAt, updatedAt:historyAt });
      store.db.prepare("INSERT INTO knowledge_product_documents(id,document_family_id,document_type,source_path,source_sha256,version,topic_group_id,created_at,updated_at) VALUES(?,?,'guide',?,?,'1',?,?,?)")
        .run(id,id,id,id,id,historyAt,historyAt);
      store.db.prepare("INSERT INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES (?,'product',?)").run(id,historyAt);
    }
    const page = await new WikiGenerationService(store,undefined,{ chat: async () => ({text:JSON.stringify({ title:"Reports",sections:[
      {kind:"common", title:"Use reports", body:"Choose a report.",chunkRefs:["r:chunk:0","s:chunk:0"]}
    ]})}) } as never).generate({ topicGroupId:"r" });
    const url = "/api/knowledge/wiki/generation";
    const payload = { topicGroupIds:[page.topicGroupId] };
    assert.equal((await app.inject({method:"POST",url,payload})).json().queued,0);
    store.db.prepare("UPDATE knowledge_product_documents SET parser_version='new' WHERE id='r'").run();
    const preview = (await app.inject({url})).json();
    assert.equal(preview.summary.changed,1);
    assert.equal(preview.summary.total,2);
    assert.equal(preview.topics.find((topic:any)=>topic.needsUpdate).memberCount,2);
    new WikiService(store).publish({ actorId:7,isAdmin:true,id:page.pageId,reason:"review" });
    assert.equal((await app.inject({method:"POST",url,payload})).json().queued,0);
    assert.equal((await app.inject({url})).json().summary.protected,1);
    const queued = await app.inject({method:"POST",url,payload:{topicGroupIds:["b"]}});
    assert.equal(queued.statusCode,202);
    assert.equal(queued.json().queued,1);
    store.db.prepare("UPDATE knowledge_ingest_jobs SET control_state='paused' WHERE id=?").run(queued.json().job.id);
  } finally {
    await app.close(); store.close(); (db as any).session.client.close();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true });
  }
});
