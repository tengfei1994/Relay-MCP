import {
  documentCounts,
  lastIngest as readLastIngest,
  globalProductCount as readGlobalProductCount,
  projectEvidenceCount,
  lastReview as readLastReview,
  lastProductIngest,
  recentEvents as readRecentEvents,
} from "../../../knowledge/overview-queries.js";
import { documentPage, evidencePage } from "../../../knowledge/document-queries.js";
import { projectCoverageQuery, reindexProject } from "../../../knowledge/index-maintenance.js";
import { importCasebook, importContextFacts } from "../../../knowledge/importer.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { resolveProject, knowledgeUserEnabled, userProjectIds } from "./access.js";
import { knowledgeHealth } from "./health.js";
import { replayOrRun, idempotencyKey, sendError, safeRows, queryValue, parseBoundedInt, parseBoolean } from "./http.js";
import { listVisibleImportRuns } from "./import-runs.js";
import { readDeadLetters } from "./operations.js";
import { safeEvidence, enrichDocumentRow, safeDocument } from "./projection.js";
import { knowledgeRead } from "./reads.js";
import { type FastifyInstance } from "fastify";
import { z } from "zod";

export function registerOverview(app: FastifyInstance) {
  app.post("/api/knowledge/ingest", { onRequest: [app.authenticate] }, async (request, reply) => {
    const body = z.object({ projectId: z.number().int().positive(), casebookRoot: z.string().optional(), contextFiles: z.array(z.string()).optional() }).safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid ingestion request", details: body.error.issues });
    try {
      const { store, projectId } = resolveProject(request.user.id, body.data.projectId);
      const result = replayOrRun(store, request.user.id, "ingest", idempotencyKey(request), () => {
        const report = importCasebook(store, { root: body.data.casebookRoot ?? store.casebookRoot ?? "./casebook", projectId, projectNameSnapshot: String(body.data.projectId), evidenceRoot: store.evidenceRoot });
        const facts = body.data.contextFiles?.length ? importContextFacts(store, { files: body.data.contextFiles, userId: request.user.id, projectId, projectNameSnapshot: String(body.data.projectId) }) : undefined;
        return { report, facts };
      }, body.data);
      return reply.send(result);
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.post("/api/knowledge/reindex", { onRequest: [app.authenticate] }, async (request, reply) => {
    const body = z.object({ projectId: z.number().int().positive() }).safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "projectId is required" });
    try {
      const { store, projectId } = resolveProject(request.user.id, body.data.projectId);
      const result = replayOrRun(store, request.user.id, "reindex", idempotencyKey(request), () => {
        const { documents, facts } = reindexProject(store, projectId);
        store.audit({ actorId: request.user.id, projectId, action: "knowledge.reindex", entityType: "index", entityId: `project:${projectId}`, details: { documents, facts } });
        return { ok: true, projectId, documents, facts, completedAt: new Date().toISOString() };
      }, body.data);
      return reply.send(result);
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.get("/api/knowledge/index-status", { onRequest: [app.authenticate] }, async (request, reply) => {
    try {
      const { store, projectId } = resolveProject(request.user.id, (request.query as Record<string, unknown>).projectId);
      const counts = documentCounts(store, projectId);
      const [indexCoverage] = await knowledgeRead(reply, store, [projectCoverageQuery(projectId)]) as Record<string, unknown>[];
      resolveProject(request.user.id, projectId);
      const staleReasons: string[] = [];
      if (Number(indexCoverage.documents ?? 0) !== Number(indexCoverage.indexedDocuments ?? 0)) staleReasons.push("document_index_incomplete");
      if (Number(indexCoverage.facts ?? 0) !== Number(indexCoverage.indexedFacts ?? 0)) staleReasons.push("fact_index_incomplete");
      const lastIngest = readLastIngest(store);
      return reply.send({ projectId, stale: staleReasons.length > 0, staleReasons, indexCoverage, counts, lastIngest, checkedAt: new Date().toISOString() });
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.get("/api/knowledge/dashboard", { onRequest: [app.authenticate] }, async (request, reply) => {
    try {
      const { store, projectId } = resolveProject(request.user.id, (request.query as Record<string, unknown>).projectId);
      const kinds = ["product_document", "candidate", "case", "pattern", "playbook", "fact", "evidence"];
      const counts = safeRows(() => documentCounts(store, projectId), []);
      const globalProductCount = knowledgeUserEnabled(request.user.id) ? safeRows(() => Number((readGlobalProductCount(store)).count ?? 0), 0) : 0;
      const evidenceCount = safeRows(() => Number((projectEvidenceCount(store, projectId)).count ?? 0), 0);
      const totals = kinds.map((kind) => ({ kind, count: kind === "product_document" ? globalProductCount : kind === "evidence" ? evidenceCount : counts.filter((item) => String(item.kind) === kind).reduce((sum, item) => sum + Number(item.count ?? 0), 0) }));
      const backlog = safeRows(() => store.consumerBacklog("knowledge-capture"), { count: 0 });
      const lastReview = safeRows(() => readLastReview(store, projectId), undefined);
      const lastIngest = request.user.isAdmin && knowledgeUserEnabled(request.user.id) ? safeRows(() => lastProductIngest(store), undefined) : undefined;
      const recentEvents = safeRows(() => readRecentEvents(store, projectId), []);
      const health = request.user.isAdmin && knowledgeUserEnabled(request.user.id) ? await knowledgeHealth(reply, store) : undefined;
      resolveProject(request.user.id, projectId);
      return reply.send({ projectId, totals, counts, scope: { globalProductDocuments: globalProductCount, projectDocuments: counts.reduce((sum, item) => sum + Number(item.count ?? 0), 0) }, recent: { lastReview, lastIngest, events: recentEvents }, health, capture: { backlog, workerManagedBy: "remote-ops-mcp", checkedAt: new Date().toISOString() } });
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.get("/api/knowledge/evidence", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const projectRaw = queryValue(query, "projectId");
    try {
      const store = getKnowledgeStore();
      const projectId = projectRaw ? resolveProject(request.user.id, projectRaw).projectId : undefined;
      const limit = parseBoundedInt(query.limit, 100, 1, 500);
      const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
      const { rows, total } = evidencePage(store, projectId, projectId ? [] : userProjectIds(request.user.id), limit, offset, {
        sourceKind: queryValue(query, "sourceKind"),
        retention: queryValue(query, "retention"),
        environment: queryValue(query, "environment"),
        createdAfter: queryValue(query, "createdAfter"),
        createdBefore: queryValue(query, "createdBefore"),
        q: queryValue(query, "q"),
        jobId: queryValue(query, "jobId"),
        deploymentId: queryValue(query, "deploymentId"),
        unlinked: parseBoolean(query.unlinked),
      });
      return reply.send({ evidence: rows.map((row) => safeEvidence({ id: row.id, sha256: row.sha256, mimeType: row.mime_type, sizeBytes: row.size_bytes, sourceKind: row.source_kind, projectId: row.project_id, environment: row.environment, locator: row.source_locator, retention: row.retention, createdAt: row.created_at, linkedCount: row.linked_count })), page: { limit, offset, total: Number(total.count ?? 0) } });
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.get("/api/knowledge/documents", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    try {
      const { store, projectId } = resolveProject(request.user.id, query.projectId);
      const limit = parseBoundedInt(query.limit, 200, 1, 500);
      const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
      const requestedKinds = queryValue(query, "kinds")?.split(",").map((kind) => kind.trim()).filter((kind) => ["candidate", "case", "pattern", "playbook", "fact"].includes(kind));
      const { rows, total } = documentPage(store, projectId, requestedKinds, limit, offset);
      return reply.send({ documents: rows.map((row) => { const enriched = enrichDocumentRow(store, row); return safeDocument(enriched, false, String(row.kind) === "candidate" ? store.getCandidateCard(String(row.id)) : undefined, store.getScopeBinding(String(row.id))); }), page: { limit, offset, total: Number(total.count ?? 0) } });
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.get("/api/knowledge/diagnostics", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    try {
      const { store, projectId } = resolveProject(request.user.id, (request.query as Record<string, unknown>).projectId);
      const stateRoot = store.evidenceRoot ? store.evidenceRoot.replace(/[\\/]evidence[\\/]?$/, "") : ".relay-mcp";
      const paths = [`${stateRoot}/knowledge-event-spool.jsonl.dead-letter`, `${stateRoot}/knowledge-capture-dead-letter.jsonl`];
      void paths;
      const deadLetters = readDeadLetters(store, 20).filter(item => String(item.projectId ?? "") === projectId).map(({ sourcePath: _sourcePath, ...item }) => item);
      const health = await knowledgeHealth(reply, store);
      resolveProject(request.user.id, projectId);
      return reply.send({ projectId, health, deadLetters: deadLetters.slice(-50), checkedAt: new Date().toISOString() });
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.get("/api/knowledge/ingest-runs", { onRequest: [app.authenticate] }, async (request, reply) => {
    try {
      const { store } = resolveProject(request.user.id, (request.query as Record<string, unknown>).projectId);
      const limit = parseBoundedInt((request.query as Record<string, unknown>).limit, 50, 1, 200);
      return reply.send(await listVisibleImportRuns(reply,store,request.user.id,limit,0));
    } catch (error) { return sendError(reply, error, 400); }
  });
}
