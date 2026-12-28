import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';

test('Wiki key resolution and ID deep links enforce exact current project/environment and ACL',async t=>{
 const root=mkdtempSync(join(tmpdir(),'wiki-navigation-http-'));
 const previous={DB_PATH:process.env.DB_PATH,KNOWLEDGE_DB_PATH:process.env.KNOWLEDGE_DB_PATH,KNOWLEDGE_ENGINE_HOME:process.env.KNOWLEDGE_ENGINE_HOME,WEKNORA_BASE_URL:process.env.WEKNORA_BASE_URL,WEKNORA_KNOWLEDGE_BASE_ID:process.env.WEKNORA_KNOWLEDGE_BASE_ID};
 process.env.DB_PATH=join(root,'app.db');process.env.KNOWLEDGE_DB_PATH=join(root,'knowledge.db');
 process.env.KNOWLEDGE_ENGINE_HOME=join(root,'engine');process.env.WEKNORA_BASE_URL='http://127.0.0.1:1';process.env.WEKNORA_KNOWLEDGE_BASE_ID='private-fixture-kb';
 const {default:Fastify}=await import('fastify');
 const {db,runMigrations}=await import('../src/server/db/index.js');
 const {users,projects}=await import('../src/server/db/schema.js');
 const {knowledgeRoutes}=await import('../src/server/routes/knowledge.js');
 const {getKnowledgeStore}=await import('../src/server/knowledge-context.js');
 const {WikiService}=await import('../src/knowledge/wiki.js');
 runMigrations();db.insert(users).values([{id:7,username:'wiki-owner',passwordHash:'unused',knowledgeEnabled:true},{id:8,username:'wiki-outsider',passwordHash:'unused',knowledgeEnabled:true}]).run();
 db.insert(projects).values([{id:1,userId:7,name:'One',workspacePath:root},{id:2,userId:7,name:'Two',workspacePath:root},{id:3,userId:8,name:'Other',workspacePath:root}]).run();const store=getKnowledgeStore();
 store.grantAcl('1',7,true);store.grantAcl('2',7,true);
 const page=new WikiService(store).create({actorId:7,pageKey:'concept/safe',projectId:'1',title:'Private target',body:'Private target body',reason:'fixture'});
  const app=Fastify();app.decorate('authenticate',async(req:any)=>{req.user={id:req.headers['x-other']?8:7,isAdmin:false};});await app.register(knowledgeRoutes);
  try {
  const outline=await app.inject({url:"/api/knowledge/wiki/navigation?projectId=1"});
  assert.equal(outline.statusCode,200,outline.body);assert.ok(Array.isArray(outline.json().nodes));assert.equal(outline.json().descendantTotal,1);
  const wiki = new WikiService(store);
  const guide = (name: string, sourceRefs: string[] = [], environment?: string) => wiki.create({
    actorId: 7, projectId: "1", environment, pageKey: "guides/" + name, topicGroupId: name,
    title: "Reports " + name, body: "Body for " + name, sourceRefs, solution: "Lab", module: "Reports", reason: "fixture",
  });
  const overview = guide("overview"), reference = guide("reference");
  guide("unavailable", ["missing-document"]);
  guide("restricted", [], "production");
  store.db.prepare("UPDATE knowledge_wiki_directory_assignments SET taxonomy_version=2,display_path='Lab/Dev/Reports/Properties'").run();
  const directory = await app.inject({url:"/api/knowledge/wiki/directory?projectId=1"});
  assert.equal(directory.json().directoryVersion, 4);
  assert.deepEqual(directory.json().nodes.map((node: {key: string}) => node.key), ["Lab/Reports"]);
  const path = "/api/knowledge/wiki/navigation?projectId=1&path=Lab%2FReports";
  assert.equal((await app.inject({url:path})).json().articles, undefined);
  const topic = await app.inject({url:path + "&view=reader"});
  assert.equal(topic.statusCode, 200, topic.body);
  assert.deepEqual(topic.json().articles.map((item: {body: string}) => item.body), [overview.body, reference.body]);
  assert.doesNotMatch(topic.body, /Body for (restricted|unavailable)/);
  const other = await app.inject({url:path + "&view=reader",headers:{"x-other":"1"}});
  assert.equal(other.statusCode, 403);
  assert.doesNotMatch(other.body, /Body for/);
  const query=new URLSearchParams({pageKey:page.pageKey,projectId:'1'});
  const ok=await app.inject({url:`/api/knowledge/wiki/resolve?${query}`});
  assert.equal(ok.statusCode,200,ok.body);assert.equal(ok.json().page.id,page.id);
  for(const url of [`/api/knowledge/wiki/resolve?${new URLSearchParams({pageKey:page.pageKey,projectId:'2'})}`,`/api/knowledge/wiki/resolve?${query}&environment=production`,`/api/knowledge/wiki/resolve?pageKey=${page.pageKey}`,`/api/knowledge/wiki/${page.id}?projectId=2`,`/api/knowledge/wiki/${page.id}?projectId=1&environment=production`]) {
   const denied=await app.inject({url});assert.ok(denied.statusCode>=400,denied.body);assert.doesNotMatch(denied.body,/Private target/);
  }
  const denied=await app.inject({url:`/api/knowledge/wiki/resolve?${query}`,headers:{'x-other':'1'}});assert.ok(denied.statusCode>=400);assert.doesNotMatch(denied.body,/Private target/);
  assert.equal((await app.inject({url:`/api/knowledge/wiki/${page.id}?projectId=1`})).statusCode,200);
  // Exercise the actual managed Wiki service through HTTP with a transport double;
  // no engine or model is contacted, and no list endpoint participates.
  const {getEngineManager}=await import('../src/knowledge/engine-service.js');
  const prefix='engine-wiki:'+createHash('sha256').update('private-fixture-kb').digest('hex').slice(0,16)+':';
  const managedKey=prefix+'entity/samplemanager-pims',managedId=prefix+'target';
  store.db.transaction(()=>{
   store.db.exec('PRAGMA defer_foreign_keys=ON');
   store.db.prepare("UPDATE knowledge_wiki_pages SET id=?,page_key=?,external_slug=?,environment='test' WHERE id=?").run(managedId,managedKey,'entity/samplemanager-pims',page.id);
   store.db.prepare('UPDATE knowledge_wiki_page_revisions SET page_id=? WHERE page_id=?').run(managedId,page.id);
  })();
  store.db.prepare("INSERT INTO knowledge_integration_settings(key,value,updated_by,updated_at) VALUES('product_provider','weknora',7,'now')").run();
  let reads=0;
  const manager=getEngineManager(store);
  manager.request=async()=>{reads++;return {slug:'entity/samplemanager-pims',knowledge_base_id:'private-fixture-kb',title:'Managed target',content:'Managed body',version:1};};
  const managedQuery=new URLSearchParams({pageKey:managedKey,projectId:'1',environment:'test'});
  const managed=await app.inject({url:`/api/knowledge/wiki/resolve?${managedQuery}`});
  assert.equal(managed.statusCode,200,managed.body);assert.equal(managed.json().page.id,managedId);assert.equal(reads,1);
  assert.doesNotMatch(managed.body,/private-fixture-kb/);
  for(const overrides of [{projectId:'2'},{environment:'production'}]) {
   const query=new URLSearchParams(managedQuery);for(const [key,value]of Object.entries(overrides))query.set(key,value);
   const denied=await app.inject({url:`/api/knowledge/wiki/resolve?${query}`});assert.ok(denied.statusCode>=400);assert.doesNotMatch(denied.body,/Managed body/);
  }
  assert.ok((await app.inject({url:`/api/knowledge/wiki/resolve?${managedQuery}`,headers:{'x-other':'1'}})).statusCode>=400);
  assert.equal(reads,1,'cross-scope and ACL failures must precede any upstream read');
  for(const pageKey of [prefix+'../entity/secret',prefix+'entity/%2e%2e',prefix+'https://outside.test']) {
   const query=new URLSearchParams({pageKey,projectId:'1',environment:'test'});
   assert.ok((await app.inject({url:`/api/knowledge/wiki/resolve?${query}`})).statusCode>=400);
  }
  store.db.prepare('UPDATE knowledge_wiki_pages SET project_id=NULL,environment=NULL WHERE id=?').run(managedId);
  const globalPage=await app.inject({url:`/api/knowledge/wiki/resolve?${managedQuery}`});assert.equal(globalPage.statusCode,200,globalPage.body);
  const otherAuthorized=new URLSearchParams(managedQuery);otherAuthorized.set('projectId','2');
  assert.equal((await app.inject({url:`/api/knowledge/wiki/resolve?${otherAuthorized}`})).statusCode,200);
  const noAccess=new URLSearchParams(managedQuery);noAccess.set('projectId','3');
  assert.ok((await app.inject({url:`/api/knowledge/wiki/resolve?${noAccess}`})).statusCode>=400,'an explicitly selected Project still requires its ACL');
  const globalOnly=new URLSearchParams({pageKey:managedKey});assert.equal((await app.inject({url:`/api/knowledge/wiki/resolve?${globalOnly}`})).statusCode,200,'public Wiki can be read without a Project');
  const beforeInvalid=reads;
  for(const [project,environment]of [[null,'test'],['1',null]]) {
   store.db.prepare('UPDATE knowledge_wiki_pages SET project_id=?,environment=? WHERE id=?').run(project,environment,managedId);
   assert.ok((await app.inject({url:`/api/knowledge/wiki/resolve?${managedQuery}`})).statusCode>=400,'partially missing scope is not global');
  }
  assert.equal(reads,beforeInvalid);

  // A provider outage must not make stale local drafts visible after the
  // last read grant disappears during engine enumeration.
  const draft = wiki.create({actorId:7, pageKey:"global/overview", topicGroupId:"overview",
    title:"Global overview", body:"Unpublished guide", reason:"fixture"});
  manager.request=async()=>{
    store.db.prepare("DELETE FROM knowledge_acl WHERE user_id=7").run();
    throw new Error("offline");
  };
  const revoked=await app.inject({url:"/api/knowledge/wiki"});
  assert.equal(revoked.statusCode,403,revoked.body);
  assert.doesNotMatch(revoked.body,/Global overview/);
  store.grantAcl("1",7,true);
  store.db.prepare("UPDATE knowledge_wiki_pages SET status='published' WHERE id=?").run(draft.id);
  manager.request=async()=>{
    store.db.prepare("UPDATE knowledge_wiki_pages SET status='deprecated' WHERE id=?").run(draft.id);
    throw new Error("offline");
  };
  const staleTotal=await app.inject({url:"/api/knowledge/wiki?offset=10",headers:{"x-other":"1"}});
  assert.equal(staleTotal.statusCode,409,staleTotal.body);
  assert.equal(staleTotal.json().total,undefined);

  // The legacy project directory already holds the project half of this
  // pair under the unscoped topic key. Both identities must survive repair.
  store.db.exec(`DELETE FROM knowledge_wiki_directory_assignments WHERE scope_project_id='1';
    INSERT INTO knowledge_wiki_directory_assignments
      (scope_project_id,identity_key,page_id,topic_group_id,display_path,raw_path,taxonomy_version,created_at,updated_at)
      SELECT '1','topic:overview',id,'overview','Lab/Reports','Normalized/Legacy/Reports',3,'now','now'
      FROM knowledge_wiki_pages WHERE project_id='1' AND topic_group_id='overview';`);
  for(let attempt=0;attempt<2;attempt++){
    const shared=await app.inject({url:"/api/knowledge/wiki/navigation?projectId=1&search=overview"});
    assert.equal(shared.statusCode,200,shared.body);
    assert.deepEqual(new Set(shared.json().pages.map((row:{id:string})=>row.id)),new Set([overview.id,draft.id]));
    assert.equal(store.db.prepare(`SELECT raw_path FROM knowledge_wiki_directory_assignments
      WHERE scope_project_id='1' AND identity_key='project-topic:overview' AND page_id=?`).pluck().get(overview.id),
      "Normalized/Legacy/Reports");
  }
  // A source learned only from the upstream page is absent from the local
  // directory. Its withdrawal still invalidates a total beyond the last page.
  store.db.prepare("UPDATE knowledge_wiki_pages SET project_id=NULL,environment=NULL,status='published' WHERE id=?").run(managedId);
  store.db.exec(`INSERT INTO knowledge_weknora_documents(id,external_document_id,external_knowledge_base_id,title,
      normalized_content_sha256,parser_version,status,idempotency_key,created_at,updated_at,upstream_verified_at)
    VALUES('remote-doc','remote-ref','private-fixture-kb','Source','hash','1','published','fixture','now','now','now')`);
  store.db.exec("INSERT INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES ('remote-doc','product','now')");
  store.db.exec(`UPDATE knowledge_weknora_documents SET external_chunk_ids_json='["chunk"]' WHERE id='remote-doc'`);
  let withdraw = false, reclassify = false, reprocess = false, rebind = false, rename = false;
  manager.request=async(_method, path)=>{
    if(new URL(path,"http://fixture").searchParams.get("page")==="1")
      return {pages:[{slug:"entity/samplemanager-pims",title:"Example",content:"Example",version:1,source_refs:["remote-ref"],chunk_refs:["chunk"]}],total_pages:2};
    if(rebind) store.db.exec("UPDATE knowledge_weknora_documents SET external_document_id='replacement' WHERE id='remote-doc'");
    if(rename) store.db.exec("UPDATE knowledge_weknora_documents SET title='New title' WHERE id='remote-doc'");
    if(reprocess) store.db.exec("UPDATE knowledge_weknora_documents SET external_chunk_ids_json='[]' WHERE id='remote-doc'");
    if(withdraw) store.db.exec("UPDATE knowledge_weknora_documents SET status='deprecated' WHERE id='remote-doc'");
    if(reclassify) store.db.exec("UPDATE knowledge_product_classifications SET classification='project' WHERE document_id='remote-doc'");
    return {pages:[],total_pages:2};
  };
  const emptyWindow={url:"/api/knowledge/wiki?offset=10",headers:{"x-other":"1"}};
  const allowed=await app.inject(emptyWindow);
  assert.equal(allowed.statusCode,200,allowed.body);
  assert.equal(allowed.json().total,1);
  assert.deepEqual(allowed.json().items,[]);
  store.db.prepare("UPDATE knowledge_wiki_pages SET project_id='',environment='' WHERE id=?").run(managedId);
  const unscoped=await app.inject({url:"/api/knowledge/wiki",headers:emptyWindow.headers});
  assert.equal(unscoped.statusCode,200,unscoped.body);
  assert.equal(unscoped.json().items[0].id,managedId);
  assert.equal(unscoped.json().items[0].environment,undefined);
  store.db.prepare("UPDATE knowledge_wiki_pages SET project_id=NULL,environment=NULL WHERE id=?").run(managedId);
  // Interleave a source change after bulk worker validation. Only the
  // lightweight source epoch query should be prepared on the HTTP thread.
  const prepare = store.db.prepare.bind(store.db);
  let checks = 0;
  const main = t.mock.method(store.db,"prepare",(sql:string)=>{
    if (sql.includes("FROM knowledge_wiki_engine_source_epochs") && ++checks === 2)
      store.db.exec("UPDATE knowledge_weknora_documents SET external_document_id='other-ref' WHERE id='remote-doc'");
    return prepare(sql);
  });
  try {
    const lateChange=await app.inject(emptyWindow);
    assert.equal(lateChange.statusCode,409,lateChange.body);
    assert.equal(checks,2);
    assert.equal(lateChange.json().total,undefined);
    assert.ok(!main.mock.calls.some(call=>String(call.arguments[0]).includes("w.external_chunk_ids_json")));
  } finally {
    main.mock.restore();
    store.db.exec("UPDATE knowledge_weknora_documents SET external_document_id='remote-ref' WHERE id='remote-doc'");
  }
  const previousRequest = manager.request;
  manager.request=async()=>{
    process.env.WEKNORA_KNOWLEDGE_BASE_ID="different-kb";
    return {pages:[],total_pages:1};
  };
  const switched=await app.inject(emptyWindow);
  assert.equal(switched.statusCode,409,switched.body);
  assert.equal(switched.json().total,undefined);
  process.env.WEKNORA_KNOWLEDGE_BASE_ID="private-fixture-kb";
  manager.request=previousRequest;
  rebind=true;
  const rebound=await app.inject(emptyWindow);
  assert.equal(rebound.statusCode,403,rebound.body);
  assert.equal(rebound.json().total,undefined);
  rebind=false;
  store.db.exec("UPDATE knowledge_weknora_documents SET external_document_id='remote-ref' WHERE id='remote-doc'");
  rename=true;
  const staleCitation=await app.inject({url:"/api/knowledge/wiki",headers:emptyWindow.headers});
  assert.equal(staleCitation.statusCode,403,staleCitation.body);
  assert.doesNotMatch(staleCitation.body,/remote-ref|Example/);
  rename=false;
  store.db.exec("UPDATE knowledge_weknora_documents SET title='Source' WHERE id='remote-doc'");
  reclassify=true;
  const restricted=await app.inject(emptyWindow);
  assert.equal(restricted.statusCode,403,restricted.body);
  assert.equal(restricted.json().total,undefined);
  // A restriction already in effect on the next read must hide the page
  // before pagination without blocking an unrelated authorized page.
  const unrelated = wiki.create({actorId:7, pageKey:"global/unrelated", topicGroupId:"unrelated",
    title:"Accessible guide", body:"Public text", reason:"fixture"});
  store.db.prepare("UPDATE knowledge_wiki_pages SET status='published' WHERE id=?").run(unrelated.id);
  const filtered = await app.inject({url:"/api/knowledge/wiki?limit=1",headers:emptyWindow.headers});
  assert.equal(filtered.statusCode,200,filtered.body);
  assert.equal(filtered.json().total,1);
  assert.equal(filtered.json().items[0].id,unrelated.id);
  assert.doesNotMatch(filtered.body,/Example|remote-doc|remote-ref/);
  store.db.prepare("UPDATE knowledge_wiki_pages SET status='draft' WHERE id=?").run(unrelated.id);
  const oldRequest = manager.request;
  manager.request=async(_method,path)=>{
    if(new URL(path,"http://fixture").searchParams.get("page")==="1")
      return {pages:[{slug:"entity/samplemanager-pims",title:"Hidden",content:"Text",version:1,source_refs:["remote-ref"]}],total_pages:2};
    store.db.exec("UPDATE knowledge_product_classifications SET classification='product' WHERE document_id='remote-doc'");
    return {pages:[],total_pages:2};
  };
  const admitted=await app.inject(emptyWindow);
  assert.equal(admitted.statusCode,403,admitted.body);
  assert.equal(admitted.json().total,undefined);
  manager.request=oldRequest;
  store.db.exec("UPDATE knowledge_product_classifications SET classification='product' WHERE document_id='remote-doc'");
  reclassify=false;
  // A rejected upstream-only alias is absent from both the local scope
  // and the hydrated items. Its publication still changes the merged total.
  store.db.exec("UPDATE knowledge_weknora_documents SET status='deprecated' WHERE id='remote-doc'");
  const hidden=await app.inject(emptyWindow);
  assert.equal(hidden.statusCode,200,hidden.body);
  assert.equal(hidden.json().total,0);
  manager.request=async(method,path,...args)=>{
    if(new URL(path,"http://fixture").searchParams.get("page")==="2")
      store.db.exec("UPDATE knowledge_weknora_documents SET status='published' WHERE id='remote-doc'");
    return oldRequest(method,path,...args);
  };
  const published=await app.inject(emptyWindow);
  assert.equal(published.statusCode,403,published.body);
  assert.equal(published.json().total,undefined);
  manager.request=oldRequest;
  reprocess=true;
  assert.equal((await app.inject(emptyWindow)).statusCode,403);
  reprocess=false;
  store.db.exec(`UPDATE knowledge_weknora_documents SET external_chunk_ids_json='["chunk"]' WHERE id='remote-doc'`);
  withdraw=true;
  const withdrawn=await app.inject(emptyWindow);
  assert.equal(withdrawn.statusCode,403,withdrawn.body);
  assert.equal(withdrawn.json().total,undefined);

  // Close the HTTP socket after local enumeration, during remote pagination.
  const base=await app.listen({host:"127.0.0.1",port:0});
  for (const url of [emptyWindow.url, "/api/knowledge/wiki/" + encodeURIComponent(managedId),
      "/api/knowledge/wiki/resolve?pageKey=" + encodeURIComponent(managedKey)]) {
    const controller=new AbortController();
    let calls=0;
    let stopped!:()=>void;
    const aborted=new Promise<void>(resolve=>{stopped=resolve;});
    manager.request=async(_method,_path,_body,signal)=>{
      calls++;
      assert.ok(signal);
      controller.abort();
      await new Promise<void>((resolve,reject)=>{
        const timer=setTimeout(()=>reject(new Error("upstream cancellation timed out")),3000);
        signal.addEventListener("abort",()=>{clearTimeout(timer);stopped();resolve();},{once:true});
      });
      return {pages:[],total_pages:3};
    };
    await assert.rejects(fetch(base+url,{signal:controller.signal}),{name:"AbortError"});
    await Promise.race([aborted, new Promise((_,reject)=>setTimeout(()=>reject(new Error("disconnect did not reach engine")),4000).unref())]);
    assert.equal(calls,1);
  }
 } finally {
  await app.close();store.close();(db as any).session.client.close();
  for(const [key,value]of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  rmSync(root,{recursive:true,force:true});
 }
});
