import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createKnowledgeStore } from "../src/knowledge/store.js";
import { WikiService } from "../src/knowledge/wiki.js";
import { WikiGenerationService, listWikiTopicGenerationStatuses as statuses } from "../src/knowledge/wiki-generation.js";
import { enqueueWikiGenerationDetailed, ensureWikiGeneration } from "../src/knowledge/ingest-worker.js";
import type { ManagedProviderHandle } from "../src/knowledge/provider-registry.js";

const admin = { actorId: 7, isAdmin: true };
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "wiki-article-"));
  const store = createKnowledgeStore({ dbPath: join(root, "knowledge.db") });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const wiki = new WikiService(store);
  const add = (id: string, title: string, area = "FormDesigner", lang = "en", projectId?: string) => {
    const path = "SampleManagerDevDocs/Content/SampleManager" + area + "/" + id + ".html";
    store.upsertDocument({ id, kind: "product_document", title, body: "# " + title + "\n\n" + id, lifecycle: "approved",
      projectId, solution: "samplemanager", module: "samplemanager", locator: "product-doc:" + path,
      sha256: id, createdAt: "now", updatedAt: "now" });
    store.db.prepare(`INSERT INTO knowledge_product_documents(id,document_family_id,document_type,language,source_path,source_sha256,version,topic_group_id,created_at,updated_at)
      VALUES (?,?,'guide',?,?,?,'21.3',?,'now','now')`).run(id, id, lang, path, id, "topic-" + id);
    store.db.prepare("INSERT INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES (?,?,'now')").run(id,projectId ? "project" : "product");
  };
  const generate = (id: string, ids: string[], title = "Reports", onCall?: (prompt: string) => void) =>
    new WikiGenerationService(store, undefined, { chat: async (messages: {content:string}[]) => {
      onCall?.(messages[1].content);
      return { text: JSON.stringify({ title, sections: [{ key: "use", title: "Usage", kind: "common", body: "One unified article.",
        sourceRefs: ids, chunkRefs: ids.map(id => id + ":chunk:0") }] }) };
    } } as ManagedProviderHandle).generate({ topicGroupId: "topic-" + id });
  return { store, wiki, add, generate };
}

test("groups related English, Chinese and API families within product area, language and visibility", t => {
  const { add, store } = fixture(t);
  for (const [id, title] of [["a", "AQCChart overview"], ["p", "AqcChartParameters Property"], ["b", "AQCChartPool.HideFromPlot Property"],
      ["j", "CertJob"], ["s", "CertSample"], ["r", "Reports overview"], ["c", "Creating a report"], ["t", "Report Settings"]]) add(id, title);
  add("z1", "创建样品", "Lab", "zh");
  add("z2", "编辑样品", "Lab", "zh");
  add("other", "Report Settings", "Lab");
  add("other-language", "Reports overview", "FormDesigner", "zh");
  add("private", "Report Settings", "FormDesigner", "en", "p1");
  const plans = statuses(store);
  assert.equal(plans.length, 7);
  assert.deepEqual(plans.filter(p => p.memberCount > 1).map(p => p.memberCount).sort(), [2,3,3]);
  assert.equal(plans.find(p => p.title === "AQCChart")?.sourceCount, 3);
  assert.equal(statuses(store, {projectId:"p1"}).length, 8);
  assert.equal(statuses(store, {projectId:"p1",includePublic:false}).length, 1);
  assert.equal(statuses(store, {projectId:"p2",includePublic:false}).length, 0);
  add("batch", "Batch overview", "Batch");
  add("attachment", "Adding attachments to a Batch", "Batch");
  add("u", "Thermo.SM.CertJob.Name Property");
  add("v", "Thermo.SM.CertSample.Name Property");
  assert.equal(statuses(store).length, 10);
  assert.equal(statuses(store).find(p => p.title === "Batch")?.memberCount, 2);
});

test("one article covers old drafts without deleting them, skips unchanged work, preserves edits and restores revisions", async t => {
  const { add, store, generate, wiki } = fixture(t);
  add("a","Reports overview");
  const old = await generate("a",["a"]);
  add("b","Creating a report");
  assert.equal(statuses(store)[0].migrationPending, true);
  assert.equal(ensureWikiGeneration(store), undefined);
  await assert.rejects(generate("a",["a"]),/omitted/);
  const result = await generate("b",["a","b"],"Using reports", prompt => {
    assert.match(prompt, /Reports overview/); assert.match(prompt, /Creating a report/);
  });
  assert.equal(result.sourceCount, 2);
  assert.equal(result.topicGroupId, statuses(store)[0].topicGroupId);
  assert.deepEqual(wiki.list(admin).items.map(i => i.id), [result.pageId]);
  assert.equal(wiki.listNavigation(admin).descendantTotal, 1);
  assert.equal(wiki.get({ ...admin, id: old.pageId }).title, "Reports");
  assert.equal(wiki.list({ ...admin, visiblePageIds: [old.pageId] }).items[0].id, old.pageId);
  assert.equal(wiki.listNavigation({ ...admin, visiblePageIds: [old.pageId] }).descendantTotal, 1);
  const request = { ...admin, id: result.pageId };
  const original = wiki.get(request);
  assert.equal((await generate("a",[], "ignored", () => assert.fail())).skipped, "unchanged");
  assert.equal(wiki.listRevisions(request).length, 1);
  store.db.prepare("UPDATE knowledge_product_documents SET parser_version='v2' WHERE id='a'").run();
  assert.equal(statuses(store)[0].needsUpdate, true);
  assert.equal((await generate("b",["a","b"],"Better reports")).pageId, result.pageId);
  assert.equal(wiki.get(request).pageKey, original.pageKey);
  assert.equal(wiki.get(request).currentRevision, 2);
  wiki.edit({ ...request, reason:"review", body:"Human instructions" });
  assert.deepEqual(wiki.get(request).sections, []);
  assert.equal(wiki.get(request).body,"Human instructions");
  assert.equal(statuses(store)[0].protected,true);
  assert.equal((await generate("b",[], "ignored", () => assert.fail())).skipped, "protected");
  wiki.rollback({ ...request, reason:"restore", revision:1 });
  assert.equal(wiki.get(request).sections?.length,1);
  assert.equal(wiki.get(request).title,original.title);
  assert.equal(wiki.listRevisions(request).length,4);
});

test("Wiki coverage matches topic members before comparing draft sources", async t => {
  const { add, store, generate, wiki } = fixture(t);
  add("a", "Reports overview");
  await generate("a", ["a"]);
  add("b", "Creating a report");
  await generate("b", ["a", "b"]);
  const spy = t.mock.method(store.db, "prepare");
  assert.equal(wiki.listNavigation(admin).descendantTotal, 1);
  const query = spy.mock.calls.map(call => String(call.arguments[0]))
    .find(sql => sql.includes("member_topics_json"));
  spy.mock.restore();
  assert.ok(query);
  const plan = store.db.prepare("EXPLAIN QUERY PLAN " + query).all("[]") as { detail: string }[];
  const current = plan.findIndex(row => /SEARCH r .*page_id=\? AND revision=\?/.test(row.detail));
  const draft = plan.findIndex(row => row.detail.includes("SEARCH old USING INDEX idx_wiki_article_topic"));
  const members = plan.findIndex(row => row.detail.includes("SCAN m VIRTUAL TABLE"));
  assert.ok(current >= 0 && members > current && draft > members, JSON.stringify(plan));
});

test("raw IDs enqueue one article and paused work covers every alias", t => {
  const { add, store } = fixture(t);
  add("r","Reports overview"); add("c","Creating a report");
  const job = enqueueWikiGenerationDetailed(store,{topicGroupIds:["topic-r","topic-c"]});
  assert.equal(job.queuedTopicGroupIds.length, 1);
  store.db.prepare("UPDATE knowledge_ingest_jobs SET control_state='paused' WHERE id=?").run(job.job!.id);
  assert.equal(enqueueWikiGenerationDetailed(store,{topicGroupIds:["topic-c"]}).coveredByJobId, job.job!.id);
  assert.equal(statuses(store)[0].generationStatus,"paused");
  add("new", "Batches");
  assert.equal(ensureWikiGeneration(store)?.id,job.job!.id);
  assert.equal(store.db.prepare("SELECT COUNT(*) FROM knowledge_ingest_jobs WHERE kind='wiki_generation'").pluck().get(),1);
});

test("source withdrawal and publication during inference block the transaction", async t => {
  const { add, store, generate, wiki } = fixture(t);
  add("a","Reports overview");
  const page = await generate("a",["a"]);
  const request = { ...admin, id: page.pageId };
  store.db.prepare("UPDATE knowledge_product_documents SET parser_version='v2'").run();
  await assert.rejects(generate("a",["a"],"Forbidden",()=> {
    store.db.prepare("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id='a'").run();
  }),/sources changed/);
  assert.equal(statuses(store).length, 0);
  store.db.prepare("UPDATE knowledge_documents SET lifecycle='approved' WHERE id='a'").run();
  await assert.rejects(generate("a",["a"],"Forbidden",()=> {
    wiki.publish({ ...request,reason:"approved" });
  }),/page changed/);
  assert.equal(wiki.get(request).status,"published");
  assert.equal((await generate("a",[])).skipped,"protected");
  assert.equal(wiki.listRevisions(request).length,1);
});

test("an untitled source keeps the existing article subject through a refresh", async t => {
  const { add, store, generate } = fixture(t);
  add("sample-tests","Sample tests");
  const first = await generate("sample-tests",["sample-tests"],"Add Analyses as Tests to a Sample");
  store.db.prepare("UPDATE knowledge_documents SET title='' WHERE id='sample-tests'").run();
  const refreshed = await generate("sample-tests",["sample-tests"],"",prompt => {
    assert.match(prompt,/on "Add Analyses as Tests to a Sample"/);
  });
  assert.equal(refreshed.title,first.title);
  assert.equal(refreshed.pageId,first.pageId);
  assert.equal(refreshed.skipped,undefined);
});

test("long articles process all batches and cite original chunks, including the final passage", async t => {
  const { add, store, wiki } = fixture(t);
  add("a", "Reports overview");
  store.upsertDocument({ id:"a", kind:"product_document", title:"Reports overview", body:"sample text ".repeat(12000) + "end of source",
    lifecycle:"approved", solution:"samplemanager", module:"samplemanager", locator:"fixture://a", sha256:"a", createdAt:"now",updatedAt:"now" });
  const last = store.db.prepare("SELECT id FROM knowledge_chunks WHERE document_id='a' ORDER BY ordinal DESC LIMIT 1").pluck().get();
  let passes = 0;
  const provider = { chat: async (messages: {content:string}[], _tokens, _format, options) => {
    assert.equal(options?.minAttemptTimeoutMs, 180_000);
    assert.equal(typeof options?.assertAccess, "function");
    const prompt = messages[1].content;
    assert.ok(prompt.length < 120000);
    if (prompt.includes("SOURCE CATALOG:")) {
      assert.match(prompt,/end of source/);
      return { text:JSON.stringify({ title:"Reports", sections:[{ kind:"common",title:"Export",body:"Report export",sourceRefs:["a"],chunkRefs:[last] }] }) };
    }
    const batch = JSON.parse(prompt.split("\n").at(-1)!);
    passes++;
    return { text:JSON.stringify({ notes:[{index:batch.length-1,summary:batch.at(-1).text.slice(-20)}] }) };
  }} as ManagedProviderHandle;
  const result = await new WikiGenerationService(store,undefined,provider).generate({topicGroupId:"topic-a"});
  assert.ok(passes > 1);
  assert.deepEqual(wiki.get({...admin,id:result.pageId}).citations?.[0].chunkIds,[last]);
});
