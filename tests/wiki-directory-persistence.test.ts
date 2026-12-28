import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createKnowledgeStore } from "../src/knowledge/store.ts";
import { WikiService } from "../src/knowledge/wiki.ts";
import {
  backfillWikiDirectoryAssignments,
  ensureWikiDirectoryAssignments,
  listWikiDirectoryAssignments,
  refreshWikiDirectoryAssignments,
  classifyWikiDirectory,
} from "../src/knowledge/wiki-directory-assignments.ts";

function cleanup(root: string): void {
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}

test("reading paths group equivalent guide layouts, localized actions and component variants without merging arbitrary prefixes", () => {
  const entries = [
    ["SampleManager/DS HTML5/Content/SM/Batch", "Batch overview"],
    ["SampleManager/User/Batch Settings", "Creating a batch"],
    ["SampleManager/Dev/Form Designer/AQCChartPool/Properties", "AQCChartPool.Hide Property"],
    ["SampleManager/Dev/Form-Designer/AqcChartParameters", "AqcChartParameters Property"],
    ["SampleManager/User/实验室", "创建样品"],
    ["SampleManager/User/实验室", "编辑样品"],
    ["SampleManager/Dev/CertJob", "CertJob overview"],
    ["SampleManager/Dev/CertSample", "CertSample overview"],
  ].map(([path, title]) => ({ title, rawPath: path + "/" + title, identityKey: title, pageId: title }));
  const groups = classifyWikiDirectory(entries);
  const reversed = classifyWikiDirectory([...entries].reverse());
  const paths = entries.map(item => groups.get(item.identityKey)?.displayPath);
  assert.deepEqual(paths, entries.map(item => reversed.get(item.identityKey)?.displayPath));
  assert.deepEqual(paths[0], ["SampleManager", "Batch"]);
  assert.deepEqual(paths[0], paths[1]);
  assert.deepEqual(paths[2], ["SampleManager", "Form Designer", "AQCChart"]);
  assert.deepEqual(paths[2], paths[3]);
  assert.deepEqual(paths[4], ["SampleManager", "实验室", "样品"]);
  assert.deepEqual(paths[4], paths[5]);
  assert.deepEqual(paths[6], ["SampleManager"]);
  assert.deepEqual(paths[7], ["SampleManager"]);
});

test("related guide areas share one business category without adding a single-child wrapper", () => {
  const entries = ["Sample","Batch","Instrument"].flatMap(area=>["Overview","Setup"].map(action=>({
    identityKey: area+action,pageId:area+action,title:area+" "+action,rawPath:"SampleManager/User/"+area+"/"+area+" "+action,
  })));
  const result = classifyWikiDirectory(entries);
  assert.deepEqual(result.get("SampleOverview")?.displayPath,["SampleManager","Sample management","Sample"]);
  assert.deepEqual(result.get("BatchSetup")?.displayPath,["SampleManager","Sample management","Batch"]);
  assert.deepEqual(result.get("InstrumentSetup")?.displayPath,["SampleManager","Instrument"]);
});

test("a standalone reference library still groups related functions", () => {
  const entries = ["IsApril() Expression Function","IsMay() Expression Function"].map(title=>({
    identityKey:title,pageId:title,title,rawPath:"SampleManager/VGL/"+title,
  }));
  const groups = classifyWikiDirectory(entries);
  for (const row of entries) assert.deepEqual(groups.get(row.identityKey)?.displayPath,["SampleManager","VGL","Dates and times"]);
});

test("a common parent with its own chapters stays readable alongside its child topics", t => {
  const root = mkdtempSync(join(tmpdir(),"wiki-parent-reader-"));
  const store = createKnowledgeStore({dbPath:join(root,"knowledge.db")});
  t.after(()=>{ store.close(); cleanup(root); });
  const wiki = new WikiService(store);
  const actor = {actorId:7,isAdmin:true};
  for (const title of ["Intro","Setup","Trim","Match"]) {
    wiki.create({...actor,pageKey:"guides/"+title,title,body:"Read "+title,reason:"test",solution:"Guides",module:"VGL"});
  }
  store.db.exec(`UPDATE knowledge_wiki_directory_assignments SET classification_source='reading_topic',
    display_path=CASE WHEN page_id IN (SELECT id FROM knowledge_wiki_pages WHERE title IN ('Trim','Match'))
      THEN 'Guides/VGL/Text' ELSE 'Guides/VGL' END`);
  const start = wiki.listNavigation(actor);
  assert.equal(start.readingCount,2);
  assert.deepEqual(start.nodes.map(n=>n.key),["Guides/VGL"]);
  const parent = wiki.listNavigation({...actor,path:start.nodes[0].key,readTopic:true});
  assert.equal(parent.readingCount,2);
  assert.deepEqual(parent.articles?.map(p=>p.body).sort(),["Read Intro","Read Setup"]);
  assert.deepEqual(parent.nodes.map(n=>n.key),["Guides/VGL/Text"]);
  store.db.exec("UPDATE knowledge_wiki_pages SET product_version=CASE WHEN title='Match' THEN '20' ELSE '21' END");
  const filtered = wiki.listNavigation({...actor,path:"Guides/VGL",readTopic:true,productVersion:"21"});
  assert.equal(filtered.readingCount,2);
  assert.equal(filtered.articles?.length,2);
  assert.equal(filtered.nodes[0].count,1);
  const child = wiki.listNavigation({...actor,path:filtered.nodes[0].key,readTopic:true,productVersion:"21"});
  assert.equal(child.articles?.[0].title,"Trim");
});

test("upgrade compacts a populated v2 directory, pages topics in reading order and retains individual article identities", t => {
  const root = mkdtempSync(join(tmpdir(), "relay-wiki-reader-"));
  const store = createKnowledgeStore({ dbPath: join(root, "knowledge.db") });
  t.after(() => { store.close(); cleanup(root); });
  const wiki = new WikiService(store);
  const titles = ["Reports overview", "Getting started", "Troubleshooting", ...Array.from({ length: 8 }, (_, i) => "Task " + (i + 1))];
  const actor = { actorId: 7, isAdmin: true };
  const entries = titles.map((title, index) => wiki.create({
    ...actor, pageKey: "reports/" + index, title, body: "Read " + title, solution: "Lab", module: "Reports",
    productVersion: index === 0 ? "20" : "21", reason: "test",
  }));
  store.db.prepare("UPDATE knowledge_wiki_directory_assignments SET taxonomy_version=2,display_path='Lab/Topic families/Reports'").run();
  assert.equal(ensureWikiDirectoryAssignments(store).written, titles.length);
  assert.equal(ensureWikiDirectoryAssignments(store).written, 0);
  const rootLevel = wiki.listNavigation(actor);
  assert.deepEqual(rootLevel.nodes.map(node => node.key), ["Lab/Reports"]);
  const path = rootLevel.nodes[0].key;
  assert.equal(wiki.listNavigation({ ...actor, path }).articles, undefined);
  const first = wiki.listNavigation({ ...actor, path, readTopic: true });
  const second = wiki.listNavigation({ ...actor, path, readTopic: true, offset: first.pages.length });
  assert.equal(first.articles?.length, 8);
  const all = [...first.articles!, ...second.articles!];
  assert.deepEqual(all.slice(0, 2).map(page => page.title), titles.slice(0, 2));
  assert.equal(all.at(-1)?.title, "Troubleshooting");
  assert.deepEqual(new Set(all.map(page => page.id)), new Set(entries.map(page => page.id)));
  assert.deepEqual(wiki.listNavigation({ ...actor, productVersion: "20" }).pages.map(item => item.id), [entries[0].id]);
  assert.equal(wiki.listNavigation({ ...actor, search: "Task" }).pages.length, 8);
  assert.equal(wiki.getByKey({ ...actor, pageKey: entries[2].pageKey }).body, entries[2].body);
  for (const title of ["Batch overview", "Creating a batch"]) {
    wiki.create({ ...actor, pageKey: "batch/" + title, title, body: title, solution: "Lab", module: "Batches", reason: "test" });
  }
  assert.deepEqual(wiki.listNavigation(actor).nodes.map(node => node.key), ["Lab/Batches", "Lab/Reports"]);
});

test("directory classification uses topic families and has no alphabet buckets", () => {
  const result = classifyWikiDirectory([
    { identityKey: "topic:a", pageId: "a", title: "Sample one", rawPath: "SampleManager/Sample/Sample one" },
    { identityKey: "topic:b", pageId: "b", title: "Sample two", rawPath: "SampleManager/Sample/Sample two" },
    { identityKey: "topic:c", pageId: "c", title: "One off", rawPath: "SampleManager/Unique/One off" },
  ]);

  assert.deepEqual(result.get("topic:a")?.displayPath, ["SampleManager", "Sample"]);
  assert.deepEqual(result.get("topic:b")?.displayPath, ["SampleManager", "Sample"]);
  assert.deepEqual(result.get("topic:c")?.displayPath, ["SampleManager"]);
  assert.equal(result.get("topic:c")?.directoryContext, "Unique");
  assert.ok(![...result.values()].some((item) => item.displayPath.some((segment) => /^[A-Z]$|^0–9$|^#$/.test(segment))));
});

test("directory backfill replaces legacy raw paths with the normalized source hierarchy", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-wiki-source-directory-persist-"));
  const store = createKnowledgeStore({ dbPath: join(root, "knowledge.db") });
  const now = new Date().toISOString();
  const sourcePath = "21.3 Docs/SampleManager Developer Documentation.zip.expanded-test/SampleManagerDevDocs/Content/SampleManagerFormDesigner/topic26648.html";
  try {
    store.upsertDocument({ id: "aqc-document", kind: "product_document", title: "AqcChartParameters Property", body: "# AqcChartParameters Property", lifecycle: "approved", solution: "samplemanager", module: "samplemanager", locator: `product-doc:${sourcePath}`, sha256: "aqc-sha", createdAt: now, updatedAt: now });
    store.db.prepare(`INSERT INTO knowledge_product_documents(id,document_family_id,document_type,language,authority,source_path,source_sha256,version,topic_group_id,normalized_content_sha256,parser_version,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run("aqc-document", "aqc-document", "reference", "en", "official", sourcePath, "aqc-sha", "21.3", "topic-aqc", "aqc-normalized", "fixture-v1", now, now);
    store.db.prepare(`INSERT INTO knowledge_wiki_pages
      (id,page_key,title,body,status,project_id,environment,product_version,topic_id,topic_group_id,solution,module,source_refs_json,supported_versions_json,generation_status,generation_fingerprint,directory_path,current_revision,created_by,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      "aqc-page", "topic/aqc", "AqcChartParameters Property", "body", "published", null, null, "21.3", "topic-aqc", "topic-aqc", "samplemanager", "samplemanager", "[\"aqc-document\"]", "[\"21.3\"]", "succeeded", "fp-aqc", "samplemanager/Topic families/AQCChart/AqcChartParameters Property", 1, 0, now, now,
    );
    backfillWikiDirectoryAssignments(store, {});
    const assignment = listWikiDirectoryAssignments(store, {}).find((item) => item.pageId === "aqc-page");
    assert.deepEqual(assignment?.displayPath, []);
    assert.equal(assignment?.rawPath, "SampleManager/Dev/Form Designer/AqcChart/AqcChartParameters/Properties/AqcChartParameters Property");
  assert.equal(assignment?.taxonomyVersion, 4);
  } finally {
    store.close();
    cleanup(root);
  }
});

test("project backfill removes a legacy noncanonical assignment and preserves real global topics", t => {
  const root = mkdtempSync(join(tmpdir(), "relay-wiki-project-upgrade-"));
  const store = createKnowledgeStore({ dbPath: join(root, "knowledge.db") });
  t.after(() => { store.close(); cleanup(root); });
  const scope = {projectId:"p"};
  store.db.exec(`
    INSERT INTO knowledge_wiki_pages(id,page_key,title,body,status,project_id,topic_group_id,created_by,created_at,updated_at)
    VALUES ('old','old','Old','Text','draft','p','T',7,'1','1'),
           ('new','new','New','Text','published','p','T',7,'2','2'),
           ('global','global','Global','Text','published',NULL,'G',7,'3','3');
    INSERT INTO knowledge_wiki_directory_assignments(scope_project_id,identity_key,page_id,topic_group_id,display_path,taxonomy_version,created_at,updated_at)
    VALUES ('p','topic:T','old','T','Old',3,'now','now'),('p','topic:G','global','G','Global',3,'now','now');`);
  backfillWikiDirectoryAssignments(store, scope);
  const entries = () => listWikiDirectoryAssignments(store, scope).map(row => row.identityKey + "/" + row.pageId).sort();
  assert.deepEqual(entries(), ["project-topic:T/new","topic:G/global"]);
  store.db.exec(`INSERT INTO knowledge_wiki_directory_assignments(scope_project_id,identity_key,page_id,topic_group_id,display_path,taxonomy_version,created_at,updated_at)
    VALUES ('p','topic:T','old','T','Old',3,'now','now')`);
  ensureWikiDirectoryAssignments(store, scope);
  assert.deepEqual(entries(), ["project-topic:T/new","topic:G/global"]);
});

test("backfill rejects a stale plan when generation commits a new assignment before the writer lock", t => {
  const root = mkdtempSync(join(tmpdir(), "relay-backfill-race-"));
  const dbPath = join(root, "knowledge.db");
  const store = createKnowledgeStore({dbPath}), other = createKnowledgeStore({dbPath});
  t.after(() => { other.close(); store.close(); cleanup(root); });
  const transaction = store.db.transaction.bind(store.db);
  let prepared = false;
  const spy = t.mock.method(store.db, "transaction", (fn: () => unknown) => {
    if (prepared && !store.db.inTransaction) {
      prepared = false;
      other.db.exec(`INSERT INTO knowledge_wiki_pages(id,page_key,title,body,created_by,created_at,updated_at)
        VALUES('fresh','fresh','New','Text',0,'now','now');
        INSERT INTO knowledge_wiki_directory_assignments(identity_key,page_id,display_path,raw_path,taxonomy_version,created_at,updated_at)
        VALUES('page:fresh','fresh','New','Normalized/New',3,'now','now');`);
    } else if (!store.db.inTransaction) prepared = true;
    return transaction(fn);
  });
  try { assert.throws(() => backfillWikiDirectoryAssignments(store), /directory changed/); }
  finally { spy.mock.restore(); }
  assert.equal(listWikiDirectoryAssignments(store)[0].rawPath,"Normalized/New");
});

test("directory backfill retains key and slug identities when titles have no ASCII tokens", t => {
  const root = mkdtempSync(join(tmpdir(), "relay-directory-identities-"));
  const store = createKnowledgeStore({dbPath:join(root,"knowledge.db")});
  t.after(() => { store.close(); cleanup(root); });
  store.db.exec(`INSERT INTO knowledge_wiki_pages(id,page_key,external_slug,title,body,created_by,created_at,updated_at)
    VALUES('one','page/one',NULL,'样品','Text',0,'now','now'),('two','page/two',NULL,'仪器','Text',0,'now','now'),
          ('three','第一','slug/a','样品','Text',0,'now','now'),('four','第二','slug/b','样品','Text',0,'now','now')`);
  assert.equal(backfillWikiDirectoryAssignments(store).total,4);
  assert.equal(listWikiDirectoryAssignments(store).length,4);
  assert.equal(new WikiService(store).list({actorId:7,isAdmin:true}).total,4);
});

test("same topic group keeps its persisted assignment when a new version is added", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-wiki-directory-persist-"));
  const store = createKnowledgeStore({ dbPath: join(root, "knowledge.db") });
  try {
    const first = backfillWikiDirectoryAssignments(store, { projectId: undefined, environment: undefined });
    assert.equal(first.written, 0);
    store.db.prepare(`INSERT INTO knowledge_wiki_pages
      (id,page_key,title,body,status,project_id,environment,product_version,topic_id,topic_group_id,solution,module,source_refs_json,supported_versions_json,generation_status,generation_fingerprint,directory_path,current_revision,created_by,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      "page-a", "topic/a", "Topic A", "body", "published", null, null, null, "topic-a", "topic-a", null, null, "[]", "[\"20.3\"]", "succeeded", "fp-a", "Product/Topic A/Topic A", 1, 0, "2026-11-01", "2026-11-01",
    );
    backfillWikiDirectoryAssignments(store, {});
    const before = listWikiDirectoryAssignments(store, {}).find((item) => item.pageId === "page-a");
    assert.ok(before);

    store.db.prepare(`INSERT INTO knowledge_wiki_pages
      (id,page_key,title,body,status,project_id,environment,product_version,topic_id,topic_group_id,solution,module,source_refs_json,supported_versions_json,generation_status,generation_fingerprint,directory_path,current_revision,created_by,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      "page-b", "topic/b", "Topic B", "body", "published", null, null, null, "topic-a", "topic-a", null, null, "[]", "[\"22.0\"]", "succeeded", "fp-b", "Product/Topic A/Topic B", 1, 0, "2026-11-01", "2026-11-01",
    );
    refreshWikiDirectoryAssignments(store, { topicGroupIds: ["topic-a"] });
    const after = listWikiDirectoryAssignments(store, {}).find((item) => item.pageId === "page-a");
    assert.deepEqual(after?.displayPath, before?.displayPath);
  } finally {
    store.close();
    cleanup(root);
  }
});

test("refreshing one topic group leaves an unrelated assignment unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-wiki-directory-scope-"));
  const store = createKnowledgeStore({ dbPath: join(root, "knowledge.db") });
  try {
    const insert = store.db.prepare(`INSERT INTO knowledge_wiki_pages
      (id,page_key,title,body,status,project_id,environment,product_version,topic_id,topic_group_id,solution,module,source_refs_json,supported_versions_json,generation_status,generation_fingerprint,directory_path,current_revision,created_by,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    insert.run("page-a", "topic/a", "Topic A", "body", "published", null, null, null, "topic-a", "topic-a", null, null, "[]", "[]", "succeeded", "fp-a", "Product/Alpha/Topic A", 1, 0, "2026-11-01", "2026-11-01");
    insert.run("page-b", "topic/b", "Topic B", "body", "published", null, null, null, "topic-b", "topic-b", null, null, "[]", "[]", "succeeded", "fp-b", "Product/Beta/Topic B", 1, 0, "2026-11-01", "2026-11-01");
    backfillWikiDirectoryAssignments(store, {});
    const before = listWikiDirectoryAssignments(store, {}).find((item) => item.pageId === "page-b");
    refreshWikiDirectoryAssignments(store, { topicGroupIds: ["topic-a"] });
    const after = listWikiDirectoryAssignments(store, {}).find((item) => item.pageId === "page-b");
    assert.deepEqual(after, before);
  } finally {
    store.close();
    cleanup(root);
  }
});
