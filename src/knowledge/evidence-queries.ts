import type { KnowledgeStore } from "./store.js";

export function linkedEvidence(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT evidence_id FROM knowledge_entity_evidence WHERE entity_id = ? ORDER BY created_at").all(id) as Array<{ evidence_id: string }>;
}

export function sharedEvidenceGrant(store: KnowledgeStore, evidenceId: string, targetProjectId: string | undefined) {
  return store.db.prepare("SELECT 1 FROM knowledge_evidence_acl WHERE evidence_id = ? AND project_id = ?").get(evidenceId, targetProjectId);
}

export function evidenceOwner(store: KnowledgeStore, evidenceId: string) {
  return store.db.prepare("SELECT project_id FROM knowledge_evidence WHERE id = ? AND deleted_at IS NULL").get(evidenceId) as { project_id?: string | null } | undefined;
}

export function evidenceGrants(store: KnowledgeStore, evidenceId: string) {
  return store.db.prepare("SELECT project_id FROM knowledge_evidence_acl WHERE evidence_id = ?").all(evidenceId) as Array<{ project_id: string }>;
}

export function linkedEntities(store: KnowledgeStore, id: string) {
  return store.db.prepare(`SELECT ee.entity_type,ee.entity_id,d.kind,d.title,d.lifecycle,d.project_id
        FROM knowledge_entity_evidence ee LEFT JOIN knowledge_documents d ON d.id=ee.entity_id
        WHERE ee.evidence_id=? ORDER BY ee.created_at`).all(id) as Array<Record<string, unknown>>;
}

export function sharedProjects(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT project_id FROM knowledge_evidence_acl WHERE evidence_id=? ORDER BY project_id").all(id);
}

export function createDownloadSession(store: KnowledgeStore, sessionId: string, evidenceId: string, userId: number, projectId: string, expiresAt: string, maxBytes: number, createdAt: string) {
  return store.db.prepare("INSERT INTO knowledge_download_sessions(id,evidence_id,user_id,project_id,expires_at,max_bytes,created_at) VALUES (?,?,?,?,?,?,?)").run(sessionId, evidenceId, userId, projectId, expiresAt, maxBytes, createdAt);
}

export function downloadMetadata(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT mime_type,size_bytes FROM knowledge_evidence WHERE id = ? AND deleted_at IS NULL").get(id) as { mime_type?: string; size_bytes?: number } | undefined;
}

export function validDownloadSession(store: KnowledgeStore, sessionId: string, id: string, userId: number, now: string) {
  return store.db.prepare("SELECT id,max_bytes FROM knowledge_download_sessions WHERE id = ? AND evidence_id = ? AND user_id = ? AND used_at IS NULL AND expires_at > ?").get(sessionId, id, userId, now) as { id: string; max_bytes: number } | undefined;
}

export function consumeDownloadSession(store: KnowledgeStore, now: string, id: string) {
  return store.db.prepare("UPDATE knowledge_download_sessions SET used_at = ? WHERE id = ? AND used_at IS NULL").run(now, id);
}
