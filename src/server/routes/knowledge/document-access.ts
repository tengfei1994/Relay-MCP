import { getKnowledgeStore } from "../../knowledge-context.js";
import { canReadProject } from "./access.js";
import { type KnowledgeRow } from "./http.js";

function canAccessDocument(store: ReturnType<typeof getKnowledgeStore>, userId: number, row: KnowledgeRow, targetProjectId?: string): boolean {
  const sourceProjectId = row.project_id === null || row.project_id === undefined ? undefined : String(row.project_id);
  const target = targetProjectId ?? sourceProjectId;
  if (!target || !canReadProject(userId, target)) return false;
  if (sourceProjectId === target) return true;
  const scope = store.getScopeBinding(String(row.id));
  return Boolean(scope && (scope.visibility === "global" || scope.visibility === "organization") && ["verified", "approved"].includes(String(row.lifecycle)));
}

export function documentEvidenceRefs(store: ReturnType<typeof getKnowledgeStore>, row: KnowledgeRow, targetProjectId?: string): string[] {
  const refs = (store.db.prepare("SELECT evidence_id FROM knowledge_entity_evidence WHERE entity_id = ? ORDER BY created_at").all(String(row.id)) as Array<{ evidence_id: string }>).map((item) => item.evidence_id);
  const sourceProjectId = row.project_id === null || row.project_id === undefined ? undefined : String(row.project_id);
  if (sourceProjectId === (targetProjectId ?? sourceProjectId)) return [...new Set(refs)];
  return [...new Set(refs.filter((evidenceId) => Boolean(store.db.prepare("SELECT 1 FROM knowledge_evidence_acl WHERE evidence_id = ? AND project_id = ?").get(evidenceId, targetProjectId))))];
}

export function loadDocumentForUser(store: ReturnType<typeof getKnowledgeStore>, userId: number, documentId: string, targetProjectId?: string): KnowledgeRow {
  const row = store.db.prepare("SELECT * FROM knowledge_documents WHERE id = ?").get(documentId) as KnowledgeRow | undefined;
  if (!row || !canAccessDocument(store, userId, row, targetProjectId)) throw new Error("Knowledge document not found");
  return row;
}
