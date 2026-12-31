import { topicById, topicBinding, updateBinding, topicPage, topicBindings } from "../../../knowledge/topic-queries.js";
import { MigrationController } from "../../../knowledge/migration-control.js";
import { productCatalogVisibility, getProductBackend } from "../../../knowledge/product-backend.js";
import { WeKnoraError } from "../../../knowledge/weknora.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { knowledgeReadAllowed } from "./access.js";
import { parseBoundedInt, queryValue, sendError, safeRows } from "./http.js";
import { type FastifyInstance } from "fastify";
import { z } from "zod";

export function registerTopics(app: FastifyInstance) {
  // Logical Product Knowledge topics. These sit above the legacy
  // product-document APIs: one topic can bind the same immutable revision to
  // multiple product versions without duplicating its content.
  app.get("/api/knowledge/product-topics", { onRequest: [app.authenticate] }, async (request, reply) => {
    const store = getKnowledgeStore();
    const query = request.query as Record<string, unknown>;
    const limit = parseBoundedInt(query.limit, 100, 1, 500);
    const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
    const version = queryValue(query, "productVersion") ?? queryValue(query, "sampleManagerVersion");
    const search = queryValue(query, "q");
    const includeReview = request.user.isAdmin && queryValue(query, "includeReview") === "true";
    const requestedProject: string | undefined = undefined;
    const requestedEnvironment: string | undefined = undefined;
    let visibility;
    try {
      if (requestedEnvironment && !requestedProject) return reply.status(400).send({ error: "environment requires projectId" });
      const provider = new MigrationController(store).activeProductProvider();
      if (provider === "relay_local") {
        if (!request.user.isAdmin && !knowledgeReadAllowed(store, request.user.id)) return reply.status(403).send({ error: "Knowledge access denied" });
        if (requestedProject && !request.user.isAdmin && !store.canRead(request.user.id, requestedProject)) return reply.status(403).send({ error: "Knowledge access denied" });
        visibility = { provider: "relay_local" as const, documents: [] };
      } else visibility = await productCatalogVisibility(store, { userId: request.user.id, isAdmin: request.user.isAdmin, projectId: requestedProject, environment: requestedEnvironment });
    }
    catch (error) { return sendError(reply, error, error instanceof WeKnoraError ? 503 : 403); }
    const {rows, total, versionsByTopic} = topicPage(store, visibility, includeReview, limit, offset, version, search);
    return reply.send({ topics: rows.map(({ total_count: _total, ...row }) => {
      const versionCount = Number(row.version_count ?? 0);
      return { ...row, versions: versionsByTopic.get(String(row.id)) ?? [], versionsTruncated: versionCount > 100, versionCount, revisionCount: Number(row.revision_count ?? 0), metadata: safeRows(() => JSON.parse(String(row.metadata_json ?? "{}")), {}) };
    }), page: { limit, offset, total } });
  });

  app.get("/api/knowledge/product-topics/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    const id = String((request.params as { id: string }).id);
    const store = getKnowledgeStore();
    const topic = topicById(store, id);
    if (!topic) return reply.status(404).send({ error: "Product topic not found" });
    const query = request.query as Record<string, unknown>;
    const limit = parseBoundedInt(query.limit, 100, 1, 200);
    const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
    const requestedProject: string | undefined = undefined;
    const requestedEnvironment: string | undefined = undefined;
    const includeReview = request.user.isAdmin && queryValue(query, "includeReview") === "true";
    let visibility;
    try {
      if (requestedEnvironment && !requestedProject) return reply.status(400).send({ error: "environment requires projectId" });
      const provider = new MigrationController(store).activeProductProvider();
      if (provider === "relay_local") {
        if (!request.user.isAdmin && !knowledgeReadAllowed(store, request.user.id)) return reply.status(403).send({ error: "Knowledge access denied" });
        if (requestedProject && !request.user.isAdmin && !store.canRead(request.user.id, requestedProject)) return reply.status(403).send({ error: "Knowledge access denied" });
        visibility = { provider: "relay_local" as const, documents: [] };
      } else visibility = await productCatalogVisibility(store, { userId: request.user.id, isAdmin: request.user.isAdmin, projectId: requestedProject, environment: requestedEnvironment });
    }
    catch (error) { return sendError(reply, error, error instanceof WeKnoraError ? 503 : 403); }
    const {rows, total} = topicBindings(store, visibility, includeReview, id, limit, offset);
    if (!request.user.isAdmin && !rows.length) return reply.status(403).send({ error: "Knowledge access denied" });
    if(visibility.provider==="weknora") {
      const versions=await Promise.all(rows.map(async ({ total_count: _total, ...row })=>({topic_id:row.topic_id,document_id:row.document_id,product_version:row.product_version,match_method:row.match_method,match_confidence:row.match_confidence,...await getProductBackend(store,{documentId:String(row.document_id),userId:request.user.id,isAdmin:request.user.isAdmin,projectId:requestedProject,environment:requestedEnvironment})})));
      return reply.send({topic,versions,page:{limit,offset,total}});
    }
    return reply.send({ topic: { ...topic, metadata: safeRows(() => JSON.parse(String(topic.metadata_json ?? "{}")), {}) }, versions: rows.map(({ document_project_id: _project, total_count: _total, ...row }) => ({ ...row, metadata: safeRows(() => JSON.parse(String(row.metadata_json ?? "{}")), {}), sections: safeRows(() => JSON.parse(String(row.sections_json ?? "[]")), []) })), page: { limit, offset, total } });
  });
  app.post("/api/knowledge/product-topic-bindings/:id/review", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const body = z.object({ status: z.enum(["active", "rejected"]), reason: z.string().trim().min(1).max(2000) }).safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid topic binding review", details: body.error.issues });
    const id = String((request.params as { id: string }).id); const store = getKnowledgeStore();
    const binding = topicBinding(store, id);
    if (!binding) return reply.status(404).send({ error: "Product topic binding not found" });
    const now = new Date().toISOString();
    updateBinding(store, body.data.status, now, id);
    store.audit({ actorId: request.user.id, action: "knowledge.product_topic_binding.review", entityType: "product_topic_binding", entityId: id, details: { topicId: binding.topic_id, documentId: binding.document_id, productVersion: binding.product_version, previousStatus: binding.status, status: body.data.status, reason: body.data.reason } });
    return reply.send({ ok: true, id, status: body.data.status, reviewedAt: now });
  });
}
