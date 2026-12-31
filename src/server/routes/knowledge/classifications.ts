import { managedControlPlane } from "../../../knowledge/engine-service.js";
import { publicSourceLocation } from "../../../knowledge/source-display.js";
import { db } from "../../db/index.js";
import { users } from "../../db/schema.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { type KnowledgeReadStatement } from "../../knowledge-read-worker.js";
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
    const documents = store.db.prepare(`SELECT d.id,d.title,COALESCE(d.project_id,(SELECT s.source_project_id FROM knowledge_scope_bindings s WHERE s.document_id=d.id AND s.source_project_id IS NOT NULL ORDER BY s.updated_at DESC LIMIT 1)) AS project_id,d.environment,d.lifecycle,d.source_locator,d.samplemanager_version,c.classification,c.reason,d.updated_at
      FROM knowledge_documents d LEFT JOIN knowledge_product_classifications c ON c.document_id=d.id
      WHERE d.kind='product_document' AND (c.classification IS NULL OR c.classification='pending')
      UNION ALL SELECT w.id,w.title,w.project_id,w.environment,w.status,w.source_path,w.product_version,c.classification,c.reason,w.updated_at
      FROM knowledge_weknora_documents w LEFT JOIN knowledge_product_classifications c ON c.document_id=w.id
      WHERE (c.classification IS NULL OR c.classification='pending') AND NOT EXISTS (SELECT 1 FROM knowledge_migration_documents m JOIN knowledge_documents d ON d.id=m.local_document_id WHERE m.document_id=w.id)
      ORDER BY 10 DESC,1 LIMIT ? OFFSET ?`).all(limit, offset);
    return reply.send({ documents:documents.map((doc:any)=>({...doc,source_locator:publicSourceLocation(doc.source_locator)})), page: { limit, offset } });
  });
  app.get("/api/knowledge/product-classifications/report", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin || !knowledgeUserEnabled(request.user.id)) return reply.status(403).send({ error: "Authorized administrator access is required" });
    const query = request.query as Record<string, unknown>;
    const limit = parseBoundedInt(query.limit, 50, 1, 200), offset = parseBoundedInt(query.offset, 0, 0, 1000000);
    const store = getKnowledgeStore();
    const sources = `SELECT d.id,d.title,d.project_id,'relay_local' AS provider,d.lifecycle AS publication_status
      FROM knowledge_documents d WHERE d.kind='product_document'
      UNION ALL SELECT w.id,w.title,w.project_id,'weknora',w.status FROM knowledge_weknora_documents w
      WHERE NOT EXISTS (SELECT 1 FROM knowledge_migration_documents m JOIN knowledge_documents d ON d.id=m.local_document_id WHERE m.document_id=w.id)`;
    const from = `FROM (${sources}) source LEFT JOIN knowledge_product_classifications c ON c.document_id=source.id`;
    const summaryOnly = parseBoolean(query.summaryOnly);
    const statements: KnowledgeReadStatement[] = [
      { sql: `SELECT COUNT(*) AS total,
        SUM(CASE WHEN c.classification IS NULL OR c.classification='pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN c.classification='product' THEN 1 ELSE 0 END) AS product,
        SUM(CASE WHEN c.classification='project' THEN 1 ELSE 0 END) AS project ${from}`, mode: "get" },
    ];
    if (!summaryOnly) statements.push({ sql: `WITH page AS MATERIALIZED (SELECT source.id,source.title,source.project_id,source.provider,source.publication_status,
        COALESCE(c.classification,'pending') AS classification,c.reviewed_by,c.reason,c.updated_at AS classified_at ${from}
        ORDER BY CASE WHEN c.classification IS NULL OR c.classification='pending' THEN 0 ELSE 1 END,source.title,source.id LIMIT ? OFFSET ?)
        SELECT page.id,page.title,CASE WHEN page.provider='relay_local' THEN COALESCE(page.project_id,(SELECT s.source_project_id FROM knowledge_scope_bindings s WHERE s.document_id=page.id AND s.source_project_id IS NOT NULL ORDER BY s.updated_at DESC LIMIT 1)) ELSE page.project_id END AS project_id,
          page.provider,page.publication_status,page.classification,page.reviewed_by,page.reason,page.classified_at FROM page
        ORDER BY CASE WHEN page.classification='pending' THEN 0 ELSE 1 END,page.title,page.id`, params: [limit, offset], mode: "all" });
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
      const classification=store.db.prepare("SELECT classification FROM knowledge_product_classifications WHERE document_id=?").get(id) as {classification:string}|undefined;
      return !classification || classification.classification === "pending";
    };
    if (!pending()) return reply.status(404).send({error:"Document is not awaiting classification"});
    const local=store.db.prepare("SELECT title,body,project_id FROM knowledge_documents WHERE id=? AND kind='product_document'").get(id) as {title:string;body:string;project_id?:string}|undefined;
    let body:string, title:string, sourceProjectId:string|undefined;
    if (local) { body=local.body; title=local.title; sourceProjectId=local.project_id; }
    else {
      const engineRow=store.db.prepare("SELECT * FROM knowledge_weknora_documents WHERE id=? AND NOT EXISTS (SELECT 1 FROM knowledge_migration_documents m JOIN knowledge_documents d ON d.id=m.local_document_id WHERE m.document_id=knowledge_weknora_documents.id)").get(id) as KnowledgeRow|undefined;
      if (!engineRow) return reply.status(404).send({error:"Document not found"});
      try {
        const control=managedControlPlane(store);
        if (engineRow.status !== "published" || !engineRow.upstream_verified_at || engineRow.external_knowledge_base_id !== control.knowledgeBaseId) throw new Error("Source is not verified");
        const allowed=JSON.parse(String(engineRow.external_chunk_ids_json));
        if (!Array.isArray(allowed) || allowed.some(chunk=>typeof chunk!=="string")) throw new Error("Source mapping is invalid");
        const externalId=String(engineRow.external_document_id);
        const document=await control.client.readDocument(externalId,{expectedNormalizedSha256:String(engineRow.normalized_content_sha256)});
        if (document.documentId!==externalId || document.parseStatus!=="completed" || !document.chunks.length || document.chunks.some(chunk=>chunk.documentId!==externalId || !allowed.includes(chunk.chunkId) || chunk.isEnabled===false || (chunk.indexStatus && chunk.indexStatus!=="ready"))) throw new Error("Source is not verified");
        const current=store.db.prepare("SELECT * FROM knowledge_weknora_documents WHERE id=?").get(id) as KnowledgeRow|undefined;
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
    const local = store.db.prepare(`SELECT COALESCE(d.project_id,(SELECT s.source_project_id FROM knowledge_scope_bindings s WHERE s.document_id=d.id AND s.source_project_id IS NOT NULL ORDER BY s.updated_at DESC LIMIT 1)) AS project_id FROM knowledge_documents d WHERE d.id=? AND d.kind='product_document'`).get(id) as { project_id?: string } | undefined;
    const engine = !local ? store.db.prepare(`SELECT w.project_id FROM knowledge_weknora_documents w WHERE w.id=? AND NOT EXISTS (SELECT 1 FROM knowledge_migration_documents m JOIN knowledge_documents d ON d.id=m.local_document_id WHERE m.document_id=w.id)`).get(id) as {project_id?:string}|undefined : undefined;
    const row = local ?? engine;
    if (!row) return reply.status(404).send({ error: "Product document not found" });
    const existing = store.db.prepare("SELECT classification FROM knowledge_product_classifications WHERE document_id=?").get(id) as {classification:string} | undefined;
    if (existing && existing.classification !== "pending") return reply.status(409).send({ error: "Document has already been classified" });
    if (body.data.classification === "project" && !row.project_id) return reply.status(400).send({ error: "Project material requires a source project" });
    const now = new Date().toISOString();
    store.db.transaction(() => {
      if (body.data.classification === "project" && local) {
        store.db.prepare("UPDATE knowledge_documents SET project_id=? WHERE id=?").run(row.project_id,id);
        store.db.prepare("UPDATE knowledge_scope_bindings SET visibility='project',source_project_id=? WHERE document_id=?").run(row.project_id,id);
      }
      store.db.prepare("INSERT INTO knowledge_product_classifications(document_id,classification,reviewed_by,reason,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(document_id) DO UPDATE SET classification=excluded.classification,reviewed_by=excluded.reviewed_by,reason=excluded.reason,updated_at=excluded.updated_at").run(id, body.data.classification, request.user.id, body.data.reason, now);
      store.audit({ actorId: request.user.id, projectId: row.project_id, action: "knowledge.product.classified", entityType: "product_document", entityId: id, details: { classification: body.data.classification } });
    })();
    return reply.send({ ok: true, id, classification: body.data.classification });
  });
}
