import type { KnowledgeStore } from "./store.js";
type KnowledgeRow = Record<string, unknown>;

export function generationJobPage(store: KnowledgeStore, scopeProject: string, scopeEnvironment: string,
  jobLimit: number, jobOffset: number, canManage: boolean, jobId?: string) {
  const jobScope = "kind='wiki_generation' AND COALESCE(json_extract(payload_json,'$.projectId'),'')=? AND COALESCE(json_extract(payload_json,'$.environment'),'')=?";
  const jobTotal = Number((store.db.prepare(`SELECT COUNT(*) AS count FROM knowledge_ingest_jobs WHERE ${jobScope}`).get(scopeProject, scopeEnvironment) as { count?: number } | undefined)?.count ?? 0);
  const jobs = (store.db.prepare(`SELECT * FROM knowledge_ingest_jobs WHERE ${jobScope} ORDER BY CASE WHEN status IN ('queued','running') THEN 0 ELSE 1 END, updated_at DESC, id DESC LIMIT ? OFFSET ?`).all(scopeProject, scopeEnvironment, jobLimit, jobOffset) as KnowledgeRow[]);
  const activeJobs = (store.db.prepare(`SELECT * FROM knowledge_ingest_jobs WHERE ${jobScope} AND status IN ('queued','running') ORDER BY updated_at DESC, id DESC`).all(scopeProject, scopeEnvironment) as KnowledgeRow[]);
  const focusedRow = !canManage ? undefined : (jobId
    ? store.db.prepare(`SELECT * FROM knowledge_ingest_jobs WHERE ${jobScope} AND id=?`).get(scopeProject, scopeEnvironment, jobId)
    : store.db.prepare(`SELECT * FROM knowledge_ingest_jobs WHERE ${jobScope} AND trigger_kind='manual'
        AND json_array_length(payload_json,'$.topicGroupIds')=1 ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(scopeProject, scopeEnvironment)) as KnowledgeRow | undefined;
  return {jobTotal, jobs, activeJobs, focusedRow};
}

export function generationJobPayload(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT payload_json FROM knowledge_ingest_jobs WHERE id=?").get(id) as {payload_json?:string}|undefined;
}
