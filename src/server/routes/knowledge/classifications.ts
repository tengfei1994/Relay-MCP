import {
  pendingDocuments,
  documentClassification,
  localPreview,
  unmigratedEnginePreview,
  enginePreview,
  localSourceProject,
  engineSourceProject,
  applyClassification,
} from "../../../knowledge/classification-queries.js";
import { classificationReport } from "../../../knowledge/catalog-queries.js";
import { managedControlPlane } from "../../../knowledge/engine-service.js";
import { publicSourceLocation } from "../../../knowledge/source-display.js";
import { db } from "../../db/index.js";
import { users } from "../../db/schema.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { knowledgeUserEnabled } from "./access.js";
import { parseBoundedInt, parseBoolean, type KnowledgeRow } from "./http.js";
import { knowledgeRead } from "./reads.js";
import { eq } from "drizzle-orm";
import { type FastifyInstance } from "fastify";
import { z } from "zod";

export function registerClassifications(app: FastifyInstance) {
  app.get("/api/knowledge/product-classifications", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin || !knowledgeUserEnabled(request.user.id)) return reply.status(403).send({ error: "Authorized administrator access is required" });
    const query = request.query as Record<string, unknown>, limit = parseBoundedInt(query.limit, 50, 1, 200), offset = parseBoundedInt(query.offset, 0, 0, 1000000);
    const store = getKnowledgeStore();
    const documents = pendingDocuments(store, limit, offset);
    return reply.send({ documents:documents.map((doc:any)=>({...doc,source_locator:publicSourceLocation(doc.source_locator)})), page: { limit, offset } });
  });
  app.get("/api/knowledge/product-classifications/report", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin || !knowledgeUserEnabled(request.user.id)) return reply.status(403).send({ error: "Authorized administrator access is required" });
    const query = request.query as Record<string, unknown>;
    const limit = parseBoundedInt(query.limit, 50, 1, 200), offset = parseBoundedInt(query.offset, 0, 0, 1000000);
    const store = getKnowledgeStore();
    const statements = classificationReport(limit, offset, parseBoolean(query.summaryOnly));
    const [counts, documents] = await knowledgeRead(reply, store, statements) as [Record<string, number | null>, KnowledgeRow[] | undefined];
    const currentUser = db.select({ isAdmin: users.isAdmin, status: users.accountStatus }).from(users).where(eq(users.id, request.user.id)).get();
    if (!currentUser?.isAdmin || currentUser.status !== "active") return reply.status(403).send({ error: "Authorized administrator access is required" });
    const report = { totals: { total: counts.total ?? 0, pending: counts.pending ?? 0, product: counts.product ?? 0, project: counts.project ?? 0 }, documents: documents ?? [] };
    return reply.send({ ...report, page: { limit, offset, total: report.totals.total }, generatedAt: new Date().toISOString() });
  });
  app.get("/api/knowledge/product-classifications/:id/preview", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin || !knowledgeUserEnabled(request.user.id)) return reply.status(403).send({ error: "Authorized administrator access is required" });
    const store=getKnowledgeStore(), id=String((request.params as {id:string}).id), query=request.query as Record<string,unknown>;
    const offset=parseBoundedInt(query.offset,0,0,100_000_000), limit=20_000;
    const pending=()=>{
      const classification=documentClassification(store, id);
      return !classification || classification.classification === "pending";
    };
    if (!pending()) return reply.status(404).send({error:"Document is not awaiting classification"});
    const local=localPreview(store, id);
    let body:string, title:string, sourceProjectId:string|undefined;
    if (local) { body=local.body; title=local.title; sourceProjectId=local.project_id; }
    else {
      const engineRow=unmigratedEnginePreview(store, id);
      if (!engineRow) return reply.status(404).send({error:"Document not found"});
      try {
        const control=managedControlPlane(store);
        if (engineRow.status !== "published" || !engineRow.upstream_verified_at || engineRow.external_knowledge_base_id !== control.knowledgeBaseId) throw new Error("Source is not verified");
        const allowed=JSON.parse(String(engineRow.external_chunk_ids_json));
        if (!Array.isArray(allowed) || allowed.some(chunk=>typeof chunk!=="string")) throw new Error("Source mapping is invalid");
        const externalId=String(engineRow.external_document_id);
        const document=await control.client.readDocument(externalId,{expectedNormalizedSha256:String(engineRow.normalized_content_sha256)});
        if (document.documentId!==externalId || document.parseStatus!=="completed" || !document.chunks.length || document.chunks.some(chunk=>chunk.documentId!==externalId || !allowed.includes(chunk.chunkId) || chunk.isEnabled===false || (chunk.indexStatus && chunk.indexStatus!=="ready"))) throw new Error("Source is not verified");
        const current=enginePreview(store, id);
        if (!current || ["status","upstream_verified_at","external_knowledge_base_id","external_document_id","external_chunk_ids_json","normalized_content_sha256","project_id"].some(key=>current[key]!==engineRow[key]) || !pending()) throw new Error("Classification source changed");
        const user=db.select({isAdmin:users.isAdmin,status:users.accountStatus}).from(users).where(eq(users.id,request.user.id)).get();
        if (!user?.isAdmin || user.status !== "active") return reply.status(403).send({error:"Authorized administrator access is required"});
        body=document.content; title=String(engineRow.title ?? ""); sourceProjectId=engineRow.project_id ? String(engineRow.project_id) : undefined;
      } catch { return reply.status(503).send({error:"A verified preview is currently unavailable"}); }
    }
    store.audit({actorId:request.user.id,projectId:sourceProjectId,action:"knowledge.product.classification_previewed",entityType:"product_document",entityId:id,details:{offset}});
    return reply.send({document:{id,title,body:body.slice(offset,offset+limit)},page:{offset,limit,total:body.length}});
  });
  app.post("/api/knowledge/product-classifications/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin || !knowledgeUserEnabled(request.user.id)) return reply.status(403).send({ error: "Authorized administrator access is required" });
    const body = z.object({ classification: z.enum(["product", "project"]), reason: z.string().trim().min(1).max(2000) }).safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Classification and reason are required" });
    const store = getKnowledgeStore(), id = String((request.params as { id: string }).id);
    const local = localSourceProject(store, id);
    const engine = !local ? engineSourceProject(store, id) : undefined;
    const row = local ?? engine;
    if (!row) return reply.status(404).send({ error: "Product document not found" });
    const existing = documentClassification(store, id);
    if (existing && existing.classification !== "pending") return reply.status(409).send({ error: "Document has already been classified" });
    if (body.data.classification === "project" && !row.project_id) return reply.status(400).send({ error: "Project material requires a source project" });
    const now = new Date().toISOString();
    applyClassification(store, id, request.user.id, body.data, row.project_id, Boolean(local), now);
    return reply.send({ ok: true, id, classification: body.data.classification });
  });
}
