import { importCasebook, importContextFacts } from "../../../knowledge/importer.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { resolveProject, knowledgeUserEnabled, userProjectIds } from "./access.js";
import { knowledgeHealth } from "./health.js";
import { replayOrRun, idempotencyKey, sendError, safeRows, queryValue, parseBoundedInt, parseBoolean, type KnowledgeRow } from "./http.js";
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
        const documents = Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_documents WHERE project_id = ?").get(projectId) as { count?: number } | undefined)?.count ?? 0);
        const facts = Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_facts WHERE project_id = ?").get(projectId) as { count?: number } | undefined)?.count ?? 0);
        store.db.transaction(() => {
          store.db.prepare("DELETE FROM knowledge_fts WHERE document_id IN (SELECT id FROM knowledge_documents WHERE project_id = ?)").run(projectId);
          store.db.prepare("INSERT INTO knowledge_fts(document_id,title,body) SELECT c.document_id, d.title, c.content FROM knowledge_chunks c JOIN knowledge_documents d ON d.id = c.document_id WHERE d.project_id = ?").run(projectId);
          store.db.prepare("INSERT INTO knowledge_fts(document_id,title,body) SELECT d.id, d.title, d.body FROM knowledge_documents d WHERE d.project_id = ? AND NOT EXISTS (SELECT 1 FROM knowledge_chunks c WHERE c.document_id = d.id)").run(projectId);
          store.db.prepare("DELETE FROM knowledge_facts_fts WHERE rowid IN (SELECT rowid FROM knowledge_facts WHERE project_id = ?)").run(projectId);
          store.db.prepare("INSERT INTO knowledge_facts_fts(rowid,fact_id,text,tags) SELECT rowid,id,text,tags_json FROM knowledge_facts WHERE project_id = ?").run(projectId);
        })();
        store.audit({ actorId: request.user.id, projectId, action: "knowledge.reindex", entityType: "index", entityId: `project:${projectId}`, details: { documents, facts } });
        return { ok: true, projectId, documents, facts, completedAt: new Date().toISOString() };
      }, body.data);
      return reply.send(result);
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.get("/api/knowledge/index-status", { onRequest: [app.authenticate] }, async (request, reply) => {
    try {
      const { store, projectId } = resolveProject(request.user.id, (request.query as Record<string, unknown>).projectId);
      const counts = store.db.prepare("SELECT kind, lifecycle, COUNT(*) AS count FROM knowledge_documents WHERE project_id = ? GROUP BY kind,lifecycle ORDER BY kind,lifecycle").all(projectId);
      const [indexCoverage] = await knowledgeRead(reply, store, [{ sql: `SELECT
        (SELECT COUNT(*) FROM knowledge_documents WHERE project_id = ?) AS documents,
        (SELECT COUNT(DISTINCT f.document_id) FROM knowledge_fts f JOIN knowledge_documents d ON d.id = f.document_id WHERE d.project_id = ?) AS indexedDocuments,
        (SELECT COUNT(*) FROM knowledge_facts WHERE project_id = ?) AS facts,
        (SELECT COUNT(DISTINCT f.fact_id) FROM knowledge_facts_fts f JOIN knowledge_facts d ON d.id = f.fact_id WHERE d.project_id = ?) AS indexedFacts`, params: [projectId, projectId, projectId, projectId], mode: "get" }]) as Record<string, unknown>[];
      resolveProject(request.user.id, projectId);
      const staleReasons: string[] = [];
      if (Number(indexCoverage.documents ?? 0) !== Number(indexCoverage.indexedDocuments ?? 0)) staleReasons.push("document_index_incomplete");
      if (Number(indexCoverage.facts ?? 0) !== Number(indexCoverage.indexedFacts ?? 0)) staleReasons.push("fact_index_incomplete");
      const lastIngest = store.db.prepare("SELECT id,status,imported,skipped,failed,started_at,finished_at,error FROM knowledge_ingest_runs ORDER BY started_at DESC LIMIT 1").get();
      return reply.send({ projectId, stale: staleReasons.length > 0, staleReasons, indexCoverage, counts, lastIngest, checkedAt: new Date().toISOString() });
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.get("/api/knowledge/dashboard", { onRequest: [app.authenticate] }, async (request, reply) => {
    try {
      const { store, projectId } = resolveProject(request.user.id, (request.query as Record<string, unknown>).projectId);
      const kinds = ["product_document", "candidate", "case", "pattern", "playbook", "fact", "evidence"];
      const counts = safeRows(() => store.db.prepare("SELECT kind, lifecycle, COUNT(*) AS count FROM knowledge_documents WHERE project_id = ? GROUP BY kind, lifecycle ORDER BY kind, lifecycle").all(projectId) as Array<Record<string, unknown>>, []);
      const globalProductCount = knowledgeUserEnabled(request.user.id) ? safeRows(() => Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_documents d JOIN knowledge_product_classifications c ON c.document_id=d.id WHERE d.kind='product_document' AND d.lifecycle IN ('approved','verified') AND c.classification='product'").get() as { count?: number }).count ?? 0), 0) : 0;
      const evidenceCount = safeRows(() => Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_evidence WHERE project_id = ? AND deleted_at IS NULL").get(projectId) as { count?: number }).count ?? 0), 0);
      const totals = kinds.map((kind) => ({ kind, count: kind === "product_document" ? globalProductCount : kind === "evidence" ? evidenceCount : counts.filter((item) => String(item.kind) === kind).reduce((sum, item) => sum + Number(item.count ?? 0), 0) }));
      const backlog = safeRows(() => store.consumerBacklog("knowledge-capture"), { count: 0 });
      const lastReview = safeRows(() => store.db.prepare("SELECT r.id,r.action,r.entity_type,r.entity_id,r.created_at FROM knowledge_reviews r JOIN knowledge_documents d ON d.id = r.document_id WHERE d.project_id = ? ORDER BY r.created_at DESC LIMIT 1").get(projectId), undefined);
      const lastIngest = request.user.isAdmin && knowledgeUserEnabled(request.user.id) ? safeRows(() => store.db.prepare("SELECT id,status,imported,skipped,failed,started_at,finished_at FROM knowledge_ingest_runs WHERE json_valid(batch_metadata_json) AND json_extract(batch_metadata_json,'$.classification')='product' ORDER BY started_at DESC LIMIT 1").get(), undefined) : undefined;
      const recentEvents = safeRows(() => store.db.prepare("SELECT id,type,occurred_at,job_id,deployment_id FROM relay_domain_events WHERE project_id = ? ORDER BY occurred_at DESC LIMIT 10").all(projectId), []);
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
      const params: unknown[] = [];
      const where = ["e.deleted_at IS NULL"];
      if (projectId) {
        where.push("(e.project_id = ? OR EXISTS (SELECT 1 FROM knowledge_evidence_acl a WHERE a.evidence_id=e.id AND a.project_id=?))");
        params.push(projectId, projectId);
      } else {
        const projectIds = JSON.stringify(userProjectIds(request.user.id));
        where.push("(e.project_id IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM knowledge_evidence_acl a WHERE a.evidence_id=e.id AND a.project_id IN (SELECT value FROM json_each(?))))");
        params.push(projectIds, projectIds);
      }
      if (parseBoolean(query.unlinked)) where.push("NOT EXISTS (SELECT 1 FROM knowledge_entity_evidence x WHERE x.evidence_id = e.id)");
      const sourceKind = queryValue(query, "sourceKind"); if (sourceKind) { where.push("e.source_kind = ?"); params.push(sourceKind); }
      const retention = queryValue(query, "retention"); if (retention) { where.push("e.retention = ?"); params.push(retention); }
      const environment = queryValue(query, "environment"); if (environment) { where.push("(e.environment = ? OR EXISTS (SELECT 1 FROM knowledge_entity_evidence ee JOIN knowledge_documents d ON d.id = ee.entity_id WHERE ee.evidence_id = e.id AND d.environment = ?))"); params.push(environment, environment); }
      const createdAfter = queryValue(query, "createdAfter"); if (createdAfter) { where.push("e.created_at >= ?"); params.push(createdAfter); }
      const createdBefore = queryValue(query, "createdBefore"); if (createdBefore) { where.push("e.created_at <= ?"); params.push(createdBefore); }
      const sourceQuery = queryValue(query, "q"); if (sourceQuery) { where.push("(e.source_locator LIKE ? OR e.id LIKE ?)"); params.push(`%${sourceQuery}%`, `%${sourceQuery}%`); }
      const jobId = queryValue(query, "jobId"); if (jobId) { where.push("e.source_locator LIKE ?"); params.push(`%${jobId}%`); }
      const deploymentId = queryValue(query, "deploymentId"); if (deploymentId) { where.push("e.source_locator LIKE ?"); params.push(`%${deploymentId}%`); }
      const rows = store.db.prepare(`SELECT e.id,e.sha256,e.mime_type,e.size_bytes,e.source_kind,e.project_id,e.environment,e.source_locator,e.retention,e.created_at,
        (SELECT COUNT(*) FROM knowledge_entity_evidence x WHERE x.evidence_id=e.id) AS linked_count
        FROM knowledge_evidence e WHERE ${where.join(" AND ")} ORDER BY e.created_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as KnowledgeRow[];
      const total = store.db.prepare(`SELECT COUNT(*) AS count FROM knowledge_evidence e WHERE ${where.join(" AND ")}`).get(...params) as { count?: number };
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
      const params: unknown[] = [projectId];
      const kindClause = requestedKinds?.length ? ` AND d.kind IN (${requestedKinds.map(() => "?").join(",")})` : " AND d.kind != 'product_document'";
      if (requestedKinds?.length) params.push(...requestedKinds);
      const rows = store.db.prepare(`SELECT d.* FROM knowledge_documents d WHERE d.project_id = ?${kindClause} ORDER BY d.updated_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as KnowledgeRow[];
      const total = store.db.prepare(`SELECT COUNT(*) AS count FROM knowledge_documents d WHERE d.project_id = ?${kindClause}`).get(...params) as { count?: number };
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
