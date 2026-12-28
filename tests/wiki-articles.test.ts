import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createKnowledgeStore } from "../src/knowledge/store.js";
import { WikiService } from "../src/knowledge/wiki.js";
import { pendingWikiWork, restoreWikiProgress, wikiCatalog } from "../src/knowledge/wiki-plans.js";
import { apiTopic, apiTopicPath } from "../src/knowledge/wiki-api-topic.js";
import { ensureWikiDirectoryAssignments } from "../src/knowledge/wiki-directory-assignments.js";
import { WikiGenerationService, listWikiTopicGenerationStatuses as statuses } from "../src/knowledge/wiki-generation.js";
import { enqueueWikiGenerationDetailed, ensureWikiGeneration, executeIngestJob } from "../src/knowledge/ingest-worker.js";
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

test("Help IDs organize existing drafts into a reader and synthesize one reference per exact declaring type", async t => {
  const {store,wiki,add,generate} = fixture(t);
  const type = "Thermo.SampleManager.ObjectModel";
  const entries = [
    ["a","Sample Class","Sample"], ["b","Sample Class Methods","Sample_methods"],
    ["c","Name Property (Sample)","Sample~Name"], ["d","Get(Int32) Method","Sample~Get(System.Int32)"],
    ["e","Sample Constructor(String)","Sample~_ctor(String)"], ["f","Updated Event (Sample)","Sample~Updated"],
    ["g","Name Property (Batch)","Batch~Name"], ["h","Name Property (Sample)","Other.Sample~Name"],
  ];
  const update = store.db.prepare("UPDATE knowledge_product_documents SET document_family_id=? WHERE id=?");
  const old = [];
  for (const [id,title,signature] of entries) {
    add(id,title);
    update.run("help:" + type + "~" + type + "." + signature,id);
    old.push(wiki.upsertGenerated({ topicGroupId:"topic-"+id, pageKey:"legacy/"+id, title:id==="d" ? "Find a record" : title,
      body:"Read "+id, sourceRefs:[id], supportedVersions:["21.3"],fingerprint:id,
      sections:[{key:"common",title:"Usage",kind:"common",body:"Read "+id,sortOrder:0,
        citations:[{documentId:id,chunkIds:[id+":chunk:0"]}]}] }));
  }
  // The directory upgrade works without calling the provider, including
  // old machine titles which no longer contain a type identifier.
  store.db.prepare("UPDATE knowledge_wiki_directory_assignments SET taxonomy_version=3").run();
  assert.ok(ensureWikiDirectoryAssignments(store).written);
  const path = "SampleManager/API reference/SM › ObjectModel/Sample";
  const topic = wiki.listNavigation({...admin,path,readTopic:true});
  assert.deepEqual([...wiki.navigationIndex({...admin,path},false).keys()],[path]);
  assert.deepEqual([...wiki.navigationIndex({...admin,path,search:"Find"}).keys()],[path]);
  assert.equal(wiki.navigationIndex({...admin,path}).has(""),true);
  assert.equal(topic.descendantTotal,6);
  assert.equal(topic.readingCount,1);
  assert.equal(wiki.listNavigation(admin).readingCount,3);
  assert.equal(topic.articles?.[0].title,"Sample Class");
  assert.ok(topic.articles?.some(p=>p.title==="Find a record"));
  assert.equal(wiki.listNavigation({...admin,search:"Find a record"}).total,1);
  assert.equal(wikiCatalog(store,{}).plans.length,3);
  const ids=entries.slice(0,6).map(e=>e[0]);
  const article = await generate("d",ids,"Misleading",prompt=>{
    assert.match(prompt,/Thermo.SampleManager.ObjectModel.Sample/);
    assert.match(prompt,/compact Markdown tables/);
  });
  assert.equal(article.title,"Sample");
  assert.equal(wiki.listNavigation(admin).descendantTotal,3);
  assert.equal(wiki.listNavigation({...admin,path}).pages[0].id,article.pageId);
  assert.equal(wiki.get({...admin,id:old[0].id}).title,"Sample Class");
  assert.equal(wiki.listNavigation({...admin,visiblePageIds:old.map(page=>page.id)}).descendantTotal,8);
  assert.equal((await generate("a",ids)).skipped,"unchanged");
});

test("a legacy job alias splits by declaring type, never across access boundaries", t => {
  const {store,add}=fixture(t);
  add("a","Name Property");
  add("b","Name Property");
  store.db.exec(`UPDATE knowledge_product_documents SET topic_group_id='shared',
    document_family_id='help:Company~Company.'||id||'~Name'`);
  store.db.exec(`INSERT INTO knowledge_ingest_jobs(id,kind,payload_json,status,control_state,available_at,created_at,updated_at)
    VALUES('legacy','wiki_generation','{"topicGroupIds":["shared"],"cursor":0}','queued','paused','now','now','now')`);
  const catalog=wikiCatalog(store,{});
  assert.equal(catalog.resolveIds("shared").length,2);
  assert.equal(statuses(store).filter(topic=>topic.generationStatus==="paused").length,2);
  assert.equal(enqueueWikiGenerationDetailed(store,{topicGroupIds:["shared"]}).coveredByJobId,"legacy");
  // The legacy alias only pins its existing member in each new type.
  const fullTypes = catalog.resolveIds("shared");
  assert.deepEqual(enqueueWikiGenerationDetailed(store,{topicGroupIds:fullTypes}).queuedTopicGroupIds,fullTypes.sort());
  store.db.prepare("UPDATE knowledge_product_documents SET language='zh' WHERE id='b'").run();
  const mixed=wikiCatalog(store,{});
  assert.equal(mixed.byId.has("shared"),false);
  assert.deepEqual(mixed.resolveIds("shared"),["shared"]);
});

test("paused synthesis IDs expand to new API types and any remaining guides only for legacy requests", t => {
  const {store,add} = fixture(t);
  for (const id of ["a","b","guide1","guide2"]) add(id,"Name Property");
  const queued = enqueueWikiGenerationDetailed(store,{topicGroupIds:["topic-a","topic-b"]});
  const [old] = queued.queuedTopicGroupIds;
  assert.match(old,/^synthesis:/);
  // Model the payload actually written before guide-only keys existed.
  store.db.prepare("UPDATE knowledge_ingest_jobs SET control_state='paused',payload_json=json_remove(payload_json,'$.guideKeys') WHERE id=?").run(queued.job!.id);
  store.db.exec(`UPDATE knowledge_product_documents SET document_family_id='help:Company~Company.'||id||'~Name'
    WHERE id IN ('a','b')`);
  const {plans,resolveIds} = wikiCatalog(store,{});
  assert.equal(plans.length,3);
  assert.deepEqual(new Set(resolveIds(old)),new Set(plans.map(plan=>plan.topicGroupId)));
  for (const plan of plans) assert.deepEqual(resolveIds(plan.topicGroupId),[plan.topicGroupId]);
  assert.equal(statuses(store).filter(topic=>topic.generationStatus==="paused").length,3);
  assert.equal(enqueueWikiGenerationDetailed(store,{topicGroupIds:plans.map(p=>p.topicGroupId)}).coveredByJobId,queued.job!.id);
  const guide = plans.find(p=>!p.apiType)!;
  const guideWork = pendingWikiWork(wikiCatalog(store,{}),{topicGroupIds:[guide.topicGroupId]});
  store.db.exec("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id='guide2'");
  assert.deepEqual(wikiCatalog(store,{}).resolveIds(guide.topicGroupId),["topic-guide1"]);
  store.db.exec("UPDATE knowledge_documents SET lifecycle='approved' WHERE id='guide2'");
  store.db.exec("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id IN ('a','b')");
  const onlyGuides = wikiCatalog(store,{});
  assert.deepEqual(onlyGuides.resolveIds(guide.topicGroupId),[onlyGuides.plans[0].topicGroupId]);
  assert.equal(onlyGuides.plans[0].sources.length,2);
  const remapped = pendingWikiWork(onlyGuides,guideWork);
  store.db.exec("UPDATE knowledge_documents SET lifecycle='approved' WHERE id IN ('a','b')");
  assert.deepEqual(pendingWikiWork(wikiCatalog(store,{}),remapped).topicGroupIds,[guide.topicGroupId]);
});

test("new guide jobs cannot acquire an API owner introduced after enqueue", t => {
  const {store,add} = fixture(t);
  add("a","Name Property"); add("b","Name Property");
  const queued = enqueueWikiGenerationDetailed(store,{topicGroupIds:["topic-a"]});
  store.db.prepare("UPDATE knowledge_ingest_jobs SET control_state='paused' WHERE id=?").run(queued.job!.id);
  add("api","Name Property");
  store.db.exec("UPDATE knowledge_product_documents SET document_family_id='help:Company~Company.Box~Name' WHERE id='api'");
  const active = statuses(store).filter(plan=>plan.generationStatus==="paused");
  assert.equal(active.length,1);
  assert.equal(active[0].memberCount,2);
  assert.deepEqual(enqueueWikiGenerationDetailed(store,{topicGroupIds:["topic-api"]}).queuedTopicGroupIds,["topic-api"]);
});

test("an old synthesis alias can follow only the API sources that contributed to it", t => {
  const {store,add}=fixture(t);
  add("a","Name Property"); add("b","Name Property");
  const old = wikiCatalog(store,{}).plans[0].topicGroupId;
  add("c","Value Property");
  store.db.exec(`UPDATE knowledge_product_documents SET document_family_id='help:Company~Company.'||
    CASE WHEN id='b' THEN 'Jar' ELSE 'Box' END || '~' || CASE WHEN id='c' THEN 'Value' ELSE 'Name' END`);
  const catalog = wikiCatalog(store,{});
  const work = pendingWikiWork(catalog,{topicGroupIds:[old]});
  assert.deepEqual(Object.values(work.chapterSources).flat().sort(),["a","b"]);
  store.db.exec("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id='a'");
  assert.deepEqual(pendingWikiWork(wikiCatalog(store,{}),work).topicGroupIds,["topic-b"]);
});

test("a queued singleton guide stays separate if its raw topic later gains an API family", t => {
  const {store,add} = fixture(t);
  add("a","Name Property");
  const queued = enqueueWikiGenerationDetailed(store,{topicGroupIds:["topic-a"]});
  store.db.prepare("UPDATE knowledge_ingest_jobs SET control_state='paused' WHERE id=?").run(queued.job!.id);
  add("api","Name Property");
  store.db.exec("UPDATE knowledge_product_documents SET topic_group_id='topic-a',document_family_id='help:Company~Company.Box~Name' WHERE id='api'");
  const active = statuses(store).filter(p=>p.generationStatus==="paused");
  assert.equal(active.length,1);
  assert.deepEqual(wikiCatalog(store,{}).byId.get(active[0].topicGroupId)?.sources.map(s=>s.id),["a"]);
  store.db.prepare("UPDATE knowledge_documents SET title='Renamed guide' WHERE id='a'").run();
  const renamed = statuses(store).filter(p=>p.generationStatus==="paused");
  assert.equal(renamed.length,1);
  assert.deepEqual(wikiCatalog(store,{}).byId.get(renamed[0].topicGroupId)?.sources.map(s=>s.id),["a"]);
});

test("a withdrawn guide cannot redirect to another language with the same member ID", t => {
  const {store,add} = fixture(t);
  add("en","Reports overview");
  add("cn","Reports overview","FormDesigner","zh");
  store.db.exec("UPDATE knowledge_product_documents SET topic_group_id='shared'");
  const catalog = wikiCatalog(store,{});
  assert.equal(catalog.plans.length,2);
  const english = catalog.plans.find(plan=>plan.sources[0].language==="en")!;
  const queued = enqueueWikiGenerationDetailed(store,{topicGroupIds:[english.topicGroupId]});
  const payload = store.db.prepare("SELECT payload_json FROM knowledge_ingest_jobs WHERE id=?").pluck().get(queued.job!.id) as string;
  store.db.exec("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id='en'");
  assert.deepEqual(pendingWikiWork(wikiCatalog(store,{}),JSON.parse(payload)).topicGroupIds,[]);
});

test("a queued guide joining an already processed subject still has work to do", t => {
  const {store,add} = fixture(t);
  add("a","Reports overview"); add("b","Creating a report"); add("c","Samples overview");
  const catalog = wikiCatalog(store,{});
  const reports = catalog.byId.get("topic-a")!.topicGroupId;
  const work = pendingWikiWork(catalog,{topicGroupIds:[reports,"topic-c"]});
  assert.deepEqual(work.topicGroupIds,[reports,"topic-c"]);
  restoreWikiProgress(work,{inBatchCursor:1,failures:[]});
  store.db.exec("UPDATE knowledge_documents SET title='Report Settings' WHERE id='c'");
  const current = wikiCatalog(store,{});
  assert.equal(current.byId.get(reports)!.memberTopics.length,3);
  assert.deepEqual(pendingWikiWork(current,work).topicGroupIds,[reports]);
  const oldJob = {topicGroupIds:[reports,"topic-c"],cursor:1};
  const restored = pendingWikiWork(current,oldJob);
  assert.deepEqual(restored.topicGroupIds,[reports]);
  assert.equal(restored.guideMembers[reports].length,1);
});

test("a paused guide does not claim another member across a temporary subject merge", t => {
  const {store,add} = fixture(t);
  add("a","Reports overview"); add("b","Samples overview");
  const first = enqueueWikiGenerationDetailed(store,{topicGroupIds:["topic-a"]});
  store.db.prepare("UPDATE knowledge_ingest_jobs SET control_state='paused' WHERE id=?").run(first.job!.id);
  store.db.exec("UPDATE knowledge_documents SET title='Creating a report' WHERE id='b'");
  const merged = wikiCatalog(store,{}).byId.get("topic-a")!.topicGroupId;
  assert.equal(enqueueWikiGenerationDetailed(store,{topicGroupIds:["topic-a"]}).coveredByJobId,first.job!.id);
  const member = pendingWikiWork(wikiCatalog(store,{}),{topicGroupIds:["topic-b"]});
  const whole = pendingWikiWork(wikiCatalog(store,{}),{topicGroupIds:[merged]});
  const second = enqueueWikiGenerationDetailed(store,{topicGroupIds:["topic-b"]});
  assert.deepEqual(second.queuedTopicGroupIds,[merged]);
  assert.notEqual(second.job!.id,first.job!.id);
  assert.deepEqual(enqueueWikiGenerationDetailed(store,{topicGroupIds:[merged]}).queuedTopicGroupIds,[]);
  const work = (id:string) => pendingWikiWork(wikiCatalog(store,{}),JSON.parse(store.db.prepare(
    "SELECT payload_json FROM knowledge_ingest_jobs WHERE id=?").pluck().get(id) as string));
  const a = work(first.job!.id), b = work(second.job!.id);
  store.db.exec("UPDATE knowledge_documents SET title='Samples overview' WHERE id='b'");
  assert.deepEqual(pendingWikiWork(wikiCatalog(store,{}),a).topicGroupIds,["topic-a"]);
  assert.deepEqual(pendingWikiWork(wikiCatalog(store,{}),b).topicGroupIds,["topic-b"]);
  assert.deepEqual(pendingWikiWork(wikiCatalog(store,{}),member).topicGroupIds,["topic-b"]);
  assert.deepEqual(pendingWikiWork(wikiCatalog(store,{}),whole).topicGroupIds.sort(),["topic-a","topic-b"]);
});

test("raw guide IDs are plain data in persisted and restored progress", async t => {
  const {store,add} = fixture(t);
  const ids = ["constructor","__proto__","toString"];
  for (const id of ids) {
    add(id,id+" guide");
    store.db.prepare("UPDATE knowledge_product_documents SET topic_group_id=? WHERE id=?").run(id,id);
  }
  const {job} = enqueueWikiGenerationDetailed(store,{topicGroupIds:ids});
  const payload = () => JSON.parse(store.db.prepare("SELECT payload_json FROM knowledge_ingest_jobs WHERE id=?")
    .pluck().get(job!.id) as string);
  const state = payload();
  restoreWikiProgress(state,{inBatchCursor:3,failures:[]});
  for (const id of ids) assert.equal(state.completedChapters[id].length,1);
  t.mock.method(WikiGenerationService.prototype,"generate",async ({topicGroupId}:{topicGroupId:string})=>({topicGroupId}));
  store.db.prepare("UPDATE knowledge_ingest_jobs SET status='running',owner_token='test',owner_pid=? WHERE id=?")
    .run(process.ppid,job!.id);
  assert.equal((await executeIngestJob(store,job!.id,{ownerToken:"test"})).status,"succeeded");
  assert.deepEqual(payload().completedChapters,state.completedChapters);
});

test("an assembly-relative namespace never aliases an external namespace", () => {
  const path = (name:string) => apiTopicPath(apiTopic("help:Lib~"+name+"~Name","Name Property")!,"en","Lab");
  assert.notDeepEqual(path("Lib.Tools.Box"),path("Tools.Box"));
  assert.equal(apiTopic("help:Lib~Lib.Tools.Box~Get(Property)","Get(Property) Method")?.kind,"Methods");
  assert.equal(apiTopic("help:Lib~Lib.Tools.Property","Property Class")?.kind,"Overview");
  assert.equal(apiTopic("help:Lib~Lib.Event","Lib.Event Namespace"),undefined);
  assert.equal(apiTopic("help:Lib~Lib.Property","Lib.Property Class Hierarchy"),undefined);
  assert.equal(apiTopic("help:Lib~Lib.Box~Name","名称 属性 (Box)")?.kind,"Properties");
  assert.equal(apiTopic("help:Lib~Lib.Box~Run()","运行方法（Box）")?.kind,"Methods");
  assert.equal(apiTopic("help:Lib~Lib.Box_properties","Box 类属性")?.type,"Lib.Box");
  assert.equal(apiTopic("help:Lib~Lib.Box","Box 命名空间"),undefined);
});

test("reusing an import trigger cannot redirect a singleton API request to a different owner", t => {
  const {store,add} = fixture(t);
  add("name","Name Property");
  const owner = store.db.prepare("UPDATE knowledge_product_documents SET document_family_id=? WHERE id='name'");
  const enqueue = () => enqueueWikiGenerationDetailed(store,{topicGroupIds:["topic-name"],triggerId:"same-import"});
  owner.run("help:Lib~Lib.Box~Name");
  const original = wikiCatalog(store,{});
  const version = original.chapterVersion(original.plans[0]);
  const first = enqueue();
  owner.run("help:Other~Lib.Box~Name");
  const current = wikiCatalog(store,{});
  assert.notEqual(current.chapterVersion(current.plans[0]),version);
  const second = enqueue();
  assert.notEqual(first.job!.id,second.job!.id);
  assert.equal(enqueue().coveredByJobId,second.job!.id);
});

test("an unambiguous shared topic supports direct lookup across overloads", t => {
  const {store,add} = fixture(t);
  add("a","Run Method"); add("b","Run Method");
  store.db.exec(`UPDATE knowledge_product_documents SET topic_group_id='box',
    document_family_id='help:Company~Company.Box~Run('||id||')'`);
  const catalog = wikiCatalog(store,{});
  assert.equal(catalog.byId.get("box")?.sources.length,2);
  assert.equal(catalog.plans.length,1);
});

test("only a whole type request follows a replacement for its sole API member", t => {
  const {store,add} = fixture(t);
  const put = (id:string) => {
    add(id,id+" Property");
    store.db.prepare("UPDATE knowledge_product_documents SET document_family_id=? WHERE id=?")
      .run("help:Company~Company.Box~"+id,id);
  };
  put("Name");
  const catalog = wikiCatalog(store,{});
  const parent = pendingWikiWork(catalog,{topicGroupIds:[catalog.plans[0].apiParent!]});
  const queued = enqueueWikiGenerationDetailed(store,{topicGroupIds:["topic-Name"]});
  store.db.prepare("UPDATE knowledge_ingest_jobs SET control_state='paused' WHERE id=?").run(queued.job!.id);
  const whole = enqueueWikiGenerationDetailed(store,{});
  assert.deepEqual(whole.queuedTopicGroupIds,["topic-Name"]);
  assert.notEqual(whole.job!.id,queued.job!.id);
  store.db.exec("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id='Name'");
  put("Value");
  assert.deepEqual(pendingWikiWork(wikiCatalog(store,{}),parent).topicGroupIds,["topic-Value"]);
  assert.equal(statuses(store).filter(plan=>plan.generationStatus==="paused").length,0);
  assert.equal(enqueueWikiGenerationDetailed(store,{topicGroupIds:["topic-Value"]}).coveredByJobId,whole.job!.id);
});

test("a paused member request follows its source when an import shifts chapter boundaries", async t => {
  const {store,add} = fixture(t);
  const put = (id:string) => {
    add(id,"Run Method");
    store.db.prepare("UPDATE knowledge_product_documents SET document_family_id=? WHERE id=?")
      .run("help:Company~Company.Box~Run("+id+")",id);
  };
  for(let i=10;i<=50;i++) put("item"+i);
  const member = "topic-item49";
  const pinned = pendingWikiWork(wikiCatalog(store,{}),{topicGroupIds:[member]});
  store.db.exec("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id='item50'");
  const collapsed = pendingWikiWork(wikiCatalog(store,{}),pinned);
  assert.equal(collapsed.topicGroupIds.length,1);
  assert.deepEqual(collapsed.chapterSources[collapsed.topicGroupIds[0]],["item49"]);
  store.db.exec("UPDATE knowledge_documents SET lifecycle='approved' WHERE id='item50'");
  assert.deepEqual(pendingWikiWork(wikiCatalog(store,{}),collapsed),pinned);
  const queued = enqueueWikiGenerationDetailed(store,{topicGroupIds:[member]});
  const job = queued.job!.id;
  store.db.prepare("UPDATE knowledge_ingest_jobs SET control_state='paused' WHERE id=?").run(job);
  store.db.exec("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id='item50'");
  assert.equal(enqueueWikiGenerationDetailed(store,{topicGroupIds:[member]}).coveredByJobId,job);
  const sibling = enqueueWikiGenerationDetailed(store,{topicGroupIds:["topic-item10"]});
  assert.equal(sibling.queuedTopicGroupIds.length,1);
  assert.notEqual(sibling.job!.id,job);
  store.db.exec("UPDATE knowledge_documents SET lifecycle='approved' WHERE id='item50'");
  const combined = enqueueWikiGenerationDetailed(store,{topicGroupIds:["topic-item10",member]});
  assert.equal(combined.queuedTopicGroupIds.length,0);
  assert.equal(combined.coveredByJobId,undefined);
  assert.equal(combined.job,undefined);
  put("item00");
  const current = wikiCatalog(store,{}).byId.get(member)!.topicGroupId;
  assert.notEqual(queued.queuedTopicGroupIds[0],current);
  assert.deepEqual(statuses(store).filter(p=>p.generationStatus==="paused").map(p=>p.topicGroupId),[current]);
  assert.equal(enqueueWikiGenerationDetailed(store,{topicGroupIds:[member]}).coveredByJobId,job);
  const calls:string[] = [];
  t.mock.method(WikiGenerationService.prototype,"generate",async ({topicGroupId}:{topicGroupId:string})=>{
    calls.push(topicGroupId); return {topicGroupId};
  });
  store.db.prepare("UPDATE knowledge_ingest_jobs SET status='running',control_state='active',owner_token='test',owner_pid=? WHERE id=?")
    .run(process.ppid,job);
  await executeIngestJob(store,job,{ownerToken:"test"});
  assert.deepEqual(calls,[current]);
});

test("an import during the first generation reassigns pending members before the next generation", async t => {
  const {store,add} = fixture(t);
  add("first","Guide");
  store.db.exec("UPDATE knowledge_product_documents SET topic_group_id='a-guide'");
  const put = (id:string) => {
    add(id,"Run Method");
    store.db.prepare("UPDATE knowledge_product_documents SET document_family_id=? WHERE id=?")
      .run("help:Company~Company.Box~Run("+id+")",id);
  };
  for(let i=10;i<=50;i++) put("item"+i);
  const member = "topic-item49";
  const queued = enqueueWikiGenerationDetailed(store,{topicGroupIds:["a-guide",member]});
  const calls:string[] = [];
  t.mock.method(WikiGenerationService.prototype,"generate",async ({topicGroupId}:{topicGroupId:string})=>{
    calls.push(topicGroupId);
    if (calls.length===1) put("item00");
    return {topicGroupId};
  });
  const job = queued.job!.id;
  store.db.prepare("UPDATE knowledge_ingest_jobs SET status='running',control_state='active',owner_token='test',owner_pid=? WHERE id=?")
    .run(process.ppid,job);
  assert.equal((await executeIngestJob(store,job,{ownerToken:"test"})).status,"succeeded");
  const current = wikiCatalog(store,{}).byId.get(member)!.topicGroupId;
  assert.notEqual(current,queued.queuedTopicGroupIds[1]);
  assert.deepEqual(calls,["a-guide",current]);
});

for (const failed of [true,false]) test("an in-flight member follows its new chapter after superseded "
  + (failed ? "failure" : "success"), async t => {
  const {store,add} = fixture(t);
  const put = (id:string) => {
    add(id,"Run Method");
    store.db.prepare("UPDATE knowledge_product_documents SET document_family_id=? WHERE id=?")
      .run("help:Company~Company.Box~Run("+id+")",id);
  };
  for (let i=10;i<=50;i++) put("item"+i);
  const member = "topic-item49";
  const queued = enqueueWikiGenerationDetailed(store,{topicGroupIds:[member]});
  const job = queued.job!.id;
  const calls:string[] = [];
  let coveredBy: string | undefined;
  t.mock.method(WikiGenerationService.prototype,"generate",async ({topicGroupId}:{topicGroupId:string})=>{
    calls.push(topicGroupId);
    if (calls.length===1) {
      put("item00");
      coveredBy = enqueueWikiGenerationDetailed(store,{topicGroupIds:[member]}).coveredByJobId;
      if (failed) throw new Error("Wiki sources changed during generation");
    }
    return {topicGroupId};
  });
  store.db.prepare("UPDATE knowledge_ingest_jobs SET status='running',control_state='active',owner_token='test',owner_pid=? WHERE id=?")
    .run(process.ppid,job);
  assert.equal((await executeIngestJob(store,job,{ownerToken:"test"})).status,"succeeded");
  const current = wikiCatalog(store,{}).byId.get(member)!.topicGroupId;
  assert.equal(coveredBy,job);
  assert.notEqual(current,queued.queuedTopicGroupIds[0]);
  assert.deepEqual(calls,[queued.queuedTopicGroupIds[0],current]);
  const result = JSON.parse(store.db.prepare("SELECT result_json FROM knowledge_ingest_jobs WHERE id=?").pluck().get(job) as string);
  assert.equal(result.generatedTotal,1);
  assert.deepEqual(result.generated,[{topicGroupId:current}]);
});

test("a single API member with over 40 editions splits without losing or duplicating a source", t => {
  const {store,add} = fixture(t);
  const ids = Array.from({length:41},(_,i)=>"edition"+i);
  const set = store.db.prepare(`UPDATE knowledge_product_documents SET topic_group_id='box-name',
    document_family_id='help:Company~Company.Box~Name',version=? WHERE id=?`);
  for (const id of ids) { add(id,"Name Property"); set.run(id,id); }
  const {plans,resolveIds} = wikiCatalog(store,{});
  assert.deepEqual(plans.map(p=>p.sources.length),[40,1]);
  assert.equal(new Set(plans.map(p=>p.topicGroupId)).size,2);
  assert.deepEqual(new Set(resolveIds("box-name")),new Set(plans.map(p=>p.topicGroupId)));
  assert.deepEqual(new Set(plans.flatMap(p=>p.sources.map(s=>s.id))),new Set(ids));
  const whole = enqueueWikiGenerationDetailed(store,{topicGroupIds:[plans[0].apiParent!]});
  store.db.prepare("UPDATE knowledge_ingest_jobs SET control_state='paused' WHERE id=?").run(whole.job!.id);
  add("run","Run Method");
  store.db.exec("UPDATE knowledge_product_documents SET document_family_id='help:Company~Company.Box~Run' WHERE id='run'");
  assert.equal(statuses(store).filter(plan=>plan.generationStatus==="paused").length,3);
  assert.equal(enqueueWikiGenerationDetailed(store,{topicGroupIds:["topic-run"]}).coveredByJobId,whole.job!.id);
});

test("a paused API plan follows a growing type across the chapter threshold", t => {
  const {store,add} = fixture(t);
  const put = (i:number) => {
    const id = "item" + i;
    add(id,"Run Method");
    store.db.prepare("UPDATE knowledge_product_documents SET document_family_id=? WHERE id=?")
      .run("help:Company~Company.Box~Run("+i+")",id);
  };
  for(let i=0;i<40;i++) put(i);
  const queued = enqueueWikiGenerationDetailed(store,{topicGroupIds:[wikiCatalog(store,{}).plans[0].topicGroupId]});
  const [old] = queued.queuedTopicGroupIds;
  assert.match(old,/^synthesis:/);
  store.db.prepare("UPDATE knowledge_ingest_jobs SET control_state='paused' WHERE id=?").run(queued.job!.id);
  const whole = pendingWikiWork(wikiCatalog(store,{}),{topicGroupIds:[old]});
  for (const topicGroupIds of [[old,"topic-item0"],["topic-item0",old]]) {
    assert.deepEqual(pendingWikiWork(wikiCatalog(store,{}),{topicGroupIds}),whole);
  }
  store.db.exec("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id<>'item0'");
  const singleton = pendingWikiWork(wikiCatalog(store,{}),whole);
  assert.deepEqual(singleton.topicGroupIds,["topic-item0"]);
  store.db.exec("UPDATE knowledge_documents SET lifecycle='deprecated'");
  assert.deepEqual(pendingWikiWork(wikiCatalog(store,{}),whole).topicGroupIds,[]);
  assert.deepEqual(pendingWikiWork(wikiCatalog(store,{}),singleton).topicGroupIds,[]);
  store.db.exec("UPDATE knowledge_documents SET lifecycle='approved'");
  put(40);
  const {plans,resolveIds} = wikiCatalog(store,{});
  assert.equal(plans.length,2);
  assert.deepEqual(new Set(pendingWikiWork(wikiCatalog(store,{}),singleton).topicGroupIds),new Set(plans.map(p=>p.topicGroupId)));
  assert.deepEqual(new Set(resolveIds(old)),new Set(plans.map(plan=>plan.topicGroupId)));
  assert.equal(statuses(store).filter(p=>p.generationStatus==="paused").length,2);
  const [first,second] = plans.map(p=>p.topicGroupId);
  assert.deepEqual(pendingWikiWork(wikiCatalog(store,{}),{topicGroupIds:[first,old],cursor:1}).topicGroupIds,[second]);
  const work = pendingWikiWork(wikiCatalog(store,{}),{topicGroupIds:[first,second]});
  const completedChapters = { [first]:work.chapterSources[first] };
  store.db.prepare("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id=?").run(work.chapterSources[first][0]);
  put(99);
  const moved = wikiCatalog(store,{});
  const movedId = moved.byId.get("topic-"+work.chapterSources[second][0])!.topicGroupId;
  assert.equal(movedId,first);
  assert.deepEqual(pendingWikiWork(moved,{...work,cursor:1,completedChapters}).topicGroupIds,[first]);
  assert.deepEqual(pendingWikiWork(moved,{...work,cursor:1,completedChapters:{[first]:[]}}).topicGroupIds,[first]);
  store.db.prepare("UPDATE knowledge_documents SET lifecycle='approved' WHERE id=?").run(work.chapterSources[first][0]);
  store.db.prepare("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id='item99'").run();
  store.db.prepare("UPDATE knowledge_ingest_jobs SET payload_json=? WHERE id=?")
    .run(JSON.stringify({topicGroupIds:[old,"unrelated"],cursor:1}),queued.job!.id);
  assert.equal(statuses(store).filter(p=>p.generationStatus==="paused").length,0);
  assert.deepEqual(enqueueWikiGenerationDetailed(store,{topicGroupIds:[old]}).queuedTopicGroupIds.sort(),[first,second].sort());
});

test("whole-type jobs revisit changed chapters, discover new kinds on the last call, and preserve partial exclusions", async t => {
  const {store,add} = fixture(t);
  for(let i=10;i<52;i++) add("item"+i,"Run Method");
  store.db.exec("UPDATE knowledge_product_documents SET document_family_id='help:Company~Company.Box~Run('||id||')'");
  const parent = wikiCatalog(store,{}).plans[0].apiParent!;
  const enqueue = () => enqueueWikiGenerationDetailed(store,{topicGroupIds:[parent]});
  const initial = enqueue(), job = initial.job!.id;
  const [first,second] = initial.queuedTopicGroupIds;
  const calls:string[] = [];
  let partial: string[] | undefined;
  let repeated: string[] | undefined;
  t.mock.method(WikiGenerationService.prototype,"generate",async ({topicGroupId}:{topicGroupId:string})=>{
    calls.push(topicGroupId);
    if (calls.length===2) {
      const more = enqueue();
      const payload = JSON.parse(store.db.prepare("SELECT payload_json FROM knowledge_ingest_jobs WHERE id=?")
        .pluck().get(more.job!.id) as string);
      partial = pendingWikiWork(wikiCatalog(store,{}),payload).topicGroupIds;
      repeated = enqueue().queuedTopicGroupIds;
      store.db.exec("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id='item10'");
    }
    if (calls.length===4) {
      add("name","Name Property");
      store.db.exec("UPDATE knowledge_product_documents SET document_family_id='help:Company~Company.Box~Name' WHERE id='name'");
    }
    return {topicGroupId};
  });
  store.db.prepare("UPDATE knowledge_ingest_jobs SET status='running',control_state='active',owner_token='test',owner_pid=? WHERE id=?")
    .run(process.ppid,job);
  assert.equal((await executeIngestJob(store,job,{ownerToken:"test"})).status,"succeeded");
  assert.deepEqual(partial,[first]);
  assert.deepEqual(repeated,[]);
  assert.deepEqual(calls,[first,second,first,second,parent+":Properties:1"]);
});

for (const mode of ["whole","pinned","collapse"]) for (const acrossBatches of [false,true]) test(
  mode + " request clears a superseded failure during the final call " +
  (acrossBatches ? "across batches" : "within a batch"), async t => {
  const collapse = mode === "collapse";
  const {store,add}=fixture(t);
  for (let i=10;i<=50;i++) add("item"+i,"Run Method");
  store.db.exec("UPDATE knowledge_product_documents SET document_family_id='help:Company~Company.Box~Run('||id||')'");
  const earlier = acrossBatches ? ["a1","a2","a3"] : [];
  for (const id of earlier) {
    add(id,"Guide for "+id);
    store.db.prepare("UPDATE knowledge_product_documents SET topic_group_id=? WHERE id=?").run(id,id);
  }
  const catalog = wikiCatalog(store,{});
  const versions = t.mock.method(catalog,"chapterVersion");
  let unrelatedReads: number | undefined;
  const requests = mode === "pinned" ? catalog.plans.filter(plan=>plan.apiParent).map(plan=>plan.topicGroupId)
    : [catalog.plans.find(p=>p.apiParent)!.apiParent!];
  const queued = enqueueWikiGenerationDetailed(store,{topicGroupIds:[...earlier,...requests]});
  const job = queued.job!.id, [first,second] = queued.queuedTopicGroupIds.slice(earlier.length);
  const calls:string[] = [];
  let coveredBy:string | undefined;
  t.mock.method(WikiGenerationService.prototype,"generate",async ({topicGroupId}:{topicGroupId:string})=>{
    if (earlier.includes(topicGroupId)) return {topicGroupId};
    calls.push(topicGroupId);
    if (calls.length===1) throw new Error("First edition failed");
    if (calls.length===2) {
      const count = versions.mock.callCount();
      enqueueWikiGenerationDetailed(store,{topicGroupIds:["unrelated"]});
      unrelatedReads = versions.mock.callCount()-count;
      if (collapse) store.db.prepare("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id='item10'").run();
      else store.db.prepare("UPDATE knowledge_chunks SET content_sha256='new' WHERE document_id='item10'").run();
      coveredBy = enqueueWikiGenerationDetailed(store,{topicGroupIds:[first]}).coveredByJobId;
    }
    return {topicGroupId};
  });
  const run = () => {
    store.db.prepare("UPDATE knowledge_ingest_jobs SET status='running',control_state='active',owner_token='test',owner_pid=? WHERE id=?")
      .run(process.ppid,job);
    return executeIngestJob(store,job,{ownerToken:"test"});
  };
  if (acrossBatches) assert.equal((await run()).status,"queued");
  const finished = await run();
  assert.equal(finished.status,"succeeded");
  const summary = JSON.parse(store.db.prepare("SELECT result_json FROM knowledge_ingest_jobs WHERE id=?").pluck().get(job) as string);
  assert.equal(summary.failureTotal,0);
  assert.deepEqual(summary.failures,[]);
  assert.equal(coveredBy,job);
  assert.equal(unrelatedReads,0);
  const updated = wikiCatalog(store,{});
  assert.equal(updated.key !== catalog.key,collapse);
  assert.deepEqual(calls,[first,second,collapse ? updated.plans.find(plan=>plan.apiType)!.topicGroupId : first]);
});

test("an in-flight reparse retries the changed input before counting a generation failure", async t => {
  const {store,add}=fixture(t);
  add("run","Run Method");
  store.db.exec("UPDATE knowledge_product_documents SET document_family_id='help:Company~Company.Box~Run()'");
  const parent = wikiCatalog(store,{}).plans[0].apiParent!;
  const job = enqueueWikiGenerationDetailed(store,{topicGroupIds:[parent]}).job!.id;
  let calls = 0;
  t.mock.method(WikiGenerationService.prototype,"generate",async ({topicGroupId}:{topicGroupId:string})=>{
    if (++calls===1) {
      store.db.prepare("UPDATE knowledge_chunks SET content_sha256='new' WHERE document_id='run'").run();
      throw new Error("Wiki sources changed during generation");
    }
    return {topicGroupId};
  });
  store.db.prepare("UPDATE knowledge_ingest_jobs SET status='running',control_state='active',owner_token='test',owner_pid=? WHERE id=?")
    .run(process.ppid,job);
  assert.equal((await executeIngestJob(store,job,{ownerToken:"test"})).status,"succeeded");
  assert.equal(calls,2);
});

test("queued chapters collapse into the same reference when editions are withdrawn", t => {
  const {store,add} = fixture(t);
  for(let i=0;i<42;i++) add("item"+i,"Run Method");
  store.db.exec("UPDATE knowledge_product_documents SET document_family_id='help:Company~Company.Box~Run('||id||')'");
  const queued = enqueueWikiGenerationDetailed(store,{});
  assert.equal(queued.queuedTopicGroupIds.length,2);
  store.db.prepare("UPDATE knowledge_ingest_jobs SET control_state='paused' WHERE id=?").run(queued.job!.id);
  store.db.exec("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id IN ('item10','item11')");
  const {plans,resolveIds} = wikiCatalog(store,{});
  assert.equal(plans.length,1);
  for (const id of queued.queuedTopicGroupIds) assert.deepEqual(resolveIds(id),[plans[0].topicGroupId]);
  assert.equal(statuses(store)[0].generationStatus,"paused");
  assert.equal(enqueueWikiGenerationDetailed(store,{}).coveredByJobId,queued.job!.id);
  const stale = pendingWikiWork(wikiCatalog(store,{}),{topicGroupIds:[queued.queuedTopicGroupIds[0]]});
  assert.equal(stale.chapterSources[plans[0].topicGroupId].length,40);
  add("name","Name Property");
  store.db.exec("UPDATE knowledge_product_documents SET document_family_id='help:Company~Company.Box~Name' WHERE id='name'");
  const resumed = pendingWikiWork(wikiCatalog(store,{}),stale);
  assert.equal(resumed.topicGroupIds.length,1);
  assert.match(resumed.topicGroupIds[0],/:Methods:1$/);
  const current = wikiCatalog(store,{}), id = resumed.topicGroupIds[0];
  const before = current.byId.get(id)!;
  const whole = pendingWikiWork(current,{topicGroupIds:[before.apiParent!]});
  const state = {...whole,topicGroupIds:whole.topicGroupIds.sort(),cursor:1,chapterVersions:{[id]:current.chapterVersion(before)}};
  assert.equal(state.topicGroupIds[0],id);
  assert.ok(!pendingWikiWork(current,state).topicGroupIds.includes(id));
  const chunk = before.sources[0].id+":chunk:0";
  const previous = store.db.prepare("SELECT content_sha256 FROM knowledge_chunks WHERE id=?").pluck().get(chunk);
  const edit = store.db.prepare("UPDATE knowledge_chunks SET content_sha256=? WHERE id=?");
  edit.run("reparsed",chunk);
  assert.ok(pendingWikiWork(current,state).topicGroupIds.includes(id));
  edit.run(previous,chunk);
  assert.ok(!pendingWikiWork(current,state).topicGroupIds.includes(id));
  add("zz","Run Method");
  store.db.exec("UPDATE knowledge_product_documents SET document_family_id='help:Company~Company.Box~Run(zz)' WHERE id='zz'");
  const extended = wikiCatalog(store,{}), after = extended.byId.get(id)!;
  assert.deepEqual(after.sources,before.sources);
  assert.notEqual(after.title,before.title);
  assert.ok(pendingWikiWork(extended,state).topicGroupIds.includes(id));
  // The last edition is far from the first in member order. Its exact
  // signature should still occupy one chapter with the prior edition.
  store.db.exec("UPDATE knowledge_product_documents SET document_family_id='help:Company~Company.Box~Run(item12)',version='22.0' WHERE id='zz'");
  const grouped = wikiCatalog(store,{});
  assert.equal(grouped.byId.get("topic-item12"),grouped.byId.get("topic-zz"));
  assert.ok(grouped.byId.get("topic-zz")!.sources.length<=40);
});

test("withdrawing failed and in-flight chapters retires the error even without a replacement call", async t => {
  const {store,add}=fixture(t);
  for(let i=10;i<=50;i++) add("event"+i,"Added Event");
  add("method","Clear Method"); add("property","Name Property");
  store.db.exec("UPDATE knowledge_product_documents SET document_family_id='help:Company~Company.Box~'||id");
  const {job} = enqueueWikiGenerationDetailed(store,{});
  const calls:string[] = [];
  t.mock.method(WikiGenerationService.prototype,"generate",async ({topicGroupId}:{topicGroupId:string})=>{
    calls.push(topicGroupId.split(":").slice(-2).join(":"));
    if (calls.length===3) throw new Error("Superseded");
    if (calls.length===4) store.db.exec("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id IN ('method','property')");
    return {topicGroupId};
  });
  store.db.prepare("UPDATE knowledge_ingest_jobs SET status='running',control_state='active',owner_token='test',owner_pid=? WHERE id=?")
    .run(process.ppid,job!.id);
  const result = await executeIngestJob(store,job!.id,{ownerToken:"test"});
  assert.equal(result.status,"succeeded");
  assert.deepEqual(calls,["Events:1","Events:2","Methods:1","Properties:1"]);
});

for (const singleton of [true,false]) test("failed API work follows a changed " +
  (singleton ? "singleton" : "synthesis") + " when another type is generating", async t => {
  const {store,add}=fixture(t);
  const put=(id:string,owner:string) => {
    add(id,id+" Property");
    store.db.prepare("UPDATE knowledge_product_documents SET topic_group_id=?,document_family_id=? WHERE id=?")
      .run(id,"help:Company~Company."+owner+"~"+id,id);
  };
  put("a","Box"); put("z","Jar");
  if (!singleton) put("b","Box");
  const original = wikiCatalog(store,{}).byId.get("a")!.topicGroupId;
  const {job} = enqueueWikiGenerationDetailed(store,{});
  const calls:string[] = [];
  t.mock.method(WikiGenerationService.prototype,"generate",async ({topicGroupId}:{topicGroupId:string})=>{
    calls.push(topicGroupId);
    if (calls.length===1) throw new Error("Superseded singleton");
    if (calls.length===2) put("c","Box");
    return {topicGroupId};
  });
  store.db.prepare("UPDATE knowledge_ingest_jobs SET status='running',control_state='active',owner_token='test',owner_pid=? WHERE id=?")
    .run(process.ppid,job!.id);
  assert.equal((await executeIngestJob(store,job!.id,{ownerToken:"test"})).status,"succeeded");
  assert.deepEqual(calls,[original,"z",wikiCatalog(store,{}).byId.get("a")!.topicGroupId]);
});

for (const failed of [true,false]) test("a " + (failed ? "failed" : "successful") +
  " pinned chapter can be replaced after its sources shift", async t => {
  const {store,add}=fixture(t);
  for (let i=10;i<52;i++) add("item"+i,"Run Method");
  store.db.exec("UPDATE knowledge_product_documents SET document_family_id='help:Company~Company.Box~Run('||id||')'");
  const ids = wikiCatalog(store,{}).plans.map(plan=>plan.topicGroupId).sort();
  const {job} = enqueueWikiGenerationDetailed(store,{topicGroupIds:ids});
  const calls:string[] = [];
  t.mock.method(WikiGenerationService.prototype,"generate",async ({topicGroupId}:{topicGroupId:string})=>{
    calls.push(topicGroupId);
    if (failed && calls.length===1) throw new Error("Superseded chapter");
    if (calls.length===2) {
      if (failed) store.db.exec("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id='item10'");
      else {
        add("item00","Run Method");
        store.db.exec("UPDATE knowledge_product_documents SET document_family_id='help:Company~Company.Box~Run(item00)' WHERE id='item00'");
      }
    }
    return {topicGroupId};
  });
  store.db.prepare("UPDATE knowledge_ingest_jobs SET status='running',control_state='active',owner_token='test',owner_pid=? WHERE id=?")
    .run(process.ppid,job!.id);
  assert.equal((await executeIngestJob(store,job!.id,{ownerToken:"test"})).status,"succeeded");
  assert.deepEqual(calls,[...ids,...ids]);
});

test("shared topic IDs retain distinct property and method families across editions", t => {
  const {store,add} = fixture(t);
  const set = store.db.prepare("UPDATE knowledge_product_documents SET topic_group_id='box',document_family_id=?,version=? WHERE id=?");
  for(let i=0;i<21;i++) for(const version of ["20","21"]) {
    const id="item"+i+"-"+version;
    add(id,i%2 ? "Run Method" : "Name Property");
    set.run("help:Company~Company.Box~Field"+i,version,id);
  }
  const {plans,resolveIds} = wikiCatalog(store,{});
  assert.deepEqual(plans.map(p=>p.title),["Box — Methods","Box — Properties"]);
  assert.deepEqual(new Set(resolveIds("box")),new Set(plans.map(p=>p.topicGroupId)));
  assert.deepEqual(plans.map(p=>p.sources.length),[20,22]);
  assert.ok(plans[0].sources.every(s=>s.title==="Run Method"));
  assert.ok(plans[1].sources.every(s=>s.title==="Name Property"));
});

test("a large legacy alias pauses after five resolved plans and resumes without replay", async t => {
  const {store,add} = fixture(t);
  for (let i=0;i<7;i++) add("item"+i,"Name Property");
  const queued = enqueueWikiGenerationDetailed(store,{});
  assert.equal(queued.queuedTopicGroupIds.length,1);
  const job = queued.job!.id;
  store.db.prepare("UPDATE knowledge_ingest_jobs SET payload_json=json_remove(payload_json,'$.guideKeys') WHERE id=?").run(job);
  store.db.exec(`UPDATE knowledge_product_documents SET document_family_id='help:Company~Company.'||id||'~Name'`);
  const calls:string[] = [];
  const checkpoints:number[] = [];
  t.mock.method(WikiGenerationService.prototype,"generate",async ({topicGroupId}:{topicGroupId:string})=>{
    calls.push(topicGroupId);
    const row = store.db.prepare("SELECT payload_json,result_json FROM knowledge_ingest_jobs WHERE id=?").get(job) as {payload_json:string;result_json:string};
    const state = JSON.parse(row.payload_json);
    restoreWikiProgress(state,JSON.parse(row.result_json));
    if (state.topicGroupIds[state.cursor] === topicGroupId && state.topicGroupIds.length === 7) checkpoints.push(state.cursor);
    if (calls.length===1) store.db.prepare("UPDATE knowledge_ingest_jobs SET control_state='pause_requested' WHERE id=?").run(job);
    return {topicGroupId};
  });
  const run = () => {
    store.db.prepare("UPDATE knowledge_ingest_jobs SET status='running',control_state='active',owner_token='test',owner_pid=? WHERE id=?")
      .run(process.ppid,job);
    return executeIngestJob(store,job,{ownerToken:"test"});
  };
  assert.equal((await run()).controlState,"paused");
  assert.equal(calls.length,5);
  const payload = JSON.parse(store.db.prepare("SELECT payload_json FROM knowledge_ingest_jobs WHERE id=?").pluck().get(job) as string);
  assert.equal(payload.cursor,5);
  assert.equal(payload.topicGroupIds.length,7);
  store.db.exec(`CREATE TEMP TABLE wiki_plan_writes(n INTEGER);
    CREATE TEMP TRIGGER count_wiki_plan_writes AFTER UPDATE OF payload_json ON knowledge_ingest_jobs
    BEGIN INSERT INTO wiki_plan_writes VALUES(1); END`);
  assert.equal((await run()).status,"succeeded");
  assert.equal(store.db.prepare("SELECT count(*) FROM wiki_plan_writes").pluck().get(),1);
  assert.deepEqual(calls,payload.topicGroupIds);
  assert.deepEqual(checkpoints,[0,1,2,3,4,5,6]);
  assert.equal(new Set(calls).size,7);
});

test("matching API owners in different product modules have separate readers", t => {
  const {store,add,wiki} = fixture(t);
  for (const module of ["qa","qc"]) for (const property of ["Name","Value"]) {
    const id = module + property;
    add(id,property+" Property");
    store.db.prepare("UPDATE knowledge_documents SET module=? WHERE id=?").run(module,id);
    store.db.prepare("UPDATE knowledge_product_documents SET document_family_id=? WHERE id=?")
      .run("help:Company~Company.Box~"+property,id);
    wiki.upsertGenerated({topicGroupId:"topic-"+id,pageKey:"legacy/"+id,title:id,body:"Read "+id,
      sourceRefs:[id],supportedVersions:["21.3"],fingerprint:id,sections:[{key:"use",title:"Usage",kind:"common",
        body:"Read "+id,sortOrder:0,citations:[{documentId:id,chunkIds:[id+":chunk:0"]}]}]});
  }
  ensureWikiDirectoryAssignments(store);
  const root = wiki.listNavigation(admin);
  assert.equal(root.readingCount,2);
  assert.deepEqual(root.nodes.map(n=>n.label),["Box (qa)","Box (qc)"]);
  for(const node of root.nodes) {
    const pages = wiki.listNavigation({...admin,path:node.key,readTopic:true}).articles!;
    assert.equal(pages.length,2);
    assert.equal(new Set(pages.map(p=>p.title.slice(0,2))).size,1);
  }
  store.db.exec(`UPDATE knowledge_product_documents SET document_family_id='help:Company~Company.'||substr(id,1,2)||'.Box~Name';
    UPDATE knowledge_wiki_directory_assignments SET taxonomy_version=3`);
  ensureWikiDirectoryAssignments(store);
  const nodes = wiki.listNavigation(admin).nodes;
  assert.deepEqual(nodes.map(n=>n.label),["Company · qa / Box","Company · qc / Box"]);
  const visiblePageIds = nodes.map(node=>wiki.listNavigation({...admin,path:node.key}).pages[0].id);
  store.db.exec("UPDATE knowledge_wiki_pages SET title='Box'");
  const singletons = wiki.listNavigation({...admin,visiblePageIds});
  assert.equal(singletons.readingCount,2);
  assert.deepEqual(singletons.pages,[]);
  assert.deepEqual(singletons.nodes.map(n=>n.label),["Company · qa / Box","Company · qc / Box"]);
  const mixed = wiki.listNavigation({...admin,visiblePageIds:[
    ...visiblePageIds,...wiki.listNavigation({...admin,path:nodes[0].key}).pages.map(page=>page.id),
  ]});
  assert.equal(mixed.descendantTotal,3);
  assert.equal(mixed.readingCount,2);
  assert.deepEqual(mixed.pages,[]);
  assert.deepEqual(mixed.nodes.map(n=>n.label),["Company · qa / Box","Company · qc / Box"]);
  store.db.exec(`UPDATE knowledge_documents SET module='samplemanager', title='名称 属性 (Box)';
    UPDATE knowledge_product_documents SET language='zh',document_family_id='help:Company~Company.Box~'||id,
      source_path='SampleManagerDevDocs/Content/SampleManager'||substr(id,1,2)||'/'||id||'.html';
    UPDATE knowledge_wiki_directory_assignments SET taxonomy_version=3`);
  ensureWikiDirectoryAssignments(store);
  const areas = wiki.listNavigation(admin);
  assert.equal(wikiCatalog(store,{}).plans.length,2);
  assert.equal(areas.readingCount,2);
  assert.deepEqual(areas.nodes.map(n=>n.label.toLowerCase()),["box (qa)","box (qc)"]);
  for (const node of areas.nodes) assert.ok(node.path.includes("API reference (zh)"));
  store.grantAcl("p1",admin.actorId,true);
  store.db.exec(`UPDATE knowledge_product_documents SET source_path='SampleManagerDevDocs/Content/Lab/'||id||'.html';
    UPDATE knowledge_wiki_pages SET project_id='p1' WHERE topic_group_id LIKE 'topic-qc%'`);
  ensureWikiDirectoryAssignments(store,{projectId:"p1"});
  const scope = {...admin,projectId:"p1"};
  const readers = wiki.listNavigation(scope);
  assert.equal(readers.readingCount,2);
  assert.deepEqual(readers.nodes.map(node=>node.label),["Box (Project)","Box (Public)"]);
  for (const node of readers.nodes) {
    const pages = wiki.listNavigation({...scope,path:node.key,readTopic:true}).articles!;
    assert.equal(pages.length,2);
    assert.ok(pages.every(page=>page.projectId === (node.label==="Box (Project)" ? "p1" : undefined)));
  }
});

test("API source areas distinguish otherwise identical editions without splitting member folders", t=>{
  const {store,add}=fixture(t);
  for (const area of ["Lab","Reports"]) for (const folder of ["Methods","Fields","字段"]) {
    const id = area+folder;
    add(id,folder==="Methods" ? "Run Method" : "Code Field",area);
    store.db.prepare(`UPDATE knowledge_product_documents SET topic_group_id='shared',source_path=?,
      document_family_id=? WHERE id=?`).run("SampleManagerDevDocs/Content/"+area+"/"+folder+"/"+id+".html",
      "help:Company~Company.Box~"+(folder==="Methods" ? "Run()" : "Code"),id);
  }
  const {plans}=wikiCatalog(store,{});
  assert.equal(plans.length,2);
  for (const plan of plans) {
    assert.equal(plan.sources.length,3);
    assert.equal(new Set(plan.sources.map(source=>source.id.startsWith("Lab"))).size,1);
  }
});

test("large API references preserve every member and keep language, module, assembly and scope separate", t=>{
  const {store,add}=fixture(t);
  const put=(id:string,assembly:string,area="FormDesigner",lang="en",project?:string)=>{
    add(id,lang==="zh" ? "运行方法（Box）" : "Run Method",area,lang,project);
    store.db.prepare("UPDATE knowledge_product_documents SET document_family_id=? WHERE id=?")
      .run("help:"+assembly+"~Company.Tools.Box~Run("+id+")",id);
  };
  for(let i=0;i<85;i++) put("item"+i,"Company.Tools");
  put("alternate","Other.Tools");
  put("cn","Company.Tools","FormDesigner","zh");
  put("module","Company.Tools","Reports");
  put("private","Company.Tools","FormDesigner","en","p1");
  const {plans,byId}=wikiCatalog(store,{});
  assert.equal(plans.length,6);
  assert.equal(new Set(plans.flatMap(p=>p.memberTopics)).size,88);
  assert.ok(plans.every(p=>p.sources.length<=40));
  assert.equal(wikiCatalog(store,{projectId:"p1"}).plans.length,7);
  for(let i=0;i<85;i++)assert.equal(byId.get("topic-item"+i)?.apiType,"Company.Tools.Box");
  assert.equal(byId.get("topic-cn")?.apiType,"Company.Tools.Box");
  assert.notEqual(byId.get("topic-alternate"),byId.get("topic-item1"));
  assert.equal(byId.has("topic-private"),false);
});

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
      const [source]=JSON.parse(prompt.split("SOURCE CATALOG:\n")[1]);
      const alias=source.chunks.at(-1).chunkId;
      assert.match(alias,/^C\d+$/);
      return { text:JSON.stringify({ title:"Reports", sections:[{ kind:"common",title:"Export",body:"Report export",chunkRefs:[alias] }] }) };
    }
    const batch = JSON.parse(prompt.split("\n").at(-1)!);
    passes++;
    return { text:JSON.stringify({ notes:[{index:batch.length-1,summary:batch.at(-1).text.slice(-20)}] }) };
  }} as ManagedProviderHandle;
  const result = await new WikiGenerationService(store,undefined,provider).generate({topicGroupId:"topic-a"});
  assert.ok(passes > 1);
  assert.deepEqual(wiki.get({...admin,id:result.pageId}).citations?.[0].chunkIds,[last]);
});
