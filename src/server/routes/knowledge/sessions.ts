import { validateIntentEnvelope, WorkSessionService } from "../../../knowledge/work-session.js";
import { db } from "../../db/index.js";
import { users } from "../../db/schema.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { resolveProject } from "./access.js";
import { sendError, parseBoundedInt } from "./http.js";
import { eq } from "drizzle-orm";
import { type FastifyInstance } from "fastify";
import { z } from "zod";

export function scopedWorkSessions(store = getKnowledgeStore()): WorkSessionService {
  return new WorkSessionService(store, undefined, (actorId, projectId) => { resolveProject(actorId, projectId); }, (actorId) => {
    const actor = db.select({ isAdmin: users.isAdmin, status: users.accountStatus }).from(users).where(eq(users.id, actorId)).get();
    return actor?.status === "active" && Boolean(actor.isAdmin);
  });
}

export function registerSessions(app: FastifyInstance) {

  // Integrated Knowledge control-plane endpoints (#44-#56). These are
  // additive and deliberately return safe metadata only.
  app.post("/api/knowledge/sessions", { onRequest: [app.authenticate] }, async (request, reply) => {
    const body = z.object({ idempotencyKey: z.string().trim().min(1).max(300), intent: z.unknown(), summary: z.string().max(8_000).optional() }).safeParse(request.body ?? {});
    if (!body.success) return reply.status(400).send({ error: "Invalid Work Session request", details: body.error.issues });
    try {
      const intent = validateIntentEnvelope({ ...(body.data.intent as Record<string, unknown>), actorId: request.user.id });
      const { store, projectId } = resolveProject(request.user.id, intent.projectId);
      const session = scopedWorkSessions(store).open({ actorId: request.user.id, idempotencyKey: body.data.idempotencyKey, intent: { ...intent, projectId }, summary: body.data.summary });
      // Replays must still belong to a project the caller currently owns.
      if (session.projectId !== projectId) resolveProject(request.user.id, session.projectId);
      return reply.status(201).send({ session });
    } catch (error) { return sendError(reply, error, 403); }
  });
  app.get("/api/knowledge/sessions", { onRequest: [app.authenticate] }, async (request, reply) => {
    const limit = parseBoundedInt((request.query as Record<string, unknown>).limit, 50, 1, 200); const sessions = scopedWorkSessions().list({ actorId: request.user.id, limit }); return reply.send({ sessions });
  });
  app.get("/api/knowledge/sessions/:id", { onRequest: [app.authenticate] }, async (request, reply) => { try { const session = scopedWorkSessions().get({ actorId: request.user.id, sessionId: String((request.params as { id: string }).id) }); return reply.send({ session }); } catch (error) { return sendError(reply, error, 404); } });
  app.patch("/api/knowledge/sessions/:id", { onRequest: [app.authenticate] }, async (request, reply) => { const body = z.object({ idempotencyKey: z.string().trim().max(300).optional(), patch: z.record(z.unknown()) }).safeParse(request.body ?? {}); if (!body.success) return reply.status(400).send({ error: "Invalid Work Session update", details: body.error.issues }); try { const session = scopedWorkSessions().update({ actorId: request.user.id, sessionId: String((request.params as { id: string }).id), idempotencyKey: body.data.idempotencyKey, patch: body.data.patch as never }); return reply.send({ session }); } catch (error) { return sendError(reply, error, 403); } });
  app.post("/api/knowledge/sessions/:id/close", { onRequest: [app.authenticate] }, async (request, reply) => { const body = z.object({ idempotencyKey: z.string().trim().max(300).optional(), result: z.object({ summary: z.string().max(8_000).optional(), unknowns: z.array(z.string().max(2_000)).max(100).optional(), acceptanceResults: z.record(z.union([z.boolean(), z.string().max(500)])).optional() }).optional() }).safeParse(request.body ?? {}); if (!body.success) return reply.status(400).send({ error: "Invalid Work Session close", details: body.error.issues }); try { const session = scopedWorkSessions().close({ actorId: request.user.id, sessionId: String((request.params as { id: string }).id), idempotencyKey: body.data.idempotencyKey, result: body.data.result }); return reply.send({ session }); } catch (error) { return sendError(reply, error, 403); } });
  app.get("/api/knowledge/sessions/:id/summary", { onRequest: [app.authenticate] }, async (request, reply) => {
    try { const query=request.query as Record<string,unknown>; return reply.send(scopedWorkSessions().summarize({actorId:request.user.id,sessionId:String((request.params as {id:string}).id),limit:parseBoundedInt(query.limit,50,1,200),offset:parseBoundedInt(query.offset,0,0,1000000)})); }
    catch(error){return sendError(reply,error,404);}
  });
  app.get("/api/knowledge/sessions/:id/events", { onRequest: [app.authenticate] }, async (request, reply) => { try { const query=request.query as Record<string,unknown>; const summary=scopedWorkSessions().summarize({ actorId: request.user.id, sessionId: String((request.params as { id: string }).id),limit:parseBoundedInt(query.limit,50,1,200),offset:parseBoundedInt(query.offset,0,0,1000000) }); return reply.send({ events:summary.events,pagination:summary.pagination.events }); } catch (error) { return sendError(reply, error, 404); } });
}
