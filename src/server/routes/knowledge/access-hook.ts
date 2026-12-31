import { wikiPageVisible, wikiSourcesVisible } from "../../../knowledge/wiki-access.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { knowledgeUserEnabled, canReadProject } from "./access.js";
import { queryValue, type KnowledgeRow } from "./http.js";
import { type FastifyInstance } from "fastify";

export function registerAccessHook(app: FastifyInstance) {
  app.addHook("preHandler", async (request, reply) => {
    const path = request.routeOptions.url ?? request.url.split("?")[0];
    const productRoute = /^\/api\/knowledge\/(?:search$|product-docs(?:\/|$)|product-documents(?:\/|$)|product-topics(?:\/|$)|product-topic-bindings(?:\/|$)|weknora(?:\/|$))/.test(path);
    if (request.user && productRoute && !knowledgeUserEnabled(request.user.id)) {
      return reply.status(403).send({ error: "Product Knowledge and general Memory access is disabled for this user" });
    }
    if (request.user && !request.user.isAdmin && (/^\/api\/knowledge\/operations(?:\/|$)/.test(path) || /^\/api\/knowledge\/weknora(?:\/|$)/.test(path) || path === "/api/knowledge/ingest-runs")) {
      return reply.status(403).send({ error:"Administrator access is required" });
    }
    if (request.user && !request.user.isAdmin && (/^\/api\/knowledge\/product-documents\/imports(?:\/|$)/.test(path) || path === "/api/knowledge/ingest-jobs/:id")) return reply.status(403).send({error:"Administrator access is required"});
    if (request.user && /^\/api\/knowledge\/wiki(?:\/|$)/.test(path)) {
      const query = (request.query ?? {}) as Record<string, unknown>;
      const body = (request.body && typeof request.body === "object" ? request.body : {}) as Record<string, unknown>;
      const projectId = queryValue(query, "projectId") ?? (typeof body.projectId === "string" ? body.projectId : undefined);
      const canProduct = knowledgeUserEnabled(request.user.id);
      if (projectId && !canReadProject(request.user.id, projectId)) return reply.status(403).send({ error: "Project access denied" });
      if (!projectId && !canProduct) return reply.status(403).send({ error: "Product Knowledge access denied" });
      const store = getKnowledgeStore(), params = request.params as Record<string, unknown>;
      const id = typeof params?.id === "string" ? params.id : undefined;
      const key = path.endsWith("/resolve") ? queryValue(query, "pageKey") : undefined;
      if (id || key) {
        const row = store.db.prepare(`SELECT id,project_id,source_refs_json FROM knowledge_wiki_pages WHERE ${id ? "id" : "page_key"}=?`).get(id ?? key) as KnowledgeRow | undefined;
        if (!row || !wikiPageVisible(store, row, canProduct, projectId)) return reply.status(404).send({ error: "Wiki page not found" });
      }
      if (path === "/api/knowledge/wiki" && request.method === "POST" && Array.isArray(body.sourceRefs) && !wikiSourcesVisible(store, body.sourceRefs.map(String), projectId, canProduct)) return reply.status(403).send({ error: "Wiki source is unavailable in the selected scope" });
    }
    if (request.user && /^\/api\/knowledge\/candidate-insights\/:id(?:\/|$)/.test(path)) {
      const id = String((request.params as {id:string}).id);
      const row = getKnowledgeStore().db.prepare("SELECT project_id FROM knowledge_candidate_insights WHERE id=?").get(id) as {project_id?:string} | undefined;
      if (!row || (!request.user.isAdmin && (!row.project_id || !canReadProject(request.user.id,row.project_id)))) return reply.status(404).send({ error:"Candidate Insight not found" });
      if (request.method !== "GET" && !request.user.isAdmin) return reply.status(403).send({ error:"Administrator access is required" });
    }
  });
}
