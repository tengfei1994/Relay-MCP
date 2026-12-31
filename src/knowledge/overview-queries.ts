import type { KnowledgeStore } from "./store.js";
type KnowledgeRow = Record<string, unknown>;

export function documentCounts(store: KnowledgeStore, projectId: string) {
  return store.db.prepare("SELECT kind, lifecycle, COUNT(*) AS count FROM knowledge_documents WHERE project_id = ? GROUP BY kind,lifecycle ORDER BY kind,lifecycle").all(projectId) as KnowledgeRow[];
}

export function lastIngest(store: KnowledgeStore) {
  return store.db.prepare("SELECT id,status,imported,skipped,failed,started_at,finished_at,error FROM knowledge_ingest_runs ORDER BY started_at DESC LIMIT 1").get();
}

export function globalProductCount(store: KnowledgeStore) {
  return store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_documents d JOIN knowledge_product_classifications c ON c.document_id=d.id WHERE d.kind='product_document' AND d.lifecycle IN ('approved','verified') AND c.classification='product'").get() as { count?: number };
}

export function projectEvidenceCount(store: KnowledgeStore, projectId: string) {
  return store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_evidence WHERE project_id = ? AND deleted_at IS NULL").get(projectId) as { count?: number };
}

export function lastReview(store: KnowledgeStore, projectId: string) {
  return store.db.prepare("SELECT r.id,r.action,r.entity_type,r.entity_id,r.created_at FROM knowledge_reviews r JOIN knowledge_documents d ON d.id = r.document_id WHERE d.project_id = ? ORDER BY r.created_at DESC LIMIT 1").get(projectId);
}

export function lastProductIngest(store: KnowledgeStore) {
  return store.db.prepare("SELECT id,status,imported,skipped,failed,started_at,finished_at FROM knowledge_ingest_runs WHERE json_valid(batch_metadata_json) AND json_extract(batch_metadata_json,'$.classification')='product' ORDER BY started_at DESC LIMIT 1").get();
}

export function recentEvents(store: KnowledgeStore, projectId: string) {
  return store.db.prepare("SELECT id,type,occurred_at,job_id,deployment_id FROM relay_domain_events WHERE project_id = ? ORDER BY occurred_at DESC LIMIT 10").all(projectId);
}

export function embeddingCount(store: KnowledgeStore) {
  return store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_embeddings").get() as { count?: number };
}
