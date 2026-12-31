import { readDeadLetterPage } from "../../../knowledge/dead-letter-page.js";
import { classifyRelayEvent } from "../../../knowledge/event-classifier.js";
import { enqueueProductImport } from "../../../knowledge/ingest-worker.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { resolveProject, userProjectIds, knowledgeReviewAllowed, knowledgeReadAllowed } from "./access.js";
import { captureHealth, fullHealth } from "./health.js";
import { safeRows, sendError, parseBoundedInt, type KnowledgeRow, replayOrRun, idempotencyKey } from "./http.js";
import { listVisibleImportRuns, canReadImportRun } from "./import-runs.js";
import { knowledgeProviderSummary } from "./provider-access.js";
import { knowledgeRead } from "./reads.js";
import { type FastifyInstance } from "fastify";
import { readFileSync } from "node:fs";
import { z } from "zod";

export function readDeadLetters(store: ReturnType<typeof getKnowledgeStore>, limit = 50): Array<Record<string, unknown>> {
  const stateRoot = store.evidenceRoot ? store.evidenceRoot.replace(/[\\/]evidence[\\/]?$/, "") : ".relay-mcp";
  const paths = [`${stateRoot}/knowledge-event-spool.jsonl.dead-letter`, `${stateRoot}/knowledge-capture-dead-letter.jsonl`];
  return paths.flatMap((path) => safeRows(() => readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean).slice(-limit).map((line) => {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const event = parsed.event && typeof parsed.event === "object" ? parsed.event as Record<string, unknown> : parsed;
      const payload = event.payload && typeof event.payload === "object" ? event.payload as Record<string, unknown> : undefined;
      return {
        eventId: event.id ?? parsed.eventId,
        type: event.type ?? parsed.type,
        projectId: event.projectId ?? parsed.projectId,
        jobId: event.jobId ?? parsed.jobId,
        deploymentId: event.deploymentId ?? parsed.deploymentId,
        payloadKeys: payload ? Object.keys(payload).slice(0, 100) : undefined,
        error: parsed.error ? "Event processing failed" : undefined,
        attempts: parsed.attempts,
        sha256: parsed.sha256,
        length: parsed.length ?? line.length,
      };
    } catch { return { error: "invalid dead-letter record", length: line.length }; }
  }), []));
}

function rebuildKnowledgeIndexes(store: ReturnType<typeof getKnowledgeStore>, projectId?: string): { documents: number; facts: number } {
  const docs = projectId
    ? Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_documents WHERE project_id = ?").get(projectId) as { count?: number }).count ?? 0)
    : Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_documents").get() as { count?: number }).count ?? 0);
  const facts = projectId
    ? Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_facts WHERE project_id = ?").get(projectId) as { count?: number }).count ?? 0)
    : Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_facts").get() as { count?: number }).count ?? 0);
  store.db.transaction(() => {
    if (projectId) {
      store.db.prepare("DELETE FROM knowledge_fts WHERE document_id IN (SELECT id FROM knowledge_documents WHERE project_id = ?)").run(projectId);
      store.db.prepare("DELETE FROM knowledge_product_chunk_fts WHERE document_id IN (SELECT id FROM knowledge_documents WHERE project_id = ?)").run(projectId);
      store.db.prepare("DELETE FROM knowledge_facts_fts WHERE fact_id IN (SELECT id FROM knowledge_facts WHERE project_id = ?)").run(projectId);
      store.db.prepare("INSERT INTO knowledge_fts(document_id,title,body) SELECT c.document_id,d.title,c.content FROM knowledge_chunks c JOIN knowledge_documents d ON d.id=c.document_id WHERE d.project_id = ?").run(projectId);
      store.db.prepare("INSERT INTO knowledge_product_chunk_fts(chunk_id,document_id,title,body) SELECT c.id,c.document_id,d.title,c.content FROM knowledge_chunks c JOIN knowledge_documents d ON d.id=c.document_id WHERE d.kind='product_document' AND d.project_id=?").run(projectId);
      store.db.prepare("INSERT INTO knowledge_fts(document_id,title,body) SELECT d.id,d.title,d.body FROM knowledge_documents d WHERE d.project_id = ? AND NOT EXISTS (SELECT 1 FROM knowledge_chunks c WHERE c.document_id=d.id)").run(projectId);
      store.db.prepare("INSERT INTO knowledge_facts_fts(rowid,fact_id,text,tags) SELECT rowid,id,text,tags_json FROM knowledge_facts WHERE project_id = ?").run(projectId);
    } else {
      store.db.prepare("DELETE FROM knowledge_fts").run();
      store.db.prepare("DELETE FROM knowledge_product_chunk_fts").run();
      store.db.prepare("DELETE FROM knowledge_facts_fts").run();
      store.db.prepare("INSERT INTO knowledge_fts(document_id,title,body) SELECT c.document_id,d.title,c.content FROM knowledge_chunks c JOIN knowledge_documents d ON d.id=c.document_id").run();
      store.db.prepare("INSERT INTO knowledge_product_chunk_fts(chunk_id,document_id,title,body) SELECT c.id,c.document_id,d.title,c.content FROM knowledge_chunks c JOIN knowledge_documents d ON d.id=c.document_id WHERE d.kind='product_document'").run();
      store.db.prepare("INSERT INTO knowledge_fts(document_id,title,body) SELECT d.id,d.title,d.body FROM knowledge_documents d WHERE NOT EXISTS (SELECT 1 FROM knowledge_chunks c WHERE c.document_id=d.id)").run();
      store.db.prepare("INSERT INTO knowledge_facts_fts(rowid,fact_id,text,tags) SELECT rowid,id,text,tags_json FROM knowledge_facts").run();
    }
  })();
  return { documents: docs, facts };
}

export function registerOperations(app: FastifyInstance) {

  // Operations plane: these endpoints deliberately return summaries and
  // provenance, never raw credentials or complete event payloads.
  app.get("/api/knowledge/operations/capture", { onRequest: [app.authenticate] }, async (request, reply) => {
    try {
      const query = request.query as Record<string, unknown>; const store = getKnowledgeStore(); const projectId = query.projectId ? resolveProject(request.user.id, query.projectId).projectId : undefined;
      const health = captureHealth(store); const backlog = safeRows(() => store.consumerBacklog("knowledge-capture"), { count: 0 }); const owned=userProjectIds(request.user.id); const deadLetters = readDeadLetters(store, 100).filter(item=>owned.includes(String(item.projectId ?? "")));
      const heartbeat = health.captureWorker;
      const status = health.database.status !== "available" ? "Unavailable" : health.spool.degraded || heartbeat.status !== "running" ? "Degraded" : "Available";
      return reply.send({ status, projectId, checkedAt: new Date().toISOString(), capture: { lastSuccessAt: heartbeat.lastSeenAt, lastError: health.spool.lastDrainErrorClass, lastErrorAt: health.spool.lastDrainErrorAt, consecutiveFailures: Number(health.spool.failedWrites ?? 0) + Number(health.spool.drainFailures ?? 0) }, backlog, spool:health.spool, deadLetterCount: deadLetters.length, deadLetters: deadLetters.slice(-50), diagnostics: [heartbeat.status !== "running" ? "remote-ops-mcp heartbeat is stale or not seen" : undefined, projectId ? undefined : "Project filter not selected; showing shared capture status"].filter(Boolean) });
    } catch (error) { return sendError(reply, error, 400); }
  });

  app.get("/api/knowledge/operations/capture/events", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>; const store = getKnowledgeStore(); const projectId = query.projectId ? resolveProject(request.user.id, query.projectId).projectId : undefined; const limit = parseBoundedInt(query.limit, 100, 1, 500); const params: unknown[] = [];
    const where = ["1=1"]; if (projectId) { where.push("project_id=?"); params.push(projectId); } else {
      const owned = userProjectIds(request.user.id);
      if (!owned.length) return reply.send({ events: [], page: { limit, offset: 0, total: 0 } });
      where.push(`project_id IN (${owned.map(() => "?").join(",")})`); params.push(...owned);
    }
    const offset = parseBoundedInt(query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const total = Number((store.db.prepare(`SELECT COUNT(*) AS count FROM relay_domain_events WHERE ${where.join(" AND ")}`).get(...params) as { count: number }).count);
    const rows = store.db.prepare(`SELECT id,type,occurred_at,project_id,project_name_snapshot,job_id,deployment_id,event_key,payload_json FROM relay_domain_events WHERE ${where.join(" AND ")} ORDER BY occurred_at DESC,id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as KnowledgeRow[];
    return reply.send({ page: { limit, offset, total }, events: rows.map((row) => ({ id: row.id, type: row.type, occurredAt: row.occurred_at, projectId: row.project_id, projectName: row.project_name_snapshot, jobId: row.job_id, deploymentId: row.deployment_id, eventKey: row.event_key, payloadKeys: safeRows(() => Object.keys(JSON.parse(String(row.payload_json ?? "{}"))), []) })) });
  });

  app.get("/api/knowledge/operations/capture/queue", { onRequest: [app.authenticate] }, async (request, reply) => {
    const store = getKnowledgeStore(); const query = request.query as Record<string, unknown>; const limit = parseBoundedInt(query.limit, 20, 1, 100);
    const rows = store.db.prepare("SELECT c.event_id, c.attempts, c.available_at, c.claimed_until, c.last_error, e.type, e.occurred_at, e.project_id, e.job_id, e.deployment_id FROM knowledge_outbox_claims c JOIN relay_domain_events e ON e.id = c.event_id WHERE c.consumer_name = ? AND c.consumed_at IS NULL AND e.project_id IN (SELECT value FROM json_each(?)) ORDER BY c.available_at ASC LIMIT ?").all("knowledge-capture",JSON.stringify(userProjectIds(request.user.id)),limit) as KnowledgeRow[];
    const backlog = store.consumerBacklog("knowledge-capture");
    return reply.send({ consumer: "knowledge-capture", pending: backlog.count, oldestAvailableAt: backlog.oldestAvailableAt, entries: rows.map((row) => ({ eventId: row.event_id, type: row.type, occurredAt: row.occurred_at, projectId: row.project_id, jobId: row.job_id, deploymentId: row.deployment_id, attempts: row.attempts, availableAt: row.available_at, claimedUntil: row.claimed_until, lastError: row.last_error ? "Event processing failed" : undefined })) });
  });

  app.post("/api/knowledge/operations/capture/replay", { onRequest: [app.authenticate] }, async (request, reply) => {
    const store = getKnowledgeStore();
    if (!request.user.isAdmin && !knowledgeReviewAllowed(store, request.user.id)) return reply.status(403).send({ error: "Reviewer access required" });
    const body = z.object({
      eventIds: z.array(z.string().min(1)).max(5000).optional(),
      projectId: z.number().int().positive().optional(),
      type: z.string().min(1).max(100).optional(),
      from: z.string().datetime().optional(),
      to: z.string().datetime().optional(),
      limit: z.number().int().min(1).max(5000).optional(),
      dryRun: z.boolean().optional(),
    }).safeParse(request.body ?? {});
    if (!body.success) return reply.status(400).send({ error: "Invalid capture replay request", details: body.error.issues });
    const projectId = body.data.projectId ? String(resolveProject(request.user.id, body.data.projectId).projectId) : undefined;
    if (!body.data.eventIds?.length && !projectId && !body.data.type && !body.data.from && !body.data.to) return reply.status(400).send({ error: "At least one replay filter is required" });
    const result = replayOrRun(store, request.user.id, "operations:capture-replay", idempotencyKey(request), () => store.replayCaptureEvents({ ...body.data, projectId,allowedProjectIds:userProjectIds(request.user.id) }), body.data);
    store.audit({ actorId: request.user.id, projectId, action: "knowledge.operations.capture_replay", entityType: "capture", entityId: `replay:${Date.now()}`, details: { ...result, dryRun: Boolean(body.data.dryRun) } });
    return reply.send({ ok: true, ...result, dryRun: Boolean(body.data.dryRun), queuedFor: "knowledge-capture", note: body.data.dryRun ? "No events were changed." : "Events are queued for the Capture Worker." });
  });

  app.get("/api/knowledge/operations/capture/dead-letter", { onRequest: [app.authenticate] }, async (request, reply) => {
    const store = getKnowledgeStore();
    if (!request.user.isAdmin && !knowledgeReadAllowed(store, request.user.id)) return reply.status(403).send({ error: "Knowledge access denied" });
    const query = request.query as Record<string, unknown>;
    const limit = parseBoundedInt(query.limit, 10, 1, 100);
    const offset = parseBoundedInt(query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const stateRoot = store.evidenceRoot ? store.evidenceRoot.replace(/[\\/]evidence[\\/]?$/, "") : ".relay-mcp";
    const owned = userProjectIds(request.user.id);
    const page=await readDeadLetterPage([`${stateRoot}/knowledge-event-spool.jsonl.dead-letter`, `${stateRoot}/knowledge-capture-dead-letter.jsonl`], limit, offset, owned);
    return reply.send({...page,deadLetters:page.deadLetters.map(({sourcePath:_sourcePath,error,...record})=>({...record,error:error ? "Event processing failed" : undefined}))});
  });

  app.post("/api/knowledge/operations/capture/smoke-test", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin && !knowledgeReviewAllowed(getKnowledgeStore(), request.user.id)) return reply.status(403).send({ error: "Reviewer access required" });
    const body = z.object({ projectId: z.number().int().positive().optional(), eventId: z.string().min(1).optional() }).safeParse(request.body ?? {}); if (!body.success) return reply.status(400).send({ error: "Invalid smoke-test request" });
    const store = getKnowledgeStore(); const projectId = body.data.projectId ? resolveProject(request.user.id, body.data.projectId).projectId : undefined;
    const result = replayOrRun(store, request.user.id, "operations:capture-smoke-test", idempotencyKey(request), () => {
      const allowed=JSON.stringify(projectId ? [projectId] : userProjectIds(request.user.id));
      const event = body.data.eventId ? store.db.prepare("SELECT id,type,project_id,project_name_snapshot,job_id,deployment_id,event_key,occurred_at,payload_json FROM relay_domain_events WHERE id=? AND project_id IN (SELECT value FROM json_each(?))").get(body.data.eventId,allowed) : store.db.prepare("SELECT id,type,project_id,project_name_snapshot,job_id,deployment_id,event_key,occurred_at,payload_json FROM relay_domain_events WHERE project_id IN (SELECT value FROM json_each(?)) ORDER BY occurred_at DESC LIMIT 1").get(allowed);
      const payload = event ? safeRows(() => JSON.parse(String((event as KnowledgeRow).payload_json ?? "{}")), {}) as Record<string, unknown> : {};
      const classified = event ? classifyRelayEvent({ id: String((event as KnowledgeRow).id), type: String((event as KnowledgeRow).type) as any, projectId: (event as KnowledgeRow).project_id ? String((event as KnowledgeRow).project_id) : undefined, projectNameSnapshot: (event as KnowledgeRow).project_name_snapshot ? String((event as KnowledgeRow).project_name_snapshot) : undefined, jobId: (event as KnowledgeRow).job_id ? String((event as KnowledgeRow).job_id) : undefined, deploymentId: (event as KnowledgeRow).deployment_id ? String((event as KnowledgeRow).deployment_id) : undefined, occurredAt: String((event as KnowledgeRow).occurred_at), eventKey: String((event as KnowledgeRow).event_key), payload }) : undefined;
      const eventProjectId = projectId ?? (event as KnowledgeRow | undefined)?.project_id;
      const candidateCount = eventProjectId ? Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_documents WHERE kind='candidate' AND project_id=?").get(eventProjectId) as { count?: number }).count ?? 0) : 0;
      const evidenceCount = eventProjectId ? Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_evidence WHERE project_id=? AND deleted_at IS NULL").get(eventProjectId) as { count?: number }).count ?? 0) : 0;
      const candidateForEvent = eventProjectId && event ? Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_candidates c JOIN knowledge_documents d ON d.id=c.id WHERE d.project_id=? AND (c.event_id=? OR c.job_id=? OR c.deployment_id=?)").get(eventProjectId, (event as KnowledgeRow).id, (event as KnowledgeRow).job_id ?? null, (event as KnowledgeRow).deployment_id ?? null) as { count?: number }).count ?? 0) : 0;
      const observationForEvent = eventProjectId && event ? Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_observations WHERE project_id=? AND event_id=?").get(eventProjectId,(event as KnowledgeRow).id) as {count?:number}).count ?? 0) : 0;
      const evidenceForEvent = eventProjectId && event ? Number((store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_evidence WHERE project_id=? AND deleted_at IS NULL AND (source_locator LIKE ? OR source_locator LIKE ? OR source_locator LIKE ?)").get(eventProjectId, `%${String((event as KnowledgeRow).id)}%`, `%${String((event as KnowledgeRow).job_id ?? "__no_job__")}%`, `%${String((event as KnowledgeRow).deployment_id ?? "__no_deployment__")}%`) as { count?: number }).count ?? 0) : 0;
      const eventSummary = event ? { id: (event as KnowledgeRow).id, type: (event as KnowledgeRow).type, occurredAt: (event as KnowledgeRow).occurred_at, projectId: (event as KnowledgeRow).project_id, jobId: (event as KnowledgeRow).job_id, deploymentId: (event as KnowledgeRow).deployment_id } : undefined;
      const pipelineComplete=Boolean(event) && (!(classified?.captureCandidate || classified?.storeObservation) || observationForEvent>0);
      return { ok:pipelineComplete, readOnly: true, event: eventSummary, classification: classified, checks: { knowledgeDb: true, eventStore: Boolean(event), candidateProjection: candidateCount, evidenceProjection: evidenceCount, candidateForEvent, observationForEvent,evidenceForEvent,pipelineComplete, spool: captureHealth(store).spool } };
    }, body.data);
    store.audit({ actorId: request.user.id, projectId, action: "knowledge.operations.capture_smoke_test", entityType: "capture", entityId: String((result as any).event?.id ?? "none"), details: { readOnly: true } });
    return reply.send(result);
  });

  app.get("/api/knowledge/operations/ingest-runs", { onRequest: [app.authenticate] }, async (request, reply) => {
    const store = getKnowledgeStore(); if (!request.user.isAdmin && !knowledgeReadAllowed(store, request.user.id)) return reply.status(403).send({ error: "Knowledge access denied" }); const query = request.query as Record<string, unknown>; const limit = parseBoundedInt(query.limit, 100, 1, 500); const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
    return reply.send(await listVisibleImportRuns(reply,store,request.user.id,limit,offset));
  });

  app.get("/api/knowledge/operations/ingest-runs/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    const id = String((request.params as { id: string }).id); const store = getKnowledgeStore(); if (!request.user.isAdmin && !knowledgeReadAllowed(store, request.user.id)) return reply.status(403).send({ error: "Knowledge access denied" }); const found = store.db.prepare("SELECT id,status,imported,skipped,failed,started_at,finished_at,source_commit,source_sha256,batch_metadata_json FROM knowledge_ingest_runs WHERE id=?").get(id) as KnowledgeRow | undefined; if (!found || !await canReadImportRun(reply,store,request.user.id,found)) return reply.status(404).send({ error: "Ingest run not found" }); const {batch_metadata_json:_metadata,...run}=found;
    return reply.send({ run, items: safeRows(() => store.db.prepare("SELECT id,relative_path,document_id,status,source_sha256,warning,error,created_at,updated_at FROM knowledge_product_document_items WHERE run_id=? ORDER BY relative_path").all(id), []), diffs: safeRows(() => store.db.prepare("SELECT id,document_id,against_document_id,review_status,reviewed_by,reviewed_at,created_at,updated_at FROM knowledge_product_document_revisions WHERE document_id IN (SELECT document_id FROM knowledge_product_document_items WHERE run_id=?) OR against_document_id IN (SELECT document_id FROM knowledge_product_document_items WHERE run_id=?)").all(id, id), []) });
  });

  app.post("/api/knowledge/operations/ingest-runs/:id/retry", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const id = String((request.params as { id: string }).id); const store = getKnowledgeStore(); const run = store.db.prepare("SELECT id,source_root,batch_metadata_json FROM knowledge_ingest_runs WHERE id=?").get(id) as KnowledgeRow | undefined; if (!run?.source_root || !await canReadImportRun(reply,store,request.user.id,run)) return reply.status(404).send({ error: "Retry source is unavailable" });
    const metadata = safeRows(() => JSON.parse(String(run.batch_metadata_json ?? "{}")), {}) as Record<string, unknown>; const key = idempotencyKey(request) ?? `retry:${id}`;
    const report = replayOrRun(store, request.user.id, "operations:ingest-retry", key, () => enqueueProductImport(store, { root: String(run.source_root), sampleManagerVersion: String(metadata.sampleManagerVersion ?? ""), product: metadata.product ? String(metadata.product) : undefined, solution: metadata.solution ? String(metadata.solution) : undefined, module: metadata.module ? String(metadata.module) : undefined, language: metadata.language ? String(metadata.language) : undefined, authority: metadata.authority ? String(metadata.authority) : undefined, documentFamilyId: metadata.documentFamilyId ? String(metadata.documentFamilyId) : undefined, manifestPath: metadata.manifestPath ? String(metadata.manifestPath) : undefined, classification: metadata.classification === "product" || metadata.classification === "project" ? metadata.classification : undefined, sourceProjectId: metadata.sourceProjectId ? String(metadata.sourceProjectId) : undefined, idempotencyKey: key }), { id });
    store.audit({ actorId: request.user.id, action: "knowledge.operations.ingest_retry", entityType: "ingest_run", entityId: id, details: { retryRunId: report.id } }); return reply.status(202).send(report);
  });

  app.get("/api/knowledge/operations/index", { onRequest: [app.authenticate] }, async (_request, reply) => {
    const store = getKnowledgeStore();
    const [fts, other, lastRebuild] = await knowledgeRead(reply, store, [
      { sql: "SELECT COUNT(*) AS indexedRows,COUNT(DISTINCT document_id) AS indexedDocuments FROM knowledge_fts", mode: "get", fallback: { indexedRows: 0, indexedDocuments: 0 } },
      { sql: "SELECT (SELECT COUNT(*) FROM knowledge_documents) AS documents,(SELECT COUNT(*) FROM knowledge_facts) AS facts,(SELECT COUNT(DISTINCT fact_id) FROM knowledge_facts_fts) AS indexedFacts,(SELECT COUNT(*) FROM knowledge_embeddings) AS vectors", mode: "get", fallback: { documents: 0, facts: 0, indexedFacts: 0, vectors: 0 } },
      { sql: "SELECT occurred_at,details_json FROM knowledge_audit WHERE action IN ('knowledge.reindex','knowledge.operations.index_rebuild') ORDER BY occurred_at DESC LIMIT 1", mode: "get", fallback: undefined },
    ]) as [Record<string, number>, Record<string, number>, KnowledgeRow | undefined];
    const coverage = { documents: other.documents, indexedDocuments: fts.indexedDocuments, facts: other.facts, indexedFacts: other.indexedFacts };
    const health = fullHealth(store, fts.indexedRows, other.vectors);
    return reply.send({ index: { ...coverage, stale: Number(coverage.documents) !== Number(coverage.indexedDocuments) || Number(coverage.facts) !== Number(coverage.indexedFacts), lastRebuild }, providers: knowledgeProviderSummary(store), health });
  });

  app.get("/api/knowledge/operations/providers", { onRequest: [app.authenticate] }, async (_request, reply) => reply.send({ providers: knowledgeProviderSummary(getKnowledgeStore()) }));

  app.post("/api/knowledge/operations/providers/test", { onRequest: [app.authenticate] }, async (request, reply) => {
    const store = getKnowledgeStore(); if (!request.user.isAdmin && !knowledgeReviewAllowed(store, request.user.id)) return reply.status(403).send({ error: "Reviewer access required" });
    const body = z.object({ provider: z.string().trim().min(1).max(100).optional() }).safeParse(request.body ?? {}); if (!body.success) return reply.status(400).send({ error: "Invalid provider test request" });
    const result = replayOrRun(store, request.user.id, "operations:provider-test", idempotencyKey(request), () => {
      const providers = knowledgeProviderSummary(store); const selected = body.data.provider ? providers.filter((item) => String(item.name).toLowerCase() === body.data.provider!.toLowerCase()) : providers;
      if (body.data.provider && selected.length === 0) throw new Error(`Provider '${body.data.provider}' is not registered`);
      return { ok: true, readOnly: true, testedAt: new Date().toISOString(), providers: selected.map((item) => ({ ...item, probe: item.status === "ready" ? "available" : item.status === "disabled" ? "not_configured" : "degraded" })) };
    }, body.data);
    store.audit({ actorId: request.user.id, action: "knowledge.operations.provider_test", entityType: "provider", entityId: body.data.provider ?? "all", details: result });
    return reply.send(result);
  });

  app.post("/api/knowledge/operations/index/rebuild", { onRequest: [app.authenticate] }, async (request, reply) => {
    const store = getKnowledgeStore(); if (!request.user.isAdmin && !knowledgeReviewAllowed(store, request.user.id)) return reply.status(403).send({ error: "Reviewer access required" });
    const body = z.object({ projectId: z.number().int().positive().optional() }).safeParse(request.body ?? {}); if (!body.success) return reply.status(400).send({ error: "Invalid rebuild request" });
    const projectId = body.data.projectId ? resolveProject(request.user.id, body.data.projectId).projectId : undefined;
    const result = replayOrRun(store, request.user.id, "operations:index-rebuild", idempotencyKey(request), () => ({ ok: true, ...(rebuildKnowledgeIndexes(store, projectId)), projectId, completedAt: new Date().toISOString() }), body.data);
    store.audit({ actorId: request.user.id, projectId, action: "knowledge.operations.index_rebuild", entityType: "index", entityId: projectId ? `project:${projectId}` : "global", details: result }); return reply.send(result);
  });

  app.post("/api/knowledge/operations/index/invalidate-embeddings", { onRequest: [app.authenticate] }, async (request, reply) => {
    const store = getKnowledgeStore(); if (!request.user.isAdmin && !knowledgeReviewAllowed(store, request.user.id)) return reply.status(403).send({ error: "Reviewer access required" });
    const body = z.object({ projectId: z.number().int().positive().optional() }).safeParse(request.body ?? {}); if (!body.success) return reply.status(400).send({ error: "Invalid embedding invalidation request" });
    const projectId = body.data.projectId ? resolveProject(request.user.id, body.data.projectId).projectId : undefined;
    const result = replayOrRun(store, request.user.id, "operations:index-invalidate-embeddings", idempotencyKey(request), () => { const deleted = projectId ? store.db.prepare("DELETE FROM knowledge_embeddings WHERE document_id IN (SELECT id FROM knowledge_documents WHERE project_id=?)").run(projectId).changes : store.db.prepare("DELETE FROM knowledge_embeddings").run().changes; return { ok: true, deleted, projectId, completedAt: new Date().toISOString() }; }, body.data);
    store.audit({ actorId: request.user.id, projectId, action: "knowledge.operations.index_invalidate_embeddings", entityType: "index", entityId: projectId ? `project:${projectId}` : "global", details: result }); return reply.send(result);
  });
}
