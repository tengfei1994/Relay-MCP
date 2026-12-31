import { documentClassification, classifyImportedDocument } from "../../../knowledge/classification-queries.js";
import { engineDocuments } from "../../../knowledge/engine-document-queries.js";
import { WeKnoraIngestor } from "../../../knowledge/weknora-ingest.js";
import { WeKnoraError } from "../../../knowledge/weknora.js";
import { db } from "../../db/index.js";
import { users } from "../../db/schema.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { resolveProject } from "./access.js";
import { queryValue, parseBoundedInt, safeRows, sendError } from "./http.js";
import { weknoraControlPlane } from "./provider-access.js";
import { eq } from "drizzle-orm";
import { type FastifyInstance } from "fastify";
import { z } from "zod";

export function registerWeknora(app: FastifyInstance) {
  app.get("/api/knowledge/weknora/documents", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const projectId = queryValue(query, "projectId");
    const environment = queryValue(query, "environment");
    const store = getKnowledgeStore();
    if (environment && !projectId) return reply.status(400).send({ error: "environment requires projectId" });
    if (projectId && !store.canRead(request.user.id, projectId)) return reply.status(403).send({ error: "Knowledge access denied" });
    const limit = parseBoundedInt(query.limit, 50, 1, 200);
    const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
    const {documents, total} = engineDocuments(store, projectId, environment, limit, offset, {
        status: queryValue(query, "status"),
        productVersion: queryValue(query, "productVersion"),
        solution: queryValue(query, "solution"),
        module: queryValue(query, "module")
    });
    return reply.send({ documents: (documents as Array<Record<string, unknown>>).map(row => {
      const { model_provenance_json, external_chunk_ids_json, ...safe } = row;
      const provenance = safeRows(() => JSON.parse(String(model_provenance_json ?? "{}")), {}) as Record<string, unknown>;
      return { ...safe, externalChunkIds: safeRows(() => JSON.parse(String(external_chunk_ids_json ?? "[]")), []), upstreamParseStatus: row.upstream_parse_status, upstreamVerifiedAt: row.upstream_verified_at, modelProvenance: { providerId: provenance.providerId, modelId: provenance.modelId, dimensions: provenance.dimensions, indexVersion: provenance.indexVersion } };
    }), page: { limit, offset, total } });
  });
  app.post("/api/knowledge/weknora/documents", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const schema = z.object({ idempotencyKey:z.string().min(1).max(300), title:z.string().min(1).max(500), content:z.string().min(1), classification:z.enum(["product","project"]), productVersion:z.string().optional(), solution:z.string().optional(), module:z.string().optional(), topicId:z.string().optional(), sourcePath:z.string().optional(), environment:z.string().optional(), language:z.string().optional(), projectId:z.string().optional(), parserVersion:z.string().min(1).max(100).default("relay-normalizer-v1"), rawSha256:z.string().length(64).optional(), retry:z.boolean().optional() }).refine(value => value.classification !== "project" || Boolean(value.projectId), "Project material requires a project");
    const body=schema.safeParse(request.body ?? {}); if (!body.success) return reply.status(400).send({ error: "Invalid WeKnora document" });
    try {
      if (body.data.projectId) resolveProject(request.user.id,body.data.projectId);
      const {classification,...input}=body.data;
      const document=await weknoraControlPlane().ingestor.stage(input,{retry:input.retry});
      const currentUser=db.select({isAdmin:users.isAdmin,status:users.accountStatus}).from(users).where(eq(users.id,request.user.id)).get();
      if (!currentUser?.isAdmin || currentUser.status !== "active") return reply.status(403).send({error:"Authorized administrator access is required"});
      if (input.projectId) resolveProject(request.user.id,input.projectId);
      const store=getKnowledgeStore(), existing=documentClassification(store, document.id);
      if (existing && existing.classification !== classification) return reply.status(409).send({error:"Existing document has a different classification"});
      classifyImportedDocument(store, document.id, classification, request.user.id, "Classified at import", new Date().toISOString());
      store.audit({actorId:request.user.id,projectId:input.projectId,action:"knowledge.product.classified",entityType:"product_document",entityId:document.id,details:{classification}});
      return reply.status(201).send({document});
    } catch(error) { return sendError(reply,error,error instanceof WeKnoraError ? 502 : 400); }
  });
  for (const action of ["publish", "deprecate"] as const) {
    app.post(`/api/knowledge/weknora/documents/:id/${action}`, { onRequest: [app.authenticate] }, async (request, reply) => { if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" }); const writer = { upsertDocument: async () => ({ externalDocumentId: "unused" }) }; const ingestor = new WeKnoraIngestor(getKnowledgeStore(), writer); try { const id = String((request.params as { id: string }).id); return reply.send({ document: action === "publish" ? ingestor.publish(id, request.user.id) : ingestor.deprecate(id, request.user.id) }); } catch (error) { return sendError(reply, error, 400); } });
  }
}
