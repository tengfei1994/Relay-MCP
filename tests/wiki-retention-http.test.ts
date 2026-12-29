import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Wiki cleanup requires live admin privileges, scopes the policy and never performs a deletion over HTTP", async t=>{
  const root = mkdtempSync(join(tmpdir(),"wiki-retention-http-"));
  const previous = {DB_PATH:process.env.DB_PATH, KNOWLEDGE_DB_PATH:process.env.KNOWLEDGE_DB_PATH};
  process.env.DB_PATH = join(root,"app.db");
  process.env.KNOWLEDGE_DB_PATH = join(root,"knowledge.db");
  const {default:Fastify}=await import("fastify");
  const {db,runMigrations}=await import("../src/server/db/index.js");
  const {users,projects}=await import("../src/server/db/schema.js");
  const {knowledgeRoutes}=await import("../src/server/routes/knowledge.js");
  const {getKnowledgeStore}=await import("../src/server/knowledge-context.js");
  runMigrations();
  db.insert(users).values([{id:1,username:"admin",isAdmin:true,passwordHash:"unused",knowledgeEnabled:true},
    {id:2,username:"reader",isAdmin:false,passwordHash:"unused",knowledgeEnabled:true}]).run();
  db.insert(projects).values({id:1,userId:1,name:"One",workspacePath:root}).run();
  const store=getKnowledgeStore();
  const app=Fastify();
  app.decorate("authenticate",async(req:any)=>{req.user={id:req.headers.reader?2:1,isAdmin: req.headers.reader!=="ordinary"};});
  await app.register(knowledgeRoutes);
  t.after(async()=>{
    await app.close();store.close();(db as any).session.client.close();
    for(const [key,value] of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    rmSync(root,{recursive:true,force:true});
  });
  const url="/api/knowledge/wiki/retention",scope={projectId:"1",environment:"lab"};
  const rules={draftDays:30,keepRevisions:3,jobDays:30},payload={scope,rules,version:0,enabled:true};
  for (const reader of ["ordinary","staleAdmin"]) {
    const headers={reader};
    assert.equal((await app.inject({url,headers})).statusCode,403);
    assert.equal((await app.inject({url:url+"/preview",headers,method:"POST",payload:{scope,rules}})).statusCode,403);
    assert.equal((await app.inject({url:url+"/index",headers,method:"POST",payload:{}})).statusCode,403);
    assert.equal((await app.inject({url,headers,method:"PUT",payload})).statusCode,403);
  }
  assert.equal((await app.inject({url:url+"?environment=x"})).statusCode,400);
  assert.equal((await app.inject({url,method:"PUT",payload:{...payload,scope:{projectId:"2"}}})).statusCode,403);
  for (const change of [{draftDays:0},{keepRevisions:0},{jobDays:3651},{keepRevisions:1.5},{secret:"bad"}])
    assert.equal((await app.inject({url,method:"PUT",payload:{...payload,rules:{...rules,...change}}})).statusCode,400);
  store.db.prepare(`INSERT INTO knowledge_ingest_jobs(id,kind,status,payload_json,created_at,available_at,finished_at,updated_at)
    VALUES ('expired','wiki_generation','succeeded',?,'2001-01-01','2001-01-01','2001-01-01','2001-01-01')`).run(JSON.stringify(scope));
  const preview=await app.inject({url:url+"/preview",method:"POST",payload:{scope,rules}});
  assert.equal(preview.statusCode,200,preview.body);
  assert.equal(preview.json().jobs,1);
  assert.doesNotMatch(preview.body,/expired/);
  const prepared=await app.inject({url:url+"/index",method:"POST",payload:{}});
  assert.deepEqual(prepared.json(),{ready:true,busy:false});
  assert.equal((await app.inject({url})).json().enabled,false);
  const saved=await app.inject({url,method:"PUT",payload});
  assert.equal(saved.statusCode,200,saved.body);
  assert.equal(saved.json().version,1);
  assert.equal((await app.inject({url,method:"PUT",payload})).statusCode,409);
  assert.equal((await app.inject({url})).json().enabled,false);
  assert.equal((await app.inject({url:url+"?projectId=1&environment=lab"})).json().enabled,true);
  assert.equal((await app.inject({url,method:"PUT",payload:{...payload,enabled:false,version:1}})).json().enabled,false);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_ingest_jobs WHERE id='expired'").pluck().get(),1);
});
