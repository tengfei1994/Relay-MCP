import { EvidenceStore } from "../../../knowledge/evidence-store.js";
import { getProductBackend } from "../../../knowledge/product-backend.js";
import { readPublicProduct } from "../../../knowledge/product-search-v2.js";
import { KnowledgeRepository } from "../../../knowledge/repository.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { resolveProject, knowledgeUserEnabled, canReadProject } from "./access.js";
import { loadDocumentForUser, documentEvidenceRefs } from "./document-access.js";
import { queryValue, sendError, type KnowledgeRow, replayOrRun, idempotencyKey } from "./http.js";
import { enrichDocumentRow, safeDocument, OBSERVATION_WITH_REVIEW, safeObservation, safeEvidence } from "./projection.js";
import { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const MAX_INLINE_EVIDENCE_BYTES = 5 * 1024 * 1024;

const DEFAULT_DOWNLOAD_TTL_MS = 5 * 60 * 1000;

/** Resolve a shared/deduplicated Evidence row without exposing other projects. */
function resolveEvidenceProject(userId: number, store: ReturnType<typeof getKnowledgeStore>, evidenceId: string): string {
  const row = store.db.prepare("SELECT project_id FROM knowledge_evidence WHERE id = ? AND deleted_at IS NULL").get(evidenceId) as { project_id?: string | null } | undefined;
  if (!row) throw new Error("Evidence not found");
  const acl = store.db.prepare("SELECT project_id FROM knowledge_evidence_acl WHERE evidence_id = ?").all(evidenceId) as Array<{ project_id: string }>;
  const candidates = [...new Set([row.project_id ?? undefined, ...acl.map((item) => item.project_id)].filter((value): value is string => Boolean(value)))];
  for (const projectId of candidates) {
    const numeric = Number(projectId);
    if (Number.isSafeInteger(numeric) && numeric > 0) {
      try { resolveProject(userId, numeric); return projectId; } catch { /* try another shared project */ }
    }
  }
  throw new Error("Evidence not found");
}

export function registerDocuments(app: FastifyInstance) {

  app.get("/api/knowledge/documents/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const store = getKnowledgeStore();
      const query = request.query as Record<string, unknown>;
      const targetProjectId = query.projectId === undefined ? undefined : resolveProject(request.user.id, query.projectId).projectId;
      const product = store.db.prepare(`SELECT d.kind,COALESCE(d.project_id,(SELECT s.source_project_id FROM knowledge_scope_bindings s WHERE s.document_id=d.id AND s.source_project_id IS NOT NULL ORDER BY s.updated_at DESC LIMIT 1)) AS project_id FROM knowledge_documents d WHERE d.id=?`).get(id) as {kind?:string;project_id?:string|null}|undefined;
      if(product?.kind==="product_document" || store.db.prepare("SELECT 1 FROM knowledge_weknora_documents WHERE id=? OR external_document_id=?").get(id,id)) {
        const classification = store.db.prepare("SELECT classification FROM knowledge_product_classifications WHERE document_id=?").get(id) as { classification?: string } | undefined;
        const projectDocument = classification?.classification !== "product" && product?.project_id && targetProjectId === product.project_id;
        const document = projectDocument
          ? await getProductBackend(store,{documentId:id,userId:request.user.id,isAdmin:false,projectId:targetProjectId,environment:queryValue(query,"environment")})
          : (knowledgeUserEnabled(request.user.id) ? await readPublicProduct(store,{documentId:id}) : (() => { throw new Error("Product Knowledge access denied"); })());
        if (projectDocument) resolveProject(request.user.id, targetProjectId);
        else if (!knowledgeUserEnabled(request.user.id)) throw new Error("Product Knowledge access denied");
        return reply.send({document,evidenceRefs:[],reviews:[]});
      }
      const row = loadDocumentForUser(store, request.user.id, id, targetProjectId);
      const evidenceRefs = documentEvidenceRefs(store, row, targetProjectId);
      const reviews = store.db.prepare("SELECT id,reviewer_id,action,reason,before_json,after_json,created_at FROM knowledge_reviews WHERE entity_id = ? ORDER BY created_at DESC").all(id);
      const enriched = enrichDocumentRow(store, row);
      return reply.send({ document: safeDocument(enriched, true, String(row.kind) === "candidate" ? store.getCandidateCard(id) : undefined, store.getScopeBinding(id)), evidenceRefs, reviews });
    } catch (error) { return sendError(reply, error, 404); }
  });

  app.get("/api/knowledge/observations/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    const id = String((request.params as { id: string }).id);
    const store = getKnowledgeStore();
    try {
      const row = store.db.prepare(`${OBSERVATION_WITH_REVIEW} WHERE o.id = ?`).get(id) as KnowledgeRow | undefined;
      if (!row || !row.project_id || !canReadProject(request.user.id, String(row.project_id))) throw new Error("Observation not found");
      return reply.send({ observation: safeObservation(row) });
    } catch (error) { return sendError(reply, error, 404); }
  });

  app.post("/api/knowledge/documents/:id/evidence", { onRequest: [app.authenticate] }, async (request, reply) => {
    const id = String((request.params as { id: string }).id);
    const body = z.object({ evidenceId: z.string().trim().min(1).max(300), operation: z.enum(["attach", "detach"]), reason: z.string().trim().min(1).max(2_000) }).safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid Evidence link request", details: body.error.issues });
    const store = getKnowledgeStore();
    try {
      const row = loadDocumentForUser(store, request.user.id, id);
      if (!["candidate", "case", "pattern", "playbook"].includes(String(row.kind))) return reply.status(400).send({ error: "Evidence can only be linked to runtime Knowledge objects" });
      const projectId = row.project_id === null || row.project_id === undefined ? undefined : String(row.project_id);
      const acl = projectId ? store.db.prepare("SELECT can_review FROM knowledge_acl WHERE project_id = ? AND user_id = ?").get(projectId, request.user.id) as { can_review?: number } | undefined : undefined;
      if (!request.user.isAdmin && acl?.can_review !== 1) return reply.status(403).send({ error: "Reviewer access required" });
      if (body.data.operation === "attach") resolveEvidenceProject(request.user.id, store, body.data.evidenceId);
      const result = replayOrRun(store, request.user.id, "knowledge:evidence-link", idempotencyKey(request), () => {
        const repository = new KnowledgeRepository(store);
        if (body.data.operation === "attach") repository.attachEvidence(String(row.kind) as any, id, body.data.evidenceId);
        else repository.detachEvidence(String(row.kind) as any, id, body.data.evidenceId);
        const now = new Date().toISOString(); store.db.prepare("UPDATE knowledge_documents SET updated_at = ? WHERE id = ?").run(now, id);
        const evidenceRefs = documentEvidenceRefs(store, row, projectId);
        store.audit({ actorId: request.user.id, projectId, action: `knowledge.evidence.${body.data.operation}`, entityType: String(row.kind), entityId: id, details: { evidenceId: body.data.evidenceId, reason: body.data.reason, evidenceRefs } });
        return { ok: true, documentId: id, evidenceId: body.data.evidenceId, operation: body.data.operation, evidenceRefs, updatedAt: now };
      }, body.data);
      return reply.send(result);
    } catch (error) { return sendError(reply, error, 403); }
  });

  app.get("/api/knowledge/evidence/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const store = getKnowledgeStore();
    try {
      const projectId = resolveEvidenceProject(request.user.id, store, id);
      const evidence = new EvidenceStore(store, store.evidenceRoot ?? "./data/evidence").metadata(request.user.id, id);
      const linkedRows = store.db.prepare(`SELECT ee.entity_type,ee.entity_id,d.kind,d.title,d.lifecycle,d.project_id
        FROM knowledge_entity_evidence ee LEFT JOIN knowledge_documents d ON d.id=ee.entity_id
        WHERE ee.evidence_id=? ORDER BY ee.created_at`).all(id) as Array<Record<string, unknown>>;
      const linkedObjects = linkedRows.filter((row) => {
        const linkedProject = row.project_id === null || row.project_id === undefined ? undefined : String(row.project_id);
        if (!linkedProject) return false;
        return linkedProject === projectId || canReadProject(request.user.id, linkedProject);
      }).map((row) => ({ type: row.entity_type, id: row.entity_id, kind: row.kind, title: row.title, lifecycle: row.lifecycle, projectId: row.project_id }));
      const sharedProjectIds = store.db.prepare("SELECT project_id FROM knowledge_evidence_acl WHERE evidence_id=? ORDER BY project_id").all(id).map((row: any) => String(row.project_id)).filter((sharedId) => sharedId === projectId || canReadProject(request.user.id, sharedId));
      return reply.send({ evidence: safeEvidence(evidence as unknown as Record<string, unknown>), linkedObjects, sharedProjectIds });
    } catch { return reply.status(404).send({ error: "Evidence not found" }); }
  });

  app.post("/api/knowledge/evidence/:id/download-session", { onRequest: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z.object({ maxBytes: z.number().int().positive().max(100 * 1024 * 1024).optional() }).safeParse(request.body ?? {});
    if (!parsed.success) return reply.status(400).send({ error: "Invalid download session request" });
    const store = getKnowledgeStore();
    try {
      const projectId = resolveEvidenceProject(request.user.id, store, id);
      const evidence = new EvidenceStore(store, store.evidenceRoot ?? "./data/evidence").metadata(request.user.id, id);
      const maxBytes = parsed.data.maxBytes ?? 100 * 1024 * 1024;
      if (evidence.sizeBytes > maxBytes) return reply.status(413).send({ error: "Evidence exceeds requested download limit", sizeBytes: evidence.sizeBytes, maxBytes });
      const sessionId = `knowledge-download-${randomUUID()}`;
      const expiresAt = new Date(Date.now() + DEFAULT_DOWNLOAD_TTL_MS).toISOString();
      store.db.prepare("INSERT INTO knowledge_download_sessions(id,evidence_id,user_id,project_id,expires_at,max_bytes,created_at) VALUES (?,?,?,?,?,?,?)")
        .run(sessionId, id, request.user.id, projectId, expiresAt, maxBytes, new Date().toISOString());
      store.audit({ actorId: request.user.id, projectId, action: "evidence.download_session_created", entityType: "evidence", entityId: id, details: { sessionId, expiresAt, maxBytes } });
      return reply.status(201).send({ sessionId, evidenceId: id, expiresAt, maxBytes, mimeType: evidence.mimeType, sizeBytes: evidence.sizeBytes, sha256: evidence.sha256 });
    } catch (error) { return sendError(reply, error, 404); }
  });

  app.get("/api/knowledge/evidence/:id/content", { onRequest: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const store = getKnowledgeStore();
    try {
      const evidenceStore = new EvidenceStore(store, store.evidenceRoot ?? "./data/evidence");
      const header = request.headers["x-knowledge-download-session"];
      const query = request.query as Record<string, unknown>;
      const sessionId = (Array.isArray(header) ? header[0] : header) ?? query.sessionId;
      const row = store.db.prepare("SELECT mime_type,size_bytes FROM knowledge_evidence WHERE id = ? AND deleted_at IS NULL").get(id) as { mime_type?: string; size_bytes?: number } | undefined;
      if (!row) return reply.status(404).send({ error: "Evidence not found" });
      let maxBytes = MAX_INLINE_EVIDENCE_BYTES;
      if (sessionId) {
        const session = store.db.prepare("SELECT id,max_bytes FROM knowledge_download_sessions WHERE id = ? AND evidence_id = ? AND user_id = ? AND used_at IS NULL AND expires_at > ?").get(String(sessionId), id, request.user.id, new Date().toISOString()) as { id: string; max_bytes: number } | undefined;
        if (!session) return reply.status(403).send({ error: "Download session is invalid or expired" });
        maxBytes = Number(session.max_bytes);
        if (Number(row.size_bytes) > maxBytes) return reply.status(413).send({ error: "Evidence exceeds download session limit" });
        const consumed = store.db.prepare("UPDATE knowledge_download_sessions SET used_at = ? WHERE id = ? AND used_at IS NULL").run(new Date().toISOString(), session.id);
        if (consumed.changes !== 1) return reply.status(409).send({ error: "Download session has already been used" });
      } else if (Number(row.size_bytes) > MAX_INLINE_EVIDENCE_BYTES) {
        return reply.status(428).send({ error: "Create a download session before reading large Evidence" });
      }
      const projectId = resolveEvidenceProject(request.user.id, store, id);
      const content = evidenceStore.download(request.user.id, id, maxBytes);
      store.audit({ actorId: request.user.id, projectId, action: "evidence.download_http", entityType: "evidence", entityId: id, details: { bytes: content.length, sessionId: sessionId ?? undefined } });
      return reply.type(row.mime_type ?? "application/octet-stream").header("Content-Length", String(content.length)).send(content);
    } catch (error) { return sendError(reply, error, 403); }
  });
}
