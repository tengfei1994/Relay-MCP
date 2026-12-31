import { CandidateInsightCompiler } from "../../../knowledge/candidate-insight.js";
import { createCandidateInsightProvider } from "../../../knowledge/candidate-provider.js";
import { CandidateInsightReviewService } from "../../../knowledge/candidate-review.js";
import { enqueueCandidateInsight, getCandidateInsightJob } from "../../../knowledge/candidate-worker.js";
import { CONFIRMED_MEMORY_TYPES } from "../../../knowledge/confirmed-memory.js";
import { EvidenceStore } from "../../../knowledge/evidence-store.js";
import { listLegacyCandidatesForReview, reviewLegacyCandidate } from "../../../knowledge/legacy-candidate-review.js";
import { projectContext } from "../../../knowledge/memory-context.js";
import { proposeGeneralization, searchConfirmedMemories, legacyMemoryReviewQueue, reviewLegacyMemoryScope, getConfirmedMemory, listMemorySubmissions, getMemorySubmission, submitMemory, reviewMemorySubmission } from "../../../knowledge/memory-v2.js";
import { intakeAccess } from "../../intake-access.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { projectMemoryRoutes } from "../project-memory.js";
import { webMemoryAccess, resolveProject, userProjectIds } from "./access.js";
import { sendError, type KnowledgeRow, safeRows, parseBoundedInt, queryValue } from "./http.js";
import { scopedWorkSessions } from "./sessions.js";
import { type FastifyInstance } from "fastify";
import { z } from "zod";

export function registerMemory(app: FastifyInstance) {
  app.post("/api/knowledge/confirmed-memories/:id/generalize", { onRequest:[app.authenticate] }, async (request,reply) => {
    if (!request.user.isAdmin || !intakeAccess.isAdmin(request.user.id)) return reply.status(403).send({error:"Administrator access is required"});
    const body = z.object({title:z.string().trim().min(1).max(300),statement:z.string().trim().min(1).max(8000),redacted:z.literal(true)}).strict().safeParse(request.body);
    if (!body.success) return reply.status(400).send({error:"Confirm a sanitized title and statement"});
    try { return reply.send({submission:proposeGeneralization(getKnowledgeStore(),webMemoryAccess(request.user),
      (request.params as {id:string}).id,body.data.title,body.data.statement)}); }
    catch (error) { return sendError(reply,error,400); }
  });

  app.get("/api/knowledge/candidate-insights", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const body = z.object({ projectId: z.string().min(1).optional(), status: z.enum(["draft", "accepted", "edited", "rejected"]).optional(), limit: z.coerce.number().int().min(1).max(200).optional(), offset: z.coerce.number().int().min(0).optional() }).safeParse(query);
    if (!body.success) return reply.status(400).send({ error: "Invalid Candidate Insights query" });
    try { if (body.data.projectId && !request.user.isAdmin) resolveProject(request.user.id, body.data.projectId); return reply.send({ insights: new CandidateInsightReviewService(getKnowledgeStore(), undefined, Boolean(request.user.isAdmin)).list({ actorId: request.user.id, ...body.data, allowedProjectIds: request.user.isAdmin ? undefined : userProjectIds(request.user.id) }) }); } catch (error) { return sendError(reply, error, 403); }
  });
  app.post("/api/knowledge/candidate-insights/compile", { onRequest: [app.authenticate] }, async (request, reply) => {
    const body = z.object({ sessionId: z.string().min(1), evidenceRefs: z.array(z.string().min(1)).max(100), context: z.record(z.unknown()).default({}), providerId: z.string().optional(), async: z.boolean().optional(), retry: z.boolean().optional() }).safeParse(request.body ?? {});
    if (!body.success) return reply.status(400).send({ error: "Invalid Candidate Insight compile request", details: body.error.issues });
    const store = getKnowledgeStore();
    try {
      scopedWorkSessions(store).get({ actorId: request.user.id, sessionId: body.data.sessionId });
      if (body.data.async) return reply.status(202).send(enqueueCandidateInsight(store, { actorId: request.user.id, sessionId: body.data.sessionId, evidenceRefs: body.data.evidenceRefs, context: body.data.context, providerId:body.data.providerId,retry:body.data.retry }));
      const provider = createCandidateInsightProvider(store,body.data.providerId);
      const insight = await new CandidateInsightCompiler(store, provider).compile({ actorId: request.user.id, sessionId: body.data.sessionId, evidenceRefs: body.data.evidenceRefs, context: body.data.context });
      return reply.status(insight.persisted ? 201 : 200).send({ insight });
    } catch (error) { return sendError(reply, error, 400); }
  });
  app.get("/api/knowledge/candidate-insight-jobs/:id", { onRequest: [app.authenticate] }, async (request, reply) => { try { const store=getKnowledgeStore(); const job=getCandidateInsightJob(store,{actorId:request.user.id,id:String((request.params as {id:string}).id)},scopedWorkSessions(store));return reply.send({job}); } catch(error) {return sendError(reply,error,404);} });
  app.get("/api/knowledge/candidate-insights/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    try {
      const store=getKnowledgeStore(), insight=new CandidateInsightReviewService(store,undefined,Boolean(request.user.isAdmin)).get({actorId:request.user.id,id:String((request.params as {id:string}).id)});
      const row=store.db.prepare("SELECT project_id,environment,intent_json,updated_at FROM knowledge_work_sessions WHERE id=? AND project_id=?").get(insight.workSessionId,insight.projectId) as KnowledgeRow|undefined;
      const intent=safeRows(() => JSON.parse(String(row?.intent_json ?? "{}")),{}) as KnowledgeRow;
      const sourceSession=row ? {projectId:row.project_id,environment:row.environment,updatedAt:row.updated_at,intent:{sampleManagerVersion:intent.sampleManagerVersion,solution:intent.solution,module:intent.module}} : undefined;
      return reply.send({insight,sourceSession});
    } catch(error) { return sendError(reply,error,404); }
  });
  app.get("/api/knowledge/candidate-insights/:id/history", { onRequest: [app.authenticate] }, async (request, reply) => { try { return reply.send({ history: new CandidateInsightReviewService(getKnowledgeStore(), undefined, Boolean(request.user.isAdmin)).reviewHistory({ actorId: request.user.id, id: String((request.params as { id: string }).id) }) }); } catch (error) { return sendError(reply, error, 404); } });
  app.get("/api/knowledge/candidate-insights/:id/evidence/:evidenceId", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({error:"Administrator access is required"});
    try { const store=getKnowledgeStore(), params=request.params as {id:string;evidenceId:string}; const content=new EvidenceStore(store,store.evidenceRoot ?? "./data/evidence").readForInsightReview(request.user.id,true,params.id,params.evidenceId); return reply.type("application/octet-stream").header("Content-Disposition","attachment").send(content); } catch(error) { return sendError(reply,error,404); }
  });
  for (const action of ["confirm", "reject"] as const) {
    app.post(`/api/knowledge/candidate-insights/:id/${action}`, { onRequest: [app.authenticate] }, async (request, reply) => {
      const body = z.object({ reason: z.string().trim().min(1).max(2_000) }).safeParse(request.body ?? {});
      if (!body.success) return reply.status(400).send({ error: "A review reason is required" });
      const service = new CandidateInsightReviewService(getKnowledgeStore(), undefined, Boolean(request.user.isAdmin));
      try { return reply.send({ insight: action === "confirm" ? service.confirm({ actorId: request.user.id, id: String((request.params as { id: string }).id), reason: body.data.reason }) : service.reject({ actorId: request.user.id, id: String((request.params as { id: string }).id), reason: body.data.reason }) }); } catch (error) { return sendError(reply, error, 403); }
    });
  }
  app.patch("/api/knowledge/candidate-insights/:id", { onRequest: [app.authenticate] }, async (request, reply) => { const body = z.object({ patch: z.record(z.unknown()), reason: z.string().trim().min(1).max(2_000) }).safeParse(request.body ?? {}); if (!body.success) return reply.status(400).send({ error: "Invalid Candidate Insight edit" }); try { return reply.send({ insight: new CandidateInsightReviewService(getKnowledgeStore(), undefined, Boolean(request.user.isAdmin)).edit({ actorId: request.user.id, id: String((request.params as { id: string }).id), patch: body.data.patch as never, reason: body.data.reason }) }); } catch (error) { return sendError(reply, error, 403); } });
  app.post("/api/knowledge/candidate-insights/:id/review-scope", { onRequest: [app.authenticate] }, async (request, reply) => {
    const body = z.object({ reason: z.string().trim().min(1).max(2_000), expectedSessionUpdatedAt: z.string().min(1).max(100) }).safeParse(request.body ?? {});
    if (!body.success) return reply.status(400).send({ error: "A review reason and the displayed Session revision are required" });
    try { return reply.send({ insight: new CandidateInsightReviewService(getKnowledgeStore(), undefined, Boolean(request.user.isAdmin)).reviewScope({ actorId: request.user.id, id: String((request.params as { id: string }).id), ...body.data }) }); }
    catch (error) { return sendError(reply, error, 403); }
  });
  app.post("/api/knowledge/candidate-insights/:id/promote", { onRequest: [app.authenticate] }, async (request, reply) => { const body = z.object({ target: z.enum(["fact", "decision", "case", "pattern"]), reason: z.string().trim().min(1).max(2_000), title: z.string().max(300).optional() }).safeParse(request.body ?? {}); if (!body.success) return reply.status(400).send({ error: "Invalid promotion request" }); try { return reply.send({ promotion: new CandidateInsightReviewService(getKnowledgeStore(), undefined, Boolean(request.user.isAdmin)).promote({ actorId: request.user.id, id: String((request.params as { id: string }).id), ...body.data }) }); } catch (error) { return sendError(reply, error, 403); } });

  projectMemoryRoutes(app,getKnowledgeStore,intakeAccess);

  app.get("/api/knowledge/confirmed-memories", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const body = z.object({ projectId: z.string().min(1).optional(), scope: z.enum(["project", "general", "both"]).optional(), q: z.string().optional(), type: z.enum(CONFIRMED_MEMORY_TYPES).optional(), version:projectContext.shape.version, module:projectContext.shape.module, environment: z.string().optional(), limit: z.coerce.number().int().min(1).max(100).optional(), offset: z.coerce.number().int().min(0).optional() }).safeParse(query);
    if (!body.success) return reply.status(400).send({ error: "Invalid confirmed Memory query" });
    try { const { q, ...input } = body.data; const found = searchConfirmedMemories(getKnowledgeStore(), webMemoryAccess(request.user), { ...input, query: q }); return reply.send({ memories: found.results, page: found.page, scope: found.scope, generalAccess: found.generalAccess }); } catch (error) { return sendError(reply, error, 403); }
  });
  app.get("/api/knowledge/confirmed-memories/scope-review", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query=request.query as Record<string,unknown>;
    try { return reply.send({ memories:legacyMemoryReviewQueue(getKnowledgeStore(),webMemoryAccess(request.user),{limit:parseBoundedInt(query.limit,50,1,200),offset:parseBoundedInt(query.offset,0,0,1000000)}) }); } catch(error) { return sendError(reply,error,403); }
  });
  app.post("/api/knowledge/confirmed-memories/:id/scope-review", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({error:"Administrator access is required"});
    const body=z.object({scope:z.enum(["project","general"]),reason:z.string().trim().min(1).max(2000),title:z.string().max(300).optional(),statement:z.string().max(8000).optional()}).strict().safeParse(request.body);
    if (!body.success) return reply.status(400).send({error:"Invalid scope review"});
    try { return reply.send(reviewLegacyMemoryScope(getKnowledgeStore(),webMemoryAccess(request.user),{id:String((request.params as {id:string}).id),...body.data})); } catch(error) { return sendError(reply,error,400); }
  });
  app.get("/api/knowledge/confirmed-memories/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    try { return reply.send({ memory: getConfirmedMemory(getKnowledgeStore(), webMemoryAccess(request.user), String((request.params as { id: string }).id)) }); } catch (error) { return sendError(reply, error, 404); }
  });

  app.get("/api/knowledge/memory-submissions", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    try { return reply.send(listMemorySubmissions(getKnowledgeStore(), webMemoryAccess(request.user), { standalone:query.standalone==="true", status: queryValue(query, "status"), limit: parseBoundedInt(query.limit, 50, 1, 200), offset: parseBoundedInt(query.offset, 0, 0, 1000000) })); }
    catch (error) { return sendError(reply, error, 403); }
  });
  app.get("/api/knowledge/legacy-candidates/review", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({error:"Administrator access is required"});
    const query=request.query as Record<string,unknown>;
    try {return reply.send({candidates:listLegacyCandidatesForReview(getKnowledgeStore(),webMemoryAccess(request.user),{limit:parseBoundedInt(query.limit,50,1,200),offset:parseBoundedInt(query.offset,0,0,1000000)})});} catch(error) {return sendError(reply,error,403);}
  });
  app.post("/api/knowledge/legacy-candidates/:id/review", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({error:"Administrator access is required"});
    const body=z.object({action:z.enum(["approve","reject","needs_info"]),reason:z.string().trim().min(1).max(2000),scope:z.enum(["project","general"]).optional(),title:z.string().max(300).optional(),statement:z.string().max(8000).optional(),memoryType:z.enum(CONFIRMED_MEMORY_TYPES).optional(),evidenceRefs:z.array(z.string().min(1)).max(100).optional()}).strict().safeParse(request.body);
    if(!body.success) return reply.status(400).send({error:"Invalid historical candidate review"});
    try {return reply.send(reviewLegacyCandidate(getKnowledgeStore(),webMemoryAccess(request.user),{id:String((request.params as {id:string}).id),...body.data}));} catch(error) {return sendError(reply,error,400);}
  });
  app.get("/api/knowledge/legacy-candidates/:id/evidence/:evidenceId", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({error:"Administrator access is required"});
    try {const store=getKnowledgeStore(),params=request.params as {id:string;evidenceId:string};const content=new EvidenceStore(store,store.evidenceRoot ?? "./data/evidence").readForLegacyCandidateReview(request.user.id,true,params.id,params.evidenceId);return reply.type("application/octet-stream").header("Content-Disposition","attachment").send(content);} catch(error) {return sendError(reply,error,404);}
  });
  app.get("/api/knowledge/memory-submissions/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    try { return reply.send({ submission: getMemorySubmission(getKnowledgeStore(), webMemoryAccess(request.user), String((request.params as { id: string }).id)) }); }
    catch (error) { return sendError(reply, error, 404); }
  });
  app.get("/api/knowledge/memory-submissions/:id/evidence/:evidenceId", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({error:"Administrator access is required"});
    try { const store=getKnowledgeStore(), params=request.params as {id:string;evidenceId:string}; const content=new EvidenceStore(store,store.evidenceRoot ?? "./data/evidence").readForSubmissionReview(request.user.id,true,params.id,params.evidenceId); return reply.type("application/octet-stream").header("Content-Disposition","attachment").send(content); } catch(error) { return sendError(reply,error,404); }
  });
  app.post("/api/knowledge/memory-submissions", { onRequest: [app.authenticate] }, async (request, reply) => {
    const schema = projectContext.extend({ idempotencyKey: z.string().min(1).max(300), requestedScope: z.enum(["project", "general"]), projectId: z.string().optional(), title: z.string().min(1).max(300), memoryType: z.enum(CONFIRMED_MEMORY_TYPES), statement: z.string().min(1).max(8000), objective: z.string().max(4000).optional(), outcome: z.string().max(4000).optional(), applicability: z.string().max(2000).optional(), unknowns: z.array(z.string().max(1000)).max(50).optional(), evidenceRefs: z.array(z.string()).max(100).optional(),sourceRefs:z.array(z.string().trim().min(1).max(2000)).max(25).optional(),workSessionId: z.string().optional() }).strict();
    const body = schema.safeParse(request.body); if (!body.success) return reply.status(400).send({ error: "Invalid Memory submission" });
    try { return reply.status(201).send({ submission: submitMemory(getKnowledgeStore(), webMemoryAccess(request.user), body.data) }); }
    catch (error) { return sendError(reply, error, 403); }
  });
  app.post("/api/knowledge/memory-submissions/:id/review", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const schema = z.object({ action: z.enum(["approve", "reject", "needs_info"]), reason: z.string().trim().min(1).max(2000), scope: z.enum(["project", "general"]).optional(), title: z.string().max(300).optional(), statement: z.string().max(8000).optional(), details: z.record(z.unknown()).optional() }).strict();
    const body = schema.safeParse(request.body); if (!body.success) return reply.status(400).send({ error: "Invalid Memory review" });
    try { return reply.send({ submission: reviewMemorySubmission(getKnowledgeStore(), webMemoryAccess(request.user), { id: String((request.params as { id: string }).id), ...body.data }) }); }
    catch (error) { return sendError(reply, error, 400); }
  });
}
