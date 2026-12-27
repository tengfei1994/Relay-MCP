import test from "node:test";
import Fastify from "fastify";
import { projectMemoryRoutes } from "../src/server/routes/project-memory.js";
import { startCandidateInsightDispatcher } from "../src/knowledge/candidate-dispatch.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerKnowledgeTools } from "../src/mcp/tools/knowledge.js";
import { KnowledgeStore } from "../src/knowledge/store.js";
import { ProviderRegistry } from "../src/knowledge/provider-registry.js";
import { configureIntake } from "../src/knowledge/intake-settings.js";
import { configureProjectMemory, processProjectMemory, type Complete } from "../src/knowledge/memory-consolidation.js";
import { projectMemoryView, retryTopic, reviewTopic, topicHistory } from "../src/knowledge/memory-topic-review.js";
import { submitMemory, reviewMemorySubmission, searchConfirmedMemories, getConfirmedMemory, type MemorySubmissionInput } from "../src/knowledge/memory-v2.js";
import { searchKnowledge } from "../src/knowledge/retriever.js";
import { ConfirmedMemoryService } from "../src/knowledge/confirmed-memory.js";

const answer=(sources:string[],statement:string,replaces:string[]=[])=>JSON.stringify({summary:statement,updates:[{sources,statement,replaces}],ignored:[]});
const probe:Complete=async (prompt,check)=>{check();assert.match(prompt,/probe-1/);return answer(["probe-1"],"decided");};
const admin={actorId:1,isAdmin:true,assertProject:(p:string)=>assert.ok(["1","2"].includes(p)),canReadGeneral:()=>false};
const base:MemorySubmissionInput={requestedScope:"project",projectId:"1",idempotencyKey:"key",title:"角色检查",
  memoryType:"Fact",statement:"模板需要手动授权",objective:"业务账号可以录入数据",topic:"建表工具",module:"数据库",stage:"verified"};
async function fixture(t:test.TestContext,enable=true){
  const root=mkdtempSync(join(tmpdir(),"relay-topics-"));
  const store=new KnowledgeStore({dbPath:join(root,"db"),appDbPath:join(root,"app")});
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  for(const p of ["1","2"])store.grantAcl(p,1);
  store.grantAcl("1",2);
  const access={canRead:(a:number,p:string)=>store.canRead(a,p),isAdmin:(a:number)=>a===1};
  const registry=new ProviderRegistry(store);
  registry.upsert({id:"test",kind:"candidate_llm",modelId:"example",actorId:1,provider:"test"});
  registry.markTest("test",{ok:true});
  configureIntake(store,1,{purpose:"candidate_llm",providerId:"test",automatic:false});
  if(enable)await configureProjectMemory(store,access,1,"1",true,probe);
  const submit=(id:string,input:Partial<MemorySubmissionInput>={})=>submitMemory(store,admin,{...base,idempotencyKey:id,...input}).id;
  const run=(fn:Complete)=>processProjectMemory(store,access,fn);
  const view=()=>projectMemoryView(store,access,1,"1");
  const change=()=>view().changes![0];
  const approve=(c=change(),extra:Record<string,unknown>={})=>reviewTopic(store,access,1,"1",c.topicId,
    {baseRevision:c.revision,changeId:c.changeId!,action:"approve",reason:"reviewed",...extra});
  const search=(query="",version?:string)=>searchConfirmedMemories(store,admin,{projectId:"1",query,version}).results;
  return {store,registry,access,submit,run,view,change,approve,search};
}

test("project opt-in is separate from event capture, uses a synthetic delta probe and excludes older submissions",async t=>{
  const {store,access,submit,run,view}=await fixture(t,false);
  const id=submit("legacy");
  assert.equal(await run(probe),false);
  await assert.rejects(()=>configureProjectMemory(store,access,2,"1",true,probe),/administrator/);
  await assert.rejects(()=>configureProjectMemory(store,access,1,"1",true,async()=>answer(["untrusted"],"lie")),/test failed/);
  await configureProjectMemory(store,access,1,"1",true,probe);
  assert.deepEqual(view().changes,[]);
  assert.ok(reviewMemorySubmission(store,admin,{id,action:"approve",reason:"Legacy review"}).memoryId);
  assert.equal(await run(probe),false);
});

test("Web per-project consent, managed model, background dispatcher and scoped review work together",async t=>{
  const {store,access,submit,registry,view,search}=await fixture(t,false);
  registry.upsert({id:"http",kind:"candidate_llm",modelId:"example",actorId:1,
    provider:"openai-compatible",baseUrl:"https://unit.invalid/v1"});
  registry.markTest("http",{ok:true});
  configureIntake(store,1,{purpose:"candidate_llm",providerId:"http",automatic:false});
  const calls:string[]=[];
  const previous=globalThis.fetch;
  globalThis.fetch=async (url,init)=>{
    assert.equal(String(url),"https://unit.invalid/v1/chat/completions");
    const body=JSON.parse(String(init?.body));
    assert.equal(body.response_format.type,"json_object");
    const [{id,statement}]=JSON.parse(body.messages[0].content).data.submissions;
    calls.push(id);
    return Response.json({choices:[{message:{content:answer([id],statement)},finish_reason:"stop"}]});
  };
  const app=Fastify();
  app.decorate("authenticate",async (req,reply)=>{
    const id=Number(req.headers.actor);
    if(!id)return reply.status(401).send();
    req.user={id,username:"test",isAdmin:id===1};
  });
  projectMemoryRoutes(app,()=>store,access);
  const http=(actor:number,path:string,payload?:Record<string,unknown>)=>app.inject({
    url:"/api/knowledge/project-memory"+path,headers:{actor:String(actor)},method:payload?"POST":"GET",payload,
  });
  try {
    assert.equal((await http(0,"/1")).statusCode,401);
    assert.equal((await http(2,"/2")).statusCode,403);
    assert.equal((await http(2,"/1/settings",{enabled:true})).statusCode,403);
    assert.equal((await http(1,"/1/settings",{enabled:true})).statusCode,200);
    const id=submit("example");
    assert.deepEqual(calls,["probe-1"]);
    const dispatcher=startCandidateInsightDispatcher(()=>store,{intervalMs:25,intake:access});
    try {
      for(let i=0;i<60 && !view().changes?.[0]?.proposal;i++)await new Promise(resolve=>setTimeout(resolve,25));
    }finally{await dispatcher.stop();}
    assert.deepEqual(calls,["probe-1",id]);
    assert.deepEqual((await http(1,"/1/counts")).json(),{pending:1});
    const preview=(await http(1,"/1?view=topics")).json();
    assert.equal(preview.progress.pending,1);
    assert.equal(preview.changes,undefined);
    assert.ok(!JSON.stringify(preview).includes(id));
    assert.deepEqual((await http(2,"/1")).json(),{topics:[]});
    const [change]=(await http(1,"/1")).json().changes;
    const review={action:"approve",changeId:change.changeId,baseRevision:0,reason:"reviewed",
      edits:[{statement:"确认旧表需要单独回补",recommendation:"检查授权"}]};
    const path="/1/topics/"+change.topicId;
    assert.equal((await http(2,path+"/review",review)).statusCode,403);
    assert.equal((await http(1,path.replace("/1/","/2/")+"/review",review)).statusCode,409);
    assert.deepEqual((await http(1,path+"/review",review)).json(),{revision:1});
    assert.equal((await http(1,path+"/review",review)).statusCode,409);
    assert.equal((await http(1,path+"/history")).json().versions[0].reason,"reviewed");
    assert.deepEqual((await http(2,path+"/history")).json().sources,[]);
    assert.equal((await http(1,"/1/counts")).json().pending,0);
    assert.equal((await http(1,"/1/settings",{enabled:false})).statusCode,200);
    assert.equal(search()[0].statement,review.edits[0].statement);
    assert.deepEqual(calls,["probe-1",id]);
  }finally{
    globalThis.fetch=previous;
    await app.close();
  }
});

test("a binding change needs new consent and a matching topic in another project never enters the prompt",async t=>{
  const {store,access,registry,run,submit,view,change,approve}=await fixture(t);
  await configureProjectMemory(store,access,1,"2",true,probe);
  const other=submit("other",{projectId:"2",statement:"unrelated project detail"});
  await run(async()=>answer([other],"unrelated project detail"));
  assert.deepEqual(view().changes,[]);
  const local=submit("local");
  registry.upsert({id:"next",kind:"candidate_llm",modelId:"example",actorId:1,provider:"next"});
  registry.markTest("next",{ok:true});
  configureIntake(store,1,{purpose:"candidate_llm",providerId:"next",automatic:false});
  let calls=0;
  await run(async()=>{calls++;return answer([local],"unauthorized");});
  assert.equal(calls,0);
  assert.equal(view().stale,true);
  assert.equal(change().error,"access_or_binding");
  await configureProjectMemory(store,access,1,"1",true,probe);
  retryTopic(store,access,1,"1",change().topicId);
  await run(async(prompt,guard,provider)=>{
    guard();
    calls++;
    assert.equal(provider,"next");
    assert.ok(!prompt.includes(other) && !prompt.includes("unrelated project detail"));
    return answer([local],base.statement);
  });
  assert.equal(calls,1);
  approve();
  assert.ok(!JSON.stringify(view()).includes("unrelated project detail"));
  assert.equal(projectMemoryView(store,access,1,"2").stale,true);
});

test("four reports produce one version-aware proposal and one review with traceable sources",async t=>{
  const {store,access,submit,run,view,change,approve,search}=await fixture(t);
  const a=submit("a",{version:"1",sourceRefs:["private-path-not-for-model"]});
  const b=submit("b",{version:"1",statement:"旧表还需要配置菜单"});
  const c=submit("c",{version:"2",statement:"新表会自动配置角色权限"});
  const d=submit("d",{version:"2",statement:"新表已通过授权验收，旧表需要回补"});
  assert.equal(view().changes!.length,1);
  assert.throws(()=>reviewMemorySubmission(store,admin,{id:a,action:"approve",reason:"bypass"}),/topic/);
  assert.equal(projectMemoryView(store,access,2,"1").changes,undefined);
  let modelInput="";
  await run(async prompt=>{
    modelInput=prompt;
    return JSON.stringify({summary:"角色权限随模板版本变化",updates:[
      {statement:"旧表手动配置角色和菜单",sources:[a,b],replaces:[]},
      {statement:"新版自动授权，旧表仍需回补",sources:[c,d],replaces:[],recommendation:"历史数据单独验收"}],ignored:[]});
  });
  assert.equal(JSON.parse(modelInput).data.submissions.length,4);
  assert.ok(!modelInput.includes("private-path-not-for-model"));
  assert.equal(change().state,"proposed");
  assert.equal(search().length,0);
  const pending=change();
  assert.throws(()=>reviewTopic(store,access,2,"1",pending.topicId,{baseRevision:0,changeId:pending.changeId!,action:"approve",reason:"test"}),/administrator/);
  approve(pending,{aliases:["新建数据表"]});
  assert.throws(()=>approve(pending),/changed/);
  assert.equal(view().topics.length,1);
  assert.equal(view().changes!.length,0);
  assert.equal(search("建表工具").length,2);
  assert.equal(search("请帮我新建数据表","1")[0].statement,"旧表手动配置角色和菜单");
  assert.equal(search("建表工具","2").length,1);
  assert.equal(search("建表工具","2")[0].statement,"新版自动授权，旧表仍需回补");
  assert.equal(topicHistory(store,access,1,"1",pending.topicId).sources.length,4);
  assert.equal(topicHistory(store,access,2,"1",pending.topicId).sources.length,0);
  const result=await searchKnowledge(store,{userId:1,projectId:"1",query:"建表工具",sampleManagerVersion:"2",kinds:["confirmed_memory"]});
  assert.deepEqual(result.results.map(r=>r.id),[search("建表工具","2")[0].id]);
  assert.equal(searchConfirmedMemories(store,admin,{projectId:"2",query:"建表工具"}).results.length,0);
  assert.throws(()=>submit("wrong",{projectId:"2",relatedMemoryId:result.results[0].id}),/unavailable/);
});

test("fresh MCP session sees a decision, recommendation and open question without a Job",async t=>{
  const {store,submit,run,approve,change}=await fixture(t);
  const id=submit("decision",{topic:"复检审批",stage:"decided",memoryType:"Decision",title:"复检",
    objective:"独立追溯",statement:"决定按轮次审批，尚未实施",unknowns:["驳回规则"],recommendation:"先核对一期主键"});
  await run(async()=>answer([id],"决定按轮次审批，尚未实施"));
  approve(change());
  const server=new McpServer({name:"test",version:"1"});
  registerKnowledgeTools({server,knowledge:store,user:{id:2,username:"new"}});
  const client=new Client({name:"new-client",version:"1"}),[left,right]=InMemoryTransport.createLinkedPair();
  await server.connect(left);await client.connect(right);
  try {
    const res=await client.callTool({name:"memory_search",arguments:{projectId:"1",query:"继续做复检审批"}});
    const parsed=JSON.parse((res.content as {text:string}[])[0].text);
    const first=parsed.results[0];
    assert.match(first.statement,/尚未实施/);
    assert.equal(first.topic.stage,"decided");
    assert.deepEqual(first.topic.unknowns,["驳回规则"]);
    assert.equal(first.topic.recommendation,"先核对一期主键");
    const denied=await client.callTool({name:"memory_search",arguments:{projectId:"2",query:"复检"}});
    assert.equal(denied.isError,true);
  }finally{await client.close();await server.close();}
});

test("queued, in-flight and reviewed edits are isolated and stale proposals cannot publish",async t=>{
  const {store,access,submit,run,change,approve,search}=await fixture(t);
  const a=submit("a");
  await run(async()=>answer([a],"before"));
  const stale=change();
  const b=submit("b",{statement:"also"});
  assert.throws(()=>approve(stale),/changed/);
  let c="";
  await run(async()=>{c=submit("c",{statement:"third"});return answer([a,b],"during");});
  assert.equal(change().state,"queued");
  await run(async()=>answer([a,b,c],"merged"));
  const approved=change();
  approve(approved);
  const old=search()[0].id;
  const d=submit("d",{relatedMemoryId:old,topic:"新名字",statement:"new"});
  await run(async()=>answer([d],"after",[old]));
  assert.equal(search()[0].id,old);
  approve();
  assert.equal(search().length,1);
  assert.equal(search()[0].statement,"after");
  assert.throws(()=>getConfirmedMemory(store,admin,old),/not found/);
  const legacy=new ConfirmedMemoryService(store);
  assert.throws(()=>legacy.get({actorId:1,id:old}),/not found/);
  assert.deepEqual(legacy.list({actorId:4}),[]);
  const [active]=legacy.list({actorId:1,projectId:"1"});
  assert.equal(active.topic?.id,approved.topicId);
  assert.throws(()=>legacy.save({...active,evidenceRefs:["example"],statement:"unreviewed"}),/topic review/);
  const versions=topicHistory(store,access,1,"1",approved.topicId).versions;
  assert.deepEqual(versions.map(r=>r.revision),[2,1]);
  assert.equal(versions[1].items[0].statement,"merged");
  await configureProjectMemory(store,access,1,"1",false,probe);
  assert.equal(search()[0].statement,"after");
});

test("failures, lost permissions and uncertain billed work never publish a fallback",async t=>{
  const {store,access,submit,run,change,search}=await fixture(t);
  const id=submit("a");
  const retry=()=>retryTopic(store,access,1,"1",change().topicId);
  for(const text of ["broken",answer(["foreign"],"bad"),answer([id],"bad",["invented"]),answer([id],"password=unsafe")]){
    await run(async()=>text);
    assert.equal(change().error,"invalid_output");retry();
  }
  await run(async()=>{throw Error("timeout");});
  assert.equal(change().error,"provider_error");retry();
  await run(async()=>{store.db.prepare("DELETE FROM knowledge_acl WHERE user_id=1").run();return answer([id],"unsafe");});
  store.grantAcl("1",1);
  assert.equal(change().state,"failed");retry();
  store.db.prepare("UPDATE knowledge_memory_consolidation_jobs SET state='running',lease='expired',lease_until='2001'").run();
  let calls=0;
  await run(async()=>{calls++;return answer([id],"unsafe");});
  assert.equal(calls,0);
  assert.equal(change().error,"interrupted");
  submit("follow-up",{statement:"补充验收信息"});
  assert.equal(await run(async()=>{calls++;return answer([id],"unsafe");}),false);
  assert.equal(calls,0);
  assert.equal(change().error,"interrupted");
  retry();
  assert.equal(change().state,"queued");
  assert.equal(search().length,0);
});

test("large batches retain every source and keep the last reviewed summary for the next call",async t=>{
  const {store,access,submit,run,change,approve,view}=await fixture(t);
  const expected=Array.from({length:12},(_,i)=>submit("long-"+i,{statement:String(i)+"样".repeat(7600)}));
  const seen:string[]=[];
  let version=0;
  while(view().changes?.length && version<12) {
    const before=version++;
    await run(async prompt=>{
      const {data}=JSON.parse(prompt);
      assert.ok(prompt.length<=80_000);
      assert.equal(data.currentSummary,before?"summary "+before:undefined);
      const ids=data.submissions.map((s:{id:string})=>s.id);
      seen.push(...ids);
      return answer(ids,"summary "+version,data.current.map((m:{id:string})=>m.id));
    });
    const pending=change();
    assert.equal(pending.state,"proposed");
    approve();
  }
  assert.ok(version>1);
  assert.deepEqual(seen,expected);
  assert.equal(view().topics[0].revision,version);
  assert.equal(view().topics[0].items.length,1);
  assert.equal(topicHistory(store,access,1,"1",view().topics[0].id).sources.length,expected.length);
});

test("business reasons and questions survive review, revision and both search paths until explicitly resolved",async t=>{
  const {submit,run,approve,change,search,store}=await fixture(t);
  const first=submit("business",{rationale:"业务角色没有菜单权限",applicability:"仅限旧表",unknowns:["历史表如何迁移？"]});
  await run(async()=>answer([first],base.statement));
  approve(change(),{edits:[{statement:base.statement,recommendation:"核对历史表授权清单"}]});
  const [item]=search("菜单权限");
  assert.equal(item.topic?.rationale,"业务角色没有菜单权限");
  const generic=await searchKnowledge(store,{userId:1,projectId:"1",query:"历史表授权清单",kinds:["confirmed_memory"]});
  assert.deepEqual(generic.results[0].topic,item.topic);
  assert.equal(generic.results[0].summary,base.statement);
  assert.equal(item.topic?.objective,base.objective);
  const second=submit("follow",{statement:"旧表仍需手动补充角色"});
  await run(async()=>answer([second],"更新范围",[item.id]));
  assert.throws(()=>approve(),/conflict/);
  approve(change(),{edits:[{statement:"旧表仍需手动补充角色",resolveConflict:true}]});
  assert.deepEqual(search()[0].topic?.unknowns,["历史表如何迁移？"]);
  const third=submit("resolve",{statement:"迁移已验收"});
  await run(async()=>answer([third],"迁移已验收",[search()[0].id]));
  approve(change(),{edits:[{statement:"迁移已验收",unknowns:[]}]});
  assert.deepEqual(search()[0].topic?.unknowns,[]);
});

test("ignore routine work, require conflict resolution, attach identical sources without recharging",async t=>{
  const {store,access,submit,run,change,view,approve,search}=await fixture(t);
  const log=submit("log",{stage:undefined,objective:undefined,statement:"job succeeded"});
  await run(async()=>JSON.stringify({summary:"routine",updates:[],ignored:[log]}));
  assert.equal(view().changes!.length,0);
  const id=submit("a");
  await run(async()=>JSON.stringify({summary:"权限",updates:[{sources:[id],statement:base.statement,replaces:[],conflict:"确认适用范围"}],ignored:[]}));
  const c=change();
  assert.throws(()=>approve(c),/conflicts/);
  approve(c,{edits:[{statement:base.statement,resolveConflict:true}]});
  submit("duplicate",{sourceRefs:["independent check"]});
  assert.equal(await run(probe),false);
  assert.equal(search().length,1);
  assert.equal(topicHistory(store,access,1,"1",c.topicId).sources.length,2);
});
