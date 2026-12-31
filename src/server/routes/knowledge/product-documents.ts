import { visibleVersion } from "../../../knowledge/product-version-queries.js";
import { catalogQueries } from "../../../knowledge/catalog-queries.js";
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
    const limit = parseBoundedInt(query.limit, 100, 1, 500); const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
    const countOnly = parseBoolean(query.countOnly);
    const {catalog, page} = catalogQueries({
      product: queryValue(query, "product"),
      sampleManagerVersion: queryValue(query, "sampleManagerVersion"),
      solution: queryValue(query, "solution"),
      module: queryValue(query, "module"),
      documentType: queryValue(query, "documentType"),
      language: queryValue(query, "language"),
      authority: queryValue(query, "authority"),
      documentFamilyId: queryValue(query, "documentFamilyId"),
      status: queryValue(query, "status"),
      sort: queryValue(query, "sort"),
      order: queryValue(query, "order"),
    }, limit, offset, countOnly);
    let ids: unknown[] | undefined;
    if (search) {
      // Only read metadata until after filtering. Search the same sanitized source
      // shown in the UI and apply the same IDs to the total and the selected page.
      const [matches] = await knowledgeRead(reply, store, [catalog]) as [KnowledgeRow[]];
      const needle = search.toLowerCase();
      ids = matches.filter(row => matchesCatalogText(row, needle)).map(row => row.id);
    }
    const statements = page(ids);
    const [total, resultRows] = await knowledgeRead(reply, store, statements) as [{ count?: number }, KnowledgeRow[] | undefined];
    if (!knowledgeUserEnabled(request.user.id)) return reply.status(403).send({ error: "Product Knowledge access denied" });
    const rows = (resultRows ?? []).filter(row => Boolean(visibleVersion(store, row.id)));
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
