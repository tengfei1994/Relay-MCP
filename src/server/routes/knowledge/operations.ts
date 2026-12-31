import { captureEvents, pendingCapture, captureEvent, captureCounts } from "../../../knowledge/capture-queries.js";
import { rebuildKnowledgeIndexes, invalidateEmbeddings, indexStatusQueries } from "../../../knowledge/index-maintenance.js";
import { importRunDetail, importRunItems, importRetrySource, retryOptions, importRunDiffs } from "../../../knowledge/import-history.js";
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
    const query = request.query as Record<string, unknown>; const store = getKnowledgeStore(); const projectId = query.projectId ? resolveProject(request.user.id, query.projectId).projectId : undefined; const limit = parseBoundedInt(query.limit, 100, 1, 500);
    const projectIds = projectId ? [projectId] : userProjectIds(request.user.id);
    if (!projectIds.length) return reply.send({ events: [], page: { limit, offset: 0, total: 0 } });
    const offset = parseBoundedInt(query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const {total, rows} = captureEvents(store, projectIds, limit, offset);
    return reply.send({ page: { limit, offset, total }, events: rows.map((row) => ({ id: row.id, type: row.type, occurredAt: row.occurred_at, projectId: row.project_id, projectName: row.project_name_snapshot, jobId: row.job_id, deploymentId: row.deployment_id, eventKey: row.event_key, payloadKeys: safeRows(() => Object.keys(JSON.parse(String(row.payload_json ?? "{}"))), []) })) });
  });

  app.get("/api/knowledge/operations/capture/queue", { onRequest: [app.authenticate] }, async (request, reply) => {
    const store = getKnowledgeStore(); const query = request.query as Record<string, unknown>; const limit = parseBoundedInt(query.limit, 20, 1, 100);
    const rows = pendingCapture(store, userProjectIds(request.user.id), limit);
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
      const event = captureEvent(store, body.data.eventId, projectId ? [projectId] : userProjectIds(request.user.id));
      const payload = event ? safeRows(() => JSON.parse(String((event as KnowledgeRow).payload_json ?? "{}")), {}) as Record<string, unknown> : {};
      const classified = event ? classifyRelayEvent({ id: String((event as KnowledgeRow).id), type: String((event as KnowledgeRow).type) as any, projectId: (event as KnowledgeRow).project_id ? String((event as KnowledgeRow).project_id) : undefined, projectNameSnapshot: (event as KnowledgeRow).project_name_snapshot ? String((event as KnowledgeRow).project_name_snapshot) : undefined, jobId: (event as KnowledgeRow).job_id ? String((event as KnowledgeRow).job_id) : undefined, deploymentId: (event as KnowledgeRow).deployment_id ? String((event as KnowledgeRow).deployment_id) : undefined, occurredAt: String((event as KnowledgeRow).occurred_at), eventKey: String((event as KnowledgeRow).event_key), payload }) : undefined;
      const eventProjectId = projectId ?? (event as KnowledgeRow | undefined)?.project_id;
      const { candidateCount, evidenceCount, candidateForEvent, observationForEvent, evidenceForEvent } = captureCounts(store, eventProjectId, event);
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
    const id = String((request.params as { id: string }).id); const store = getKnowledgeStore(); if (!request.user.isAdmin && !knowledgeReadAllowed(store, request.user.id)) return reply.status(403).send({ error: "Knowledge access denied" });
    const found = importRunDetail(store, id);
    if (!found || !await canReadImportRun(reply,store,request.user.id,found)) return reply.status(404).send({ error: "Ingest run not found" });
    const {batch_metadata_json:_metadata,...run}=found;
    return reply.send({ run, items: safeRows(() => importRunItems(store, id), []), diffs: safeRows(() => importRunDiffs(store, id), []) });
  });

  app.post("/api/knowledge/operations/ingest-runs/:id/retry", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const id = String((request.params as { id: string }).id);
    const store = getKnowledgeStore();
    const run = importRetrySource(store, id);
    if (!run?.source_root || !await canReadImportRun(reply,store,request.user.id,run)) return reply.status(404).send({ error: "Retry source is unavailable" });
    const key = idempotencyKey(request) ?? `retry:${id}`;
    const report = replayOrRun(store, request.user.id, "operations:ingest-retry", key,
      () => enqueueProductImport(store, retryOptions(run, key)), { id });
    store.audit({ actorId: request.user.id, action: "knowledge.operations.ingest_retry", entityType: "ingest_run", entityId: id, details: { retryRunId: report.id } }); return reply.status(202).send(report);
  });

  app.get("/api/knowledge/operations/index", { onRequest: [app.authenticate] }, async (_request, reply) => {
    const store = getKnowledgeStore();
    const [fts, other, lastRebuild] = await knowledgeRead(reply, store, indexStatusQueries()) as [Record<string, number>, Record<string, number>, KnowledgeRow | undefined];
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
    const result = replayOrRun(store, request.user.id, "operations:index-invalidate-embeddings", idempotencyKey(request), () => { const deleted = invalidateEmbeddings(store, projectId); return { ok: true, deleted, projectId, completedAt: new Date().toISOString() }; }, body.data);
    store.audit({ actorId: request.user.id, projectId, action: "knowledge.operations.index_invalidate_embeddings", entityType: "index", entityId: projectId ? `project:${projectId}` : "global", details: result }); return reply.send(result);
  });
}
