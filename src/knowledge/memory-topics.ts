import { randomUUID } from "node:crypto";
import type { KnowledgeStore } from "./store.js";
import type { MemoryAccess, MemorySubmissionInput } from "./memory-v2.js";
import { digest, intakeBinding, type IntakeAccess } from "./intake-settings.js";
import type { ProjectContext } from "./memory-context.js";
import type { ConfirmedMemoryType } from "./confirmed-memory.js";

export type Topic = {
  id: string; project_id: string; name: string; module: string; aliases_json: string;
  revision: number; updated_at: string;
};
export type Source = {
  id: string; actor_id: number; title: string; statement: string; memory_type: ConfirmedMemoryType;
  context_json: string; evidence_refs_json: string; created_at: string; duplicate_of: string | null;
};
export type Context = ProjectContext & Pick<MemorySubmissionInput,
  "objective" | "applicability" | "outcome" | "unknowns" | "sourceRefs">;
export type Item = {
  id: string; title: string; statement: string; memory_type: ConfirmedMemoryType;
  environment: string | null; version: string | null; stage: string | null;
  objective: string | null; rationale: string | null; applicability: string | null;
  recommendation: string | null; unknowns_json: string; source_ids_json: string;
};
export type Setting = { project_id:string; enabled:number; generation:string; actor_id:number };
export const keyOf = (s:string) => s.normalize("NFKC").toLowerCase().replace(/[\s_-]+/gu,"");

export function settings(store: KnowledgeStore, projectId:string) {
  return store.db.prepare("SELECT * FROM knowledge_memory_projects WHERE project_id=?").get(projectId) as Setting | undefined;
}

export function requireProjectAdmin(access:IntakeAccess, actor:number, projectId:string) {
  if (!access.isAdmin(actor) || !access.canRead(actor,projectId)) throw new Error("Project administrator access required");
}

export function getTopic(store:KnowledgeStore, projectId:string, id:string):Topic {
  const row=store.db.prepare("SELECT * FROM knowledge_memory_topics WHERE project_id=? AND id=?").get(projectId,id) as Topic | undefined;
  if (!row) throw new Error("Unknown project topic");
  return row;
}

function readItems(store:KnowledgeStore, project:string, topicId?:string) {
  return store.db.prepare(`SELECT i.topic_id,m.id,m.title,m.statement,m.memory_type,m.environment,i.version,i.stage,
    i.objective,i.rationale,i.applicability,i.recommendation,i.unknowns_json,i.source_ids_json FROM knowledge_memory_topic_items i
    JOIN knowledge_confirmed_memories m ON m.id=i.memory_id
    WHERE m.project_id=? AND m.memory_scope='project' AND m.status='confirmed' ${topicId?"AND i.topic_id=?":""}
    ORDER BY m.confirmed_at DESC,m.id`).all(project,...(topicId?[topicId]:[])) as (Item & {topic_id:string})[];
}

export function currentItems(store:KnowledgeStore, topic:Topic) {
  return readItems(store,topic.project_id,topic.id);
}

export function projectItems(store:KnowledgeStore,project:string) {
  const grouped=new Map<string,Item[]>();
  for(const item of readItems(store,project)){
    const group=grouped.get(item.topic_id)??[];
    group.push(item);
    grouped.set(item.topic_id,group);
  }
  return grouped;
}

export function pendingSources(store:KnowledgeStore,topic:Topic) {
  const rows=store.db.prepare(`SELECT s.id,s.actor_id,s.title,s.statement,s.memory_type,s.context_json,
    s.evidence_refs_json,s.created_at,l.duplicate_of FROM knowledge_memory_topic_sources l
    JOIN knowledge_memory_submissions s ON s.id=l.submission_id WHERE l.topic_id=? AND s.project_id=?
    AND s.requested_scope='project' AND s.status='pending' ORDER BY s.rowid LIMIT 32`)
    .all(topic.id,topic.project_id) as Source[];
  // Select the same prefix for processing, inspection and review. Always make
  // progress for a single large submission, without dropping the rest.
  let size=0;
  const end=rows.findIndex((row,index)=>{
    size+=row.context_json.length+JSON.stringify([row.title,row.statement]).length+200;
    return index>0 && size>40_000;
  });
  return end<0 ? rows : rows.slice(0,end);
}

export function assertSources(store:KnowledgeStore, access:IntakeAccess, topic:Topic, sources:Source[]) {
  const evidence=store.db.prepare(`SELECT 1 FROM knowledge_evidence e WHERE e.id=? AND e.deleted_at IS NULL
    AND (e.project_id=? OR EXISTS(SELECT 1 FROM knowledge_evidence_acl a WHERE a.evidence_id=e.id AND a.project_id=?))`);
  for(const s of sources) {
    if (!access.canRead(s.actor_id,topic.project_id) ||
        (JSON.parse(s.evidence_refs_json) as string[]).some(id=>!evidence.get(id,topic.project_id,topic.project_id)))
      throw new Error("Project source access changed");
  }
}

function resolveTopic(store:KnowledgeStore, projectId:string, input:MemorySubmissionInput, now:string) {
  const module=input.module?.trim() ?? "", name=input.topic?.trim() || input.title.trim().slice(0,160);
  const moduleKey=keyOf(module), nameKey=keyOf(name);
  if (!nameKey) throw new Error("Empty business topic");
  if (input.relatedMemoryId) {
    const linked=store.db.prepare(`SELECT t.* FROM knowledge_memory_topic_items i JOIN knowledge_memory_topics t ON t.id=i.topic_id
      WHERE i.memory_id=? AND t.project_id=?`).get(input.relatedMemoryId,projectId) as Topic|undefined;
    if (linked) {
      if (module && keyOf(linked.module)!==moduleKey) throw new Error("Related memory module differs");
      return linked;
    }
  }
  const topics=store.db.prepare("SELECT * FROM knowledge_memory_topics WHERE project_id=? AND module_key=?")
    .all(projectId,moduleKey) as Topic[];
  const match=topics.find(t=>keyOf(t.name)===nameKey) ??
    topics.find(t=>(JSON.parse(t.aliases_json) as string[]).some(a=>keyOf(a)===nameKey));
  if (match) return match;
  const id="memory-topic-"+randomUUID();
  store.db.prepare(`INSERT INTO knowledge_memory_topics(id,project_id,name,name_key,module,module_key,updated_at)
    VALUES (?,?,?,?,?,?,?)`).run(id,projectId,name,nameKey,module,moduleKey,now);
  return getTopic(store,projectId,id);
}

export function queueTopic(store:KnowledgeStore, topicId:string, retry=false) {
  store.db.prepare(`INSERT INTO knowledge_memory_consolidation_jobs(topic_id,input_version,state,available_at)
    VALUES(?,1,'queued',?) ON CONFLICT(topic_id) DO UPDATE SET input_version=input_version+1,
    state=CASE WHEN state='running' THEN 'running' WHEN state='failed' AND ?=0 THEN 'failed' ELSE 'queued' END,
    error=CASE WHEN state='failed' AND ?=0 THEN error ELSE NULL END,available_at=excluded.available_at`)
    .run(topicId,new Date().toISOString(),+retry,+retry);
  store.db.prepare("DELETE FROM knowledge_memory_changes WHERE topic_id=?").run(topicId);
}

// Called in the same transaction as submitMemory. No provider is called in the request.
export function attachSubmission(store:KnowledgeStore, access:MemoryAccess, id:string,
  input:MemorySubmissionInput, context:Context, now:string) {
  const project=input.projectId;
  if(!project || input.requestedScope!=="project" || !settings(store,project)?.enabled) return;
  const topic=resolveTopic(store,project,input,now);
  const hash=digest([input.memoryType,input.statement.trim(),context.objective,context.outcome,context.rationale,
    context.stage,context.recommendation,context.environment,context.version,context.applicability,context.unknowns]);
  // Only an identical, active conclusion can absorb another source without a new decision.
  const duplicate=store.db.prepare(`SELECT s.id,s.memory_id FROM knowledge_memory_topic_sources l
    JOIN knowledge_memory_submissions s ON s.id=l.submission_id
    JOIN knowledge_confirmed_memories m ON m.id=s.memory_id
    JOIN knowledge_memory_topic_items i ON i.memory_id=m.id AND i.topic_id=l.topic_id
    WHERE l.topic_id=? AND l.content_hash=? AND s.status='approved' AND m.status='confirmed'
    AND m.project_id=? AND m.statement=? AND m.memory_type=? AND i.objective IS ? AND i.rationale IS ?
    AND i.applicability IS ? AND i.recommendation IS ? AND i.unknowns_json=? LIMIT 1`)
    .get(topic.id,hash,project,input.statement.trim(),input.memoryType,context.objective||null,context.rationale||null,
      context.applicability||null,context.recommendation||null,JSON.stringify(context.unknowns??[])) as {id:string;memory_id:string}|undefined;
  store.db.prepare("INSERT INTO knowledge_memory_topic_sources(submission_id,topic_id,content_hash,duplicate_of) VALUES(?,?,?,?)")
    .run(id,topic.id,hash,duplicate?.id??null);
  if(duplicate) {
    store.db.prepare("UPDATE knowledge_memory_submissions SET status='approved',memory_id=?,reviewed_at=?,review_reason='Identical approved conclusion' WHERE id=?")
      .run(duplicate.memory_id,now,id);
    store.audit({actorId:access.actorId,projectId:project,action:"memory.source.linked",entityType:"memory_submission",entityId:id,details:{topicId:topic.id}});
    return;
  }
  queueTopic(store,topic.id);
}

export function projectBinding(store:KnowledgeStore,access:IntakeAccess,projectId:string) {
  const b=intakeBinding(store,"candidate_llm"), setting=settings(store,projectId);
  if(!setting?.enabled || !b.ready || !b.providerId || b.generation!==setting.generation)
    throw new Error("Project consolidation paused. Check the model binding.");
  requireProjectAdmin(access,setting.actor_id,projectId);
  if(!access.isAdmin(b.actorId))throw new Error("Provider owner unavailable");
  return {providerId:b.providerId,generation:b.generation};
}
