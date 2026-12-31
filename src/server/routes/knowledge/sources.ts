import {
  artifactSet,
  publishArtifactSet,
  retireSet,
  retirePublication,
  publishedBaselines,
  baselineCount,
  isPublished,
  snapshotProject,
  publishedBaseline,
  baselineFiles,
  baselineFileCount,
  countPublishedPair,
  artifactSets,
  projectSnapshots,
  sourceSearch,
  sourceIds,
  sourceManifest,
} from "../../../knowledge/source-queries.js";
import { ingestArtifactSet, ingestProjectSnapshot } from "../../../knowledge/artifact-ingest.js";
import { enqueueArtifactImport } from "../../../knowledge/ingest-worker.js";
import { compareSourceBaselines } from "../../../knowledge/source-baseline.js";
import { compareSourceUpgradeWithSymbols } from "../../../knowledge/source-symbol.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { knowledgeReadAllowed, resolveProject, userProjectIds, knowledgeUserEnabled, canReadProject } from "./access.js";
import { sendError, parseBoundedInt, queryValue } from "./http.js";
import { type FastifyInstance } from "fastify";
import { z } from "zod";

export function registerSources(app: FastifyInstance) {
  app.post("/api/knowledge/artifact-sets/import", { onRequest: [app.authenticate] }, async (request, reply) => {
    const body = z.object({ source: z.string().min(1), name: z.string().min(1), kind: z.string().optional(), version: z.string().optional(), solution: z.string().optional(), storageUri: z.string().optional(), asynchronous: z.boolean().optional().default(true) }).safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid artifact import request", details: body.error.issues });
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    try { const store = getKnowledgeStore(); if (body.data.asynchronous) return reply.status(202).send(enqueueArtifactImport(store, body.data)); const report = ingestArtifactSet(store, body.data); return reply.send(report); } catch (error) { return sendError(reply, error, 400); }
  });
  app.get("/api/knowledge/artifact-sets", { onRequest: [app.authenticate] }, async (request, reply) => {
    const accessStore = getKnowledgeStore(); if (!knowledgeReadAllowed(accessStore, request.user.id)) return reply.status(403).send({ error: "Knowledge access denied" });
    const store = accessStore; const q = request.query as Record<string, unknown>; const limit = parseBoundedInt(q.limit, 100, 1, 500);
    const sets = artifactSets(store, request.user.isAdmin, limit);
    return reply.send({ sets });
  });
  app.post("/api/knowledge/artifact-sets/:id/publish", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const id = String((request.params as { id: string }).id); const store = getKnowledgeStore(); const exists = artifactSet(store, id);
    if (!exists) return reply.status(404).send({ error: "Artifact set not found" });
    const now = new Date().toISOString(); publishArtifactSet(store, id, request.user.id, now);
    store.audit({ actorId: request.user.id, action: "knowledge.artifact_set.publish", entityType: "artifact_set", entityId: id }); return reply.send({ ok: true, id, status: "published", publishedAt: now });
  });
  app.post("/api/knowledge/artifact-sets/:id/retire", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const id = String((request.params as { id: string }).id); const store = getKnowledgeStore(); const now = new Date().toISOString(); const result = retireSet(store, now, id);
    if (!result.changes) return reply.status(404).send({ error: "Artifact set not found" }); retirePublication(store, now, id); store.audit({ actorId: request.user.id, action: "knowledge.artifact_set.retire", entityType: "artifact_set", entityId: id }); return reply.send({ ok: true, id, status: "retired" });
  });
  app.post("/api/knowledge/project-snapshots/import", { onRequest: [app.authenticate] }, async (request, reply) => {
    const body = z.object({ source: z.string().min(1), name: z.string().min(1), projectId: z.string().min(1), version: z.string().optional(), storageUri: z.string().optional() }).safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid project snapshot request", details: body.error.issues });
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    try { resolveProject(request.user.id,body.data.projectId); return reply.send(ingestProjectSnapshot(getKnowledgeStore(), body.data)); } catch (error) { return sendError(reply, error, 400); }
  });
  app.get("/api/knowledge/source-baselines", { onRequest: [app.authenticate] }, async (request, reply) => {
    const store = getKnowledgeStore(); if (!knowledgeReadAllowed(store, request.user.id)) return reply.status(403).send({ error: "Knowledge access denied" });
    const query = request.query as Record<string, unknown>; const limit = parseBoundedInt(query.limit, 100, 1, 500); const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
    const baselines = publishedBaselines(store, limit, offset);
    const total = baselineCount(store);
    return reply.send({ baselines, page: { limit, offset, total: Number(total.count ?? 0) } });
  });
  app.get("/api/knowledge/project-snapshots", { onRequest: [app.authenticate] }, async (request, reply) => {
    const store = getKnowledgeStore();
    const query = request.query as Record<string, unknown>; const limit = parseBoundedInt(query.limit, 100, 1, 500); const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
    const {snapshots, total} = projectSnapshots(store, userProjectIds(request.user.id), knowledgeUserEnabled(request.user.id), limit, offset);
    return reply.send({ snapshots, page: { limit, offset, total: Number(total.count ?? 0) } });
  });
  app.get("/api/knowledge/source-search", { onRequest: [app.authenticate] }, async (request, reply) => {
    const q = request.query as Record<string, unknown>; const query = queryValue(q, "query") ?? queryValue(q, "q"); if (!query) return reply.status(400).send({ error: "query is required" }); const store = getKnowledgeStore(); const baselineId = queryValue(q, "baselineId"); const snapshotId = queryValue(q, "projectSnapshotId");
    if (!baselineId && !snapshotId) return reply.status(400).send({ error: "baselineId or projectSnapshotId is required" }); if (baselineId) { if (!knowledgeReadAllowed(store, request.user.id)) return reply.status(403).send({ error: "Knowledge access denied" }); const published = isPublished(store, baselineId); if (!published) return reply.status(409).send({ error: "Source baseline is not published" }); }
    if (snapshotId) { const snapshot = snapshotProject(store, snapshotId); if (!snapshot) return reply.status(404).send({ error: "Project snapshot not found" }); if (snapshot.project_id ? !canReadProject(request.user.id, snapshot.project_id) : !knowledgeReadAllowed(store, request.user.id)) return reply.status(403).send({ error: "Knowledge access denied" }); }
    const limit = parseBoundedInt(q.limit, 10, 1, 50);
    const rows = sourceSearch(store, query, limit, baselineId, snapshotId);
    return reply.send({ results: rows, page: { limit, total: rows.length } });
  });
  app.get("/api/knowledge/source-baselines/:id/files", { onRequest: [app.authenticate] }, async (request, reply) => {
    const id = String((request.params as { id: string }).id); const store = getKnowledgeStore(); if (!knowledgeReadAllowed(store, request.user.id)) return reply.status(403).send({ error: "Knowledge access denied" });
    const baseline = publishedBaseline(store, id); if (!baseline) return reply.status(404).send({ error: "Source baseline not found" });
    const query = request.query as Record<string, unknown>; const limit = parseBoundedInt(query.limit, 100, 1, 500); const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
    const files = baselineFiles(store, id, limit, offset);
    const total = baselineFileCount(store, id);
    return reply.send({ baseline, files, page: { limit, offset, total: Number(total.count ?? 0) } });
  });
  app.post("/api/knowledge/source-baselines/compare", { onRequest: [app.authenticate] }, async (request, reply) => {
    const body = z.object({ oldBaselineId: z.string(), projectSnapshotId: z.string(), newBaselineId: z.string() }).safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid baseline comparison request", details: body.error.issues });
    const store = getKnowledgeStore(); if (!knowledgeReadAllowed(store, request.user.id)) return reply.status(403).send({ error: "Knowledge access denied" });
    const published = countPublishedPair(store, body.data.oldBaselineId, body.data.newBaselineId);
    if (Number(published.n ?? 0) !== 2) return reply.status(409).send({ error: "Both source baselines must be published" });
    const snapshot = snapshotProject(store, body.data.projectSnapshotId);
    if (!snapshot) return reply.status(404).send({ error: "Project snapshot not found" }); if (snapshot.project_id && !canReadProject(request.user.id, snapshot.project_id)) return reply.status(403).send({ error: "Knowledge access denied" });

    try {
      const changes = compareSourceUpgradeWithSymbols(store, compareSourceBaselines(sourceManifest(store, false, body.data.oldBaselineId), sourceManifest(store, true, body.data.projectSnapshotId), sourceManifest(store, false, body.data.newBaselineId)), body.data.oldBaselineId, body.data.projectSnapshotId, body.data.newBaselineId);

      const oldIds = sourceIds(store, false, body.data.oldBaselineId); const projectIds = sourceIds(store, true, body.data.projectSnapshotId); const newIds = sourceIds(store, false, body.data.newBaselineId);
      return reply.send({ changes: changes.map((change) => ({ ...change, evidenceRefs: { old: oldIds.get(change.path), project: projectIds.get(change.path), next: newIds.get(change.path) } })) });
    } catch (error) { return sendError(reply, error, 404); }
  });
}
