import { enqueueProductMigration, MigrationQueueBusyError } from "../../../knowledge/ingest-worker.js";
import { MigrationController } from "../../../knowledge/migration-control.js";
import { searchPublicProductChunks } from "../../../knowledge/product-search-v2.js";
import { runReleaseGates } from "../../../knowledge/release-gates.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { knowledgeUserEnabled } from "./access.js";
import { sendError } from "./http.js";
import { weknoraControlPlane } from "./provider-access.js";
import { type FastifyInstance } from "fastify";
import { z } from "zod";

export function registerIntegrations(app: FastifyInstance) {
  app.post("/api/knowledge/search", { onRequest: [app.authenticate] }, async (request, reply) => {
    const body = z.object({ query: z.string().min(1), productVersion: z.string().optional(), solution: z.string().optional(), module: z.string().optional(), language: z.string().optional(), limit: z.number().int().min(1).max(100).optional(), imageMode: z.enum(["refs","none"]).optional() }).strict().safeParse(request.body ?? {});
    if (!body.success) return reply.status(400).send({ error: "Invalid Product Knowledge search" });
    try {
      const result = await searchPublicProductChunks(getKnowledgeStore(), body.data);
      if (!knowledgeUserEnabled(request.user.id)) return reply.status(403).send({ error: "Product Knowledge access denied" });
      return reply.send(result);
    } catch (error) { return sendError(reply, error, 503); }
  });

  app.get("/api/knowledge/integrations/product-provider", { onRequest: [app.authenticate] }, async (_request, reply) => reply.send({ provider: new MigrationController(getKnowledgeStore()).activeProductProvider() }));
  app.post("/api/knowledge/integrations/product-provider", { onRequest: [app.authenticate] }, async (request, reply) => { if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" }); const body = z.object({ provider: z.enum(["relay_local", "weknora"]), migrationId: z.string().optional() }).safeParse(request.body ?? {}); if (!body.success) return reply.status(400).send({ error: "Invalid product provider" }); try { return reply.send(new MigrationController(getKnowledgeStore()).setProductProvider(body.data.provider, request.user.id, { migrationId: body.data.migrationId })); } catch (error) { return sendError(reply, error, 400); } });
  app.post("/api/knowledge/migrations", { onRequest: [app.authenticate] }, async (request, reply) => { if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" }); const body = z.object({ idempotencyKey: z.string().min(1).max(300), kind: z.string().max(100).optional(), sourceManifest: z.record(z.unknown()) }).safeParse(request.body ?? {}); if (!body.success) return reply.status(400).send({ error: "Invalid migration request", details: body.error.issues }); const migration = new MigrationController(getKnowledgeStore()).create({ actorId: request.user.id, ...body.data }); return reply.status(201).send({ migration }); });
  app.post("/api/knowledge/migrations/from-local", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const body = z.object({ idempotencyKey: z.string().trim().min(1).max(300), parserVersion: z.string().trim().min(1).max(100), productVersion: z.string().optional(), solution: z.string().optional(), module: z.string().optional(), projectId: z.string().optional(), environment: z.string().optional(), limit: z.number().int().min(1).max(10_000).optional(), retry: z.boolean().optional(), asynchronous: z.boolean().default(false) }).safeParse(request.body ?? {});
    if (!body.success) return reply.status(400).send({ error: "Invalid local migration request" });
    try {
      const { asynchronous, ...input } = body.data;
      const store = getKnowledgeStore();
      if (asynchronous) return reply.status(202).send(enqueueProductMigration(store, { actorId: request.user.id, ...input }));
      return reply.send({ migration: await new MigrationController(store).createFromLocal({ actorId: request.user.id, ...input }, weknoraControlPlane(store).ingestor) });
    } catch (error) {
      if (error instanceof MigrationQueueBusyError) return reply.header("Retry-After", String(error.retryAfterSeconds)).status(error.statusCode).send({ error: error.message, code: error.code });
      return sendError(reply, error, 400);
    }
  });
  app.get("/api/knowledge/migrations/:id", { onRequest: [app.authenticate] }, async (request, reply) => { if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" }); const migration = new MigrationController(getKnowledgeStore()).get(String((request.params as { id: string }).id)); return migration ? reply.send({ migration }) : reply.status(404).send({ error: "Migration not found" }); });
  app.post("/api/knowledge/migrations/:id/stage", { onRequest: [app.authenticate] }, async (request, reply) => { if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" }); const body = z.object({ report: z.record(z.unknown()) }).safeParse(request.body ?? {}); if (!body.success) return reply.status(400).send({ error: "Invalid migration report" }); try { return reply.send({ migration: new MigrationController(getKnowledgeStore()).markStaged(String((request.params as { id: string }).id), body.data.report, request.user.id) }); } catch (error) { return sendError(reply, error, 400); } });
  app.post("/api/knowledge/migrations/:id/publish", { onRequest: [app.authenticate] }, async (request, reply) => { if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" }); try { return reply.send({ migration: new MigrationController(getKnowledgeStore()).validateAndPublish(String((request.params as { id: string }).id), request.user.id) }); } catch (error) { return sendError(reply, error, 400); } });
  app.post("/api/knowledge/migrations/:id/rollback", { onRequest: [app.authenticate] }, async (request, reply) => { if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" }); const body = z.object({ reason: z.string().trim().min(1).max(2_000) }).safeParse(request.body ?? {}); if (!body.success) return reply.status(400).send({ error: "Rollback reason is required" }); try { return reply.send({ migration: new MigrationController(getKnowledgeStore()).rollback(String((request.params as { id: string }).id), request.user.id, body.data.reason) }); } catch (error) { return sendError(reply, error, 400); } });
  app.get("/api/knowledge/migrations/:id/cleanup", { onRequest: [app.authenticate] }, async (request, reply) => { if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" }); return reply.send(new MigrationController(getKnowledgeStore()).cleanupDryRun({ actorId: request.user.id, migrationId: String((request.params as { id: string }).id) })); });
  app.get("/api/knowledge/release-gates", { onRequest: [app.authenticate] }, async (request, reply) => { if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" }); return reply.send(runReleaseGates(getKnowledgeStore())); });
}
