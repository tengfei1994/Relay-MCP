import { projectReviews, projectFeedback, feedbackTarget, insertFeedback, observationPage, candidatePage } from "../../../knowledge/review-queries.js";
import { engineDocumentExists } from "../../../knowledge/engine-document-queries.js";
import { getConfirmedMemory } from "../../../knowledge/memory-v2.js";
import { readPublicProduct } from "../../../knowledge/product-search-v2.js";
import { queryRelations, analyzeRelationImpact } from "../../../knowledge/relations.js";
import {
  acceptCandidate,
  rejectCandidate,
  deprecateDocument,
  editDocument,
  editCandidateCard,
  mergeCandidates,
  promoteCaseToPattern,
  proposePlaybook,
  reviewDocument,
} from "../../../knowledge/review-service.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { resolveProject, userProjectIds, webMemoryAccess, knowledgeUserEnabled } from "./access.js";
import { loadDocumentForUser } from "./document-access.js";
import { queryValue, parseBoolean, parseBoundedInt, sendError, type KnowledgeRow, replayOrRun, idempotencyKey } from "./http.js";
import { enrichDocumentRow, safeDocument, safeObservation } from "./projection.js";
import { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";

export function registerReviews(app: FastifyInstance) {
  app.get("/api/knowledge/relations", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    try {
      const { store, projectId } = resolveProject(request.user.id, query.projectId);
      return reply.send({ relations: queryRelations(store, { userId: request.user.id, projectId, objectId: queryValue(query, "objectId"), relationType: queryValue(query, "relationType"), verifiedOnly: parseBoolean(query.verifiedOnly) ?? false, limit: parseBoundedInt(query.limit, 100, 1, 500), sampleManagerVersion: queryValue(query, "sampleManagerVersion"), solution: queryValue(query, "solution"), module: queryValue(query, "module"), environment: queryValue(query, "environment") }) });
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.get("/api/knowledge/relations/impact", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    try {
      const { store, projectId } = resolveProject(request.user.id, query.projectId);
      const requestedDirection = queryValue(query, "direction");
      const direction = requestedDirection === "upstream" || requestedDirection === "downstream" ? requestedDirection : "both";
      return reply.send(analyzeRelationImpact(store, { userId: request.user.id, projectId, objectId: queryValue(query, "objectId"), relationType: queryValue(query, "relationType"), verifiedOnly: parseBoolean(query.verifiedOnly) ?? false, limit: parseBoundedInt(query.limit, 500, 1, 500), maxDepth: parseBoundedInt(query.maxDepth, 3, 0, 20), direction }));
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.get("/api/knowledge/candidates", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    try {
      const { store, projectId } = resolveProject(request.user.id, query.projectId);
      const limit = parseBoundedInt(query.limit, 50, 1, 200); const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
      const minEvidence = queryValue(query, "minEvidenceCount");
      const {rows,total} = candidatePage(store, projectId, limit, offset, {
        status: queryValue(query, "status"),
        candidateType: queryValue(query, "candidateType"),
        sampleManagerVersion: queryValue(query, "sampleManagerVersion"),
        solution: queryValue(query, "solution"),
        module: queryValue(query, "module"),
        environment: queryValue(query, "environment"),
        createdAfter: queryValue(query, "createdAfter"),
        createdBefore: queryValue(query, "createdBefore"),
        minEvidenceCount: minEvidence ? parseBoundedInt(minEvidence, 0, 0, 100000) : undefined,
      });
      return reply.send({ candidates: rows.map((row) => { const enriched = enrichDocumentRow(store, row); return safeDocument(enriched, false, store.getCandidateCard(String(row.id)), store.getScopeBinding(String(row.id))); }), page: { limit, offset, total: Number(total.count ?? 0) } });
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.get("/api/knowledge/observations", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    try {
      const store = getKnowledgeStore();
      const requestedProject = queryValue(query, "projectId");
      const projectIds = requestedProject ? [resolveProject(request.user.id, requestedProject).projectId] : userProjectIds(request.user.id);
      const limit = parseBoundedInt(query.limit, 50, 1, 200);
      const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
      const { rows, total } = observationPage(store, projectIds, limit, offset);
      return reply.send({ observations: (rows as KnowledgeRow[]).map(safeObservation), page: { limit, offset, total: Number(total.count ?? 0) } });
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.get("/api/knowledge/reviews", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    try {
      const { store, projectId } = resolveProject(request.user.id, query.projectId); const limit = parseBoundedInt(query.limit, 100, 1, 500); const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
      const rows = projectReviews(store, projectId, limit, offset);
      return reply.send({ reviews: rows, page: { limit, offset } });
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.get("/api/knowledge/feedback", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    try {
      const { store, projectId } = resolveProject(request.user.id, query.projectId); const limit = parseBoundedInt(query.limit, 100, 1, 500); const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
      const rows = projectFeedback(store, projectId, limit, offset);
      return reply.send({ feedback: rows, page: { limit, offset } });
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.post("/api/knowledge/reviews", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const body = z.object({
      action: z.enum(["review", "accept", "reject", "edit", "edit_card", "merge", "promote", "deprecate", "playbook_proposal"]).default("review"),
      documentId: z.string().min(1).optional(), lifecycle: z.enum(["reproduced", "verified", "approved", "deprecated"]).optional(), reason: z.string().trim().min(1).max(2_000),
      title: z.string().trim().min(1).max(500).optional(), body: z.string().max(100_000).optional(),
      sourceId: z.string().min(1).optional(), targetId: z.string().min(1).optional(), patternId: z.string().min(1).optional(), patternTitle: z.string().trim().min(1).max(500).optional(), patternBody: z.string().max(100_000).optional(),
      projectId: z.string().min(1).optional(), playbookId: z.string().min(1).optional(), skillDiff: z.string().max(100_000).optional(),
      scopeType: z.enum(["system", "version", "solution", "module", "organization", "project", "environment"]).optional(), scopeKey: z.string().max(500).optional(), visibility: z.enum(["private", "project", "organization", "global"]).optional(), redactionStatus: z.enum(["unknown", "unredacted", "redacted"]).optional(),
      card: z.object({ summary: z.string().max(2_000).optional(), problemStatement: z.string().max(10_000).optional(), facts: z.array(z.record(z.unknown())).max(50).optional(), symptoms: z.array(z.string().max(2_000)).max(50).optional(), hypothesis: z.string().max(10_000).optional(), verificationPlan: z.array(z.string().max(2_000)).max(50).optional(), verifiedConclusion: z.string().max(10_000).nullable().optional(), actions: z.array(z.string().max(2_000)).max(50).optional(), verification: z.array(z.string().max(2_000)).max(50).optional(), applicability: z.string().max(2_000).nullable().optional(), tags: z.array(z.string().max(200)).max(50).optional(), confidence: z.number().min(0).max(1).optional(), businessContext: z.object({ businessPurpose: z.string().max(4_000), affectedProcess: z.string().max(4_000), businessImpact: z.string().max(4_000), technicalComponentPurpose: z.string().max(4_000), confidence: z.enum(["provided", "inferred", "unknown"]) }).optional() }).optional(),
    }).safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid review", details: body.error.issues });
    const store = getKnowledgeStore(); const data = body.data;
    try {
      const documentId = data.documentId ?? data.sourceId;
      if (data.action !== "playbook_proposal" && !documentId && data.action !== "merge" && data.action !== "promote") throw new Error("documentId is required");
      const result = replayOrRun(store, request.user.id, `review:${data.action}`, idempotencyKey(request), () => {
        if (data.action === "accept") { acceptCandidate(store, request.user.id, documentId!, data.reason); return { ok: true, action: data.action, documentId }; }
        if (data.action === "reject") { rejectCandidate(store, request.user.id, documentId!, data.reason); return { ok: true, action: data.action, documentId }; }
        if (data.action === "deprecate") { deprecateDocument(store, request.user.id, documentId!, data.reason); return { ok: true, action: data.action, documentId }; }
        if (data.action === "edit") return { document: editDocument(store, request.user.id, documentId!, { title: data.title, body: data.body }, data.reason) };
        if (data.action === "edit_card") return { card: editCandidateCard(store, request.user.id, documentId!, { ...data.card, applicability: data.card?.applicability ?? undefined, verifiedConclusion: data.card?.verifiedConclusion ?? undefined }, data.reason) };
        if (data.action === "merge") { if (!data.sourceId || !data.targetId) throw new Error("sourceId and targetId are required"); mergeCandidates(store, request.user.id, data.sourceId, data.targetId, data.reason); return { ok: true, action: data.action, sourceId: data.sourceId, targetId: data.targetId }; }
        if (data.action === "promote") { if (!data.sourceId || !data.patternId || !data.patternTitle) throw new Error("sourceId, patternId and patternTitle are required"); return { document: promoteCaseToPattern(store, request.user.id, data.sourceId, { id: data.patternId, title: data.patternTitle, body: data.patternBody, reason: data.reason, scopeType: data.scopeType, scopeKey: data.scopeKey, visibility: data.visibility, redactionStatus: data.redactionStatus }) }; }
        if (data.action === "playbook_proposal") { if (!data.playbookId || !data.projectId || !data.title || data.body === undefined) throw new Error("playbookId, projectId, title and body are required"); return { document: proposePlaybook(store, request.user.id, { id: data.playbookId, projectId: data.projectId, title: data.title, body: data.body, skillDiff: data.skillDiff, reason: data.reason }) }; }
        if (!data.lifecycle) throw new Error("lifecycle is required for a review action");
        reviewDocument(store, request.user.id, documentId!, data.lifecycle, data.reason); return { ok: true, action: data.action, documentId, lifecycle: data.lifecycle };
      }, body.data);
      return reply.send(result);
    } catch (error) { return sendError(reply, error, 403); }
  });

  app.post("/api/knowledge/feedback", { onRequest: [app.authenticate] }, async (request, reply) => {
    const body = z.object({ documentId: z.string().min(1).optional(), memoryId: z.string().min(1).optional(), helpful: z.boolean().optional(), comment: z.string().max(2_000).optional() }).refine(value => Boolean(value.documentId) !== Boolean(value.memoryId), "Select a document or Memory").safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid feedback", details: body.error.issues });
    const store = getKnowledgeStore();
    try {
      const id = body.data.memoryId ?? body.data.documentId!;
      const local = feedbackTarget(store, id);
      let projectId: string | undefined;
      if (body.data.memoryId) { const memory=getConfirmedMemory(store,webMemoryAccess(request.user),id); projectId=memory.memoryScope === "project" && "projectId" in memory.scope ? memory.scope.projectId : undefined; }
      else if (local?.kind === "product_document" || engineDocumentExists(store, id)) { if (!knowledgeUserEnabled(request.user.id)) throw new Error("Product Knowledge access denied"); await readPublicProduct(store,{documentId:id}); if (!knowledgeUserEnabled(request.user.id)) throw new Error("Product Knowledge access denied"); }
      else projectId=String(loadDocumentForUser(store,request.user.id,id).project_id);
      const result = replayOrRun(store, request.user.id, "feedback", idempotencyKey(request), () => {
        const feedbackId = `feedback-${randomUUID()}`; const createdAt = new Date().toISOString();
        insertFeedback(store, feedbackId, !body.data.memoryId && local ? id : null, id, request.user.id, body.data.helpful === undefined ? null : body.data.helpful ? 1 : 0, body.data.comment ?? null, createdAt);
        store.audit({ actorId: request.user.id, projectId, action: "knowledge.feedback", entityType: body.data.memoryId ? "confirmed_memory" : "document", entityId: id, details: { helpful: body.data.helpful } });
        return { ok: true, id:feedbackId, entityId:id, createdAt };
      }, body.data);
      return reply.send(result);
    } catch (error) { return sendError(reply, error, 404); }
  });
}
