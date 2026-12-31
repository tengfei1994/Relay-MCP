import type { KnowledgeStore } from "./store.js";
type KnowledgeRow = Record<string, unknown>;

export function captureEvents(store: KnowledgeStore, projectIds: string[], limit: number, offset: number) {
  if (!projectIds.length) return { total: 0, rows: [] };
  const params = projectIds;
  const where = [`project_id IN (${projectIds.map(() => "?").join(",")})`];
  const total = Number((store.db.prepare(`SELECT COUNT(*) AS count FROM relay_domain_events WHERE ${where.join(" AND ")}`).get(...params) as { count: number }).count);
  const rows = store.db.prepare(`SELECT id,type,occurred_at,project_id,project_name_snapshot,job_id,deployment_id,event_key,payload_json FROM relay_domain_events WHERE ${where.join(" AND ")} ORDER BY occurred_at DESC,id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as KnowledgeRow[];
  return {total, rows};
}

export function pendingCapture(store: KnowledgeStore, projectIds: string[], limit: number) {
  return store.db.prepare("SELECT c.event_id, c.attempts, c.available_at, c.claimed_until, c.last_error, e.type, e.occurred_at, e.project_id, e.job_id, e.deployment_id FROM knowledge_outbox_claims c JOIN relay_domain_events e ON e.id = c.event_id WHERE c.consumer_name = ? AND c.consumed_at IS NULL AND e.project_id IN (SELECT value FROM json_each(?)) ORDER BY c.available_at ASC LIMIT ?").all("knowledge-capture",JSON.stringify(projectIds),limit) as KnowledgeRow[];
}

export function captureEvent(store: KnowledgeStore, eventId: string | undefined, projectIds: string[]) {
  const allowed = JSON.stringify(projectIds);
  return eventId ? store.db.prepare("SELECT id,type,project_id,project_name_snapshot,job_id,deployment_id,event_key,occurred_at,payload_json FROM relay_domain_events WHERE id=? AND project_id IN (SELECT value FROM json_each(?))").get(eventId,allowed) : store.db.prepare("SELECT id,type,project_id,project_name_snapshot,job_id,deployment_id,event_key,occurred_at,payload_json FROM relay_domain_events WHERE project_id IN (SELECT value FROM json_each(?)) ORDER BY occurred_at DESC LIMIT 1").get(allowed);
}

export function captureCounts(store: KnowledgeStore, eventProjectId: unknown, event: unknown) {
  const candidateCount = eventProjectId ? Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_documents WHERE kind='candidate' AND project_id=?").get(eventProjectId) as { count?: number }).count ?? 0) : 0;
  const evidenceCount = eventProjectId ? Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_evidence WHERE project_id=? AND deleted_at IS NULL").get(eventProjectId) as { count?: number }).count ?? 0) : 0;
  const candidateForEvent = eventProjectId && event ? Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_candidates c JOIN knowledge_documents d ON d.id=c.id WHERE d.project_id=? AND (c.event_id=? OR c.job_id=? OR c.deployment_id=?)").get(eventProjectId, (event as KnowledgeRow).id, (event as KnowledgeRow).job_id ?? null, (event as KnowledgeRow).deployment_id ?? null) as { count?: number }).count ?? 0) : 0;
  const observationForEvent = eventProjectId && event ? Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_observations WHERE project_id=? AND event_id=?").get(eventProjectId,(event as KnowledgeRow).id) as {count?:number}).count ?? 0) : 0;
  const evidenceForEvent = eventProjectId && event ? Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_evidence WHERE project_id=? AND deleted_at IS NULL AND (source_locator LIKE ? OR source_locator LIKE ? OR source_locator LIKE ?)").get(eventProjectId, `%${String((event as KnowledgeRow).id)}%`, `%${String((event as KnowledgeRow).job_id ?? "__no_job__")}%`, `%${String((event as KnowledgeRow).deployment_id ?? "__no_deployment__")}%`) as { count?: number }).count ?? 0) : 0;
  return {candidateCount, evidenceCount, candidateForEvent, observationForEvent, evidenceForEvent};
}

export function consumerHeartbeat(store: KnowledgeStore, consumer: string) {
  return store.db.prepare("SELECT last_seen_at,active_until FROM knowledge_consumer_registry WHERE consumer_name = ?").get(consumer) as { last_seen_at?: string; active_until?: string } | undefined;
}
