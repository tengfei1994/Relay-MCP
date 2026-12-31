import { intakeOverview, configureIntake, intakeBinding, intakeStore } from "../../../knowledge/intake-settings.js";
import { scanMemory, queueMemory } from "../../../knowledge/memory-intake.js";
import { scanVision, queueVision } from "../../../knowledge/vision-queue.js";
import { intakeAccess } from "../../intake-access.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { sendError } from "./http.js";
import { type FastifyInstance } from "fastify";
import { z } from "zod";

export function registerIntake(app: FastifyInstance) {

  app.get("/api/knowledge/operations/intake", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!intakeAccess.isAdmin(request.user.id)) return reply.status(403).send({error:"Administrator access is required"});
    return reply.header("Cache-Control","no-store").send(intakeOverview(getKnowledgeStore()));
  });
  app.put("/api/knowledge/operations/intake", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!intakeAccess.isAdmin(request.user.id)) return reply.status(403).send({error:"Administrator access is required"});
    const assignment = z.object({purpose:z.enum(["candidate_llm","vision_llm"]),providerId:z.string().trim().min(1).max(200).nullable(),
      automatic:z.boolean()}).strict();
    const body = z.union([
      assignment.extend({confirm:z.literal(true)}),
      z.object({changes:z.array(assignment.extend({generation:z.string().min(1).max(100)})).min(1).max(2),
        confirm:z.literal(true)}).strict(),
    ]).safeParse(request.body);
    if (!body.success) return reply.status(400).send({error:"Confirm the provider and automatic processing settings"});
    const store = getKnowledgeStore();
    try {
      if (!("changes" in body.data)) return reply.send(configureIntake(store,request.user.id,body.data));
      const {changes} = body.data;
      if (new Set(changes.map(c => c.purpose)).size !== changes.length)
        return reply.status(400).send({error:"Choose one model per engine."});
      // Both settings have to match the assignments the administrator reviewed.
      const bindings = store.db.transaction(() => {
        if (changes.some(c => c.generation !== intakeBinding(store,c.purpose).generation)) return undefined;
        return changes.map(c => configureIntake(store,request.user.id,c));
      }).immediate();
      if (!bindings) return reply.status(409).send({error:"An assignment changed. Review the current settings and try again."});
      return reply.send({bindings});
    }
    catch (error) { return sendError(reply,error,400); }
  });
  const selection = z.object({source:z.enum(["legacy","observations","images"]),projectId:z.string().trim().min(1).max(200).optional(),
    limit:z.number().int().min(1).max(25),version:z.string().trim().min(1).max(100).optional(),retryFailed:z.boolean().optional()}).strict();
  for (const step of ["preview","queue"] as const) {
    app.post(`/api/knowledge/operations/intake/${step}`, { onRequest: [app.authenticate] }, async (request, reply) => {
      const actor = request.user.id;
      if (!intakeAccess.isAdmin(actor)) return reply.status(403).send({error:"Administrator access is required"});
      const body = z.object({selection,token:z.string().regex(/^[0-9a-f]{64}$/).optional(),confirm:z.literal(true).optional()}).strict().safeParse(request.body);
      if (!body.success) return reply.status(400).send({error:"Invalid batch selection"});
      const {selection:query,token,confirm} = body.data;
      const images = query.source === "images";
      if (images ? !!query.projectId : !!query.version) return reply.status(400).send({error:"Invalid scope for this source"});
      if (query.projectId && !intakeAccess.canRead(actor,query.projectId)) return reply.status(403).send({error:"Project access is required"});
      const store = intakeStore(getKnowledgeStore(),intakeAccess);
      reply.header("Cache-Control","no-store");
      try {
        if (step==="preview") return reply.send((images ? scanVision : scanMemory)(store,actor,query));
        if (!confirm || !token) return reply.status(400).send({error:"Preview and confirm the batch first"});
        return reply.status(202).send((images ? queueVision : queueMemory)(store,actor,query,token));
      } catch (error) { return sendError(reply,error,409); }
    });
  }
}
