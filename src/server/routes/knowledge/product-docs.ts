import { enqueueProductImport } from "../../../knowledge/ingest-worker.js";
import { updateProductDocumentLifecycle, correctProductMetadata } from "../../../knowledge/knowledge-products.js";
import { MigrationController } from "../../../knowledge/migration-control.js";
import { listEngineProductBackend, searchProductBackend, diffProductBackend } from "../../../knowledge/product-backend.js";
import { searchPublicProductChunks, readPublicProduct } from "../../../knowledge/product-search-v2.js";
import { WeKnoraError } from "../../../knowledge/weknora.js";
import { resolveWorkspacePath } from "../../../shared/workspace-path.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { resolveProject, knowledgeUserEnabled } from "./access.js";
import { idempotencyKey, replayOrRun, sendError, queryValue, parseBoundedInt } from "./http.js";
import { type FastifyInstance } from "fastify";
import { existsSync } from "node:fs";
import { z } from "zod";

export function registerProductDocs(app: FastifyInstance) {

  app.post("/api/knowledge/product-docs/import", { onRequest: [app.authenticate] }, async (request, reply) => {
    const body = z.object({ root: z.string().min(1).optional(), projectId: z.number().int().positive().optional(), path: z.string().min(1).optional(), classification: z.enum(["product", "project"]), product: z.string().max(200).optional(), sampleManagerVersion: z.string().max(80).optional(), solution: z.string().max(200).optional(), module: z.string().max(200).optional(), language: z.string().max(20).optional(), authority: z.string().max(80).optional(), documentFamilyId: z.string().max(200).optional(), manifestPath: z.string().min(1).optional(), asynchronous: z.boolean().optional().default(true) }).refine((value) => Boolean(value.root || (value.projectId && value.path)), "root or projectId/path is required").refine(value => value.classification !== "project" || Boolean(value.projectId), "projectId is required for project material").safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid product document import", details: body.error.issues });
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    try {
      if (body.data.projectId) resolveProject(request.user.id,body.data.projectId);
      const root = body.data.root ?? (() => { const project = resolveProject(request.user.id, body.data.projectId!).project; return resolveWorkspacePath(project.workspacePath, body.data.path!, { mustExist: true }); })();
      if (!existsSync(root)) return reply.status(403).send({ error: "An existing source file or directory is required" });
      const store = getKnowledgeStore(); const key = idempotencyKey(request);
      const report = replayOrRun(store, request.user.id, "product-documents:import", key, () => enqueueProductImport(store, { ...body.data, root, sourceProjectId: body.data.projectId ? String(body.data.projectId) : undefined, sampleManagerVersion: body.data.sampleManagerVersion ?? "", idempotencyKey: key }), body.data);
      store.audit({ actorId: request.user.id, action: "knowledge.product_documents.import", entityType: "product_document_batch", entityId: report.id, details: { ...report } });
      return reply.status(202).send(report);
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.get("/api/knowledge/product-docs", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query=request.query as Record<string,unknown>,store=getKnowledgeStore(),value=(key:string)=>queryValue(query,key);
    const input={userId:request.user.id,isAdmin:false,sampleManagerVersion:value("sampleManagerVersion"),product:value("product"),solution:value("solution"),module:value("module"),documentType:value("documentType"),language:value("language"),authority:value("authority"),status:value("status"),limit:parseBoundedInt(query.limit,100,1,500),offset:parseBoundedInt(query.offset,0,0,1_000_000)};
    try {const result=new MigrationController(store).activeProductProvider()==="weknora"?await listEngineProductBackend(store,input):{documents:await searchProductBackend(store,input)}; if(!knowledgeUserEnabled(request.user.id))return reply.status(403).send({error:"Product Knowledge access denied"}); return reply.send(result);}
    catch(error){return sendError(reply,error,error instanceof WeKnoraError?503:403);}
  });

  app.get("/api/knowledge/product-docs/search", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>; const store = getKnowledgeStore();
    const value = (key: string) => queryValue(query, key);
    const q = value("q") ?? value("query");
    if (!q) return reply.send({ query: "", results: [] });
    try { const found = await searchPublicProductChunks(store, { query:q, productVersion:value("sampleManagerVersion"), solution:value("solution"), module:value("module"), language:value("language"), limit:parseBoundedInt(query.limit,50,1,100) });
      if (!knowledgeUserEnabled(request.user.id)) return reply.status(403).send({ error:"Product Knowledge access denied" });
      return reply.send({ query:q, results:found.references.map(ref => ({ ...ref, id:ref.documentId, kind:"product_document", summary:ref.snippet })) });
    } catch(error) { return sendError(reply,error,503); }
  });

  app.get("/api/knowledge/product-docs/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    try {
      const document=await readPublicProduct(getKnowledgeStore(),{documentId:String((request.params as {id:string}).id)});
      if (!knowledgeUserEnabled(request.user.id)) return reply.status(403).send({ error:"Product Knowledge access denied" });
      return reply.send({document,sections:[]});
    }catch(error){return sendError(reply,error,error instanceof WeKnoraError?503:404);}
  });

  app.get("/api/knowledge/product-docs/:id/diff", { onRequest: [app.authenticate] }, async (request, reply) => {
    const id = String((request.params as { id: string }).id); const against = queryValue(request.query as Record<string, unknown>, "against"); if (!against) return reply.status(400).send({ error: "against is required" });
    const store = getKnowledgeStore(); const exists = store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_product_documents WHERE id IN (?,?)").get(id, against) as { count?: number }; if (Number(exists.count) !== 2) return reply.status(404).send({ error: "Product document not found" });
    try {const diff=await diffProductBackend(store,{leftId:id,rightId:against,userId:request.user.id,isAdmin:false}); if(!knowledgeUserEnabled(request.user.id))return reply.status(403).send({error:"Product Knowledge access denied"}); return reply.send(diff);}catch(error){return sendError(reply,error,error instanceof WeKnoraError?503:404);}
  });

  app.patch("/api/knowledge/product-docs/:id/lifecycle", { onRequest: [app.authenticate] }, async (request, reply) => {
    const id = String((request.params as { id: string }).id); const body = z.object({ lifecycle: z.enum(["approved", "deprecated"]), reason: z.string().trim().min(1).max(2000) }).safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid product document lifecycle change", details: body.error.issues });
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    try {
      const store = getKnowledgeStore(); const result = replayOrRun(store, request.user.id, "product-documents:lifecycle", idempotencyKey(request), () => {
        const updated = updateProductDocumentLifecycle(store, id, body.data.lifecycle);
        store.audit({ actorId: request.user.id, action: `knowledge.product_document.${body.data.lifecycle}`, entityType: "product_document", entityId: id, details: { reason: body.data.reason, ...updated } });
        return updated;
      }, body.data);
      return reply.send(result);
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.patch("/api/knowledge/product-docs/metadata", { onRequest: [app.authenticate] }, async (request, reply) => {
    const body = z.object({ ids: z.array(z.string().min(1)).min(1).max(500), module: z.string().max(200).nullable().optional(), documentType: z.string().max(80).nullable().optional(), language: z.string().max(20).nullable().optional(), authority: z.string().max(80).nullable().optional(), reason: z.string().trim().min(1).max(2000) }).safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid metadata correction", details: body.error.issues });
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    try {
      const store = getKnowledgeStore(); const result = replayOrRun(store, request.user.id, "product-documents:metadata-correction", idempotencyKey(request), () => {
        const now = new Date().toISOString();
        const response = correctProductMetadata(store,body.data,now);
        store.audit({ actorId: request.user.id, action: "knowledge.product_document.metadata_corrected", entityType: "product_document_batch", entityId: `batch-${now}`, details: { ...response, ids: body.data.ids, reason: body.data.reason } });
        return response;
      }, body.data);
      return reply.send(result);
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.post("/api/knowledge/product-docs/:id/diff-review", { onRequest: [app.authenticate] }, async (request, reply) => {
    const id = String((request.params as { id: string }).id);
    const body = z.object({ against: z.string().min(1), status: z.enum(["accepted", "rejected", "needs_review"]), reason: z.string().trim().min(1).max(2000) }).safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid diff review", details: body.error.issues });
    try {
      const store = getKnowledgeStore();
      const row = store.db.prepare("SELECT project_id FROM knowledge_documents WHERE id = ? AND kind = 'product_document'").get(id) as { project_id?: string } | undefined;
      if (!row) return reply.status(404).send({ error: "Product document not found" });
      const acl = row.project_id ? store.db.prepare("SELECT can_review FROM knowledge_acl WHERE project_id = ? AND user_id = ?").get(row.project_id, request.user.id) as { can_review?: number } | undefined : undefined;
      if (!request.user.isAdmin && acl?.can_review !== 1) return reply.status(403).send({ error: "Reviewer access required" });
      const result = replayOrRun(store, request.user.id, "product-documents:diff-review", idempotencyKey(request), () => {
        const now = new Date().toISOString();
        store.db.prepare("UPDATE knowledge_product_documents SET diff_review_status = ?, diff_reviewed_by = ?, diff_reviewed_at = ?, updated_at = ? WHERE id = ?").run(body.data.status, request.user.id, now, now, id);
        const response = { ok: true, id, against: body.data.against, status: body.data.status, reviewedAt: now };
        store.audit({ actorId: request.user.id, projectId: row.project_id, action: "knowledge.product_document.diff_review", entityType: "product_document", entityId: id, details: { ...response, reason: body.data.reason } });
        return response;
      }, body.data);
      return reply.send(result);
    } catch (error) { return sendError(reply, error, 400); }
  });
}
