import type { KnowledgeStore } from "./store.js";

export function engineDocuments(store: KnowledgeStore, projectId: string | undefined, environment: string | undefined, limit: number, offset: number,
  filters: { status?: string; productVersion?: string; solution?: string; module?: string }) {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (projectId) {
    conditions.push("((project_id IS NULL AND environment IS NULL) OR (project_id = ? AND environment IS ?))");
    params.push(projectId, environment ?? null);
  } else {
    conditions.push("project_id IS NULL AND environment IS NULL");
  }
  for (const [key, column] of [["status", "status"], ["productVersion", "product_version"], ["solution", "solution"], ["module", "module"]] as const) {
    const value = filters[key];
    if (value) { conditions.push(`${column} = ?`); params.push(value); }
  }

  const where = `WHERE ${conditions.join(" AND ")}`;
  const documents = store.db.prepare(`SELECT id,external_document_id,title,normalized_content_sha256,raw_sha256,parser_version,product_version,solution,module,topic_id,source_path,language,project_id,environment,external_chunk_ids_json,upstream_parse_status,upstream_verified_at,model_provenance_json,status,failure_code,failure_message,attempt_count,created_at,updated_at,published_at FROM knowledge_weknora_documents ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  const total = (store.db.prepare(`SELECT COUNT(*) AS count FROM knowledge_weknora_documents ${where}`).get(...params) as { count: number }).count;
  return { documents, total };
}

export function engineDocumentExists(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT 1 FROM knowledge_weknora_documents WHERE id=? OR external_document_id=?").get(id, id);
}
