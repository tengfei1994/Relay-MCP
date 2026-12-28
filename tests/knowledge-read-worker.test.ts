import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import { readKnowledgeInWorker, repairWikiDirectoryInWorker } from "../src/server/knowledge-read-worker.js";
import { createKnowledgeStore, enableWebKnowledgeWal } from "../src/knowledge/store.js";
import { visibleWikiPageIds, wikiReadEpoch } from "../src/knowledge/wiki-access.js";
import { WikiService } from "../src/knowledge/wiki.js";
import { readWikiSnapshot } from "../src/server/wiki-read.js";

test("WAL initialization defers a contested upgrade without blocking the Web connection", async () => {
  const root = mkdtempSync(join(tmpdir(), "knowledge-wal-"));
  const db = new Database(join(root,"test.db"));
  db.exec("CREATE TABLE sample(value INTEGER); INSERT INTO sample VALUES (7)");
  const reader = new Database(db.name, {readonly:true});
  try {
    db.pragma("busy_timeout = 4000");
    reader.exec("BEGIN; SELECT * FROM sample");
    const start = performance.now();
    enableWebKnowledgeWal(db);
    assert.ok(performance.now()-start < 1000);
    assert.equal(db.pragma("busy_timeout",{simple:true}),4000);
    assert.equal(db.prepare("SELECT value FROM sample").pluck().get(),7);
    reader.exec("ROLLBACK");
    for (let i=0; i<60 && db.pragma("journal_mode",{simple:true}) !== "wal"; i++)
      await new Promise(resolve => setTimeout(resolve,50));
    assert.equal(db.pragma("journal_mode",{simple:true}),"wal");
    assert.equal(db.pragma("busy_timeout",{simple:true}),4000);
  } finally {
    reader.close();
    db.close();
    rmSync(root,{ recursive:true, force:true });
  }
});

test("directory repair shares a single writer but cancellation is per reader", { timeout: 15000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "knowledge-repair-"));
  const store = createKnowledgeStore({ dbPath: join(root, "knowledge.db") });
  const db = store.db;
  const first = new AbortController(), second = new AbortController();
  let workers = 0;
  const track = () => { workers++; };
  try {
    db.exec(`INSERT INTO knowledge_wiki_pages(id,page_key,title,body,created_by,created_at,updated_at)
      VALUES('page','key','Test','Example',0,'now','now')`);
    const repair = { kind:"directoryRepair" as const, scope:{}, directoryEpoch:wikiReadEpoch(store, {}, true) };
    db.exec("BEGIN IMMEDIATE");
    // Drain the startup event for the test runner's TypeScript loader.
    await new Promise<void>(resolve => setImmediate(resolve));
    process.on("worker", track);
    const online = new Promise<void>(resolve => process.once("worker", worker => worker.once("online", resolve)));
    const left = assert.rejects(repairWikiDirectoryInWorker(db, repair, first.signal), { name:"AbortError" });
    const remaining = repairWikiDirectoryInWorker(db, repair, second.signal);
    await online;
    first.abort();
    await left;
    db.exec("ROLLBACK");
    await remaining;
    assert.equal(workers, 1);
    assert.equal(db.prepare("SELECT page_id FROM knowledge_wiki_directory_assignments").pluck().get(), "page");
  } finally {
    process.off("worker", track);
    first.abort();
    second.abort();
    if (db.inTransaction) db.exec("ROLLBACK");
    store.close();
    await rm(root, { recursive:true, force:true, maxRetries:10, retryDelay:100 });
  }
});

test("disconnecting the last reader terminates a planner before it takes the write lock", { timeout:15000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "knowledge-cancel-plan-"));
  const store = createKnowledgeStore({ dbPath: join(root, "knowledge.db") });
  const controller = new AbortController();
  try {
    const terminate = t.mock.method(Worker.prototype, "terminate");
    const started = new Promise<void>(resolve => process.once("worker", () => resolve()));
    const repair = {kind:"directoryRepair" as const, scope:{}, directoryEpoch:wikiReadEpoch(store,{},true)};
    const left = assert.rejects(repairWikiDirectoryInWorker(store.db, repair, controller.signal), {name:"AbortError"});
    await started;
    controller.abort();
    await left;
    assert.equal(terminate.mock.callCount(), 1);
    await terminate.mock.calls[0].result;
  } finally {
    controller.abort();
    store.close();
    await rm(root, { recursive:true, force:true, maxRetries:10, retryDelay:100 });
  }
});

test("long Knowledge reads leave the event loop responsive and cancellation releases the worker", async () => {
  const root = mkdtempSync(join(tmpdir(), "knowledge-read-worker-"));
  const db = new Database(join(root, "test.db"));
  db.exec("CREATE TABLE sample(value INTEGER); INSERT INTO sample VALUES (7)");
  const controller = new AbortController();
  try {
    const slow = readKnowledgeInWorker(db, [{ mode: "get", sql: "WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x<20000000) SELECT SUM(x) AS total FROM n" }], controller.signal);
    const rejected = assert.rejects(slow, { name: "AbortError" });
    let timerRan = false;
    await new Promise<void>(resolve => setTimeout(() => { timerRan = true; resolve(); }, 50));
    assert.equal(timerRan, true, "the main event loop must not wait for the SQLite scan");
    controller.abort();
    await rejected;
    const [result] = await readKnowledgeInWorker(db, [{ mode: "get", sql: "SELECT value FROM sample" }]) as [{value:number}];
    assert.equal(result.value, 7);
    const [fallback] = await readKnowledgeInWorker(db, [{ mode: "get", sql: "SELECT * FROM missing_table", fallback: { count: 0 } }]);
    assert.deepEqual(fallback, { count: 0 });
  } finally {
    controller.abort();
    db.close();
    // On Windows the cancelled worker can still hold the SQLite file until
    // its native call returns. Keep cleanup bounded and fail if it stays open.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("in-memory reads use the original connection", async () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE sample(value INTEGER); INSERT INTO sample VALUES (9)");
    assert.deepEqual(await readKnowledgeInWorker(db, [{ mode: "all", sql: "SELECT value FROM sample" }]), [[{ value: 9 }]]);
  } finally { db.close(); }
});

test("the worker omits an oversized outline before transferring a small branch", t => {
  const root = mkdtempSync(join(tmpdir(),"wiki-oversize-"));
  const store = createKnowledgeStore({dbPath:join(root,"knowledge.db")});
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  const original = WikiService.prototype.navigationIndex;
  t.mock.method(WikiService.prototype,"navigationIndex",function(this:WikiService,input:Parameters<typeof original>[0]){
    const index = original.call(this,input);
    index.get("")!.descendantTotal = 100_001;
    return index;
  });
  const snapshot = readWikiSnapshot(store.db,{kind:"navigation",canProduct:true,buildIndex:true,input:{actorId:7,path:"Branch"}});
  assert.ok("navigation" in snapshot);
  assert.equal(snapshot.navigation.descendantTotal,0);
  assert.equal(snapshot.index,undefined);
});

test("the bulk access query probes only referenced product IDs and still rejects missing sources", t => {
  const root = mkdtempSync(join(tmpdir(),"wiki-bulk-access-"));
  const store = createKnowledgeStore({dbPath:join(root,"knowledge.db")});
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  store.db.exec(`
    CREATE TEMP TABLE fixture(n INTEGER PRIMARY KEY);
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<512)
      INSERT INTO fixture SELECT n FROM seq;
    INSERT INTO knowledge_documents(id,kind,title,body,lifecycle,source_locator,created_at,updated_at)
      SELECT 'doc'||n,'product_document','Title','Body','verified','fixture/'||n,'now','now' FROM fixture;
    INSERT INTO knowledge_product_classifications(document_id,classification,updated_at)
      SELECT 'doc'||n,'product','now' FROM fixture;
    INSERT INTO knowledge_wiki_pages(id,page_key,title,body,source_refs_json,created_by,created_at,updated_at)
      SELECT 'p'||n,'page/'||n,'Title','Text',json_array('doc'||(n-1)),0,'now','now' FROM fixture WHERE n<=257;`);
  const spy = t.mock.method(store.db,"prepare");
  const ids = visibleWikiPageIds(store,true);
  assert.equal(ids.length,256);
  assert.ok(!ids.includes("p1"));
  const sql = spy.mock.calls.map(c=>String(c.arguments[0])).find(s=>s.includes("idx_wiki_source_documents"));
  spy.mock.restore();
  assert.ok(sql);
  const plan = store.db.prepare("EXPLAIN QUERY PLAN "+sql).all("[]") as {detail:string}[];
  assert.ok(plan.some(r=>/SEARCH d .*idx_wiki_source_documents.*id=\?/.test(r.detail)),JSON.stringify(plan));
});

test("a warm Wiki index pages through one branch and drops stale access, status, and citation grants", async t => {
  const root = mkdtempSync(join(tmpdir(), "wiki-index-"));
  const store = createKnowledgeStore({ dbPath: join(root, "knowledge.db") });
  t.after(async () => { store.close(); await rm(root, {recursive:true,force:true,maxRetries:8,retryDelay:100}); });
  store.grantAcl("project",7,true);
  store.db.exec(`
    INSERT INTO knowledge_wiki_pages(id,page_key,title,body,status,created_by,created_at,updated_at)
      VALUES ('a','a','Alpha','one','published',0,'now','now'),('b','b','Beta','two','draft',0,'now','now'),
        ('c','c','Gamma','three','draft',0,'now','now');
    INSERT INTO knowledge_wiki_directory_assignments(identity_key,page_id,display_path,classification_source,taxonomy_version,created_at,updated_at)
      SELECT 'page:'||id,id,'Guides/Sample','reading_topic',4,'now','now' FROM knowledge_wiki_pages;`);
  const load = async (input: Record<string, unknown>, canProduct = true) => {
    const [result] = await readKnowledgeInWorker(store.db,{kind:"navigation",canProduct,input:{actorId:7,...input}}) as any[];
    assert.equal(result.index,undefined);
    return result.navigation;
  };
  const path = "Guides/Sample";
  assert.equal((await load({})).descendantTotal,3);
  const window = await load({path,readTopic:true,limit:1,offset:1});
  assert.equal(window.articles[0].body,"two");
  assert.equal(window.total,3);
  assert.equal((await load({actorId:8})).descendantTotal,1);
  assert.equal((await load({status:"draft"})).descendantTotal,2);
  assert.equal((await load({search:"Alpha"})).descendantTotal,1);
  assert.equal((await load({},false)).descendantTotal,0);
  store.db.exec("DELETE FROM knowledge_acl WHERE user_id=7");
  assert.equal((await load({path})).descendantTotal,1);
  store.grantAcl("project",7,true);
  assert.equal((await load({path})).descendantTotal,3);
  store.db.exec(`UPDATE knowledge_wiki_pages SET source_refs_json='["withdrawn"]' WHERE id='b'`);
  assert.deepEqual((await load({path})).pages.map((p:any)=>p.id),["a","c"]);
  store.db.exec("UPDATE knowledge_wiki_pages SET status='published' WHERE id='c'");
  assert.equal((await load({status:"draft"})).descendantTotal,0);
});

test("the worker remains CommonJS when its parent uses --input-type=module", () => {
  const root = mkdtempSync(join(tmpdir(), "knowledge-read-esm-"));
  try {
    const moduleUrl = pathToFileURL(join(process.cwd(), "src/server/knowledge-read-worker.ts")).href;
    const databasePath = join(root, "test.db");
    const script = `import Database from 'better-sqlite3'; import {readKnowledgeInWorker} from ${JSON.stringify(moduleUrl)};
      const db=new Database(${JSON.stringify(databasePath)}); db.exec('CREATE TABLE t(x INTEGER); INSERT INTO t VALUES (7)');
      const [row]=await readKnowledgeInWorker(db,[{mode:'get',sql:'SELECT x FROM t'}]); db.close(); if(row.x!==7) process.exit(1);`;
    const child = spawnSync(process.execPath, ["--import", "tsx/esm", "--input-type=module", "-e", script], { cwd: process.cwd(), encoding: "utf8", timeout: 15000 });
    assert.equal(child.status, 0, child.stderr);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
