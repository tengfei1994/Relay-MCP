import {
  evidenceOwner,
  evidenceGrants,
  linkedEntities,
  sharedProjects,
  createDownloadSession,
  downloadMetadata,
  validDownloadSession,
  consumeDownloadSession,
} from "../../../knowledge/evidence-queries.js";
import { documentOrigin, touchDocument } from "../../../knowledge/document-queries.js";
import { engineDocumentExists } from "../../../knowledge/engine-document-queries.js";
import { documentClassification } from "../../../knowledge/classification-queries.js";
import { documentReviews, projectReviewer, observationById } from "../../../knowledge/review-queries.js";
import { EvidenceStore } from "../../../knowledge/evidence-store.js";
import { getProductBackend } from "../../../knowledge/product-backend.js";
import { readPublicProduct } from "../../../knowledge/product-search-v2.js";
import { KnowledgeRepository } from "../../../knowledge/repository.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { resolveProject, knowledgeUserEnabled, canReadProject } from "./access.js";
import { loadDocumentForUser, documentEvidenceRefs } from "./document-access.js";
import { queryValue, sendError, replayOrRun, idempotencyKey } from "./http.js";
import { enrichDocumentRow, safeDocument, safeObservation, safeEvidence } from "./projection.js";
import { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const MAX_INLINE_EVIDENCE_BYTES = 5 * 1024 * 1024;

const DEFAULT_DOWNLOAD_TTL_MS = 5 * 60 * 1000;

/** Resolve a shared/deduplicated Evidence row without exposing other projects. */
function resolveEvidenceProject(userId: number, store: ReturnType<typeof getKnowledgeStore>, evidenceId: string): string {
  const row = evidenceOwner(store, evidenceId);
  if (!row) throw new Error("Evidence not found");
  const acl = evidenceGrants(store, evidenceId);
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
      const product = documentOrigin(store, id);
      if(product?.kind==="product_document" || engineDocumentExists(store, id)) {
        const classification = documentClassification(store, id);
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
      const reviews = documentReviews(store, id);
      const enriched = enrichDocumentRow(store, row);
      return reply.send({ document: safeDocument(enriched, true, String(row.kind) === "candidate" ? store.getCandidateCard(id) : undefined, store.getScopeBinding(id)), evidenceRefs, reviews });
    } catch (error) { return sendError(reply, error, 404); }
  });

  app.get("/api/knowledge/observations/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    const id = String((request.params as { id: string }).id);
    const store = getKnowledgeStore();
    try {
      const row = observationById(store, id);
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
      const acl = projectId ? projectReviewer(store, projectId, request.user.id) : undefined;
      if (!request.user.isAdmin && acl?.can_review !== 1) return reply.status(403).send({ error: "Reviewer access required" });
      if (body.data.operation === "attach") resolveEvidenceProject(request.user.id, store, body.data.evidenceId);
      const result = replayOrRun(store, request.user.id, "knowledge:evidence-link", idempotencyKey(request), () => {
        const repository = new KnowledgeRepository(store);
        if (body.data.operation === "attach") repository.attachEvidence(String(row.kind) as any, id, body.data.evidenceId);
        else repository.detachEvidence(String(row.kind) as any, id, body.data.evidenceId);
        const now = new Date().toISOString(); touchDocument(store, now, id);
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
      const linkedRows = linkedEntities(store, id);
      const linkedObjects = linkedRows.filter((row) => {
        const linkedProject = row.project_id === null || row.project_id === undefined ? undefined : String(row.project_id);
        if (!linkedProject) return false;
        return linkedProject === projectId || canReadProject(request.user.id, linkedProject);
      }).map((row) => ({ type: row.entity_type, id: row.entity_id, kind: row.kind, title: row.title, lifecycle: row.lifecycle, projectId: row.project_id }));
      const sharedProjectIds = sharedProjects(store, id).map((row: any) => String(row.project_id)).filter((sharedId) => sharedId === projectId || canReadProject(request.user.id, sharedId));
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
      createDownloadSession(store, sessionId, id, request.user.id, projectId, expiresAt, maxBytes, new Date().toISOString());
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
      const row = downloadMetadata(store, id);
      if (!row) return reply.status(404).send({ error: "Evidence not found" });
      let maxBytes = MAX_INLINE_EVIDENCE_BYTES;
      if (sessionId) {
        const session = validDownloadSession(store, String(sessionId), id, request.user.id, new Date().toISOString());
        if (!session) return reply.status(403).send({ error: "Download session is invalid or expired" });
        maxBytes = Number(session.max_bytes);
        if (Number(row.size_bytes) > maxBytes) return reply.status(413).send({ error: "Evidence exceeds download session limit" });
        const consumed = consumeDownloadSession(store, new Date().toISOString(), session.id);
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
