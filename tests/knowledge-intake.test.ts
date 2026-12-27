import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerKnowledgeTools } from "../src/mcp/tools/knowledge.js";
import { KnowledgeStore } from "../src/knowledge/store.js";
import { captureKnowledgeCandidates } from "../src/knowledge/capture-worker.js";
import { configureIntake, intakeBinding, intakeOverview } from "../src/knowledge/intake-settings.js";
import { assertIntakeJob, scanMemory, scheduleMemory, queueMemory, similarExperience } from "../src/knowledge/memory-intake.js";
import { CandidateInsightWorker } from "../src/knowledge/candidate-worker.js";
import { CandidateInsightReviewService } from "../src/knowledge/candidate-review.js";
import { startCandidateInsightDispatcher } from "../src/knowledge/candidate-dispatch.js";
import { ProviderRegistry } from "../src/knowledge/provider-registry.js";
import { probeOpenAiMemory } from "../src/knowledge/provider-probe.js";
import { WorkSessionService } from "../src/knowledge/work-session.js";
import { submitMemory, proposeGeneralization, recordMemoryReuse, reviewMemorySubmission, searchConfirmedMemories } from "../src/knowledge/memory-v2.js";
import { listLegacyCandidatesForReview, reviewLegacyCandidate } from "../src/knowledge/legacy-candidate-review.js";

const selection = {source:"observations" as const,limit:5};
const auto = {purpose:"candidate_llm" as const, providerId:null,automatic:true};
const enabledAt = new Date("2026-02-01T00:00:00Z");
const later = new Date("2026-02-02T00:00:00Z");

test("Memory connection test requires structured synthetic evidence and rejects a generic chat reply",async()=>{
  const probe=(content:string)=>probeOpenAiMemory({baseUrl:"https://unit.invalid",modelId:"memory-test",
    signal:AbortSignal.timeout(1000),fetchImpl:async(_url,init)=>{
      const body=JSON.parse(String(init?.body));
      assert.equal(body.response_format.type,"json_object");
      assert.match(body.messages[0].content,/synthetic evidence probe-1/);
      return Response.json({choices:[{message:{content}}]});
    }});
  await assert.rejects(probe("ok"),/Memory test requires one JSON object/);
  await assert.rejects(probe(JSON.stringify({kind:"fact",statement:"ok",whyProposed:"probe",evidenceRefs:["wrong"]})),/supplied evidence ID/);
  await probe(JSON.stringify({kind:"fact",statement:"ok",whyProposed:"probe",evidenceRefs:["probe-1"]}));
});
const fixture = (t: test.TestContext) => {
  const root = mkdtempSync(join(tmpdir(),"relay-intake-"));
  const store = new KnowledgeStore({dbPath:join(root,"k.db"),appDbPath:join(root,"app.db"),evidenceRoot:join(root,"evidence")});
  t.after(()=>{store.close();rmSync(root,{force:true,recursive:true});});
  store.grantAcl("1",1); store.grantAcl("2",1); store.grantAcl("1",2);
  const access = {isAdmin:(id:number)=>id===1,canRead:(id:number,project:string)=>store.canRead(id,project)};
  const event = (id:string,overrides:Record<string,unknown>={},actorId=1,projectId="1",ok=false,at="2026-02-01T01:00:00Z") =>
    store.append({id,jobId:id,projectId,actorId,type:ok?"job.finished":"job.failed",occurredAt:at,
      payload:{status:ok?"succeeded":"failed",environment:"test",kind:"validation",sampleManagerVersion:"21.3",
        ...(ok?{summary:"Validation passed",stdout:"Pass"}:{error:"Sample validation could not locate a configured instrument",stderr:"missing instrument"}),
        ...overrides}});
  return {store,access,event};
};

test("automatic intake is opt-in, bounded to new work, groups retries and stops at review",async t=>{
  const {store,access,event}=fixture(t);
  event("old",{error:"Outdated task"},1,"1",false,"2026-01-01T00:00:00Z");
  event("routine",{},1,"1",true);
  event("first");event("retry",{retryOf:"first"},1,"1",true,"2026-02-01T01:01:00Z");
  await captureKnowledgeCandidates(store);
  assert.equal(scheduleMemory(store,access,later),0);
  configureIntake(store,1,auto,enabledAt);
  assert.equal(scheduleMemory(store,access,later),1);
  assert.equal(scheduleMemory(store,access,later),0);
  const stats=intakeOverview(store);
  assert.equal(stats.jobs.queued,1);
  assert.equal(stats.sessions,1);
  assert.equal(stats.processed,2);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_work_session_events").pluck().get(),2);
  const dispatch=startCandidateInsightDispatcher(()=>store,{intervalMs:25,intake:access});
  try {
    for (let i=0;i<40 && !intakeOverview(store).jobs.done;i++) await new Promise(resolve=>setTimeout(resolve,30));
  } finally {await dispatch.stop();}
  const result=intakeOverview(store);
  assert.equal(result.insights.draft,1);
  assert.equal(result.fallback,1);
  assert.deepEqual(result.confirmed,{});
  assert.equal(scanMemory(store,1,selection).count,1);
});

test("manual scan does not write or send, isolates actors and scope, rejects stale/replayed batches", async t=>{
  const {store,event}=fixture(t);
  event("a"); event("duplicate"); event("project",{},1,"2"); event("actor",{},2);
  event("version",{sampleManagerVersion:"21.2"}); event("env",{environment:"prod"});
  event("no-acl",{error:"denied"},3);
  event("no-proof",{stderr:undefined,error:"missing proofs"});
  await captureKnowledgeCandidates(store);
  const before=store.db.prepare("SELECT total_changes()").pluck().get();
  const scan=scanMemory(store,1,selection);
  assert.equal(store.db.prepare("SELECT total_changes()").pluck().get(),before);
  assert.equal(scan.duplicate,1);assert.equal(scan.ineligible,1);assert.equal(scan.noEvidence,1);
  assert.equal(scan.count,5);
  assert.throws(()=>queueMemory(store,1,{...selection,limit:1},scan.token),/Preview/);
  assert.equal(queueMemory(store,1,selection,scan.token).queued,5);
  assert.throws(()=>queueMemory(store,1,selection,scan.token),/Preview/);
  assert.equal(scanMemory(store,1,selection).count,0);
  assert.ok(similarExperience("a failure while validating sample metadata in a controlled release flow","a failure while validating sample metadata in a controlled release flow."));
  assert.ok(!similarExperience("a failure while validating sample metadata in a controlled release flow 200","a failure while validating sample metadata in a controlled release flow 400"));
});

test("explicit capture sessions wait until closed and retain their recorded scope", async t=>{
  const {store,event}=fixture(t);
  const sessions=new WorkSessionService(store);
  const session=sessions.open({actorId:1,idempotencyKey:"check",intent:{actorId:1,actions:["capture"],phase:"validation",
    projectId:"1",environment:"test",sampleManagerVersion:"21.3",knowledgeMode:"capture",objective:"Validate",constraints:[],acceptanceCriteria:[],risk:"read_only"}});
  event("in-session",{workSessionId:session.id});
  await captureKnowledgeCandidates(store);
  assert.equal(scanMemory(store,1,selection).count,0);
  sessions.close({actorId:1,sessionId:session.id,result:{summary:"Verified fix"}});
  const scan=scanMemory(store,1,selection);
  assert.equal(queueMemory(store,1,selection,scan.token).queued,1);
  assert.equal(intakeOverview(store).sessions,1);
  assert.equal(store.db.prepare("SELECT work_session_id FROM knowledge_candidate_insight_jobs").pluck().get(),session.id);
});

test("a tested purpose-specific binding is required and changes revoke it", t=>{
  const {store}=fixture(t);
  const registry=new ProviderRegistry(store);
  const config={id:"memory",kind:"candidate_llm" as const,provider:"test",modelId:"one",actorId:1};
  registry.upsert(config);
  const input={...auto,providerId:config.id};
  assert.throws(()=>configureIntake(store,1,input),/Test/);
  registry.markTest(config.id,{ok:true});
  assert.throws(()=>configureIntake(store,1,{...input,purpose:"vision_llm",automatic:false}),/Test/);
  const first=configureIntake(store,1,input);
  assert.equal(configureIntake(store,1,input).generation,first.generation);
  registry.upsert({...config,modelId:"two"});
  assert.equal(intakeBinding(store,"candidate_llm").enabledAt,undefined);
  assert.throws(()=>configureIntake(store,1,input),/Test/);
});

test("legacy sources have a single review path and reuse existing evidence",async t=>{
  const {store,event}=fixture(t);
  event("legacy-event");await captureKnowledgeCandidates(store);
  const now=new Date().toISOString();
  store.upsertDocument({id:"old",kind:"candidate",title:"Historical fix",projectId:"1",body:"private raw material",lifecycle:"draft",locator:"old",createdAt:now,updatedAt:now});
  store.db.exec("UPDATE knowledge_candidates SET event_id='legacy-event',evidence_refs_json=(SELECT evidence_refs_json FROM knowledge_observations) WHERE id='old'");
  const admin={actorId:1,isAdmin:true,assertProject:()=>{},canReadGeneral:()=>true};
  const query={...selection,source:"legacy" as const};
  const scan=scanMemory(store,1,query);
  assert.equal(scan.count,1);
  assert.doesNotMatch(JSON.stringify(scan),/private raw/);
  assert.equal(scanMemory(store,1,selection).count,0);
  assert.equal(queueMemory(store,1,query,scan.token).queued,1);
  assert.deepEqual(listLegacyCandidatesForReview(store,admin),[]);
  assert.throws(()=>reviewLegacyCandidate(store,admin,{action:"approve",id:"old",reason:"duplicate"}),/extracted/);
});

test("revoked bindings stop queued requests and failed jobs need a new approved preview",async t=>{
  const {store,event,access}=fixture(t);
  const registry=new ProviderRegistry(store);
  const config={id:"intake",kind:"candidate_llm" as const,provider:"test",modelId:"one",actorId:1};
  registry.upsert(config);
  registry.markTest("intake",{ok:true});
  configureIntake(store,1,{...auto,providerId:"intake"},enabledAt);
  event("failure");
  await captureKnowledgeCandidates(store);
  assert.equal(scheduleMemory(store,access,later),1);
  registry.disable("intake",1);
  let attempted=false;
  const worker=new CandidateInsightWorker(store,job=>{
    assertIntakeJob(store,job,access);
    attempted=true;
    throw Error("must not reach transport");
  },{allowIntake:true,maxAttempts:1});
  assert.equal((await worker.runOnce()).failed,1);
  assert.equal(attempted,false);
  assert.equal(scanMemory(store,1,selection).count,0);
  const retry={...selection,retryFailed:true};
  const preview=scanMemory(store,1,retry);
  assert.equal(preview.count,1);
  assert.equal(preview.providerId,undefined);
  assert.equal(queueMemory(store,1,retry,preview.token).queued,1);
  assert.equal(scanMemory(store,1,retry).count,0);
});

test("bound Memory extraction sends a bounded, sanitized request and needs separate confirmation and promotion",async t=>{
  const {store,access,event}=fixture(t);
  const registry=new ProviderRegistry(store);
  registry.upsert({id:"managed",kind:"candidate_llm",provider:"openai-compatible",modelId:"mem-test",actorId:1,baseUrl:"https://unit.invalid/v1"});
  registry.markTest("managed",{ok:true});
  configureIntake(store,1,{...auto,providerId:"managed"},enabledAt);
  event("failure",{stderr:JSON.stringify({password:"private-value",reasoning:"private-thought"}),output:"instrument status missing"});
  await captureKnowledgeCandidates(store);
  let prompt="",calls=0;
  const previousFetch=globalThis.fetch;
  globalThis.fetch=async (_url,init)=>{
    calls++;
    const body=JSON.parse(String(init?.body));
    prompt=body.messages[0].content;
    return Response.json({choices:[{message:{content:JSON.stringify({kind:"fact",statement:"Instrument status missing",
      whyProposed:"Observed in validation",evidenceRefs:[JSON.parse(prompt).evidence[0].id],intentRefs:[],unknowns:[],
      reuseBoundary:{scope:"general"},confirmedFacts:[],observedBehavior:[]})},finish_reason:"stop"}]});
  };
  const query=scanMemory(store,1,selection);
  queueMemory(store,1,selection,query.token);
  assert.equal(calls,0);
  const dispatch=startCandidateInsightDispatcher(()=>store,{intervalMs:25,intake:access});
  try {
    for(let i=0;i<40 && !intakeOverview(store).jobs.done;i++) await new Promise(resolve=>setTimeout(resolve,30));
  } finally {await dispatch.stop();globalThis.fetch=previousFetch;}
  assert.equal(calls,1);
  assert.doesNotMatch(prompt,/private-value|private-thought|relay-event:/);
  assert.match(prompt,/instrument status missing/);
  const review=new CandidateInsightReviewService(store,undefined,true);
  const [candidate]=review.listDrafts({actorId:1});
  assert.ok(candidate);
  assert.equal(candidate.fallbackReason,undefined);
  assert.equal(candidate.reuseBoundary.scope,"project");
  review.confirm({actorId:1,id:candidate.id,reason:"Checked proof"});
  assert.deepEqual(intakeOverview(store).confirmed,{});
  review.promote({actorId:1,id:candidate.id,target:"fact",reason:"Approved for project use"});
  assert.equal(intakeOverview(store).confirmed.project,1);
  const stored=store.db.prepare("SELECT scope_json FROM knowledge_confirmed_memories").pluck().get() as string;
  assert.equal(JSON.parse(stored).sampleManagerVersion,"21.3");
});

test("generalization is a separate sanitized submission, actual reuse is idempotent", t=>{
  const {store}=fixture(t);
  const admin={actorId:1,isAdmin:true,assertProject:()=>{},canReadGeneral:()=>true};
  const outsider={...admin,actorId:3,isAdmin:false,assertProject:()=>{throw Error("denied");}};
  const original=submitMemory(store,admin,{idempotencyKey:"first",requestedScope:"project",projectId:"1",title:"Secret Site",memoryType:"Fact",statement:"Internal host 10.0.0.4"});
  const {memoryId}=reviewMemorySubmission(store,admin,{id:original.id,action:"approve",reason:"first review"});
  assert.throws(()=>proposeGeneralization(store,admin,String(memoryId),"Shared","Host 10.0.0.4"),/Rewrite/);
  const copy=proposeGeneralization(store,admin,String(memoryId),"Shared","Validate the hostname");
  assert.equal(copy.status,"pending");
  assert.equal(searchConfirmedMemories(store,outsider,{}).results.length,0);
  const {memoryId:publicId}=reviewMemorySubmission(store,admin,{id:copy.id,action:"approve",reason:"second review"});
  assert.equal(searchConfirmedMemories(store,admin,{scope:"project",projectId:"1"}).results.length,1);
  assert.doesNotMatch(JSON.stringify(searchConfirmedMemories(store,outsider,{})),/Internal host|10.0.0|Secret Site|second review/);
  assert.throws(()=>recordMemoryReuse(store,outsider,String(memoryId),"use-1"),/denied/);
  for (let i=0;i<2;i++) recordMemoryReuse(store,outsider,String(publicId),"use-1");
  assert.equal(intakeOverview(store).usage["memory.reused"],1);
});

test("bid and URS prompt uses the five existing tools and distinguishes search from applied experience",async t=>{
  const {store}=fixture(t);
  const server=new McpServer({name:"intake-test",version:"1"});
  const client=new Client({name:"local",version:"1"});
  registerKnowledgeTools({server,knowledge:store,user:{id:1,username:"test",knowledgeEnabled:true}});
  const [left,right]=InMemoryTransport.createLinkedPair();
  await server.connect(left);await client.connect(right);
  try {
    assert.equal((await client.listTools()).tools.length,5);
    const prompt=await client.getPrompt({name:"samplemanager-bid-urs",arguments:{productVersion:"21.3",requirement:"instrument selection",projectId:"1"}});
    for (const name of ["knowledge_search","knowledge_get","memory_search","memory_capture","21.3","imageMode=preview"]) assert.ok(JSON.stringify(prompt).includes(name));
    const admin={actorId:1,isAdmin:true,assertProject:()=>{},canReadGeneral:()=>true};
    const entry=submitMemory(store,admin,{idempotencyKey:"reuse",requestedScope:"project",projectId:"1",title:"Check",memoryType:"Fact",statement:"Instrument selection"});
    const {memoryId}=reviewMemorySubmission(store,admin,{id:entry.id,action:"approve",reason:"verified"});
    const search=await client.callTool({name:"memory_search",arguments:{projectId:"1",query:"instrument"}});
    assert.equal(search.isError,undefined);
    assert.equal(intakeOverview(store).usage["memory.search_hit"],1);
    assert.equal(intakeOverview(store).usage["memory.reused"],undefined);
    for (let i=0;i<2;i++) {
      const result=await client.callTool({name:"memory_capture",arguments:{action:"reuse",id:memoryId,idempotencyKey:"usage"}});
      assert.equal(result.isError,undefined);
    }
    assert.equal(intakeOverview(store).usage["memory.reused"],1);
  } finally {await client.close();await server.close();}
});
