import { createHash } from "node:crypto";
import { z } from "zod";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { parseFragment, type DefaultTreeAdapterTypes as HTML } from "parse5";
import type { KnowledgeStore } from "./store.js";
import { wikiPageVisible } from "./wiki-access.js";
import { archiveWikiRows, reconcileWikiArchives } from "./wiki-retention-archive.js";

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
    // A changed rule can end a multi-batch prune before the final batch.
    store.db.prepare(`DELETE FROM knowledge_wiki_retention_links WHERE page_id IN (
      SELECT l.page_id FROM knowledge_wiki_retention_links l JOIN knowledge_wiki_pages p ON p.id=l.page_id
      WHERE l.pruning=1 AND p.project_id IS ? AND p.environment IS ?)`)
      .run(scope.projectId??null,scope.environment??null);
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

// Use the same extensions as the reader's remark-gfm, including table cell
// boundaries, reference definitions and autolinks. No assets are requested.
const markdownOptions = {extensions:[gfm()],mdastExtensions:[gfmFromMarkdown()]};
function renderedLinks(body:string, record:(target:string)=>void) {
  const link = (value:string) => {
    let url:URL;
    try { url=new URL(value,"https://wiki.invalid/knowledge/wiki"); } catch { return; }
    const prefix = "/knowledge/wiki/";
    if (url.pathname.startsWith(prefix)) {
      const path = url.pathname.slice(prefix.length);
      try { record(decodeURIComponent(path)); } catch { record(path); }
    }
    for (const [name,target] of url.searchParams) {
      if (name==="wikiPage" || name==="wikiKey") record(target.trim());
    }
  };
  const html = (root:HTML.Node) => {
    const pending=[root];
    while (pending.length) {
      const node=pending.pop()!;
      if ("attrs" in node) for (const attr of node.attrs) if (attr.name==="href") link(attr.value);
      if ("childNodes" in node) for (const child of node.childNodes) pending.push(child);
    }
  };
  type MarkdownNode = { type:string; url?:string; value?:string; children?:MarkdownNode[] };
  if (!/[<\[]|https?:\/\/|www\./i.test(body)) return;
  const pending:MarkdownNode[]=[fromMarkdown(body,markdownOptions)];
  while (pending.length) {
    const node=pending.pop()!;
    if (node.url) link(node.url);
    if (node.type==="html" && node.value) html(parseFragment(node.value));
    if (node.type==="text" && node.value) {
      for (const match of node.value.matchAll(/\[\[([^|\]\r\n]+)(?:\|[^\]\r\n]+)?\]\]/gu)) record(match[1].trim());
      // Also protect informal URLs with trailing non-ASCII punctuation.
      for (const [literal] of node.value.matchAll(/(?:https?:\/\/|www\.)[^\s<>|]+/giu)) {
        const url=/^www\./i.test(literal) ? "http://"+literal : literal;
        link(url);
        let end=url.length;
        while (end>0 && /[!"&'),.:;<>?\]}*~。，、；：！？）】》”’]/u.test(url[end-1])) end--;
        if (end!==url.length) link(url.slice(0,end));
      }
    }
    if (node.children) for (const child of node.children) pending.push(child);
  }
}

// Include destinations that would be restored by a rollback. The same
// triggers invalidate the resume token and every destination on any edit.
function scanPage(store:KnowledgeStore) {
  // Resume by the indexed section key or revision, even when pruning has
  // left gaps in the revision numbers. Avoid walking earlier rows again.
  const stages = [
    ["SELECT id AS pos,body FROM knowledge_wiki_pages WHERE id=?","id"],
    ["SELECT section_key AS pos,body FROM knowledge_wiki_sections WHERE page_id=?","section_key"],
    ["SELECT revision AS pos,body FROM knowledge_wiki_page_revisions WHERE page_id=?","revision"],
    ["SELECT revision AS pos,sections_json AS snapshot FROM knowledge_wiki_article_revisions WHERE page_id=?","revision"],
  ].map(([sql,key])=>({
    first:store.db.prepare(sql+" ORDER BY "+key),
    next:store.db.prepare(sql+" AND "+key+">? ORDER BY "+key),
  }));
  const checkpoint=store.db.prepare("SELECT resume FROM knowledge_wiki_retention_links WHERE page_id=? AND target=''").pluck();
  return (id:string,record:(target:string)=>void,shouldYield:()=>boolean) => {
    const resume=checkpoint.get(id);
    let [stage,after]:[number,string|number|null]=resume ? JSON.parse(String(resume)) : [0,null];
    for (;stage<stages.length;stage++,after=null) {
      const {first,next}=stages[stage];
      const rows=(after===null ? first.iterate(id) : next.iterate(id,after)) as
        Iterable<{pos:string|number} & ({body:string}|{snapshot:string})>;
      for (const row of rows) {
        if ("body" in row) scanBody(row.body,record);
        else for (const section of JSON.parse(row.snapshot).sections ?? []) {
          if (typeof section.body==="string") scanBody(section.body,record);
        }
        if (shouldYield()) return JSON.stringify([stage,row.pos]);
      }
    }
    return "";
  };
}

function scanBody(body:string,record:(target:string)=>void) {
  // Skip ordinary prose, including Markdown without potential destinations.
  if (!/[?&]|wiki|\[\[|\\\[/u.test(body)) return;
  renderedLinks(body,record);
  // Also protect raw URLs, legacy paths and Wiki-style text references.
  for (const match of body.matchAll(/(?:[?&]|\b(?=wiki(?:Page|Key)=))([^\s#\]"')<>]+)/gu)) {
    const params = new URLSearchParams(match[1].replaceAll("&amp;","&"));
    for (const [key,value] of params) {
      if (key==="wikiPage" || key==="wikiKey") record(value.trim());
    }
  }
  for (const match of body.matchAll(/(?:\/knowledge\/wiki\/|\[\[)([^\s&?#|\]"')<>]+)/gu)) {
    try { record(decodeURIComponent(match[1])); }
    catch { record(match[1]); }
  }
}

const unscanned = `SELECT p.id FROM knowledge_wiki_pages p
  WHERE NOT EXISTS (SELECT 1 FROM knowledge_wiki_retention_links l WHERE l.page_id=p.id AND l.target='' AND l.resume='')`;

// A link can predate its page. Store fixed-size fingerprints of destinations
// without copying arbitrary URL parameters or fragments of the source text.
const linkDigest = (target:string) => createHash("sha256").update(target).digest("base64url");

// The worker commits small resumable checkpoints before selecting removals.
function checkpointLinks(store:KnowledgeStore, budgetMs:number, allowed:(first:boolean)=>"stale"|"done"|"scan") {
  const scan = scanPage(store);
  const next = store.db.prepare(unscanned+" AND p.id>? ORDER BY p.id LIMIT ?").pluck();
  const first = store.db.prepare(unscanned+" ORDER BY p.id LIMIT ?").pluck();
  const add = store.db.prepare("INSERT OR IGNORE INTO knowledge_wiki_retention_links(page_id,target) VALUES(?,?)");
  const mark = store.db.prepare(`INSERT INTO knowledge_wiki_retention_links(page_id,target,resume) VALUES(?,'',?)
    ON CONFLICT(page_id,target) DO UPDATE SET resume=excluded.resume`);
  const deadline = Date.now()+budgetMs;
  let cursor:string|undefined, pageLimit=128;
  const step = store.db.transaction(()=>{
    const state=allowed(!cursor);
    if (state!=="scan") return state;
    if (ingestBusy(store)) return "busy";
    // An earlier page can be invalidated between transactions. Before
    // declaring completion check the entire index in the same snapshot.
    let ids = cursor===undefined ? [] : next.all(cursor,pageLimit) as string[];
    if (!ids.length) {
      cursor=undefined;
      ids=first.all(pageLimit) as string[];
    }
    if (!ids.length) return "done";
    const pending = new Map<string,{links:Set<string>;resume:string}>();
    let rows=0,targets=0;
    for (const id of ids) {
      const links = new Set<string>();
      const resume=scan(id,target=>{if (target) links.add(linkDigest(target));},
        ()=>++rows>=pageLimit*4 || targets+links.size>=4096 || Date.now()>=deadline);
      pending.set(id,{links,resume});
      if (resume) break;
      targets+=links.size;
      cursor=id;
      if (Date.now()>=deadline) break;
    }
    for (const [id,{links,resume}] of pending) {
      for (const target of links) add.run(id,target);
      mark.run(id,resume);
    }
    return "more";
  });
  do {
    const start=cursor;
    try {
      const state = step.deferred();
      if (state!=="more") return state;
    } catch (error) {
      // A WAL writer can invalidate the snapshot during parsing. Restart
      // from the last committed page and shorten the next read transaction.
      if ((error as {code?:string}).code!=="SQLITE_BUSY_SNAPSHOT") throw error;
      cursor=start;
      pageLimit=Math.max(1,Math.floor(pageLimit/2));
    }
  } while (Date.now()<deadline);
  return "more";
}

// Explicit admin operation for an unusually large cold preview. No policy
// or selection is changed, even if an enabled policy happens to be due.
export function prepareRetentionLinks(store:KnowledgeStore, budgetMs=15_000) {
  const state=checkpointLinks(store,budgetMs,()=>"scan");
  return {ready:state==="done",busy:state==="busy"};
}

export function indexRetentionLinks(store:KnowledgeStore, scope:Scope, expected:Pick<RetentionPolicy,"version"|"nextRun">, now=new Date(), budgetMs=15_000) {
  const state=checkpointLinks(store,budgetMs,first=>{
    const policy = wikiRetentionPolicy(store,scope);
    if (!policy.enabled || policy.version!==expected.version || policy.nextRun!==expected.nextRun) return "stale";
    // Job and revision cleanup alone do not require a full link index.
    if (first && !store.db.prepare(`SELECT 1 FROM knowledge_wiki_article_revisions r
      CROSS JOIN knowledge_wiki_pages p ON p.id=r.page_id AND p.current_revision=r.revision
      WHERE p.project_id IS ? AND p.environment IS ? AND p.status IN ('draft','published')
        AND julianday(p.updated_at)<=julianday(?) AND json_array_length(r.member_topics_json)>0 LIMIT 1`)
      .get(scope.projectId??null,scope.environment??null,new Date(now.getTime()-policy.rules.draftDays*day).toISOString())) return "done";
    return "scan";
  });
  if (state==="done") return true;
  // Even if ingestion finishes just after this check, never run an
  // unindexed selection. Resume at a fresh checkpoint on the next attempt.
  if (state==="busy") store.db.prepare(`UPDATE knowledge_wiki_retention SET last_result_json=?,last_run_at=?,next_run_at=?
      WHERE project_id=? AND environment=? AND enabled=1 AND version=? AND next_run_at=?`)
    .run(JSON.stringify({...empty,status:"busy"}),now.toISOString(),new Date(now.getTime()+900_000).toISOString(),
      ...keys(scope),expected.version,expected.nextRun);
  // Give other due policies a turn. Leave room for process startup before
  // the parent's next 60-second tick, which starts before this worker.
  if (state==="more") store.db.prepare(`UPDATE knowledge_wiki_retention SET next_run_at=?
      WHERE project_id=? AND environment=? AND enabled=1 AND version=? AND next_run_at=?`)
    .run(new Date(now.getTime()+30_000).toISOString(),...keys(scope),expected.version,expected.nextRun);
  return false;
}

export class WikiLinkIndexRequired extends Error {}

// A read-only preview also checks uncached pages. In a scheduled run these
// normally consist only of edits committed since the last checkpoint.
function linkedTargets(store:KnowledgeStore,scope:Scope) {
  const deadline = Date.now()+15_000;
  const cached = store.db.prepare(`SELECT 1 FROM knowledge_wiki_retention_links
    WHERE target<>'' AND target IN (?,?) LIMIT 1`);
  const targets = new Set<string>();
  const lookup = store.db.prepare(`SELECT old.id FROM knowledge_wiki_pages old
    WHERE (old.id=@target OR old.page_key=@target) AND old.project_id IS @project
      AND old.environment IS @environment AND ${machineDraft}`).pluck();
  const scan = scanPage(store);
  for (const id of store.db.prepare(unscanned).pluck().iterate() as Iterable<string>) {
    if (Date.now()>=deadline) throw new WikiLinkIndexRequired();
    const resume=scan(id,target=>{
      if (!target) return;
      for (const match of lookup.all({target,project:scope.projectId??null,environment:scope.environment??null}))
        targets.add(String(match));
    },()=>Date.now()>=deadline);
    if (resume) throw new WikiLinkIndexRequired();
  }
  return (id:string,key:string) => targets.has(id) || !!cached.get(linkDigest(id),linkDigest(key));
}

// Match the reader's coverage rules, then require that every original section
// source also has a live citation. A new replacement revision restarts the grace period.
function coveredDrafts(store: KnowledgeStore, scope: Scope, cutoff: number, limit: number) {
  const pairs = store.db.prepare(`SELECT old.id,old.page_key,old.updated_at AS changed,p.id AS replacement,p.updated_at AS since
    FROM knowledge_wiki_article_revisions r
    CROSS JOIN knowledge_wiki_pages p ON p.id=r.page_id AND p.current_revision=r.revision
    CROSS JOIN json_each(r.member_topics_json) m
    CROSS JOIN knowledge_wiki_pages old INDEXED BY idx_wiki_article_topic ON old.topic_group_id=m.value
      AND old.project_id IS p.project_id AND old.environment IS p.environment
    WHERE p.project_id IS ? AND p.environment IS ? AND p.status IN ('draft','published')
      AND p.id NOT LIKE 'engine-wiki:%' AND p.external_slug IS NULL AND old.id<>p.id
      AND ${machineDraft}
      -- Never retire an article that still stands in for another draft.
      AND NOT EXISTS (SELECT 1 FROM knowledge_wiki_article_revisions prior
        CROSS JOIN json_each(prior.member_topics_json) member
        CROSS JOIN knowledge_wiki_pages dependent INDEXED BY idx_wiki_article_topic ON dependent.topic_group_id=member.value
          AND dependent.project_id IS old.project_id AND dependent.environment IS old.environment
        WHERE prior.page_id=old.id AND prior.revision=old.current_revision AND dependent.id<>old.id AND dependent.status='draft')
      AND json_array_length(old.source_refs_json)>0
      AND NOT EXISTS (SELECT value FROM json_each(old.source_refs_json) EXCEPT SELECT value FROM json_each(p.source_refs_json))
      -- One intact chunk must not mask a missing or stale sibling citation.
      AND NOT EXISTS (SELECT 1 FROM knowledge_wiki_sections s
        LEFT JOIN knowledge_wiki_section_citations c ON c.section_id=s.id
        LEFT JOIN knowledge_documents d ON d.id=c.document_id AND d.source_sha256=c.quote_hash
        LEFT JOIN knowledge_chunks k ON k.document_id=d.id AND k.id=c.chunk_id
        WHERE s.page_id=p.id AND (k.id IS NULL OR d.kind<>'product_document' OR d.lifecycle NOT IN ('approved','verified')))
      AND NOT EXISTS (SELECT value FROM json_each(old.source_refs_json)
        UNION SELECT c.document_id FROM knowledge_wiki_sections s JOIN knowledge_wiki_section_citations c ON c.section_id=s.id WHERE s.page_id=old.id
        UNION SELECT value FROM json_each(p.source_refs_json)
        EXCEPT SELECT c.document_id FROM knowledge_wiki_sections s JOIN knowledge_wiki_section_citations c ON c.section_id=s.id
          WHERE s.page_id=p.id)
      AND NOT EXISTS (SELECT 1 FROM knowledge_wiki_generation_state g WHERE g.generated_page_id=old.id AND g.status<>'succeeded')`)
    .iterate(scope.projectId ?? null,scope.environment ?? null) as Iterable<{
      id:string; page_key:string; changed:string; replacement:string; since:string;
    }>;
  const drafts = new Set<string>(), waiting = new Set<string>();
  let links: ReturnType<typeof linkedTargets> | undefined;
  const access = new Map<string,number>();
  const page = store.db.prepare("SELECT id,project_id,source_refs_json FROM knowledge_wiki_pages WHERE id=?");
  const audience = (id:string) => {
    if (!access.has(id)) {
      if (access.size>=1024) access.clear();
      const row = page.get(id) as Record<string,unknown>;
      access.set(id, Number(wikiPageVisible(store,row,true,scope.projectId)) +
        2 * Number(wikiPageVisible(store,row,false,scope.projectId)));
    }
    return access.get(id)!;
  };
  for (const {id,page_key,changed,replacement,since} of pairs) {
    const expired = Math.max(Date.parse(changed),Date.parse(since)) <= cutoff;
    if (!expired && Number.isFinite(limit)) continue;
    links ??= linkedTargets(store,scope);
    if (links(id,page_key)) continue;
    const readers = audience(id);
    if (!readers || (readers & audience(replacement)) !== readers) continue;
    if (expired) drafts.add(id);
    else if (!Number.isFinite(limit)) waiting.add(id);
    if (drafts.size>=limit) break;
  }
  for (const id of drafts) waiting.delete(id);
  return {drafts:[...drafts].sort(),waiting:waiting.size};
}

function ingestBusy(store: KnowledgeStore) {
  return !!store.db.prepare(`SELECT 1 FROM knowledge_ingest_jobs WHERE status='running'
    OR (status='queued' AND control_state<>'paused') LIMIT 1`).get();
}

function plan(store: KnowledgeStore, scope: Scope, rules: Rules, now: Date, preview=false) {
  const busy = ingestBusy(store);
  // Fetch one extra item to decide whether to run another batch. Preview
  // streams counts without materializing the history or the job backlog.
  const limit = preview ? Infinity : batchSize+1;
  const {drafts,waiting} = coveredDrafts(store,scope,now.getTime()-rules.draftDays*day,limit);
  const removing = new Set(drafts);
  const revisions: Array<{page_id:string;revision:number}> = [];
  const jobs: string[] = [];
  const totals = {drafts:drafts.length,revisions:0,jobs:0};
  if (drafts.length<limit) {
    const rows = store.db.prepare(`SELECT page_id,revision FROM (
      SELECT h.page_id,h.revision,row_number() OVER (PARTITION BY h.page_id ORDER BY h.revision DESC) AS rank
      FROM knowledge_wiki_pages old JOIN knowledge_wiki_page_revisions h ON h.page_id=old.id
      WHERE old.project_id IS ? AND old.environment IS ? AND h.revision<=old.current_revision AND ${machineDraft}
    ) WHERE rank>? ORDER BY page_id,revision ASC`).iterate(scope.projectId ?? null,scope.environment ?? null,rules.keepRevisions) as
      Iterable<{page_id:string;revision:number}>;
    for (const row of rows) {
      if (removing.has(row.page_id)) continue;
      totals.revisions++;
      if (!preview) revisions.push(row);
      if (drafts.length+revisions.length>=limit) break;
    }
  }
  if (drafts.length+revisions.length<limit) {
    const ids = store.db.prepare(`SELECT id FROM knowledge_ingest_jobs WHERE kind='wiki_generation'
      AND status='succeeded' AND control_state='active' AND julianday(finished_at)<=julianday(?)
      AND COALESCE(json_extract(payload_json,'$.projectId'),'')=? AND COALESCE(json_extract(payload_json,'$.environment'),'')=?`)
      .pluck().iterate(new Date(now.getTime()-rules.jobDays*day).toISOString(),...keys(scope)) as Iterable<string>;
    for (const id of ids) {
      totals.jobs++;
      if (!preview) jobs.push(id);
      if (drafts.length+revisions.length+jobs.length>=limit) break;
    }
  }
  return {drafts,revisions,jobs,waiting,busy,totals};
}

function counts(work: ReturnType<typeof plan>): Counts {
  return {drafts:work.drafts.length,revisions:work.revisions.length,jobs:work.jobs.length};
}

export function previewWikiRetention(store: KnowledgeStore, scope: Scope, rules: Rules, now = new Date()) {
  return store.db.transaction(() => {
    const work = plan(store,retentionScope.parse(scope),retentionRules.parse(rules),now,true);
    return {...work.totals, waiting:work.waiting, busy:work.busy, batchSize};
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
  let commitPending=false;
  try {
    // The read snapshot covers policy, selection and backup. If a concurrent
    // edit commits, WAL refuses to upgrade it to a writer (BUSY_SNAPSHOT).
    const result = store.db.transaction(() => {
      const policy = wikiRetentionPolicy(store,retentionScope.parse(scope));
      if (expected && (expected.version!==policy.version || expected.nextRun!==policy.nextRun)) return;
      if (!policy.enabled || !policy.nextRun || policy.nextRun>now.toISOString()) return;
      const finish = (result:RetentionResult, delay:number) => {
        store.db.prepare(`UPDATE knowledge_wiki_retention SET last_result_json=?,last_run_at=?,next_run_at=?
          WHERE project_id=? AND environment=?`).run(JSON.stringify(result),now.toISOString(),
            new Date(now.getTime()+delay).toISOString(),...keys(scope));
        if (result.status==="completed") store.audit({actorId:0,projectId:scope.projectId,action:"wiki.retention.run",
          entityType:"wiki_retention",entityId:result.backup ?? scope.environment ?? "default",
          details:{...result,environment:scope.environment,version:policy.version}});
        return result;
      };
      if (ingestBusy(store)) return finish({...empty,status:"busy"},15*60_000);
      const work = plan(store,policy.scope,policy.rules,now);
      const total = work.drafts.length+work.revisions.length+work.jobs.length;
      if (!total) {
        reconcileWikiArchives(store);
        return finish({...empty,status:"completed"},day);
      }
      work.drafts = work.drafts.slice(0,batchSize);
      const continuing=work.revisions[batchSize-work.drafts.length]?.page_id;
      work.revisions = work.revisions.slice(0,batchSize-work.drafts.length);
      work.jobs = work.jobs.slice(0,batchSize-work.drafts.length-work.revisions.length);
      backup = archiveWikiRows(store,work);
      // Removing revisions cannot add destinations. Keep a conservative
      // superset until the last batch for this page, when the ordinary
      // delete trigger invalidates it. Inserts and edits always invalidate.
      if (work.revisions.length) {
        const mark=store.db.prepare(`UPDATE knowledge_wiki_retention_links SET pruning=?
          WHERE page_id=? AND target='' AND resume=''`);
        for (const id of new Set(work.revisions.map(row=>row.page_id))) mark.run(Number(id===continuing),id);
      }
      backup.removeRows();
      const completed=finish({...counts(work),status:"completed",backup:backup.name},total>batchSize ? 15*60_000 : day);
      commitPending=true;
      return completed;
    }).deferred();
    // A failure to clear a marker must never discard a committed backup.
    backup?.committed();
    return result;
  } catch (error) {
    // Once the transaction callback returned, COMMIT may have succeeded
    // even if the caller received an error. Preserve its recovery marker.
    if (!commitPending && !store.db.inTransaction) backup?.discard();
    throw error;
  }
}
