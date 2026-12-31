import { activeWikiService } from "../../../knowledge/engine-service.js";
import { wikiRevisionVisible } from "../../../knowledge/wiki-access.js";
import { attachWikiFigures } from "../../../knowledge/wiki-figures.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { assertCurrentWikiAccess, canReadProject, knowledgeUserEnabled } from "./access.js";
import { sendError, queryValue, parseBoundedInt } from "./http.js";
import { readCancellation } from "./reads.js";
import { type FastifyInstance } from "fastify";
import { z } from "zod";

export function registerWikiPages(app: FastifyInstance) {

  app.post("/api/knowledge/wiki", { onRequest: [app.authenticate] }, async (request, reply) => {
    const body = z.object({ environment: z.string().optional(), pageKey: z.string().min(1).max(300), title: z.string().min(1).max(500), body: z.string().min(1), projectId: z.string().optional(), productVersion: z.string().optional(), topicId: z.string().optional(), topicGroupId: z.string().optional(), supportedVersions: z.array(z.string()).max(20).optional(), solution: z.string().optional(), module: z.string().optional(), sourceRefs: z.array(z.string()).max(100).optional(), reason: z.string().min(1).max(2_000) }).safeParse(request.body ?? {});
    if (!body.success) return reply.status(400).send({ error: "Invalid Wiki page" });
    if (body.data.environment && !body.data.projectId) return reply.status(400).send({ error: "environment requires projectId" });
    try { const page=await activeWikiService(getKnowledgeStore()).create({ actorId: request.user.id, isAdmin: request.user.isAdmin, ...body.data }); assertCurrentWikiAccess(request.user.id,page.id,body.data.projectId,page); return reply.status(201).send({ page }); } catch (error) { return sendError(reply, error, 403); }
  });
  // Resolve only an existing Relay binding. Never discover upstream content from
  // an untrusted link or use the visible list as an authorization decision.
  const assertWikiNavigationScope = (actorId: number, column: "id" | "page_key", identity: string, projectId?: string, environment?: string) => {
    const store = getKnowledgeStore();
    const row = store.db.prepare(`SELECT project_id,environment FROM knowledge_wiki_pages WHERE ${column}=?`).get(identity) as { project_id?: string | null; environment?: string | null } | undefined;
    const global = Boolean(row && row.project_id == null && row.environment == null);
    if (!row) throw new Error("Wiki page not found in the selected scope");
    if (!projectId && !environment) {
      if (!global) throw new Error("Wiki page not found in the selected scope");
      return;
    }
    if (!projectId || !canReadProject(actorId, projectId)) throw new Error("Wiki page not found in the selected scope");
    if (!global && (row.project_id !== projectId || (row.environment ?? undefined) !== environment)) throw new Error("Wiki page not found in the selected scope");
  };
  app.get("/api/knowledge/wiki/resolve", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = z.object({ pageKey: z.string().min(1).max(300).regex(/^(?:engine-wiki:[a-f0-9]{16}:)?[\p{L}\p{N}_-]+(?:\/[\p{L}\p{N}_-]+)*$/u), projectId: z.string().trim().min(1).optional(), environment: z.string().trim().min(1).optional() }).safeParse(request.query);
    if (!query.success) return reply.status(400).send({ error: "A valid Wiki key is required" });
    if (query.data.environment && !query.data.projectId) return reply.status(400).send({ error: "environment requires projectId" });
    const read = readCancellation(reply);
    try {
      const input = { actorId: request.user.id, isAdmin: request.user.isAdmin, ...query.data, signal: read.signal };
      assertWikiNavigationScope(input.actorId, "page_key", input.pageKey, input.projectId, input.environment);
      const page = await activeWikiService(getKnowledgeStore()).getByKey(input);
      read.signal.throwIfAborted();
      assertWikiNavigationScope(input.actorId, "page_key", input.pageKey, input.projectId, input.environment);
      assertCurrentWikiAccess(input.actorId,page.id,input.projectId,page);
      if (knowledgeUserEnabled(request.user.id)) attachWikiFigures(getKnowledgeStore(), page);
      return reply.send({ page });
    } catch (error) { if (!read.signal.aborted) return sendError(reply, error, 404); }
    finally { read.dispose(); }
  });
  app.get("/api/knowledge/wiki/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const id = String((request.params as { id: string }).id);
    const projectId = queryValue(query, "projectId");
    const environment = queryValue(query, "environment");
    if (environment && !projectId) return reply.status(400).send({ error: "environment requires projectId" });
    const read = readCancellation(reply);
    try {
      assertWikiNavigationScope(request.user.id, "id", id, projectId, environment);
      const page = await activeWikiService(getKnowledgeStore()).get({ actorId: request.user.id, isAdmin: request.user.isAdmin, id, projectId, environment, signal: read.signal });
      read.signal.throwIfAborted();
      assertWikiNavigationScope(request.user.id, "id", id, projectId, environment);
      assertCurrentWikiAccess(request.user.id,page.id,projectId,page);
      if (knowledgeUserEnabled(request.user.id)) attachWikiFigures(getKnowledgeStore(), page);
      return reply.send({ page });
    } catch (error) { if (!read.signal.aborted) return sendError(reply, error, 404); }
    finally { read.dispose(); }
  });
  app.patch("/api/knowledge/wiki/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    const body = z.object({ projectId: z.string().optional(), environment: z.string().optional(), title: z.string().min(1).max(500).optional(), body: z.string().min(1).optional(), reason: z.string().min(1).max(2_000) }).safeParse(request.body ?? {});
    if (!body.success) return reply.status(400).send({ error: "Invalid Wiki edit" });
    if (body.data.environment && !body.data.projectId) return reply.status(400).send({ error: "environment requires projectId" });
    try { const page=await activeWikiService(getKnowledgeStore()).edit({ actorId: request.user.id, isAdmin: request.user.isAdmin, id: String((request.params as { id: string }).id), ...body.data }); assertCurrentWikiAccess(request.user.id,page.id,body.data.projectId,page); return reply.send({page}); } catch (error) { return sendError(reply, error, 403); }
  });
  for (const action of ["publish", "deprecate"] as const) {
    app.post(`/api/knowledge/wiki/:id/${action}`, { onRequest: [app.authenticate] }, async (request, reply) => {
      const body = z.object({ projectId: z.string().optional(), environment: z.string().optional(), reason: z.string().min(1).max(2_000) }).safeParse(request.body ?? {});
      if (!body.success) return reply.status(400).send({ error: "A reason is required" });
      if (body.data.environment && !body.data.projectId) return reply.status(400).send({ error: "environment requires projectId" });
      const service = activeWikiService(getKnowledgeStore());
      try {
        const id = String((request.params as { id: string }).id);
        const input = { actorId: request.user.id, isAdmin: request.user.isAdmin, id, ...body.data };
        const page=action === "publish" ? await service.publish(input) : await service.deprecate(input);
        assertCurrentWikiAccess(request.user.id,id,body.data.projectId,page);
        return reply.send({ page });
      } catch (error) { return sendError(reply, error, 403); }
    });
  }
  app.get("/api/knowledge/wiki/:id/revisions", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const projectId = queryValue(query, "projectId");
    const environment = queryValue(query, "environment");
    if (environment && !projectId) return reply.status(400).send({ error: "environment requires projectId" });
    try {
      const id=String((request.params as {id:string}).id), store=getKnowledgeStore();
      const all=await activeWikiService(store).listRevisions({ actorId:request.user.id,isAdmin:request.user.isAdmin,id,projectId,environment });
      assertCurrentWikiAccess(request.user.id,id,projectId);
      const revisions=all.filter(revision=>wikiRevisionVisible(store,id,revision.revision,knowledgeUserEnabled(request.user.id),projectId));
      return reply.send({ revisions, restrictedHistory:revisions.length!==all.length });
    } catch (error) { return sendError(reply, error, 404); }
  });
  app.get("/api/knowledge/wiki/:id/diff", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const projectId = queryValue(query, "projectId");
    const environment = queryValue(query, "environment");
    if (environment && !projectId) return reply.status(400).send({ error: "environment requires projectId" });
    try {
      const id=String((request.params as {id:string}).id),store=getKnowledgeStore(),fromRevision=parseBoundedInt(query.fromRevision,1,1,1_000_000),toRevision=parseBoundedInt(query.toRevision,1,1,1_000_000);
      const check=()=>{ assertCurrentWikiAccess(request.user.id,id,projectId); if (![fromRevision,toRevision].every(rev=>wikiRevisionVisible(store,id,rev,knowledgeUserEnabled(request.user.id),projectId))) throw new Error("Wiki revision source provenance is unavailable or access denied"); };
      check(); const diff=await activeWikiService(store).diffRevisions({actorId:request.user.id,isAdmin:request.user.isAdmin,id,projectId,environment,fromRevision,toRevision}); check();
      return reply.send({diff});
    } catch (error) { return sendError(reply, error, 404); }
  });
  app.post("/api/knowledge/wiki/:id/rollback", { onRequest: [app.authenticate] }, async (request, reply) => {
    const body = z.object({ projectId: z.string().optional(), environment: z.string().optional(), revision: z.number().int().positive(), reason: z.string().min(1).max(2_000) }).safeParse(request.body ?? {});
    if (!body.success) return reply.status(400).send({ error: "Invalid Wiki rollback" });
    if (body.data.environment && !body.data.projectId) return reply.status(400).send({ error: "environment requires projectId" });
    try {
      const id=String((request.params as {id:string}).id),store=getKnowledgeStore();
      assertCurrentWikiAccess(request.user.id,id,body.data.projectId);
      if(!wikiRevisionVisible(store,id,body.data.revision,knowledgeUserEnabled(request.user.id),body.data.projectId)) throw new Error("Wiki revision source provenance is unavailable or access denied");
      const page=await activeWikiService(store).rollback({actorId:request.user.id,isAdmin:request.user.isAdmin,id,...body.data});
      assertCurrentWikiAccess(request.user.id,id,body.data.projectId,page); return reply.send({page});
    } catch (error) { return sendError(reply, error, 403); }
  });
}
