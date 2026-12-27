import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { KnowledgeStore } from "./store.js";
import { scanCandidateContent } from "./candidate-insight.js";
import { validateConfirmedMemoryDetails } from "./confirmed-memory.js";
import { intakeBinding, type IntakeAccess } from "./intake-settings.js";
import { markIgnored, narrative, validateProposal, type Proposal } from "./memory-consolidation.js";
import { publicSourceLocation } from "./source-display.js";
import { assertSources, currentItems, getTopic, keyOf, pendingSources, projectBinding, projectItems, queueTopic,
  requireProjectAdmin, settings, type Context, type Item, type Source, type Topic } from "./memory-topics.js";

export const topicReviewSchema=z.object({
  changeId:z.string().uuid(),baseRevision:z.number().int().nonnegative(),
  action:z.enum(["approve","reject"]),reason:z.string().trim().min(1).max(1500),
  summary:z.string().trim().min(1).max(1600).optional(),
  aliases:z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  edits:z.array(z.object({
    statement:z.string().trim().min(1).max(3000),...narrative,
    unknowns:z.array(z.string().trim().min(1).max(1000)).max(100).optional(),
    resolveConflict:z.boolean().optional(),
  }).strict()).max(32).optional(),
}).strict();
type Review=z.infer<typeof topicReviewSchema>;
type Change={change_id:string;base_revision:number;proposal_json:string;input_version:number};
type Snapshot={items:ReturnType<typeof itemView>[];sourceIds:string[];aliases:string[]};

function itemView(m:Item) {
  return {id:m.id,title:m.title,statement:m.statement,environment:m.environment,version:m.version,
    objective:m.objective,rationale:m.rationale,applicability:m.applicability,
    stage:m.stage,recommendation:m.recommendation,unknowns:JSON.parse(m.unknowns_json) as string[],
    sourceIds:JSON.parse(m.source_ids_json) as string[]};
}

function sourceView(s:Source){
  const context=JSON.parse(s.context_json) as Context;
  context.sourceRefs=context.sourceRefs?.map(ref=>publicSourceLocation(ref)??"Source unavailable");
  return {id:s.id,title:s.title,statement:s.statement,context,createdAt:s.created_at,
    evidenceCount:(JSON.parse(s.evidence_refs_json) as string[]).length};
}

function changeFor(store:KnowledgeStore,topic:Topic) {
  return store.db.prepare(`SELECT c.* FROM knowledge_memory_changes c
    JOIN knowledge_memory_consolidation_jobs j ON j.topic_id=c.topic_id AND j.input_version=c.input_version
    WHERE c.topic_id=? AND c.base_revision=? AND j.state='proposed'`).get(topic.id,topic.revision) as Change|undefined;
}

function publishItem(store:KnowledgeStore,topic:Topic,sources:Source[],update:Proposal["updates"][number]&{unknowns:string[]},
  actor:number,reason:string,now:string) {
  const primary=sources.at(-1)!;
  const context=JSON.parse(primary.context_json) as Context;
  const type=primary.memory_type, title=primary.title, statement=update.statement;
  const contexts=sources.map(s=>JSON.parse(s.context_json) as Context);
  const unknowns=[...new Set(update.unknowns)];
  const refs=[...new Set(sources.flatMap(s=>JSON.parse(s.evidence_refs_json) as string[]))];
  const sourceRefs=[...new Set(contexts.flatMap(c=>c.sourceRefs??[]))];
  const details=type==="Fact"?{subject:title,value:statement}
    :type==="Decision"?{decision:statement,rationale:update.rationale||update.objective||"Not provided",alternatives:[]}
    :type==="Pattern"?{statement,applicability:update.applicability||topic.name,signals:[],exceptions:[]}
    :{symptoms:title,rootCause:"Not established",resolution:statement,verification:context.stage==="verified"?context.outcome||"Verified by submitter":"Not verified"};
  validateConfirmedMemoryDetails(type,details);
  const memoryId="memory-"+randomUUID();
  const scope={scopeType:"project",scopeKey:topic.project_id,visibility:"project",projectId:topic.project_id,
    module:topic.module||undefined,environment:context.environment};
  const source={kind:"agent_submission",id:primary.id,locator:"submission:"+primary.id,sourceRefs};
  store.db.prepare(`INSERT INTO knowledge_confirmed_memories
    (id,memory_type,title,statement,details_json,project_id,environment,scope_json,evidence_refs_json,source_json,
     confirmed_by,confirmed_at,audit_json,status,created_at,updated_at,memory_scope,source_project_id)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'confirmed',?,?,'project',?)`)
    .run(memoryId,type,title,statement,JSON.stringify(details),topic.project_id,context.environment??null,JSON.stringify(scope),
      JSON.stringify(refs),JSON.stringify(source),actor,now,JSON.stringify({action:"promote",reason}),now,now,topic.project_id);
  const link=store.db.prepare("INSERT INTO knowledge_entity_evidence(entity_type,entity_id,evidence_id,created_at) VALUES ('confirmed_memory',?,?,?)");
  for(const id of refs)link.run(memoryId,id,now);
  store.db.prepare(`INSERT INTO knowledge_memory_topic_items
    (memory_id,topic_id,version,stage,objective,rationale,applicability,recommendation,unknowns_json,source_ids_json)
    VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .run(memoryId,topic.id,context.version??null,context.stage??null,update.objective||null,
      update.rationale||null,update.applicability||null,update.recommendation||null,
      JSON.stringify(unknowns),JSON.stringify(update.sources));
  for(const id of update.replaces){
    const changed=store.db.prepare(`UPDATE knowledge_confirmed_memories SET status='deprecated',updated_at=?
      WHERE id=? AND project_id=? AND status='confirmed'`).run(now,id,topic.project_id);
    if(!changed.changes)throw Error("Superseded conclusion changed");
  }
  store.db.prepare(`UPDATE knowledge_memory_submissions SET status='approved',memory_id=?,reviewer_id=?,review_reason=?,
    reviewed_at=?,updated_at=? WHERE status='pending' AND id IN (SELECT value FROM json_each(?))`)
    .run(memoryId,actor,reason,now,now,JSON.stringify(update.sources));
}

function publishRevision(store:KnowledgeStore,topic:Topic,sources:Source[],proposal:Proposal,actor:number,review:Review,now:string) {
  if(review.edits&&review.edits.length!==proposal.updates.length)throw Error("Every edit must match one update");
  const aliases=review.aliases??JSON.parse(topic.aliases_json) as string[];
  const occupied=new Set<string>([keyOf(topic.name)]);
  for(const row of store.db.prepare("SELECT name,aliases_json FROM knowledge_memory_topics WHERE project_id=? AND module_key=? AND id<>?")
    .all(topic.project_id,keyOf(topic.module),topic.id) as Topic[]){
    for(const a of [row.name,...JSON.parse(row.aliases_json)])occupied.add(keyOf(a));
  }
  for(const name of aliases){
    const k=keyOf(name);
    if(!k||occupied.has(k))throw Error("Duplicate or ambiguous alias");
    occupied.add(k);
  }
  const previous=currentItems(store,topic);
  proposal.updates.forEach((update,index)=>{
    const edit=review.edits?.[index];
    if(update.conflict&&!edit?.resolveConflict)throw Error("Resolve conflicts explicitly before publishing");
    const rows=sources.filter(s=>update.sources.includes(s.id));
    const unknowns=edit?.unknowns??[
      ...rows.flatMap(s=>(JSON.parse(s.context_json) as Context).unknowns??[]),
      ...previous.filter(m=>update.replaces.includes(m.id)).flatMap(m=>JSON.parse(m.unknowns_json) as string[]),
    ];
    publishItem(store,topic,rows,{...update,...edit,unknowns},actor,review.reason,now);
  });
  markIgnored(store,proposal.ignored,now);
  const snapshot:Snapshot={items:currentItems(store,topic).map(itemView),sourceIds:sources.map(s=>s.id),aliases};
  store.db.prepare(`INSERT INTO knowledge_memory_revisions
    (topic_id,revision,summary,snapshot_json,reviewer_id,reason,created_at) VALUES(?,?,?,?,?,?,?)`)
    .run(topic.id,topic.revision+1,review.summary??proposal.summary,JSON.stringify(snapshot),actor,review.reason,now);
  store.db.prepare("UPDATE knowledge_memory_topics SET revision=revision+1,aliases_json=?,updated_at=? WHERE id=?")
    .run(JSON.stringify(aliases),now,topic.id);
}

export function reviewTopic(store:KnowledgeStore,access:IntakeAccess,actor:number,project:string,id:string,input:Review) {
  const review=topicReviewSchema.parse(input);
  if(scanCandidateContent(review))throw Error("Sensitive review text");
  return store.db.transaction(()=>{
    requireProjectAdmin(access,actor,project);
    const topic=getTopic(store,project,id), change=changeFor(store,topic);
    if(!change || change.change_id!==review.changeId || topic.revision!==review.baseRevision)
      throw Error("This proposal changed. Refresh before reviewing.");
    const sources=pendingSources(store,topic),now=new Date().toISOString();
    if(review.action==="approve"){
      assertSources(store,access,topic,sources);
      const proposal=validateProposal(JSON.parse(change.proposal_json),sources,currentItems(store,topic));
      publishRevision(store,topic,sources,proposal,actor,review,now);
    } else {
      store.db.prepare(`UPDATE knowledge_memory_submissions SET status='rejected',reviewer_id=?,review_reason=?,
        reviewed_at=?,updated_at=? WHERE status='pending' AND id IN (SELECT value FROM json_each(?))`)
        .run(actor,review.reason,now,now,JSON.stringify(sources.map(s=>s.id)));
    }
    store.db.prepare("DELETE FROM knowledge_memory_changes WHERE topic_id=?").run(id);
    if(pendingSources(store,topic).length)queueTopic(store,id);
    else store.db.prepare("UPDATE knowledge_memory_consolidation_jobs SET state='idle' WHERE topic_id=?").run(id);
    store.audit({actorId:actor,projectId:project,action:"memory.topic."+review.action,entityType:"memory_topic",entityId:id,
      details:{changeId:review.changeId,baseRevision:topic.revision,inputs:sources.length}});
    return {revision:topic.revision+Number(review.action==="approve")};
  }).immediate();
}

export function retryTopic(store:KnowledgeStore,access:IntakeAccess,actor:number,project:string,id:string) {
  store.db.transaction(()=>{
    requireProjectAdmin(access,actor,project);
    projectBinding(store,access,project);
    getTopic(store,project,id);
    if(!store.db.prepare("SELECT 1 FROM knowledge_memory_consolidation_jobs WHERE topic_id=? AND state='failed'").get(id))
      throw Error("No failed job for this topic");
    queueTopic(store,id,true);
    store.audit({actorId:actor,projectId:project,action:"memory.topic.retry",entityType:"memory_topic",entityId:id});
  }).immediate();
}

export function projectMemoryView(store:KnowledgeStore,access:IntakeAccess,actor:number,project:string,includeReview=true) {
  if(!access.canRead(actor,project))throw Error("Project access denied");
  const admin=access.isAdmin(actor);
  const rows=store.db.prepare(`SELECT t.*,r.summary,j.state,j.error FROM knowledge_memory_topics t
    LEFT JOIN knowledge_memory_revisions r ON r.topic_id=t.id AND r.revision=t.revision
    LEFT JOIN knowledge_memory_consolidation_jobs j ON j.topic_id=t.id
    WHERE t.project_id=? AND (t.revision>0 OR (?=1 AND j.state<>'idle')) ORDER BY t.updated_at DESC,t.id`)
    .all(project,+admin) as (Topic & {summary:string;state:string;error:string|null})[];
  const items=projectItems(store,project);
  const topics=rows.filter(t=>t.revision>0).map(t=>({id:t.id,name:t.name,module:t.module,
    summary:t.summary,revision:t.revision,aliases:JSON.parse(t.aliases_json),updatedAt:t.updated_at,
    items:(items.get(t.id)??[]).map(itemView)}));
  if(!admin)return {topics};
  const setting=settings(store,project),binding=intakeBinding(store,"candidate_llm");
  const work=rows.filter(t=>t.state!=="idle");
  const progress={total:work.length,pending:work.filter(t=>t.state==="proposed").length,
    processing:work.some(t=>t.state==="queued" || t.state==="running")};
  const changes=includeReview?work.map(t=>{
    const c=changeFor(store,t);
    const sources=pendingSources(store,t);
    let allowed=true;
    try{assertSources(store,access,t,sources);}catch{allowed=false;}
    return {topicId:t.id,name:t.name,module:t.module,revision:t.revision,state:t.state,error:t.error,
      sources:allowed?sources.map(sourceView):[],restricted:!allowed,
      changeId:c?.change_id,proposal:c&&allowed?JSON.parse(c.proposal_json) as Proposal:undefined};
  }):undefined;
  return {topics,changes,progress,enabled:!!setting?.enabled,model:[binding.connectionName,binding.modelId].filter(Boolean).join("-"),
    ready:!!binding.providerId&&binding.ready,stale:!!setting?.enabled&&setting.generation!==binding.generation};
}

export function topicHistory(store:KnowledgeStore,access:IntakeAccess,actor:number,project:string,id:string) {
  if(!access.canRead(actor,project))throw Error("Project access denied");
  const topic=getTopic(store,project,id);
  if(!topic.revision)throw Error("No published revisions");
  const versions=store.db.prepare(`SELECT revision,summary,snapshot_json,created_at,reason FROM knowledge_memory_revisions
    WHERE topic_id=? ORDER BY revision DESC`).all(id) as {revision:number;summary:string;snapshot_json:string;created_at:string;reason:string}[];
  const sources=access.isAdmin(actor)?store.db.prepare(`SELECT s.*,l.duplicate_of FROM knowledge_memory_submissions s
    JOIN knowledge_memory_topic_sources l ON l.submission_id=s.id WHERE l.topic_id=? AND s.project_id=? AND s.status='approved'
    ORDER BY s.rowid DESC`).all(id,project) as Source[]:[];
  return {versions:versions.map(r=>({revision:r.revision,summary:r.summary,createdAt:r.created_at,reason:access.isAdmin(actor)?r.reason:undefined,
    items:(JSON.parse(r.snapshot_json) as Snapshot).items})),
    sources:sources.filter(s=>{try{assertSources(store,access,topic,[s]);return true;}catch{return false;}}).map(sourceView)};
}
