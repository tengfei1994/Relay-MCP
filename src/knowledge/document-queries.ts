import type { KnowledgeStore } from "./store.js";
type KnowledgeRow = Record<string, unknown>;

export function evidencePage(store: KnowledgeStore, projectId: string | undefined, allowedProjects: string[], limit: number, offset: number,
  filters: { sourceKind?: string; retention?: string; environment?: string; createdAfter?: string; createdBefore?: string; q?: string; jobId?: string; deploymentId?: string; unlinked?: boolean }) {
  const params: unknown[] = [];
  const where = ["e.deleted_at IS NULL"];
  if (projectId) {
    where.push("(e.project_id = ? OR EXISTS (SELECT 1 FROM knowledge_evidence_acl a WHERE a.evidence_id=e.id AND a.project_id=?))");
    params.push(projectId, projectId);
  } else {
    const projectIds = JSON.stringify(allowedProjects);
    where.push("(e.project_id IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM knowledge_evidence_acl a WHERE a.evidence_id=e.id AND a.project_id IN (SELECT value FROM json_each(?))))");
    params.push(projectIds, projectIds);
  }
  if (filters.unlinked) where.push("NOT EXISTS (SELECT 1 FROM knowledge_entity_evidence x WHERE x.evidence_id = e.id)");
  const sourceKind = filters.sourceKind; if (sourceKind) { where.push("e.source_kind = ?"); params.push(sourceKind); }
  const retention = filters.retention; if (retention) { where.push("e.retention = ?"); params.push(retention); }
  const environment = filters.environment; if (environment) { where.push("(e.environment = ? OR EXISTS (SELECT 1 FROM knowledge_entity_evidence ee JOIN knowledge_documents d ON d.id = ee.entity_id WHERE ee.evidence_id = e.id AND d.environment = ?))"); params.push(environment, environment); }
  const createdAfter = filters.createdAfter; if (createdAfter) { where.push("e.created_at >= ?"); params.push(createdAfter); }
  const createdBefore = filters.createdBefore; if (createdBefore) { where.push("e.created_at <= ?"); params.push(createdBefore); }
  const sourceQuery = filters.q; if (sourceQuery) { where.push("(e.source_locator LIKE ? OR e.id LIKE ?)"); params.push(`%${sourceQuery}%`, `%${sourceQuery}%`); }
  const jobId = filters.jobId; if (jobId) { where.push("e.source_locator LIKE ?"); params.push(`%${jobId}%`); }
  const deploymentId = filters.deploymentId; if (deploymentId) { where.push("e.source_locator LIKE ?"); params.push(`%${deploymentId}%`); }
  const rows = store.db.prepare(`SELECT e.id,e.sha256,e.mime_type,e.size_bytes,e.source_kind,e.project_id,e.environment,e.source_locator,e.retention,e.created_at,
    (SELECT COUNT(*) FROM knowledge_entity_evidence x WHERE x.evidence_id=e.id) AS linked_count
    FROM knowledge_evidence e WHERE ${where.join(" AND ")} ORDER BY e.created_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as KnowledgeRow[];
  const total = store.db.prepare(`SELECT COUNT(*) AS count FROM knowledge_evidence e WHERE ${where.join(" AND ")}`).get(...params) as { count?: number };
  return { rows, total };
}

export function documentPage(store: KnowledgeStore, projectId: string, requestedKinds: string[] | undefined, limit: number, offset: number) {
  const params: unknown[] = [projectId];
  const kindClause = requestedKinds?.length ? ` AND d.kind IN (${requestedKinds.map(() => "?").join(",")})` : " AND d.kind != 'product_document'";
  if (requestedKinds?.length) params.push(...requestedKinds);
  const rows = store.db.prepare(`SELECT d.* FROM knowledge_documents d WHERE d.project_id = ?${kindClause} ORDER BY d.updated_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as KnowledgeRow[];
  const total = store.db.prepare(`SELECT COUNT(*) AS count FROM knowledge_documents d WHERE d.project_id = ?${kindClause}`).get(...params) as { count?: number };
  return {rows, total};
}

export function documentById(store: KnowledgeStore, documentId: string) {
  return store.db.prepare("SELECT * FROM knowledge_documents WHERE id = ?").get(documentId) as KnowledgeRow | undefined;
}

export function documentOrigin(store: KnowledgeStore, id: string) {
  return store.db.prepare(`SELECT d.kind,COALESCE(d.project_id,(SELECT s.source_project_id FROM knowledge_scope_bindings s WHERE s.document_id=d.id AND s.source_project_id IS NOT NULL ORDER BY s.updated_at DESC LIMIT 1)) AS project_id FROM knowledge_documents d WHERE d.id=?`).get(id) as {kind?:string;project_id?:string|null}|undefined;
}

export function touchDocument(store: KnowledgeStore, now: string, id: string) {
  return store.db.prepare("UPDATE knowledge_documents SET updated_at = ? WHERE id = ?").run(now, id);
}

export function candidateDetails(store: KnowledgeStore, id: string) {
  return store.db.prepare(`SELECT candidate_type,event_id,job_id,deployment_id,
      (SELECT COUNT(*) FROM knowledge_entity_evidence e WHERE e.entity_type = 'candidate' AND e.entity_id = knowledge_candidates.id) AS evidence_count
      FROM knowledge_candidates WHERE id = ?`).get(id) as KnowledgeRow | undefined;
}

export function caseDetails(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT event_id,job_id,deployment_id,source_candidate_id,evidence_refs_json,business_context_json FROM knowledge_cases WHERE id = ?").get(id) as KnowledgeRow | undefined;
}

export function patternDetails(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT applicability,case_refs_json,evidence_refs_json,confidence,reviewed_by,verified_at FROM knowledge_patterns WHERE id = ?").get(id) as KnowledgeRow | undefined;
}

export function playbookDetails(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT steps_json,rollback,skill_diff,evidence_refs_json,confidence,reviewed_by,verified_at FROM knowledge_playbooks WHERE id = ?").get(id) as KnowledgeRow | undefined;
}
