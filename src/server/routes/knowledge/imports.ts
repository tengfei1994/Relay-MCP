import { enqueueProductImport } from "../../../knowledge/ingest-worker.js";
import { latestImageBackfill, enqueueImageBackfill, BackfillUnavailable } from "../../../knowledge/product-image-backfill.js";
import { orphanImages, StaleImageScan } from "../../../knowledge/product-image-maintenance.js";
import { resolveWorkspacePath } from "../../../shared/workspace-path.js";
import { db } from "../../db/index.js";
import { users } from "../../db/schema.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { resolveProject, canReadProject, knowledgeUserEnabled } from "./access.js";
import { idempotencyKey, replayOrRun, sendError, parseBoundedInt, type KnowledgeRow, safeRows } from "./http.js";
import { listVisibleImportRuns, canReadImportRun } from "./import-runs.js";
import { eq } from "drizzle-orm";
import { type FastifyInstance } from "fastify";
import { existsSync } from "node:fs";
import { z } from "zod";

export function registerImports(app: FastifyInstance) {

  app.post("/api/knowledge/product-documents/import", { onRequest: [app.authenticate] }, async (request, reply) => {
    const body = z.object({ root: z.string().min(1).optional(), projectId: z.number().int().positive().optional(), path: z.string().min(1).optional(), classification: z.enum(["product", "project"]), product: z.string().max(200).optional(), sampleManagerVersion: z.string().max(80).optional(), solution: z.string().max(200).optional(), module: z.string().max(200).optional(), language: z.string().max(20).optional(), authority: z.string().max(80).optional(), documentFamilyId: z.string().max(200).optional(), manifestPath: z.string().min(1).optional() }).refine((value) => Boolean(value.root || (value.projectId && value.path)), "root or projectId/path is required").refine(value => value.classification !== "project" || Boolean(value.projectId), "projectId is required for project material").safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid product document import", details: body.error.issues });
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    try {
      if (body.data.projectId) resolveProject(request.user.id,body.data.projectId);
      const root = body.data.root ?? (() => { const project = resolveProject(request.user.id, body.data.projectId!).project; return resolveWorkspacePath(project.workspacePath, body.data.path!, { mustExist: true }); })();
      if (!existsSync(root)) return reply.status(403).send({ error: "An existing source directory or ZIP is required" });
      const store = getKnowledgeStore(); const key = idempotencyKey(request);
      const report = replayOrRun(store, request.user.id, "product-documents:import", key, () => enqueueProductImport(store, { ...body.data, root, sourceProjectId: body.data.projectId ? String(body.data.projectId) : undefined, sampleManagerVersion: body.data.sampleManagerVersion ?? "", idempotencyKey: key }), body.data);
      store.audit({ actorId: request.user.id, action: "knowledge.product_documents.import", entityType: "product_document_batch", entityId: report.id, details: { ...report } });
      return reply.status(202).send(report);
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.post("/api/knowledge/product-documents/imports/image-cleanup", { onRequest: [app.authenticate] }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const actorId = request.user.id;
    const actor = db.select({ active: users.accountStatus, admin: users.isAdmin }).from(users).where(eq(users.id, actorId)).get();
    if (!request.user.isAdmin || !actor?.admin || actor.active !== "active") return reply.status(403).send({ error: "Administrator access is required" });
    const body = z.discriminatedUnion("action", [
      z.object({ action: z.literal("scan") }).strict(),
      z.object({ action: z.literal("apply"), scan: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
    ]).safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Scan unused images before cleanup." });
    const store = getKnowledgeStore(), input = body.data;
    if (input.action === "scan") return reply.send(orphanImages(store));
    try {
      const result = store.db.transaction(() => replayOrRun(store, actorId, "product-images:cleanup", idempotencyKey(request), () => {
        const removed = orphanImages(store, input.scan);
        store.audit({ actorId, action: "product.images.cleanup", entityType: "product_images", entityId: input.scan,
          details: { files: removed.files, bytes: removed.bytes } });
        return removed;
      }, input)).immediate();
      return reply.send(result);
    } catch (error) {
      if (error instanceof StaleImageScan) return reply.status(409).send({ error: error.message });
      throw error;
    }
  });
  app.get("/api/knowledge/product-documents/imports", { onRequest: [app.authenticate] }, async (request, reply) => {
    const store = getKnowledgeStore(); const query = request.query as Record<string, unknown>; const limit = parseBoundedInt(query.limit, 100, 1, 500); const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
    return reply.send(await listVisibleImportRuns(reply,store,request.user.id,limit,offset,true));
  });

  app.get("/api/knowledge/product-documents/imports/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    const id = String((request.params as { id: string }).id); const store = getKnowledgeStore();
    const found = store.db.prepare("SELECT id,status,imported,skipped,failed,started_at,finished_at,source_commit,source_sha256,batch_metadata_json FROM knowledge_ingest_runs WHERE id=?").get(id) as KnowledgeRow | undefined;
    if (!found || !await canReadImportRun(reply,store,request.user.id,found)) return reply.status(404).send({ error: "Ingest run not found" });
    const {batch_metadata_json:_metadata,...run}=found;
    run.imageUsage = safeRows(() => JSON.parse(String(_metadata)).imageUsage, undefined);
    const items = safeRows(() => store.db.prepare("SELECT id,relative_path,document_id,status,source_sha256,warning,error,created_at,updated_at FROM knowledge_product_document_items WHERE run_id=? ORDER BY relative_path").all(id), []);
    return reply.send({ run, items });
  });
  app.get("/api/knowledge/ingest-jobs/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    const id = String((request.params as { id: string }).id); const store = getKnowledgeStore(); const row = store.db.prepare("SELECT id,kind,status,attempts,available_at,started_at,finished_at,result_json,payload_json,error,created_at,updated_at FROM knowledge_ingest_jobs WHERE id=?").get(id) as KnowledgeRow | undefined;
    if (!row) return reply.status(404).send({ error: "Ingest job not found" });
    if (row.kind === "product_migration" && !request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const payload=safeRows(()=>JSON.parse(String(row.payload_json ?? "{}")) as Record<string,unknown>,{});
    const input=payload.input && typeof payload.input === "object" ? payload.input as Record<string,unknown> : {};
    const sourceProjectId=payload.sourceProjectId ?? payload.projectId ?? input.sourceProjectId ?? input.projectId;
    if (sourceProjectId ? !canReadProject(request.user.id,String(sourceProjectId)) : !knowledgeUserEnabled(request.user.id)) return reply.status(404).send({error:"Ingest job not found"});
    const {payload_json:_payload,...safeRow}=row;
    return reply.send({ job: { ...safeRow, result: row.result_json ? safeRows(() => JSON.parse(String(row.result_json)), undefined) : undefined } });
  });

  app.route({
    method: ["GET", "POST"], url: "/api/knowledge/product-documents/imports/:id/backfill-images",
    onRequest: [app.authenticate],
    async handler(request, reply) {
      reply.header("Cache-Control", "no-store");
      const actorId = request.user.id;
      const actor = db.select({ active: users.accountStatus, admin: users.isAdmin }).from(users).where(eq(users.id, actorId)).get();
      if (!request.user.isAdmin || !actor?.admin || actor.active !== "active") return reply.status(403).send({ error: "Administrator access is required" });
      const { id } = request.params as { id: string };
      const store = getKnowledgeStore();
      if (!store.db.prepare("SELECT 1 FROM knowledge_ingest_runs WHERE id=?").get(id)) return reply.status(404).send({ error: "Import not found" });
      if (request.method === "GET") return reply.send({ job: latestImageBackfill(store, id, actorId) });
      const input = z.discriminatedUnion("action", [
        z.object({ action: z.literal("scan") }).strict(),
        z.object({ action: z.literal("apply"), scanId: z.string().uuid() }).strict(),
      ]).safeParse(request.body);
      if (!input.success) return reply.status(400).send({ error: "Choose scan or provide a completed scan ID to apply." });
      try {
        const job = replayOrRun(store, actorId, "product-documents:backfill-images", idempotencyKey(request),
          () => enqueueImageBackfill(store, id, actorId, input.data), { id, ...input.data });
        return reply.status(202).send({ job });
      } catch (error) {
        return reply.status(409).send({ error: error instanceof BackfillUnavailable ? error.message : "Unable to queue image backfill. Refresh and try again." });
      }
    },
  });

  app.post("/api/knowledge/product-documents/imports/:id/retry", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const id = String((request.params as { id: string }).id); const store = getKnowledgeStore();
    const run = store.db.prepare("SELECT id,source_root,batch_metadata_json FROM knowledge_ingest_runs WHERE id=?").get(id) as KnowledgeRow | undefined;
    if (!run?.source_root || !await canReadImportRun(reply,store,request.user.id,run)) return reply.status(404).send({ error: "Retry source is unavailable" });
    try {
      const metadata = safeRows(() => JSON.parse(String(run.batch_metadata_json ?? "{}")), {}) as Record<string, unknown>;
      const key = idempotencyKey(request) ?? `retry:${id}`;
      const report = replayOrRun(store, request.user.id, "product-documents:retry", key, () => enqueueProductImport(store, { root: String(run.source_root), sampleManagerVersion: String(metadata.sampleManagerVersion ?? ""), product: metadata.product ? String(metadata.product) : undefined, solution: metadata.solution ? String(metadata.solution) : undefined, module: metadata.module ? String(metadata.module) : undefined, language: metadata.language ? String(metadata.language) : undefined, authority: metadata.authority ? String(metadata.authority) : undefined, documentFamilyId: metadata.documentFamilyId ? String(metadata.documentFamilyId) : undefined, manifestPath: metadata.manifestPath ? String(metadata.manifestPath) : undefined, classification: metadata.classification === "product" || metadata.classification === "project" ? metadata.classification : undefined, sourceProjectId: metadata.sourceProjectId ? String(metadata.sourceProjectId) : undefined, idempotencyKey: key }), { id });
      store.audit({ actorId: request.user.id, action: "knowledge.product_documents.retry", entityType: "product_document_batch", entityId: id, details: { retryRunId: report.id } });
      return reply.status(202).send(report);
    } catch (error) { return sendError(reply, error, 400); }
  });
}
