import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { KnowledgeStore } from "../src/knowledge/store.js";
import { registerKnowledgeTools } from "../src/mcp/tools/knowledge.js";
import { sanitizeToolAuditArguments } from "../src/shared/retrieval-audit.js";
import { getMemorySubmission } from "../src/knowledge/memory-v2.js";

test("a client submits a decision without executing a Job or opening a Session", async t => {
  const dir = mkdtempSync(join(tmpdir(),"relay-project-capture-"));
  const store = new KnowledgeStore({ dbPath: join(dir,"knowledge.db"), appDbPath: join(dir,"app.db") });
  store.grantAcl("15", 1);
  const server = new McpServer({name:"relay", version:"1"});
  registerKnowledgeTools({ server, knowledge: store, user: {id:1,username:"owner"} });
  const client = new Client({name:"project",version:"1"});
  const [left,right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  t.after(async()=>{ await client.close(); await server.close(); store.close(); rmSync(dir,{recursive:true,force:true}); });
  const input = {action:"submit", idempotencyKey:"phase1",requestedScope:"project",projectId:"15",
    title:"审批关联复检轮次",memoryType:"Decision",statement:"审批关联到本轮复检记录，尚未实施",
    objective:"独立追溯",topic:"复检审批",module:"样品管理",stage:"decided",
    recommendation:"先检查已有主键",rationale:"区分历史结果",unknowns:["驳回规则"]};
  const call = (fields: Record<string,unknown>) => client.callTool({name:"memory_capture",arguments:{...input,...fields}});
  const result = await call({});
  assert.equal(result.isError,undefined);
  const {submission} = JSON.parse((result.content as {text:string}[])[0].text);
  const saved = getMemorySubmission(store,{actorId:1,isAdmin:false,canReadGeneral:()=>false,assertProject:id=>assert.equal(id,"15")},submission.id);
  assert.equal(saved.status,"pending");
  assert.deepEqual(saved.unknowns,input.unknowns);
  for(const key of ["objective","topic","module","stage","recommendation","rationale"] as const)
    assert.equal((saved as Record<string,unknown>)[key],input[key]);
  assert.deepEqual(sanitizeToolAuditArguments("memory_capture",input),{schemaVersion:1,action:"submit",requestedScope:"project",projectId:"15"});
  assert.equal((await call({})).isError,undefined);
  assert.equal((await call({stage:"verified"})).isError,true);
  assert.equal((await call({idempotencyKey:"b",relatedMemoryId:"outside"})).isError,true);
  assert.equal((await call({idempotencyKey:"c",recommendation:"password=hidden"})).isError,true);
  for(const table of ["knowledge_work_sessions","knowledge_provider_admissions","knowledge_confirmed_memories"])
    assert.equal(store.db.prepare("SELECT count(*) FROM "+table).pluck().get(),0);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_memory_submissions").pluck().get(),1);
});
