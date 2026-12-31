import { countVersions, recentDiffs, visibleVersion, versionPage } from "../../../knowledge/product-version-queries.js";
import { MigrationController } from "../../../knowledge/migration-control.js";
import { assertProductScope, productCatalogVisibility, diffProductBackend } from "../../../knowledge/product-backend.js";
import { searchPublicProductChunks } from "../../../knowledge/product-search-v2.js";
import { WeKnoraError } from "../../../knowledge/weknora.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { knowledgeReadAllowed, knowledgeUserEnabled } from "./access.js";
import { parseBoundedInt, sendError, queryValue, safeRows } from "./http.js";
import { type FastifyInstance } from "fastify";

export function registerVersions(app: FastifyInstance) {
  app.get("/api/knowledge/product-documents/versions", { onRequest: [app.authenticate] }, async (_request, reply) => {
    const store = getKnowledgeStore();
    const query = _request.query as Record<string, unknown>; const limit = parseBoundedInt(query.limit, 100, 1, 500); const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
    const requestedProject: string | undefined = undefined, requestedEnvironment: string | undefined = undefined;
    if (requestedEnvironment && !requestedProject) return reply.status(400).send({ error: "environment requires projectId" });
    let provider: "relay_local" | "weknora", params: unknown[];
    try {
      provider = new MigrationController(store).activeProductProvider();
      if (provider === "relay_local") {
        if (!_request.user.isAdmin && !knowledgeReadAllowed(store, _request.user.id)) throw new Error("Knowledge access denied");
        assertProductScope(store, { userId: _request.user.id, isAdmin: _request.user.isAdmin, projectId: requestedProject, environment: requestedEnvironment });
        params = [];
      } else {
        const visibility = await productCatalogVisibility(store, { userId: _request.user.id, isAdmin: _request.user.isAdmin, projectId: requestedProject, environment: requestedEnvironment });
        params = [JSON.stringify(visibility.documents)];
      }
    } catch (error) { return sendError(reply, error, error instanceof WeKnoraError ? 503 : 403); }
    const {rows, total} = versionPage(store, provider, params, limit, offset);
    return reply.send({ versions: rows, page: { limit, offset, total: Number(total.count ?? 0) } });
  });

  app.get("/api/knowledge/product-documents/diffs", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>; const requestedProject: string | undefined = undefined; const requestedEnvironment: string | undefined = undefined; const left = queryValue(query, "left"); const right = queryValue(query, "right"); const store = getKnowledgeStore();
    if (requestedProject && !request.user.isAdmin && !store.canRead(request.user.id, requestedProject)) return reply.status(403).send({ error: "Knowledge access denied" });
    if (!requestedProject && requestedEnvironment) return reply.status(400).send({ error: "environment requires projectId" });
    if (left && right) {
      const exists = countVersions(store, left, right);
      if (Number(exists.count) !== 2) return reply.status(404).send({ error: "Product document not found" });
      try {const diff=await diffProductBackend(store,{leftId:left,rightId:right,userId:request.user.id,isAdmin:false}); if(!knowledgeUserEnabled(request.user.id))return reply.status(403).send({error:"Product Knowledge access denied"}); return reply.send({diff});}catch(error){return sendError(reply,error,error instanceof WeKnoraError?503:404);}
    }
    const limit = parseBoundedInt(query.limit, 100, 1, 500); const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
    const rows = recentDiffs(store, limit, offset).flatMap((row: any) => {
      const allowed=(id:string)=>Boolean(visibleVersion(store, id));
      if(!allowed(row.document_id)||!allowed(row.against_document_id))return [];
      const {report_json,...metadata}=row;
      return [{...metadata,...(new MigrationController(store).activeProductProvider()==="relay_local"?{report:safeRows(()=>JSON.parse(String(report_json)),undefined)}:{requiresRefresh:true})}];
    });
    return reply.send({ diffs: rows, page: { limit, offset, total: rows.length } });
  });

  app.get("/api/knowledge/product-documents/search", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>; const value = (key: string) => queryValue(query, key), q = value("q") ?? value("query");
    if (!q) return reply.send({ query: "", results: [], page: { limit: 0, offset: 0, total: 0 } });
    const limit = parseBoundedInt(query.limit, 50, 1, 100), offset = parseBoundedInt(query.offset, 0, 0, 1000000);
    try {
      const found = await searchPublicProductChunks(getKnowledgeStore(), { query: q, productVersion: value("sampleManagerVersion") ?? value("productVersion"), solution: value("solution"), module: value("module"), language: value("language"), limit: Math.min(100, limit + offset) });
      if (!knowledgeUserEnabled(request.user.id)) return reply.status(403).send({ error: "Product Knowledge access denied" });
      const results = found.references.slice(offset, offset + limit).map(reference => ({ ...reference, id: reference.documentId, kind: "product_document", summary: reference.snippet, sampleManagerVersion: reference.version }));
      return reply.send({ query: q, results, page: { limit, offset, total: found.references.length } });
    } catch (error) { return sendError(reply, error, 503); }
  });
}
