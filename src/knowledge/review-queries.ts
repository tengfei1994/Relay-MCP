import type { KnowledgeStore } from "./store.js";
type KnowledgeRow = Record<string, unknown>;

const OBSERVATION_WITH_REVIEW = `SELECT o.*, r.outcome AS review_outcome, r.reason AS review_reason,
  r.rule_version AS review_rule_version, r.reviewed_at, r.next_review_at, r.review_count,
  r.candidate_id AS review_candidate_id FROM knowledge_observations o
  LEFT JOIN knowledge_observation_reviews r ON r.observation_id=o.id`;

export function observationById(store: KnowledgeStore, id: string) {
  return store.db.prepare(`${OBSERVATION_WITH_REVIEW} WHERE o.id = ?`).get(id) as KnowledgeRow | undefined;
}

export function observationPage(store: KnowledgeStore, projectIds: string[], limit: number, offset: number) {
  const scope = JSON.stringify(projectIds);
  const rows = store.db.prepare(`${OBSERVATION_WITH_REVIEW} WHERE o.project_id IN (SELECT value FROM json_each(?)) ORDER BY o.updated_at DESC LIMIT ? OFFSET ?`).all(scope, limit, offset);
  const total = store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_observations WHERE project_id IN (SELECT value FROM json_each(?))").get(scope) as { count?: number };
  return {rows, total};
}

export function candidatePage(store: KnowledgeStore, projectId: string, limit: number, offset: number,
  filters: { status?: string; candidateType?: string; sampleManagerVersion?: string; solution?: string; module?: string; environment?: string; createdAfter?: string; createdBefore?: string; minEvidenceCount?: number }) {
  const status = filters.status;
  const conditions = ["d.project_id = ?", "d.kind = 'candidate'"]; const params: unknown[] = [projectId];
  if (status) { conditions.push("d.lifecycle = ?"); params.push(status); } else conditions.push("d.lifecycle <> 'deprecated'");
  for (const [column, key] of [["c.candidate_type", "candidateType"], ["d.samplemanager_version", "sampleManagerVersion"], ["d.solution", "solution"], ["d.module", "module"], ["d.environment", "environment"]] as const) {
    const value = filters[key]; if (value) { conditions.push(`${column} = ?`); params.push(value); }
  }
  const createdAfter = filters.createdAfter; if (createdAfter) { conditions.push("d.created_at >= ?"); params.push(createdAfter); }
  const createdBefore = filters.createdBefore; if (createdBefore) { conditions.push("d.created_at <= ?"); params.push(createdBefore); }
  const minEvidence = filters.minEvidenceCount; if (minEvidence !== undefined) { conditions.push("(SELECT COUNT(*) FROM knowledge_entity_evidence e WHERE e.entity_type='candidate' AND e.entity_id=d.id) >= ?"); params.push(minEvidence); }
  const rows = store.db.prepare(`SELECT d.*,c.candidate_type,c.event_id,c.job_id,c.deployment_id,(SELECT COUNT(*) FROM knowledge_entity_evidence e WHERE e.entity_type='candidate' AND e.entity_id=d.id) AS evidence_count FROM knowledge_documents d LEFT JOIN knowledge_candidates c ON c.id=d.id WHERE ${conditions.join(" AND ")} ORDER BY d.updated_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as KnowledgeRow[];
  const total = store.db.prepare(`SELECT COUNT(*) AS count FROM knowledge_documents d LEFT JOIN knowledge_candidates c ON c.id=d.id WHERE ${conditions.join(" AND ")}`).get(...params) as { count?: number };
  return { rows, total };
}

export function candidateScope(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT project_id FROM knowledge_candidate_insights WHERE id=?").get(id) as {project_id?:string} | undefined;
}

export function reviewerGrant(store: KnowledgeStore, userId: number) {
  return store.db.prepare("SELECT 1 FROM knowledge_acl WHERE user_id = ? AND can_review = 1 LIMIT 1").get(userId);
}

export function documentReviews(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT id,reviewer_id,action,reason,before_json,after_json,created_at FROM knowledge_reviews WHERE entity_id = ? ORDER BY created_at DESC").all(id);
}

export function projectReviewer(store: KnowledgeStore, projectId: unknown, userId: number) {
  return store.db.prepare("SELECT can_review FROM knowledge_acl WHERE project_id = ? AND user_id = ?").get(projectId, userId) as { can_review?: number } | undefined;
}

export function sessionForInsight(store: KnowledgeStore, workSessionId: string, projectId: string) {
  return store.db.prepare("SELECT project_id,environment,intent_json,updated_at FROM knowledge_work_sessions WHERE id=? AND project_id=?").get(workSessionId, projectId) as KnowledgeRow|undefined;
}

export function projectReviews(store: KnowledgeStore, projectId: string, limit: number, offset: number) {
  return store.db.prepare(`SELECT r.id,r.document_id,r.entity_type,r.entity_id,r.reviewer_id,r.action,r.reason,r.before_json,r.after_json,r.created_at FROM knowledge_reviews r JOIN knowledge_documents d ON d.id = r.document_id WHERE d.project_id = ? ORDER BY r.created_at DESC LIMIT ? OFFSET ?`).all(projectId, limit, offset);
}

export function projectFeedback(store: KnowledgeStore, projectId: string, limit: number, offset: number) {
  return store.db.prepare(`SELECT f.id,f.document_id,f.entity_id,f.user_id,f.helpful,f.comment,f.created_at FROM knowledge_feedback f JOIN knowledge_documents d ON d.id = f.document_id WHERE d.project_id = ? ORDER BY f.created_at DESC LIMIT ? OFFSET ?`).all(projectId, limit, offset);
}

export function feedbackTarget(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT kind,project_id FROM knowledge_documents WHERE id=?").get(id) as KnowledgeRow | undefined;
}

export function insertFeedback(store: KnowledgeStore, feedbackId: string, documentId: string | null, entityId: string, userId: number, helpful: number | null, comment: string | null, createdAt: string) {
  return store.db.prepare("INSERT INTO knowledge_feedback(id,document_id,entity_id,user_id,helpful,comment,created_at) VALUES (?,?,?,?,?,?,?)").run(feedbackId, documentId, entityId, userId, helpful, comment, createdAt);
}
