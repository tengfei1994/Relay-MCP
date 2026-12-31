import { completeVerifiedEngineReindex } from "../../../knowledge/engine-reindex.js";
import { getEngineManager } from "../../../knowledge/engine-service.js";
import { intakeBinding } from "../../../knowledge/intake-settings.js";
import { ConnectionError, ProviderConnections } from "../../../knowledge/provider-connections.js";
import { providerFailureReasons } from "../../../knowledge/provider-error-summary.js";
import { ManagedProviderError } from "../../../knowledge/provider-probe.js";
import { ProviderIdConflict, ProviderSetupService, ProviderInUseError } from "../../../knowledge/provider-setup.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { sendError } from "./http.js";
import { managedProviderRegistry } from "./provider-access.js";
import { type FastifyReply, type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";

export function registerProviders(app: FastifyInstance) {

  app.get("/api/knowledge/providers/managed", { onRequest: [app.authenticate] }, async (request, reply) => {
    const vision=request.user.isAdmin ? intakeBinding(getKnowledgeStore(),"vision_llm") : undefined;
    const intake = vision ? { memory:intakeBinding(getKnowledgeStore(),"candidate_llm"), vision } : undefined;
    return reply.header("Cache-Control","no-store").send({providers:managedProviderRegistry().list(),visionProviderId:vision?.ready ? vision.providerId : undefined,intake});
  });
  const providerTokenSchema = z.string().trim().min(1).max(8192).refine((value) => !/[\r\n\0]/.test(value));
  const providerConnectionSchema = z.object({ baseUrl: z.string().trim().min(1).max(2048), token: providerTokenSchema });
  const providerSetupError = (reply: FastifyReply, error: unknown) => {
    reply.header("Cache-Control", "no-store");
    if (error instanceof ConnectionError || error instanceof ProviderIdConflict) return reply.status(409).send({ error: error.message });
    if (error instanceof ManagedProviderError) {
      // Generate our own correlation ID; never trust a caller-supplied ID or log
      // the request/error object, which could contain provider credentials.
      const requestId = randomUUID();
      reply.request.log.warn({ event: "provider_setup_failed", requestId, code: error.code, diagnostics: error.diagnostics }, "Managed provider setup failed");
      return reply.status(502).send({ error: `${error.message}; Relay request ID: ${requestId}`, code: error.code, requestId, diagnostics: error.diagnostics });
    }
    return reply.status(400).send({ error: "Unable to configure provider. Check the Base URL, token, selected model and server credential key." });
  };
  const connectionName = z.string().trim().min(1).max(100).regex(/^[^\x00-\x1f\x7f]+$/);
  const providerKind = z.enum(["embedding", "rerank", "wiki_llm", "candidate_llm", "vision_llm"]);
  const newConnection = z.union([
    providerConnectionSchema.extend({ name: connectionName }).strict(),
    z.object({ name: connectionName, providerId: z.string().min(1).max(200) }).strict(),
  ]);
  const connectionRoutes = "/api/knowledge/providers/connections";
  app.get(connectionRoutes, { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const {view} = request.query as {view?:string};
    const service = new ProviderConnections(getKnowledgeStore());
    const connections = view === "summary" ? service.summaries() : service.list(view === "selected" ? "selected" : "catalog");
    return reply.header("Cache-Control", "no-store").send({connections});
  });
  app.post(connectionRoutes, { onRequest: [app.authenticate], bodyLimit: 16384 }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const body = newConnection.safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Enter a provider name and connection details." });
    reply.header("Cache-Control", "no-store");
    try { return reply.send(await new ProviderConnections(getKnowledgeStore()).create(body.data, request.user.id)); }
    catch (error) { return providerSetupError(reply, error); }
  });
  app.put(connectionRoutes + "/:id", { onRequest: [app.authenticate], bodyLimit: 16384 }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const body = providerConnectionSchema.partial({token:true}).extend({name:connectionName}).strict().safeParse(request.body);
    if (!body.success) return reply.status(400).send({error:"Enter a provider name and connection details."});
    reply.header("Cache-Control", "no-store");
    const { id } = request.params as {id:string};
    try { return reply.send(await new ProviderConnections(getKnowledgeStore()).edit(id, request.user.id, body.data)); }
    catch (error) { return providerSetupError(reply, error); }
  });
  app.post(connectionRoutes + "/:id/models", { onRequest: [app.authenticate], bodyLimit: 256 * 1024 }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const body = z.object({ modelIds:z.array(z.string().min(1).max(200)).min(1).max(250) }).strict().safeParse(request.body);
    if (!body.success) return reply.status(400).send({error:"Choose 1 to 250 models."});
    reply.header("Cache-Control", "no-store");
    const { id } = request.params as {id:string};
    try { return reply.send(new ProviderConnections(getKnowledgeStore()).addModels(id, body.data.modelIds, request.user.id)); }
    catch (error) { return providerSetupError(reply, error); }
  });
  app.delete(connectionRoutes + "/:id/models", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const body = z.object({ modelId:z.string().min(1).max(200) }).strict().safeParse(request.body);
    if (!body.success) return reply.status(400).send({error:"Choose a model to remove."});
    const { id } = request.params as {id:string};
    const store = getKnowledgeStore();
    try {
      const bound = new Set(getEngineManager(store).bindings().map(binding => binding.providerId));
      return reply.send(new ProviderConnections(store).removeModel(id, body.data.modelId, request.user.id, bound));
    } catch (error) { return providerSetupError(reply, error); }
  });
  app.post(connectionRoutes + "/:id/refresh", { onRequest: [app.authenticate], bodyLimit: 16384 }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const body = z.object({ token: providerTokenSchema.optional() }).strict().safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid connection refresh." });
    reply.header("Cache-Control", "no-store");
    const { id } = request.params as { id: string };
    try { return reply.send(await new ProviderConnections(getKnowledgeStore()).refresh(id, request.user.id, body.data.token)); }
    catch (error) { return providerSetupError(reply, error); }
  });
  app.post(connectionRoutes + "/:id/prepare", { onRequest: [app.authenticate], bodyLimit: 16384 }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const body = z.object({ kind: providerKind, modelId: z.string().min(1).max(200), enableId: z.string().min(1).max(200).optional() }).strict().safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Choose a provider model and purpose." });
    reply.header("Cache-Control", "no-store");
    const { id } = request.params as { id: string };
    try {
      const model = await new ProviderConnections(getKnowledgeStore()).prepare(id, body.data.kind, body.data.modelId, request.user.id, body.data.enableId);
      return reply.send({ providerId: model.id });
    } catch (error) { return providerSetupError(reply, error); }
  });
  app.delete(connectionRoutes + "/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const { id } = request.params as { id: string };
    try { return reply.send(new ProviderConnections(getKnowledgeStore()).remove(id, request.user.id)); }
    catch (error) { return providerSetupError(reply, error); }
  });
  app.post("/api/knowledge/providers/managed/models", { onRequest: [app.authenticate], bodyLimit: 16384 }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const body = providerConnectionSchema.safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Base URL and token are required" });
    reply.header("Cache-Control", "no-store");
    try { return reply.send(await new ProviderSetupService(getKnowledgeStore()).models(body.data)); }
    catch (error) { return providerSetupError(reply, error); }
  });
  app.post("/api/knowledge/providers/managed/:id/configure", { onRequest: [app.authenticate], bodyLimit: 16384 }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const body = providerConnectionSchema.extend({
      kind: providerKind, createOnly: z.boolean().optional(),
      provider: z.string().trim().min(1).max(100), modelId: z.string().min(1).max(200),
    }).safeParse(request.body);
    const id = z.string().trim().min(1).max(200).safeParse((request.params as { id: string }).id);
    if (!body.success || !id.success) return reply.status(400).send({ error: "Invalid provider configuration" });
    reply.header("Cache-Control", "no-store");
    try { return reply.send(await new ProviderSetupService(getKnowledgeStore()).configure({ ...body.data, id: id.data, actorId: request.user.id })); }
    catch (error) { return providerSetupError(reply, error); }
  });
  app.post("/api/knowledge/providers/managed/:id/token", { onRequest: [app.authenticate], bodyLimit: 16384 }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const body = z.object({ token: providerTokenSchema.nullable() }).safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Enter a replacement token, or null to clear it" });
    reply.header("Cache-Control", "no-store");
    try { return reply.send(await new ProviderSetupService(getKnowledgeStore()).updateToken(String((request.params as { id: string }).id), body.data.token, request.user.id)); }
    catch (error) { return providerSetupError(reply, error); }
  });
  app.get("/api/knowledge/providers/managed/reindex", { onRequest: [app.authenticate] }, async (_request, reply) => reply.send({ jobs: managedProviderRegistry().pendingReindex() }));
  app.put("/api/knowledge/providers/managed/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const body = z.object({ kind: z.enum(["embedding", "rerank", "wiki_llm", "candidate_llm", "vision_llm"]), provider: z.string().min(1).max(100), baseUrl: z.string().url().optional(), modelId: z.string().min(1).max(200), dimensions: z.number().int().positive().optional(), batchSize: z.number().int().positive().optional(), timeoutMs: z.number().int().min(100).max(120000).optional(), concurrency: z.number().int().min(1).max(100).optional(), maxRetries: z.number().int().min(0).max(10).optional(), dataResidency: z.string().max(100).optional(), secretRef: z.string().max(500).optional(), quota: z.object({ maxCalls: z.number().int().min(1).max(1_000_000), windowMs: z.number().int().min(1_000).max(86_400_000) }).optional() }).safeParse(request.body ?? {});
    if (!body.success) return reply.status(400).send({ error: "Invalid provider configuration", details: body.error.issues });
    try { const provider = managedProviderRegistry().upsert({ ...body.data, id: String((request.params as { id: string }).id), actorId: request.user.id }); return reply.send({ provider }); } catch (error) { return sendError(reply, error, 400); }
  });
  app.post("/api/knowledge/providers/managed/:id/test", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    try {
      const report = await managedProviderRegistry().probe(String((request.params as { id: string }).id), request.user.id);
      const failureMessage = report.reason && providerFailureReasons[report.reason];
      return reply.send({ report: { ...report, failureMessage } });
    } catch (error) { return sendError(reply, error, 404); }
  });
  app.post("/api/knowledge/providers/managed/:id/rotate", { onRequest: [app.authenticate] }, async (request, reply) => { if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" }); const body = z.object({ secretRef: z.string().min(1).max(500) }).safeParse(request.body ?? {}); if (!body.success) return reply.status(400).send({ error: "Invalid provider secret reference" }); try { return reply.send({ provider: managedProviderRegistry().rotateSecret(String((request.params as { id: string }).id), body.data.secretRef, request.user.id) }); } catch (error) { return sendError(reply, error, 400); } });
  app.post("/api/knowledge/providers/managed/:id/disable", { onRequest: [app.authenticate] }, async (request, reply) => { if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" }); try { return reply.send({ provider: managedProviderRegistry().disable(String((request.params as { id: string }).id), request.user.id) }); } catch (error) { return sendError(reply, error, 404); } });
  app.delete("/api/knowledge/providers/managed/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const store = getKnowledgeStore();
    try {
      const protectedProviderIds = new Set(getEngineManager(store).bindings().map((binding) => binding.providerId));
      return reply.send(await new ProviderSetupService(store).remove(String((request.params as { id: string }).id), request.user.id, protectedProviderIds));
    } catch (error) {
      const status = error instanceof ProviderInUseError ? 409 : 404;
      return sendError(reply, error, status);
    }
  });
  app.post("/api/knowledge/providers/managed/reindex/:jobId/complete", { onRequest: [app.authenticate] }, async (request, reply) => { if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" }); try { return reply.send({ job: completeVerifiedEngineReindex(getKnowledgeStore(), String((request.params as { jobId: string }).jobId), request.user.id) }); } catch (error) { return sendError(reply, error, 404); } });
}
