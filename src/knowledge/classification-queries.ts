import type { KnowledgeStore } from "./store.js";
type KnowledgeRow = Record<string, unknown>;

export function pendingDocuments(store: KnowledgeStore, limit: number, offset: number) {
  return store.db.prepare(`SELECT d.id,d.title,COALESCE(d.project_id,(SELECT s.source_project_id FROM knowledge_scope_bindings s WHERE s.document_id=d.id AND s.source_project_id IS NOT NULL ORDER BY s.updated_at DESC LIMIT 1)) AS project_id,d.environment,d.lifecycle,d.source_locator,d.samplemanager_version,c.classification,c.reason,d.updated_at
      FROM knowledge_documents d LEFT JOIN knowledge_product_classifications c ON c.document_id=d.id
      WHERE d.kind='product_document' AND (c.classification IS NULL OR c.classification='pending')
      UNION ALL SELECT w.id,w.title,w.project_id,w.environment,w.status,w.source_path,w.product_version,c.classification,c.reason,w.updated_at
      FROM knowledge_weknora_documents w LEFT JOIN knowledge_product_classifications c ON c.document_id=w.id
      WHERE (c.classification IS NULL OR c.classification='pending') AND NOT EXISTS (SELECT 1 FROM knowledge_migration_documents m JOIN knowledge_documents d ON d.id=m.local_document_id WHERE m.document_id=w.id)
      ORDER BY 10 DESC,1 LIMIT ? OFFSET ?`).all(limit, offset);
}

export function documentClassification(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT classification FROM knowledge_product_classifications WHERE document_id=?").get(id) as {classification:string}|undefined;
}

export function localPreview(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT title,body,project_id FROM knowledge_documents WHERE id=? AND kind='product_document'").get(id) as {title:string;body:string;project_id?:string}|undefined;
}

export function unmigratedEnginePreview(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT * FROM knowledge_weknora_documents WHERE id=? AND NOT EXISTS (SELECT 1 FROM knowledge_migration_documents m JOIN knowledge_documents d ON d.id=m.local_document_id WHERE m.document_id=knowledge_weknora_documents.id)").get(id) as KnowledgeRow|undefined;
}

export function enginePreview(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT * FROM knowledge_weknora_documents WHERE id=?").get(id) as KnowledgeRow|undefined;
}

export function localSourceProject(store: KnowledgeStore, id: string) {
  return store.db.prepare(`SELECT COALESCE(d.project_id,(SELECT s.source_project_id FROM knowledge_scope_bindings s WHERE s.document_id=d.id AND s.source_project_id IS NOT NULL ORDER BY s.updated_at DESC LIMIT 1)) AS project_id FROM knowledge_documents d WHERE d.id=? AND d.kind='product_document'`).get(id) as { project_id?: string } | undefined;
}

export function engineSourceProject(store: KnowledgeStore, id: string) {
  return store.db.prepare(`SELECT w.project_id FROM knowledge_weknora_documents w WHERE w.id=? AND NOT EXISTS (SELECT 1 FROM knowledge_migration_documents m JOIN knowledge_documents d ON d.id=m.local_document_id WHERE m.document_id=w.id)`).get(id) as {project_id?:string}|undefined;
}

function setDocumentProject(store: KnowledgeStore, projectId: string | undefined, id: string) {
  return store.db.prepare("UPDATE knowledge_documents SET project_id=? WHERE id=?").run(projectId, id);
}

function setBindingProject(store: KnowledgeStore, projectId: string | undefined, id: string) {
  return store.db.prepare("UPDATE knowledge_scope_bindings SET visibility='project',source_project_id=? WHERE document_id=?").run(projectId, id);
}

function saveClassification(store: KnowledgeStore, id: string, classification: string, userId: number, reason: string, now: string) {
  return store.db.prepare("INSERT INTO knowledge_product_classifications(document_id,classification,reviewed_by,reason,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(document_id) DO UPDATE SET classification=excluded.classification,reviewed_by=excluded.reviewed_by,reason=excluded.reason,updated_at=excluded.updated_at").run(id, classification, userId, reason, now);
}

export function classifyImportedDocument(store: KnowledgeStore, id: string, classification: string, userId: number, reason: string, now: string) {
  return store.db.prepare("INSERT OR IGNORE INTO knowledge_product_classifications(document_id,classification,reviewed_by,reason,updated_at) VALUES(?,?,?,?,?)").run(id, classification, userId, reason, now);
}

export function applyClassification(store: KnowledgeStore, id: string, userId: number,
  input: {classification: "project" | "product"; reason: string}, projectId: string | undefined, local: boolean, now: string) {
  store.db.transaction(() => {
    if (input.classification === "project" && local) {
      setDocumentProject(store, projectId, id);
      setBindingProject(store, projectId, id);
    }
    saveClassification(store, id, input.classification, userId, input.reason, now);
    store.audit({ actorId: userId, projectId: projectId, action: "knowledge.product.classified", entityType: "product_document", entityId: id, details: { classification: input.classification } });
  })();
}
