import type { KnowledgeStore } from "./store.js";

export function versionPage(store: KnowledgeStore, provider: "relay_local" | "weknora", params: unknown[], limit: number, offset: number) {
  const where = provider === "relay_local"
    ? "d.kind='product_document' AND d.lifecycle IN ('approved','verified') AND EXISTS (SELECT 1 FROM knowledge_product_classifications pc WHERE pc.document_id=d.id AND pc.classification='product')"
    : "EXISTS (SELECT 1 FROM json_each(?) visible WHERE json_extract(visible.value,'$.documentId')=p.id AND json_extract(visible.value,'$.productVersion') IS p.version)";
  const source = provider === "relay_local" ? "knowledge_product_documents p JOIN knowledge_documents d ON d.id=p.id" : "knowledge_product_documents p";
  const rows = store.db.prepare(`SELECT p.document_family_id,p.version,COUNT(*) AS documents,MAX(p.updated_at) AS updated_at FROM ${source} WHERE ${where} GROUP BY p.document_family_id,p.version ORDER BY p.document_family_id,p.version LIMIT ? OFFSET ?`).all(...params, limit, offset);
  const total = store.db.prepare(`SELECT COUNT(*) AS count FROM (SELECT p.document_family_id,p.version FROM ${source} WHERE ${where} GROUP BY p.document_family_id,p.version)`).get(...params) as { count?: number };
  return {rows,total};
}

export function countVersions(store: KnowledgeStore, left: string, right: string) {
  return store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_product_documents WHERE id IN (?,?)").get(left, right) as { count?: number };
}

export function documentProject(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT project_id FROM knowledge_documents WHERE id = ? AND kind = 'product_document'").get(id) as { project_id?: string } | undefined;
}

export function setDiffReview(store: KnowledgeStore, status: string, userId: number, reviewedAt: string, updatedAt: string, id: string) {
  return store.db.prepare("UPDATE knowledge_product_documents SET diff_review_status = ?, diff_reviewed_by = ?, diff_reviewed_at = ?, updated_at = ? WHERE id = ?").run(status, userId, reviewedAt, updatedAt, id);
}

export function visibleVersion(store: KnowledgeStore, id: unknown) {
  return store.db.prepare("SELECT 1 FROM knowledge_documents d JOIN knowledge_product_classifications c ON c.document_id=d.id WHERE d.id=? AND d.lifecycle IN ('approved','verified') AND c.classification='product'").get(id);
}

export function recentDiffs(store: KnowledgeStore, limit: number, offset: number) {
  return store.db.prepare("SELECT id,document_id,against_document_id,report_json,review_status,reviewed_by,reviewed_at,created_at,updated_at FROM knowledge_product_document_revisions ORDER BY updated_at DESC LIMIT ? OFFSET ?").all(limit, offset);
}
