import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import Fastify from "fastify";
import Database from "better-sqlite3";
import { visibleWikiPageIds, wikiPageVisible } from "../src/knowledge/wiki-access.js";

test("leaving Wiki mid-load cancels work without blocking a concurrent health check or later reads", async t => {
  const root = await mkdtemp(join(tmpdir(), "wiki-reads-"));
  const paths = { DB_PATH: join(root, "app.db"), KNOWLEDGE_DB_PATH: join(root, "knowledge.db"), KNOWLEDGE_ENGINE_HOME: join(root, "engine") };
  const before = Object.keys(paths).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, paths);
  const { db, runMigrations } = await import("../src/server/db/index.js");
  const { users } = await import("../src/server/db/schema.js");
  const { knowledgeRoutes } = await import("../src/server/routes/knowledge.js");
  const { getKnowledgeStore } = await import("../src/server/knowledge-context.js");
  runMigrations();
  db.insert(users).values({ id: 7, username: "reader", passwordHash: "unused", isAdmin: true, knowledgeEnabled: true }).run();
  db.insert(users).values({ id: 8, username: "public", passwordHash: "unused", knowledgeEnabled: true }).run();
  const store = getKnowledgeStore();
  const app = Fastify();
  t.after(async () => {
    await app.close();
    store.close();
    (db as any).session.client.close();
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  store.db.exec(`
    CREATE TEMP TABLE fixture(n INTEGER);
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1000)
      INSERT INTO fixture SELECT n FROM seq;
    INSERT INTO knowledge_documents(id,kind,title,body,lifecycle,source_locator,created_at,updated_at)
      SELECT 'doc'||n,'product_document','Guide '||n,'Example','approved','fixture/'||n,'now','now' FROM fixture;
    INSERT INTO knowledge_product_classifications(document_id,classification,updated_at)
      SELECT 'doc'||n,'product','now' FROM fixture;
    INSERT INTO knowledge_wiki_pages(id,page_key,title,body,topic_group_id,source_refs_json,created_by,created_at,updated_at,generation_status)
      SELECT 'p'||n,'page/'||n,'Page '||n,'Example','t'||n,json_array('doc'||n),0,'now','now','succeeded' FROM fixture;
    INSERT INTO knowledge_wiki_directory_assignments(identity_key,page_id,topic_group_id,display_path,taxonomy_version,created_at,updated_at)
      SELECT 'topic:t'||n,'p'||n,'t'||n,'Guides/Group '||(n%20),4,'now','now' FROM fixture;
    INSERT INTO knowledge_wiki_sections(id,page_id,section_key,section_kind,title,body,created_at,updated_at)
      SELECT 's'||n,'p'||n,'use','common','Use','Example','now','now' FROM fixture;
    INSERT INTO knowledge_wiki_section_citations(id,section_id,document_id,created_at)
      SELECT 'c'||n,'s'||n,'doc'||n,'now' FROM fixture;
    INSERT INTO knowledge_wiki_section_citations(id,section_id,document_id,created_at) VALUES ('missing','s1','unavailable','now');
    UPDATE knowledge_wiki_pages SET source_refs_json='bad-json' WHERE id='p2';
    UPDATE knowledge_documents SET lifecycle='draft' WHERE id='doc3';
    INSERT INTO knowledge_audit(id,action,entity_type,entity_id,details_json,occurred_at) VALUES
      ('prior','knowledge.reindex','index','one','{}','2026-01-01'),
      ('last','knowledge.operations.index_rebuild','index','two','{}','2026-01-02'),
      ('unrelated','other','index','three','{}','2026-01-03');
  `);
  await t.test("Web commits do not wait for a worker's open read snapshot", () => {
    assert.equal(store.db.pragma("journal_mode", { simple:true }), "wal");
    const reader = new Database(paths.KNOWLEDGE_DB_PATH, { readonly:true });
    try {
      const title = reader.prepare("SELECT title FROM knowledge_wiki_pages WHERE id='p4'").pluck();
      reader.transaction(() => {
        assert.equal(title.get(),"Page 4");
        store.db.exec("UPDATE knowledge_wiki_pages SET title='Updated' WHERE id='p4'");
        assert.equal(title.get(),"Page 4");
      })();
      assert.equal(title.get(),"Updated");
    } finally {
      reader.close();
      store.db.exec("UPDATE knowledge_wiki_pages SET title='Page 4' WHERE id='p4'");
    }
  });
  const prepare = store.db.prepare.bind(store.db);
  const spy = t.mock.method(store.db, "prepare");
  const visible = visibleWikiPageIds(store, true);
  assert.equal(visible.length, 997);
  assert.ok(spy.mock.callCount() < 10, "local pages must reuse source and citation statements");
  const rows = store.db.prepare("SELECT * FROM knowledge_wiki_pages WHERE id IN ('p1','p2','p3','p4')").all() as Record<string,unknown>[];
  for (const row of rows) assert.equal(visible.includes(String(row.id)), wikiPageVisible(store, row, true));
  assert.equal(visibleWikiPageIds(store, false).length, 0);
  spy.mock.resetCalls();

  let closed!: () => void;
  const disconnected = new Promise<void>(resolve => { closed = resolve; });
  let completed = false;
  app.decorate("authenticate", async (req: any) => {
    req.user = req.headers["x-public"] ? { id: 8, isAdmin: false } : { id: 7, isAdmin: true };
  });
  app.addHook("onRequest", async (request, reply) => {
    if (request.headers["x-departing"]) {
      reply.raw.once("close", () => { completed = reply.raw.writableFinished; closed(); });
    }
  });
  app.get("/api/health", async () => ({ ok: true }));
  await app.register(knowledgeRoutes);
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const outline = base + "/api/knowledge/wiki/navigation";
  const terminate = t.mock.method(Worker.prototype, "terminate");
  // Pin a real read behind the fixture's writer lock. The health check
  // starts only after Node has started the navigation worker.
  store.db.pragma("journal_mode = DELETE");
  store.db.exec("BEGIN EXCLUSIVE");
  const online = new Promise<void>(resolve => {
    process.once("worker", worker => worker.once("online", resolve));
  });
  const controller = new AbortController();
  const oldRequest = fetch(outline, { headers: { "x-departing": "1" }, signal: controller.signal });
  const cancelled = assert.rejects(oldRequest, { name: "AbortError" });
  await online;
  const index = fetch(base + "/api/knowledge/operations/index");
  const health = await fetch(base + "/api/health", { signal: AbortSignal.timeout(8000) });
  assert.deepEqual(await health.json(), { ok: true });
  controller.abort();
  await Promise.all([cancelled, disconnected]);
  store.db.exec("ROLLBACK");
  assert.equal(completed, false, "the first outline was still in flight during the health check");
  assert.equal(terminate.mock.callCount(), 1, "the server terminated the abandoned worker");
  await terminate.mock.calls[0].result;
  terminate.mock.restore();
  const result = await (await index).json() as any;
  assert.equal(result.index.lastRebuild.occurred_at, "2026-01-02");
  store.db.pragma("journal_mode = WAL");
  const next = await (await fetch(outline)).json() as any;
  assert.equal(next.descendantTotal, 997);
  const list = await (await fetch(base + "/api/knowledge/wiki?limit=2")).json() as any;
  assert.equal(list.total, 997);
  assert.equal(list.items.length, 2);
  const mainSql = spy.mock.calls.map(call => String(call.arguments[0])).join("\n");
  assert.doesNotMatch(mainSql, /member_topics_json|knowledge_audit WHERE action IN|FROM knowledge_wiki_directory_assignments/);

  await t.test("one search window shares its authorization queries", async () => {
    spy.mock.resetCalls();
    const found = await (await fetch(outline + "?search=Page&limit=100")).json() as any;
    assert.equal(found.pages.length, 100);
    assert.ok(spy.mock.callCount() < 15, "do not prepare grants or source queries per page");
    assert.ok(!spy.mock.calls.some(call => /knowledge_wiki_section_citations|FROM knowledge_documents d/.test(String(call.arguments[0]))),
      "source and citation statements must also execute outside Web");
  });

  // Inject changes after the worker's read transaction and before HTTP serialization.
  let onSnapshot = () => {};
  spy.mock.mockImplementation((sql: string) => {
    if (sql.includes("FROM knowledge_wiki_read_epochs")) onSnapshot();
    return prepare(sql);
  });
  const headers = { "x-public": "1" };
  await t.test("a provider switch during the queued local snapshot rejects the old list", async () => {
    onSnapshot = () => {
      onSnapshot = () => {};
      store.db.exec(`INSERT OR REPLACE INTO knowledge_integration_settings(key,value,updated_by,updated_at)
        VALUES('product_provider','weknora',7,'now')`);
    };
    try {
      const response = await fetch(base + "/api/knowledge/wiki?limit=2");
      assert.equal(response.status, 409);
      assert.doesNotMatch(await response.text(), /"total"|"items"/);
    } finally {
      store.db.exec("DELETE FROM knowledge_integration_settings WHERE key='product_provider'");
    }
  });
  await t.test("unrelated ingestion cannot invalidate the outline", async () => {
    let changes = 0;
    onSnapshot = () => {
      prepare(`INSERT INTO knowledge_documents(id,kind,title,body,lifecycle,source_locator,created_at,updated_at)
        VALUES (?,'product_document','Other','Other','approved','fixture','now','now')`).run("unrelated" + ++changes);
    };
    const response = await fetch(outline);
    assert.equal(response.status, 200);
    assert.ok(changes > 0);
  });
  await t.test("a restricted citation outside the returned window invalidates folder metadata", async () => {
    store.db.exec("UPDATE knowledge_wiki_pages SET status='published' WHERE id IN ('p5','p25','p6','p26')");
    onSnapshot = () => {};
    const before = await (await fetch(outline, { headers })).json() as any;
    assert.equal(before.descendantTotal, 4);
    assert.equal(before.pages.length, 0);
    let changed = false;
    onSnapshot = () => {
      if (changed) return;
      changed = true;
      store.db.exec("INSERT INTO knowledge_wiki_section_citations(id,section_id,document_id,created_at) VALUES ('private','s5','denied','now')");
    };
    const after = await (await fetch(outline, { headers })).json() as any;
    assert.equal(after.descendantTotal, 3);
    assert.equal(after.nodes.length, 1);
    assert.equal(after.pages[0].id, "p25");
  });
  await t.test("a reader cannot receive an article withdrawn during navigation", async () => {
    store.db.exec(`
      UPDATE knowledge_wiki_pages SET status='published',body='withdrawn text' WHERE id='p4';
      UPDATE knowledge_wiki_pages SET status='published' WHERE id='p24';
      UPDATE knowledge_wiki_directory_assignments SET classification_source='reading_topic' WHERE page_id IN ('p4','p24');
    `);
    const url = outline + "?path=Guides%2FGroup%204&view=reader";
    onSnapshot = () => {};
    assert.match(await (await fetch(url, { headers })).text(), /withdrawn text/);
    onSnapshot = () => store.db.exec("UPDATE knowledge_wiki_pages SET status='deprecated' WHERE id='p4'");
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /withdrawn text/);
  });
  await t.test("in-place redaction invalidates article bodies and sections", async () => {
    const url = outline + "?path=Guides%2FGroup%204&view=reader";
    onSnapshot = () => store.db.exec(`
      UPDATE knowledge_wiki_pages SET body='corrected' WHERE id='p24';
      UPDATE knowledge_wiki_sections SET body='redacted' WHERE page_id='p24';`);
    const result = await (await fetch(url, {headers})).json() as any;
    assert.equal(result.articles[0].body, "corrected");
    assert.equal(result.articles[0].sections[0].body, "redacted");
  });
  await t.test("a concurrent directory repair supersedes the worker's old plan", async () => {
    store.db.exec("UPDATE knowledge_wiki_directory_assignments SET taxonomy_version=2 WHERE page_id='p24'");
    spy.mock.resetCalls();
    let checks = 0;
    onSnapshot = () => {
      if (++checks === 2) store.db.exec("UPDATE knowledge_wiki_directory_assignments SET taxonomy_version=4,display_path='New path' WHERE page_id='p24'");
    };
    const result = await (await fetch(outline + "?search=Page%2024", { headers })).json() as any;
    assert.equal(result.pages[0].directoryPath, "New path");
    assert.ok(!spy.mock.calls.some(call => String(call.arguments[0]).includes("AS __wiki_rowid")), "never rebuild the catalog on Web");
  });
  await t.test("source metadata invalidates an in-flight directory plan", async () => {
    store.db.exec("DELETE FROM knowledge_wiki_directory_assignments WHERE page_id='p24'");
    let checks = 0;
    onSnapshot = () => {
      if (++checks === 2) store.db.exec("UPDATE knowledge_documents SET solution='Changed' WHERE id='doc24'");
    };
    const response = await fetch(outline);
    assert.equal(response.status, 409);
    assert.equal(prepare("SELECT 1 FROM knowledge_wiki_directory_assignments WHERE page_id='p24'").get(), undefined);
    onSnapshot = () => {};
    assert.equal((await fetch(outline)).status, 200);
  });
  await t.test("draft coverage changes invalidate the whole outline", async () => {
    store.db.exec(`
      UPDATE knowledge_wiki_pages SET title='Coverage '||id WHERE id IN ('p70','p71');
      UPDATE knowledge_wiki_pages SET generation_status='manual',source_refs_json='["doc70"]' WHERE id='p71';
      INSERT INTO knowledge_wiki_page_revisions(id,page_id,revision,title,body,change_reason,author_id,created_at)
        VALUES('r70','p70',1,'Page 70','Body','test',0,'now'),('r71','p71',1,'Page 71','Body','test',0,'now');
      INSERT INTO knowledge_wiki_article_revisions(page_id,revision,member_topics_json,layout_json,sections_json)
        VALUES ('p70',1,'["t71"]','{}','[]');
    `);
    const query = outline + "?search=Coverage";
    const includesDraft = async () => ((await (await fetch(query)).json() as any).pages as Array<{id:string}>).some(row => row.id === "p71");
    onSnapshot = () => {};
    assert.equal(await includesDraft(), true);
    onSnapshot = () => store.db.exec("UPDATE knowledge_wiki_pages SET generation_status='succeeded' WHERE id='p71'");
    assert.equal(await includesDraft(), false);
    onSnapshot = () => store.db.exec("UPDATE knowledge_wiki_page_revisions SET author_id=7 WHERE id='r71'");
    assert.equal(await includesDraft(), true);
    store.db.exec("UPDATE knowledge_wiki_page_revisions SET author_id=0 WHERE id='r71'");
    onSnapshot = () => store.db.exec("UPDATE knowledge_wiki_article_revisions SET member_topics_json='[]' WHERE page_id='p70'");
    assert.equal(await includesDraft(), true);
  });
  await t.test("repeated source withdrawals result in a bounded conflict", async () => {
    let changes = 0;
    onSnapshot = () => prepare("UPDATE knowledge_documents SET lifecycle='draft' WHERE id=?").run("doc" + (30 + ++changes));
    const result = await fetch(outline);
    assert.equal(result.status, 409);
    assert.equal(changes, 2);
  });
  await t.test("a blocked directory writer leaves health responsive and rolls back on disconnect", {timeout:15000}, async () => {
    onSnapshot = () => {};
    store.db.exec("DELETE FROM knowledge_wiki_directory_assignments");
    spy.mock.resetCalls();
    const blocked = new AbortController();
    let generation = 0;
    let started!: () => void, finished!: () => void, closed!: () => void;
    const online = new Promise<void>(resolve => { started = resolve; });
    const exited = new Promise<void>(resolve => { finished = resolve; });
    const disconnected = new Promise<void>(resolve => { closed = resolve; });
    const track = (worker: Worker) => {
      if (++generation === 2) {
        worker.once("online", started);
        worker.once("exit", finished);
      }
    };
    const socket = (request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse) => {
      if (request.headers["x-blocked-repair"]) response.once("close", closed);
    };
    app.server.on("request", socket);
    process.on("worker", track);
    store.db.exec("BEGIN IMMEDIATE");
    try {
      const cancelled = assert.rejects(fetch(outline, {headers:{"x-blocked-repair":"1"}, signal:blocked.signal}), {name:"AbortError"});
      await online;
      // A second outline should queue behind this writer without occupying
      // the remaining read slot.
      const second = assert.rejects(fetch(outline, {signal:blocked.signal}), {name:"AbortError"});
      // Let the worker enter SQLite lock contention and keep the writer
      // locked until after its slot is released.
      await new Promise(resolve => setTimeout(resolve, 400));
      const ping = await fetch(base + "/api/health", {signal:AbortSignal.timeout(2000)});
      assert.equal(ping.status, 200);
      const read = await fetch(base + "/api/knowledge/operations/index", {signal:AbortSignal.timeout(2000)});
      assert.equal(read.status,200);
      assert.equal(((await read.json()) as any).index.lastRebuild.occurred_at,"2026-01-02");
      blocked.abort();
      await Promise.all([cancelled, second, disconnected]);
      await Promise.race([exited, new Promise((_, reject) =>
        setTimeout(() => reject(new Error("abandoned writer still waiting for the lock")), 2000).unref())]);
    } finally {
      blocked.abort();
      process.off("worker", track);
      app.server.off("request", socket);
      store.db.exec("ROLLBACK");
    }
    await exited;
    assert.equal(prepare("SELECT COUNT(*) FROM knowledge_wiki_directory_assignments").pluck().get(), 0);
    assert.equal((await fetch(outline)).status, 200);
    assert.ok(Number(prepare("SELECT COUNT(*) FROM knowledge_wiki_directory_assignments").pluck().get()) > 900);
    assert.ok(!spy.mock.calls.some(call => /(?:INSERT INTO|DELETE FROM) knowledge_wiki_directory_assignments/.test(String(call.arguments[0]))));
  });
});
