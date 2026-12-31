import { controlWikiGenerationJob, WikiGenerationControlError } from "../../../knowledge/ingest-controls.js";
import { enqueueWikiGenerationDetailed } from "../../../knowledge/ingest-worker.js";
import { listWikiTopicGenerationStatuses } from "../../../knowledge/wiki-generation.js";
import { wikiJobView, wikiFailureMessage } from "../../../knowledge/wiki-job-view.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { canReadProject, knowledgeUserEnabled } from "./access.js";
import { queryValue, parseBoundedInt, type KnowledgeRow, safeRows, sendError } from "./http.js";
import { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";

export function registerWikiGeneration(app: FastifyInstance) {

  app.get("/api/knowledge/wiki/generation", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>, projectId = queryValue(query, "projectId"), environment = queryValue(query, "environment");
    if (!projectId && environment) return reply.status(400).send({ error: "environment requires projectId" });
    const store = getKnowledgeStore();
    if (projectId && !canReadProject(request.user.id, projectId)) return reply.status(403).send({ error: "Project access denied" });
    const scopeProject = projectId ?? "", scopeEnvironment = environment ?? "";
    const jobLimit = parseBoundedInt(query.limit, 20, 1, 100), jobOffset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
    const topicLimit = parseBoundedInt(query.topicLimit, 25, 1, 100), topicOffset = parseBoundedInt(query.topicOffset, 0, 0, 1_000_000);
    const includePublic = knowledgeUserEnabled(request.user.id);
    const scope = { projectId, environment, includePublic };
    const canManage = request.user.isAdmin && includePublic;
    const view = wikiJobView(store, scope, canManage);
    const topicRecords = queryValue(query, "view") === "jobs" ? [] : listWikiTopicGenerationStatuses(store, scope);
    const topicStatuses = topicRecords.slice(topicOffset, topicOffset + topicLimit).map(view.topic);
    const jobScope = "kind='wiki_generation' AND COALESCE(json_extract(payload_json,'$.projectId'),'')=? AND COALESCE(json_extract(payload_json,'$.environment'),'')=?";
    const jobTotal = Number((store.db.prepare(`SELECT COUNT(*) AS count FROM knowledge_ingest_jobs WHERE ${jobScope}`).get(scopeProject, scopeEnvironment) as { count?: number } | undefined)?.count ?? 0);
    const jobs = (store.db.prepare(`SELECT * FROM knowledge_ingest_jobs WHERE ${jobScope} ORDER BY CASE WHEN status IN ('queued','running') THEN 0 ELSE 1 END, updated_at DESC, id DESC LIMIT ? OFFSET ?`).all(scopeProject, scopeEnvironment, jobLimit, jobOffset) as KnowledgeRow[]).map(view.job);
    const activeJobs = (store.db.prepare(`SELECT * FROM knowledge_ingest_jobs WHERE ${jobScope} AND status IN ('queued','running') ORDER BY updated_at DESC, id DESC`).all(scopeProject, scopeEnvironment) as KnowledgeRow[]).map(view.job);
    const jobId = queryValue(query, "jobId");
    const focusedRow = !canManage ? undefined : (jobId
      ? store.db.prepare(`SELECT * FROM knowledge_ingest_jobs WHERE ${jobScope} AND id=?`).get(scopeProject, scopeEnvironment, jobId)
      : store.db.prepare(`SELECT * FROM knowledge_ingest_jobs WHERE ${jobScope} AND trigger_kind='manual'
          AND json_array_length(payload_json,'$.topicGroupIds')=1 ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(scopeProject, scopeEnvironment)) as KnowledgeRow | undefined;
    const focusedJob = focusedRow && view.job(focusedRow);
    const states = queryValue(query, "view") === "topics" ? [] : topicRecords.map((topic) => ({
      topic_group_id: topic.topicGroupId,
      status: topic.generationStatus,
      generated_page_id: topic.generatedPageId ?? null,
      attempt_count: topic.attemptCount,
      source_fingerprint: topic.sourceFingerprint ?? null,
      last_error: topic.lastError ? wikiFailureMessage(topic.lastError) : null,
      updated_at: topic.updatedAt ?? null,
      job_id: topic.jobId ?? null,
      trigger_kind: topic.triggerKind ?? null,
    }));
    const summary = topicRecords.reduce((result, topic) => {
      result.total += 1;
      if (topic.protected) result.protected += 1;
      else if (topic.needsUpdate || topic.migrationPending) result.changed += 1;
      if (topic.generationStatus === "succeeded") result.generated += 1;
      else if (topic.generationStatus === "failed") result.failed += 1;
      else if (topic.generationStatus === "queued" || topic.generationStatus === "running") result.inProgress += 1;
      else if (topic.generationStatus === "paused") result.paused += 1;
      else result.notStarted += 1;
      return result;
    }, { total: 0, generated: 0, failed: 0, inProgress: 0, paused: 0, notStarted: 0, changed: 0, protected: 0 });
    return reply.send({ states, jobs, activeJobs, focusedJob, jobsPage: { limit: jobLimit, offset: jobOffset, total: jobTotal }, topics: topicStatuses, topicsPage: { limit: topicLimit, offset: topicOffset, total: topicRecords.length }, summary });
  });
  app.post("/api/knowledge/ingest-jobs/:id/control", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator permission is required" });
    const body = z.object({ action: z.enum(["pause", "resume"]) }).safeParse(request.body ?? {});
    if (!body.success) return reply.status(400).send({ error: "A pause or resume action is required" });
    const id = String((request.params as { id: string }).id);
    try {
      const row=getKnowledgeStore().db.prepare("SELECT payload_json FROM knowledge_ingest_jobs WHERE id=?").get(id) as {payload_json?:string}|undefined;
      if (!row) return reply.status(404).send({error:"Ingest job not found"});
      const payload=safeRows(()=>JSON.parse(String(row.payload_json ?? "{}")) as Record<string,unknown>,{}),projectId=payload.projectId ? String(payload.projectId) : undefined;
      if (projectId ? !canReadProject(request.user.id,projectId) : !knowledgeUserEnabled(request.user.id)) return reply.status(404).send({error:"Ingest job not found"});
      const job = controlWikiGenerationJob(getKnowledgeStore(), id, body.data.action, request.user.id);
      return reply.send({ job });
    } catch (error) {
      if (error instanceof WikiGenerationControlError) {
        const status = error.code === "not_found" ? 404 : error.code === "terminal" || error.code === "conflict" || error.code === "unsupported_kind" ? 409 : 400;
        return reply.status(status).send({ error: error.message, code: error.code });
      }
      return sendError(reply, error, 400);
    }
  });
  app.post("/api/knowledge/wiki/generation", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator permission required" });
    const body = z.object({ projectId: z.string().trim().min(1).optional(), environment: z.string().trim().min(1).optional(), retryFailed: z.boolean().optional(),
      topicGroupIds: z.array(z.string().trim().min(1)).min(1).max(500).optional() }).safeParse(request.body ?? {});
    if (!body.success) return reply.status(400).send({ error: "Invalid Wiki generation request" });
    if (body.data.environment && !body.data.projectId) return reply.status(400).send({ error: "environment requires projectId" });
    if (!knowledgeUserEnabled(request.user.id)) return reply.status(403).send({error:"Product Knowledge access is required to generate Wiki pages that may include public sources"});
    if (body.data.projectId && !canReadProject(request.user.id, body.data.projectId)) return reply.status(403).send({ error: "Project access denied" });
    const requested = body.data.topicGroupIds && new Set(body.data.topicGroupIds);
    const store = getKnowledgeStore(), topics = listWikiTopicGenerationStatuses(store, body.data)
      .filter(topic => !requested || requested.has(topic.topicGroupId));
    const retryFailed = body.data.retryFailed === true;
    const eligible = topics.filter(topic => !topic.protected && (topic.generationStatus === "not_started" ||
      (topic.generationStatus === "succeeded" && topic.needsUpdate) || (retryFailed && topic.generationStatus === "failed")));
    const result = enqueueWikiGenerationDetailed(store, { topicGroupIds: eligible.map(topic => topic.topicGroupId), projectId: body.data.projectId, environment: body.data.environment, triggerId: `manual-${randomUUID()}`, triggerKind: "manual" });
    const inProgress = topics.filter(topic => topic.generationStatus === "queued" || topic.generationStatus === "running" || topic.generationStatus === "paused").length;
    const generated = topics.filter(topic => topic.generationStatus === "succeeded" && !topic.needsUpdate).length;
    const skipped = Math.max(0, topics.length - result.queuedTopicGroupIds.length);
    if (!result.queuedTopicGroupIds.length && inProgress > 0) {
      return reply.status(409).send({ error: "Wiki generation is already in progress for the selected topics. Refresh the job to monitor it.", code: "generation_in_progress", job: result.job, queued: 0, total: topics.length, skipped, generated, inProgress });
    }
    return reply.status(result.job ? 202 : 200).send({ job: result.job, queued: result.queuedTopicGroupIds.length, total: topics.length, skipped, generated, inProgress });
  });
}
