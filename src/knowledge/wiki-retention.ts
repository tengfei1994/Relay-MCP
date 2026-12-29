import { z } from "zod";
import type { KnowledgeStore } from "./store.js";
import { wikiPageVisible } from "./wiki-access.js";
import { archiveWikiRows } from "./wiki-retention-archive.js";

export const retentionScope = z.object({
  projectId: z.string().trim().min(1).max(200).optional(),
  environment: z.string().trim().min(1).max(200).optional(),
}).strict().refine(s => !s.environment || s.projectId);
export const retentionRules = z.object({
  draftDays: z.number().int().min(1).max(3650),
  keepRevisions: z.number().int().min(1).max(100),
  jobDays: z.number().int().min(1).max(3650),
}).strict();
export const retentionUpdate = z.object({
  scope: retentionScope, rules: retentionRules, enabled: z.boolean(),
  version: z.number().int().nonnegative().safe(),
}).strict();

type Scope = z.infer<typeof retentionScope>;
type Rules = z.infer<typeof retentionRules>;
type Update = z.infer<typeof retentionUpdate>;
type Counts = { drafts: number; revisions: number; jobs: number };
export type RetentionResult = Counts & { status: "completed" | "busy" | "failed"; backup?: string };
export interface RetentionPolicy extends Update {
  nextRun?: string;
  lastRun?: string;
  lastResult?: RetentionResult;
}
const day = 86_400_000;
const batchSize = 100;
const keys = (scope: Scope) => [scope.projectId ?? "", scope.environment ?? ""];
const empty = { drafts: 0, revisions: 0, jobs: 0 };

export function wikiRetentionPolicy(store: KnowledgeStore, scope: Scope): RetentionPolicy {
  const row = store.db.prepare(`SELECT enabled,draft_days,keep_revisions,job_days,version,next_run_at,last_run_at,last_result_json
    FROM knowledge_wiki_retention WHERE project_id=? AND environment=?`).get(...keys(scope)) as {
      enabled: number; draft_days: number; keep_revisions: number; job_days: number; version: number;
      next_run_at: string | null; last_run_at: string | null; last_result_json: string | null;
    } | undefined;
  if (!row) return { scope, enabled:false, version:0, rules:{draftDays:30,keepRevisions:3,jobDays:30} };
  return { scope, version:row.version, enabled:!!row.enabled,
    rules:retentionRules.parse({draftDays:row.draft_days,keepRevisions:row.keep_revisions,jobDays:row.job_days}),
    nextRun:row.next_run_at ?? undefined, lastRun:row.last_run_at ?? undefined,
    lastResult:row.last_result_json ? JSON.parse(row.last_result_json) : undefined };
}

export function setWikiRetention(store: KnowledgeStore, input: Update, actorId: number, now = new Date()) {
  const {scope, rules, enabled, version} = retentionUpdate.parse(input);
  return store.db.transaction(() => {
    if (wikiRetentionPolicy(store,scope).version !== version) return undefined;
    store.db.prepare(`INSERT INTO knowledge_wiki_retention
      (project_id,environment,enabled,draft_days,keep_revisions,job_days,version,updated_at,updated_by,next_run_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(project_id,environment) DO UPDATE SET enabled=excluded.enabled,draft_days=excluded.draft_days,
        keep_revisions=excluded.keep_revisions,job_days=excluded.job_days,version=excluded.version,
        updated_at=excluded.updated_at,updated_by=excluded.updated_by,next_run_at=excluded.next_run_at`)
      .run(...keys(scope), Number(enabled), rules.draftDays, rules.keepRevisions, rules.jobDays,
        version+1, now.toISOString(), actorId, enabled ? now.toISOString() : null);
    store.audit({actorId,projectId:scope.projectId,action:"wiki.retention.configure",entityType:"wiki_retention",
      entityId:scope.environment ?? "default", details:{enabled,...rules,version:version+1}});
    return wikiRetentionPolicy(store,scope);
  }).immediate();
}

// Only untouched local machine drafts. Even an earlier human revision or
// evidence of past publication protects the entire history.
const machineDraft = `
  old.id NOT LIKE 'engine-wiki:%' AND old.external_slug IS NULL AND old.created_by=0
  AND old.status='draft' AND old.generation_status='succeeded'
  AND old.published_at IS NULL AND old.deprecated_at IS NULL
  AND EXISTS (SELECT 1 FROM knowledge_wiki_page_revisions h WHERE h.page_id=old.id AND h.revision=old.current_revision)
  AND NOT EXISTS (SELECT 1 FROM knowledge_wiki_page_revisions h WHERE h.page_id=old.id AND h.author_id<>0)`;

// Keep explicit local deep links, including links that would be restored by a rollback.
function linkedTargets(store: KnowledgeStore) {
  const targets = new Set<string>();
  const rows = store.db.prepare(`SELECT body FROM knowledge_wiki_pages
    UNION ALL SELECT body FROM knowledge_wiki_page_revisions`);
  for (const {body} of rows.iterate() as Iterable<{body:string}>) {
    for (const match of body.matchAll(/(?:wikiPage=|wikiKey=|\/knowledge\/wiki\/|\[\[)([^\s&?#|\]")<>]+)/gu)) {
      try { targets.add(decodeURIComponent(match[1].replaceAll("+"," "))); }
      catch { targets.add(match[1]); }
    }
  }
  return targets;
}

// Match the reader's coverage rules, then require that every original section
// source also has a live citation. A new replacement revision restarts the grace period.
function coveredDrafts(store: KnowledgeStore, scope: Scope, cutoff: number) {
  const pairs = store.db.prepare(`SELECT old.id,old.page_key,old.updated_at AS changed,p.id AS replacement,p.updated_at AS since
    FROM knowledge_wiki_article_revisions r
    CROSS JOIN knowledge_wiki_pages p ON p.id=r.page_id AND p.current_revision=r.revision
    CROSS JOIN json_each(r.member_topics_json) m
    CROSS JOIN knowledge_wiki_pages old INDEXED BY idx_wiki_article_topic ON old.topic_group_id=m.value
      AND old.project_id IS p.project_id AND old.environment IS p.environment
    WHERE p.project_id IS ? AND p.environment IS ? AND p.status IN ('draft','published')
      AND p.id NOT LIKE 'engine-wiki:%' AND p.external_slug IS NULL AND old.id<>p.id
      AND ${machineDraft}
      AND json_array_length(old.source_refs_json)>0
      AND NOT EXISTS (SELECT value FROM json_each(old.source_refs_json) EXCEPT SELECT value FROM json_each(p.source_refs_json))
      AND NOT EXISTS (SELECT value FROM json_each(old.source_refs_json)
        UNION SELECT c.document_id FROM knowledge_wiki_sections s JOIN knowledge_wiki_section_citations c ON c.section_id=s.id WHERE s.page_id=old.id
        EXCEPT SELECT c.document_id FROM knowledge_wiki_sections s JOIN knowledge_wiki_section_citations c ON c.section_id=s.id
          JOIN knowledge_documents d ON d.id=c.document_id AND d.source_sha256=c.quote_hash
          JOIN knowledge_chunks k ON k.document_id=d.id AND k.id=c.chunk_id WHERE s.page_id=p.id)
      AND NOT EXISTS (SELECT 1 FROM knowledge_wiki_generation_state g WHERE g.generated_page_id=old.id AND g.status<>'succeeded')`)
    .all(scope.projectId ?? null,scope.environment ?? null) as Array<{
      id:string; page_key:string; changed:string; replacement:string; since:string;
    }>;
  const drafts = new Set<string>(), waiting = new Set<string>();
  if (!pairs.length) return {drafts:[],waiting:0};
  const links = linkedTargets(store);
  const replacements = new Set(pairs.map(p=>p.replacement));
  const access = new Map<string,number>();
  const page = store.db.prepare("SELECT id,project_id,source_refs_json FROM knowledge_wiki_pages WHERE id=?");
  const audience = (id:string) => {
    if (!access.has(id)) {
      const row = page.get(id) as Record<string,unknown>;
      access.set(id, Number(wikiPageVisible(store,row,true,scope.projectId)) +
        2 * Number(wikiPageVisible(store,row,false,scope.projectId)));
    }
    return access.get(id)!;
  };
  for (const {id,page_key,changed,replacement,since} of pairs) {
    if (replacements.has(id) || links.has(id) || links.has(page_key)) continue;
    const readers = audience(id);
    if (!readers || (readers & audience(replacement)) !== readers) continue;
    if (Math.max(Date.parse(changed),Date.parse(since)) <= cutoff) drafts.add(id);
    else waiting.add(id);
  }
  for (const id of drafts) waiting.delete(id);
  return {drafts:[...drafts].sort(),waiting:waiting.size};
}

function ingestBusy(store: KnowledgeStore) {
  return !!store.db.prepare(`SELECT 1 FROM knowledge_ingest_jobs WHERE status='running'
    OR (status='queued' AND control_state<>'paused') LIMIT 1`).get();
}

function plan(store: KnowledgeStore, scope: Scope, rules: Rules, now: Date) {
  const busy = ingestBusy(store);
  const {drafts,waiting} = coveredDrafts(store,scope,now.getTime()-rules.draftDays*day);
  const removing = new Set(drafts);
  const revisions = (store.db.prepare(`SELECT page_id,revision FROM (
      SELECT h.page_id,h.revision,row_number() OVER (PARTITION BY h.page_id ORDER BY h.revision DESC) AS rank
      FROM knowledge_wiki_pages old JOIN knowledge_wiki_page_revisions h ON h.page_id=old.id
      WHERE old.project_id IS ? AND old.environment IS ? AND h.revision<=old.current_revision AND ${machineDraft}
    ) WHERE rank>? ORDER BY page_id,revision`).all(scope.projectId ?? null,scope.environment ?? null,rules.keepRevisions) as
    Array<{page_id:string;revision:number}>).filter(r=>!removing.has(r.page_id));
  const jobs = store.db.prepare(`SELECT id FROM knowledge_ingest_jobs WHERE kind='wiki_generation'
    AND status='succeeded' AND control_state='active' AND julianday(finished_at)<=julianday(?)
    AND COALESCE(json_extract(payload_json,'$.projectId'),'')=? AND COALESCE(json_extract(payload_json,'$.environment'),'')=?
    ORDER BY finished_at,id`).pluck().all(new Date(now.getTime()-rules.jobDays*day).toISOString(),...keys(scope)) as string[];
  return {drafts,revisions,jobs,waiting,busy};
}

function counts(work: ReturnType<typeof plan>): Counts {
  return {drafts:work.drafts.length,revisions:work.revisions.length,jobs:work.jobs.length};
}

export function previewWikiRetention(store: KnowledgeStore, scope: Scope, rules: Rules, now = new Date()) {
  return store.db.transaction(() => {
    const work = plan(store,retentionScope.parse(scope),retentionRules.parse(rules),now);
    return {...counts(work), waiting:work.waiting, busy:work.busy, batchSize};
  }).deferred();
}

export function dueWikiRetention(store: KnowledgeStore, now = new Date()): Scope | undefined {
  const row = store.db.prepare(`SELECT project_id, environment FROM knowledge_wiki_retention
    WHERE enabled=1 AND next_run_at<=? ORDER BY next_run_at LIMIT 1`).get(now.toISOString()) as
    {project_id:string; environment:string} | undefined;
  if (row) return {projectId:row.project_id || undefined, environment:row.environment || undefined};
}

export function runWikiRetention(store: KnowledgeStore, scope: Scope, now = new Date(),
    expected?: Pick<RetentionPolicy,"version"|"nextRun">) {
  if (store.db.pragma("foreign_keys",{simple:true}) !== 1 || store.db.inTransaction)
    throw Error("Wiki retention requires an independent connection with foreign keys");
  let backup: ReturnType<typeof archiveWikiRows> | undefined;
  try {
    // The read snapshot covers policy, selection and backup. If a concurrent
    // edit commits, WAL refuses to upgrade it to a writer (BUSY_SNAPSHOT).
    return store.db.transaction(() => {
      const policy = wikiRetentionPolicy(store,retentionScope.parse(scope));
      if (expected && (expected.version!==policy.version || expected.nextRun!==policy.nextRun)) return;
      if (!policy.enabled || !policy.nextRun || policy.nextRun>now.toISOString()) return;
      const finish = (result:RetentionResult, delay:number) => {
        store.db.prepare(`UPDATE knowledge_wiki_retention SET last_result_json=?,last_run_at=?,next_run_at=?
          WHERE project_id=? AND environment=?`).run(JSON.stringify(result),now.toISOString(),
            new Date(now.getTime()+delay).toISOString(),...keys(scope));
        if (result.status==="completed") store.audit({actorId:0,projectId:scope.projectId,action:"wiki.retention.run",
          entityType:"wiki_retention",entityId:scope.environment ?? "default",details:{...result,version:policy.version}});
        return result;
      };
      if (ingestBusy(store)) return finish({...empty,status:"busy"},15*60_000);
      const work = plan(store,policy.scope,policy.rules,now);
      const total = work.drafts.length+work.revisions.length+work.jobs.length;
      if (!total) return finish({...empty,status:"completed"},day);
      work.drafts = work.drafts.slice(0,batchSize);
      work.revisions = work.revisions.slice(0,batchSize-work.drafts.length);
      work.jobs = work.jobs.slice(0,batchSize-work.drafts.length-work.revisions.length);
      backup = archiveWikiRows(store,work);
      backup.removeRows();
      return finish({...counts(work),status:"completed",backup:backup.name},total>batchSize ? 15*60_000 : day);
    }).deferred();
  } catch (error) {
    backup?.discard();
    throw error;
  }
}
