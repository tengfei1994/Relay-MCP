import { intakeBinding } from "../../../knowledge/intake-settings.js";
import { MigrationController } from "../../../knowledge/migration-control.js";
import { listEngineProductBackend } from "../../../knowledge/product-backend.js";
import { previewProductImage } from "../../../knowledge/product-image-delivery.js";
import { describeProductImage } from "../../../knowledge/product-image-vision.js";
import { readPublicProduct } from "../../../knowledge/product-search-v2.js";
import { matchesCatalogText } from "../../../knowledge/source-display.js";
import { WeKnoraError } from "../../../knowledge/weknora.js";
import { db } from "../../db/index.js";
import { users } from "../../db/schema.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { type KnowledgeReadStatement } from "../../knowledge-read-worker.js";
import { knowledgeUserEnabled } from "./access.js";
import { queryValue, parseBoundedInt, parseBoolean, type KnowledgeRow, sendError } from "./http.js";
import { safeDocument } from "./projection.js";
import { managedProviderRegistry } from "./provider-access.js";
import { knowledgeRead } from "./reads.js";
import { eq } from "drizzle-orm";
import { type FastifyInstance } from "fastify";
import { z } from "zod";

export function registerProductDocuments(app: FastifyInstance) {

  // Stable Product Knowledge API names. Keep /product-docs above as a
  // backwards-compatible alias for existing clients.
  app.get("/api/knowledge/product-documents", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>; const store = getKnowledgeStore();
    const search = queryValue(query, "q")?.trim();
    if(new MigrationController(store).activeProductProvider()==="weknora") {
      const value=(key:string)=>queryValue(query,key),limit=parseBoundedInt(query.limit,100,1,500),offset=parseBoundedInt(query.offset,0,0,1_000_000);
      return reply.send(await listEngineProductBackend(store,{userId:request.user.id,isAdmin:false,query:search,sampleManagerVersion:value("sampleManagerVersion"),product:value("product"),solution:value("solution"),module:value("module"),documentType:value("documentType"),language:value("language"),authority:value("authority"),status:value("status"),limit,offset}));
    }
    const limit = parseBoundedInt(query.limit, 100, 1, 500); const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000); const params: unknown[] = []; const where = ["d.kind='product_document'", "d.lifecycle IN ('approved','verified')"];
    const filters: Array<[string, string]> = [["d.project_name_snapshot", "product"], ["d.samplemanager_version", "sampleManagerVersion"], ["d.solution", "solution"], ["d.module", "module"], ["p.document_type", "documentType"], ["p.language", "language"], ["p.authority", "authority"], ["p.document_family_id", "documentFamilyId"]];
    for (const [column, key] of filters) { const value = queryValue(query, key); if (value) { where.push(`${column} = ?`); params.push(value); } }
    const status = queryValue(query, "status"); if (status) { where.push("d.lifecycle = ?"); params.push(status); }
    where.push("EXISTS (SELECT 1 FROM knowledge_product_classifications pc WHERE pc.document_id=d.id AND pc.classification='product')");
    const sortColumn = ({ updatedAt: "d.updated_at", title: "d.title", version: "p.version", sourcePath: "p.source_path" } as Record<string, string>)[queryValue(query, "sort") ?? "updatedAt"] ?? "d.updated_at";
    const order = String(queryValue(query, "order") ?? "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
    const countOnly = parseBoolean(query.countOnly);
    if (search) {
      // Only read metadata until after filtering. Search the same sanitized source
      // shown in the UI and apply the same IDs to the total and the selected page.
      const [catalog] = await knowledgeRead(reply, store, [{
        sql: `SELECT d.id, d.title, p.source_path, d.source_locator FROM knowledge_documents d
              JOIN knowledge_product_documents p ON p.id=d.id WHERE ${where.join(" AND ")}`,
        params, mode: "all",
      }]) as [KnowledgeRow[]];
      const needle = search.toLowerCase();
      const ids = catalog.filter(row => matchesCatalogText(row, needle)).map(row => row.id);
      where.push("d.id IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(ids));
    }
    const statements: KnowledgeReadStatement[] = [
      { sql: `SELECT COUNT(*) AS count FROM knowledge_documents d JOIN knowledge_product_documents p ON p.id=d.id WHERE ${where.join(" AND ")}`, params, mode: "get" },
    ];
    if (!countOnly) statements.push({ sql: `SELECT d.id,d.title,d.body,d.lifecycle,d.project_id,d.project_name_snapshot,d.samplemanager_version,d.solution,d.module,d.environment,d.source_locator,d.source_commit,d.source_sha256,d.created_at,d.updated_at,p.document_family_id,p.document_type,p.language,p.authority,p.source_path,p.version,p.metadata_json,p.diff_review_status,p.diff_reviewed_at,p.topic_group_id,p.engine_external_document_id,p.engine_knowledge_base_id,p.engine_chunk_ids_json,p.engine_status,p.engine_parse_status,p.engine_verified_at,p.engine_model_provenance_json,p.engine_failure_code,p.engine_failure_message,p.engine_attempt_count,p.engine_published_at,p.engine_deprecated_at,p.engine_updated_at,(SELECT COUNT(*) FROM knowledge_chunks c WHERE c.document_id=d.id) AS chunk_count FROM knowledge_documents d JOIN knowledge_product_documents p ON p.id=d.id WHERE ${where.join(" AND ")} ORDER BY ${sortColumn} ${order} LIMIT ? OFFSET ?`, params: [...params, limit, offset], mode: "all" });
    const [total, resultRows] = await knowledgeRead(reply, store, statements) as [{ count?: number }, KnowledgeRow[] | undefined];
    if (!knowledgeUserEnabled(request.user.id)) return reply.status(403).send({ error: "Product Knowledge access denied" });
    const rows = (resultRows ?? []).filter(row => Boolean(store.db.prepare("SELECT 1 FROM knowledge_documents d JOIN knowledge_product_classifications c ON c.document_id=d.id WHERE d.id=? AND d.lifecycle IN ('approved','verified') AND c.classification='product'").get(row.id)));
    return reply.send({ documents: rows.map((row) => ({ ...safeDocument(row, false, undefined, store.getScopeBinding(String(row.id))), chunkCount: Number(row.chunk_count ?? 0), lastIndexedAt: row.updated_at })), page: { limit, offset, total: Number(total.count ?? 0) } });
  });

  app.get("/api/knowledge/product-documents/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    try {
      const query = request.query as Record<string,unknown>;
      const document=await readPublicProduct(getKnowledgeStore(),{documentId:String((request.params as {id:string}).id),chunkId:queryValue(query,"chunkId"),
        imageMode: query.imageMode === "refs" ? "refs" : undefined, imageOffset: parseBoundedInt(query.imageOffset,0,0,10000) });
      if (!knowledgeUserEnabled(request.user.id)) return reply.status(403).send({ error: "Product Knowledge access denied" });
      return reply.send({document,sections:[]});
    }catch(error){return sendError(reply,error,error instanceof WeKnoraError?503:404);}
  });

  app.get("/api/knowledge/product-documents/:id/images/:imageId/preview", { onRequest: [app.authenticate] }, async (request, reply) => {
    const { id, imageId } = request.params as { id: string; imageId: string };
    const store = getKnowledgeStore();
    try {
      const doc = await readPublicProduct(store, { documentId: id, imageMode: "refs", imageIds: [imageId] });
      const preview = await previewProductImage(store, doc);
      if (!knowledgeUserEnabled(request.user.id)) return reply.status(403).send({ error: "Product Knowledge access denied" });
      return reply.header("Cache-Control","private, no-store").type(preview.mimeType).send(Buffer.from(preview.data,"base64"));
    } catch { return reply.status(404).send({ error: "Image preview unavailable" }); }
  });

  app.post("/api/knowledge/product-documents/:id/images/:imageId/describe", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const body = z.object({ providerId: z.string().trim().min(1).max(200).optional() }).strict().safeParse(request.body ?? {});
    if (!body.success) return reply.status(400).send({ error: "A vision provider is required" });
    const { id, imageId } = request.params as { id: string; imageId: string };
    const assertAdmin = () => {
      const actor = db.select({ active: users.accountStatus, admin: users.isAdmin }).from(users).where(eq(users.id, request.user.id)).get();
      if (actor?.active !== "active" || !actor.admin) throw new Error("Administrator access is required");
    };
    const store = getKnowledgeStore();
    try {
      const binding = intakeBinding(store,"vision_llm");
      const providerId = body.data.providerId ?? (binding.ready && binding.providerId);
      if (!providerId) return reply.status(400).send({error:"Select a Vision provider"});
      return reply.header("Cache-Control","no-store").send(await describeProductImage(store, managedProviderRegistry(store),
        { actorId: request.user.id, documentId: id, imageId, providerId, assertAdmin }));
    } catch { return reply.status(409).send({ error: "Unable to describe this image. Check image access and the vision provider." }); }
  });
}
