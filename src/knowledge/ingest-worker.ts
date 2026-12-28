import { claimIngestJob, ingestJobSnapshot, scheduleIngestJobs } from "./ingest-dispatch.js";
export { runPendingIngestJobs, runIngestJob, recoverInterruptedIngestJobs } from "./ingest-dispatch.js";
import { createHash, randomUUID } from "node:crypto";
import { MigrationController, type CreateFromLocalInput } from "./migration-control.js";
import type { KnowledgeStore } from "./store.js";
import { readEngineControl, readEngineRuntime } from "./engine-config.js";
import type { EngineModelBinding } from "./engine-model-gateway.js";
import { importKnowledgeProductsAsync, type ProductDocumentImportOptions, type ProductDocumentImportReport } from "./knowledge-products.js";
import { articleLabel, articleTarget, pendingWikiWork, recordChapterResult, recordWikiAttempt, restoreWikiProgress, wikiCatalog, type FailedWikiRequest, type CompletedWikiPins } from "./wiki-plans.js";
import { listWikiTopicGenerationStatuses, WikiGenerationService, type WikiGenerationResult } from "./wiki-generation.js";
import { ingestArtifactSet, type ArtifactIngestReport } from "./artifact-ingest.js";
import { BackfillUnavailable, executeImageBackfill, IMAGE_BACKFILL_KIND } from "./product-image-backfill.js";

interface MigrationRuntimeBinding {
  knowledgeBaseId: string;
  embeddingBinding: EngineModelBinding;
  ingestionProfile: "standard" | "bulk";
}
class MigrationRuntimeBindingChangedError extends Error {
  constructor() { super("Migration runtime binding changed; start a new operation"); }
}
function migrationRuntimeBinding(): MigrationRuntimeBinding | undefined {
  if (!readEngineRuntime()) return undefined;
  const control = readEngineControl(), binding = control.bindings.find(value => value.kind === "embedding");
  if (!control.knowledgeBaseId || !binding) throw new Error("Migration runtime binding is unavailable");
  // Project known metadata fields explicitly: never serialize control.json or
  // arbitrary provider fields, which can carry credentials in future versions.
  const { providerId, kind, modelId, dimensions, indexVersion, alias, engineModelId } = binding;
  return { knowledgeBaseId: control.knowledgeBaseId, embeddingBinding: { providerId, kind, modelId, dimensions, indexVersion, alias, engineModelId }, ingestionProfile: control.ingestionProfile ?? "standard" };
}
function assertMigrationBinding(expected: MigrationRuntimeBinding | undefined): void {
  if (expected && JSON.stringify(expected) !== JSON.stringify(migrationRuntimeBinding())) throw new MigrationRuntimeBindingChangedError();
}

export interface IngestJob { id: string; kind: string; status: string; result?: unknown; error?: string; controlState?: string; triggerKind?: string; processed?: number; total?: number; percent?: number; generated?: number; failures?: number; updatedAt?: string; startedAt?: string; finishedAt?: string; }
export interface WikiGenerationEnqueueResult {
  job?: IngestJob;
  queuedTopicGroupIds: string[];
  skippedTopicGroupIds: string[];
  coveredByJobId?: string;
}
export class MigrationQueueBusyError extends Error {
  readonly code = "migration_queue_busy";
  readonly statusCode = 503;
  readonly retryAfterSeconds = 1;
  constructor() { super("Migration queue is busy; retry the same operation key"); this.name = "MigrationQueueBusyError"; }
}
export function enqueueProductMigration(store: KnowledgeStore, input: CreateFromLocalInput) {
  const request = { actorId: input.actorId, idempotencyKey: input.idempotencyKey.trim(), parserVersion: input.parserVersion.trim(), kind: input.kind ?? "product_knowledge", productVersion: input.productVersion, solution: input.solution, module: input.module, projectId: input.projectId, environment: input.environment, limit: input.limit ?? 1000, localDocumentIds: input.localDocumentIds };
  if (!request.idempotencyKey || !request.parserVersion) throw new Error("Migration operation key and parser version are required");
  const serialized = JSON.stringify(request);
  const id = `migration-job-${createHash("sha256").update(request.idempotencyKey).digest("hex")}`;
  try {
  const controller = new MigrationController(store);
  const result = store.db.transaction(() => {
    const now = new Date().toISOString();
    let row = store.db.prepare("SELECT * FROM knowledge_ingest_jobs WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (row) {
      const payload = JSON.parse(String(row.payload_json));
      if (payload.request !== serialized) throw new Error("Migration idempotency key belongs to a different request");
      if (row.status === "failed" && input.retry) {
        store.db.prepare("UPDATE knowledge_ingest_jobs SET status='queued',payload_json=?,error=NULL,started_at=NULL,finished_at=NULL,available_at=?,updated_at=? WHERE id=? AND status='failed'").run(JSON.stringify({ ...payload, input: { ...request, retry: true } }), now, now, id);
      }
    } else {
      if (store.db.prepare("SELECT 1 FROM knowledge_migrations WHERE idempotency_key=?").get(request.idempotencyKey)) throw new Error("Migration operation key already belongs to another migration request");
      const runtimeBinding = migrationRuntimeBinding();
      const migration = controller.create({ ...request, sourceManifest: { source: "relay_local", parserVersion: request.parserVersion, asyncRequest: request } });
      const progress = { migrationId: migration.id, total: 0, mapped: 0, failed: 0, processed: 0 };
      store.db.prepare("INSERT INTO knowledge_ingest_jobs(id,kind,payload_json,status,result_json,available_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").run(id, "product_migration", JSON.stringify({ migrationId: migration.id, request: serialized, input: request, ...(runtimeBinding ? { runtimeBinding } : {}) }), "queued", JSON.stringify(progress), now, now, now);
    }
    row = store.db.prepare("SELECT * FROM knowledge_ingest_jobs WHERE id=?").get(id) as Record<string, unknown>;
    const payload = JSON.parse(String(row.payload_json));
    return { migrationId: payload.migrationId as string, migration: controller.get(payload.migrationId)!, job: { id, kind: "product_migration", status: String(row.status), result: JSON.parse(String(row.result_json)), ...(row.error ? { error: String(row.error) } : {}) } };
  // Reserve the writer before the idempotency read. In WAL mode a deferred
  // read snapshot cannot upgrade after another process commits, even with a
  // busy timeout. BEGIN IMMEDIATE can wait before taking that snapshot.
  }).immediate();
  if (result.job.status === "queued") scheduleIngestJobs(store);
  return result;
  } catch (error) {
    const code = error && typeof error === "object" ? String((error as { code?: unknown }).code ?? "") : "";
    if (/^SQLITE_(BUSY|LOCKED)(?:_|$)/.test(code)) throw new MigrationQueueBusyError();
    throw error;
  }
}

export function enqueueProductImport(store: KnowledgeStore, options: ProductDocumentImportOptions): IngestJob {
  const id = randomUUID(); const now = new Date().toISOString();
  store.db.prepare("INSERT INTO knowledge_ingest_jobs(id,kind,payload_json,status,available_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").run(id, "product_documents", JSON.stringify(options), "queued", now, now, now);
  // The durable row is written before dispatch. A process restart can claim it
  // again through runPendingIngestJobs; no upload bytes are held in memory here.
  scheduleIngestJobs(store);
  return { id, kind: "product_documents", status: "queued" };
}

function parseJobJson(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

function wikiJobFromRow(row: Record<string, unknown>, fallbackTriggerKind = "automatic"): IngestJob {
  const result = parseJobJson(row.result_json);
  return {
    id: String(row.id), kind: "wiki_generation", status: String(row.status ?? "unknown"),
    ...(Object.keys(result).length ? { result } : {}),
    ...(row.error ? { error: String(row.error) } : {}),
    triggerKind: String(row.trigger_kind ?? fallbackTriggerKind),
    controlState: String(row.control_state ?? "active"),
    ...(row.updated_at ? { updatedAt: String(row.updated_at) } : {}),
    ...(row.started_at ? { startedAt: String(row.started_at) } : {}),
    ...(row.finished_at ? { finishedAt: String(row.finished_at) } : {}),
  };
}

function wikiJobScopeMatches(payload: Record<string, unknown>, input: { projectId?: string; environment?: string }): boolean {
  return String(payload.projectId ?? "") === String(input.projectId ?? "") && String(payload.environment ?? "") === String(input.environment ?? "");
}

/**
 * Queue Wiki topics with a durable overlap check. The immediate transaction
 * closes the race where two manual clicks happen before the first worker has
 * written topic-level generation state.
 */
export function enqueueWikiGenerationDetailed(store: KnowledgeStore, input: { topicGroupIds?: string[]; projectId?: string; environment?: string; triggerId?: string; triggerKind?: "manual" | "automatic" }): WikiGenerationEnqueueResult {
  const catalog = wikiCatalog(store, input);
  const work = pendingWikiWork(catalog,{topicGroupIds:input.topicGroupIds ??
    [...new Set(catalog.plans.map(plan => plan.apiParent ?? plan.topicGroupId))]});
  const requested = work.topicGroupIds.sort();
  if (!requested.length) return { queuedTopicGroupIds: [], skippedTopicGroupIds: [] };
  const triggerId = input.triggerId ?? randomUUID();
  const triggerKind = input.triggerKind ?? (triggerId.startsWith("manual-") ? "manual" : "automatic");
  const result = store.db.transaction(() => {
    const activeRows = store.db.prepare("SELECT * FROM knowledge_ingest_jobs WHERE kind='wiki_generation' AND status IN ('queued','running') ORDER BY updated_at DESC").all() as Array<Record<string, unknown>>;
    const covered = new Set<string>();
    const contributors = new Set<string>();
    const requestedIds = new Set(requested);
    const remaining = new Map(Object.entries({...work.chapterSources,...work.guideMembers}).map(([id,refs])=>[id,new Set(refs)]));
    // Resolve whole requests before subtracting source pins. Otherwise a
    // partial overlap depends on which job happened to be updated first.
    const pins: {id:string; refs:string[]; job:string}[] = [];
    const sharedParents = new Set<string>();
    for (const row of activeRows) {
      const payload = parseJobJson(row.payload_json);
      if (!wikiJobScopeMatches(payload, input)) continue;
      restoreWikiProgress(payload,row.result_json);
      const active = pendingWikiWork(catalog,payload,requestedIds);
      for (const id of active.topicGroupIds) {
        if (!requestedIds.has(id) || covered.has(id)) continue;
        const refs = Object.hasOwn(active.guideMembers,id) ? active.guideMembers[id] : active.chapterSources[id];
        if (Array.isArray(refs)) {
          pins.push({id,refs,job:String(row.id)});
          continue;
        }
        covered.add(id);
        contributors.add(String(row.id));
        if (Object.hasOwn(work.chapterParents,id)) sharedParents.add(work.chapterParents[id]);
      }
    }
    // When part of a type is already owned by another whole-type job,
    // constrain this job to the unclaimed sources. Pins alone cannot
    // cover a new whole-type request, which also follows future members.
    for (const id of requested) {
      if (!covered.has(id) && !remaining.has(id) && sharedParents.has(work.chapterParents[id]))
        remaining.set(id,new Set(catalog.byId.get(id)!.sources.map(source=>source.id)));
    }
    for (const pin of pins) {
      const refs = remaining.get(pin.id);
      if (!refs || covered.has(pin.id)) continue;
      const before = refs.size;
      for (const ref of pin.refs) refs.delete(ref);
      if (before !== refs.size) contributors.add(pin.job);
      if (!refs.size) covered.add(pin.id);
    }
    const pending = requested.filter(topicGroupId => !covered.has(topicGroupId));
    const skipped = requested.filter(topicGroupId => covered.has(topicGroupId));
    if (!pending.length) {
      const coveredByJobId = contributors.size === 1 ? [...contributors][0] : undefined;
      const row = coveredByJobId ? store.db.prepare("SELECT * FROM knowledge_ingest_jobs WHERE id=?").get(coveredByJobId) as Record<string, unknown> | undefined : undefined;
      return { job: row ? wikiJobFromRow(row, triggerKind) : undefined, queuedTopicGroupIds: [], skippedTopicGroupIds: skipped, ...(coveredByJobId ? { coveredByJobId } : {}) };
    }
    const outstanding = (guides:boolean) => Object.fromEntries(pending
      .filter(id=>remaining.has(id) && Object.hasOwn(work.guideMembers,id) === guides)
      .map(id=>[id,[...remaining.get(id)!].sort()]));
    const chapterSources = outstanding(false), guideMembers = outstanding(true);
    const chapterParents = Object.fromEntries(pending.filter(id=>Object.hasOwn(work.chapterParents,id)).map(id=>[id,work.chapterParents[id]]));
    const identity = { topicGroupIds: pending, projectId: input.projectId ?? "", environment: input.environment ?? "", triggerId,
      ...(Object.keys(chapterParents).length ? {chapterParents} : {}),
      ...(Object.keys(guideMembers).length ? {guideMembers} : {}),
      ...(Object.keys(chapterSources).length ? {chapterSources} : {}) };
    const id = `wiki-generation-${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`;
    const now = new Date().toISOString();
    const existing = store.db.prepare("SELECT * FROM knowledge_ingest_jobs WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (existing) {
      return {
        job: wikiJobFromRow(existing, triggerKind),
        queuedTopicGroupIds: ["queued", "running"].includes(String(existing.status)) ? pending : [],
        skippedTopicGroupIds: requested.filter(topicGroupId => !pending.includes(topicGroupId)),
      };
    }
    const plan = pending.length === 1 ? catalog.byId.get(pending[0]) : undefined;
    const article = plan && { title: articleLabel(plan), sourceRefs: plan.sources.map(source => source.id) };
    const guideKeys = Object.fromEntries(Object.entries(work.guideKeys).filter(([id])=>!covered.has(id)));
    const payload = { topicGroupIds: pending, chapterSources, chapterParents, guideKeys, guideMembers, article, projectId: input.projectId, environment: input.environment, triggerId, cursor: 0 };
    store.db.prepare("INSERT INTO knowledge_ingest_jobs(id,kind,payload_json,status,trigger_kind,control_state,available_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)").run(id, "wiki_generation", JSON.stringify(payload), "queued", triggerKind, "active", now, now, now);
    return { job: { id, kind: "wiki_generation", status: "queued", triggerKind, controlState: "active" }, queuedTopicGroupIds: pending, skippedTopicGroupIds: skipped };
  }).immediate();
  if (result.job?.status === "queued" && result.queuedTopicGroupIds.length) scheduleIngestJobs(store);
  return result;
}

export function enqueueWikiGeneration(store: KnowledgeStore, input: { topicGroupIds?: string[]; projectId?: string; environment?: string; triggerId?: string; triggerKind?: "manual" | "automatic" }): IngestJob | undefined {
  return enqueueWikiGenerationDetailed(store, input).job;
}

export function ensureWikiGeneration(store: KnowledgeStore, input: { projectId?: string; environment?: string; retryFailed?: boolean } = {}): IngestJob | undefined {
  // Preserve a paused queue on restart. In particular, do not rebuild the
  // entire catalog or dispatch new work alongside a paused legacy import.
  const paused = store.db.prepare(`SELECT * FROM knowledge_ingest_jobs
    WHERE kind='wiki_generation' AND status IN ('queued','running') AND control_state IN ('paused','pause_requested')
    AND json_valid(payload_json) AND COALESCE(json_extract(payload_json,'$.projectId'),'')=?
    AND COALESCE(json_extract(payload_json,'$.environment'),'')=? ORDER BY updated_at DESC LIMIT 1`)
    .get(input.projectId ?? "", input.environment ?? "") as Record<string, unknown> | undefined;
  if (paused) return wikiJobFromRow(paused);
  const topics = listWikiTopicGenerationStatuses(store, input);
  // Do not turn an upgrade into an automatic rewrite of the existing library.
  // The administrator can start migration explicitly from Wiki generation.
  const pending = topics.filter(topic => !topic.migrationPending && !topic.protected &&
    (topic.generationStatus === "not_started" || (topic.generationStatus === "succeeded" && topic.needsUpdate)
      || (input.retryFailed && topic.generationStatus === "failed")));
  if (!pending.length) {
    const running = topics.find(topic => topic.jobId);
    if (!running?.jobId) return;
    const row = store.db.prepare("SELECT * FROM knowledge_ingest_jobs WHERE id=?").get(running.jobId) as Record<string, unknown>;
    return wikiJobFromRow(row, running.triggerKind ?? "automatic");
  }
  const triggerId = "bootstrap-" + createHash("sha256").update(JSON.stringify(pending.map(topic =>
    [topic.topicGroupId, topic.currentFingerprint, topic.updatedAt]))).digest("hex").slice(0, 24);
  return enqueueWikiGeneration(store, { ...input, topicGroupIds: pending.map(topic => topic.topicGroupId), triggerId, triggerKind: "automatic" });
}
export function enqueueArtifactImport(store: KnowledgeStore, options: { source: string; kind?: string; name: string; version?: string; solution?: string; storageUri?: string }): IngestJob {
  const id = randomUUID(); const now = new Date().toISOString(); store.db.prepare("INSERT INTO knowledge_ingest_jobs(id,kind,payload_json,status,available_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").run(id, "artifact_set", JSON.stringify(options), "queued", now, now, now); scheduleIngestJobs(store); return { id, kind: "artifact_set", status: "queued" };
}

export async function executeIngestJob(store: KnowledgeStore, id: string, execution: { ownerToken?: string } = {}): Promise<IngestJob> {
  const row = store.db.prepare("SELECT * FROM knowledge_ingest_jobs WHERE id=?").get(id) as { kind?: string; payload_json?: string; status?: string; owner_token?: string; owner_pid?: number } | undefined;
  if (!row) throw new Error("Ingest job not found");
  const ownerToken = execution.ownerToken ?? randomUUID();
  if (execution.ownerToken) {
    if (row.status !== "running" || row.owner_token !== ownerToken || row.owner_pid !== process.ppid) return ingestJobSnapshot(store, id);
  } else if (!claimIngestJob(store, id, ownerToken)) return ingestJobSnapshot(store, id);
  const isOwner = () => store.db.open && Boolean(store.db.prepare("SELECT 1 FROM knowledge_ingest_jobs WHERE id=? AND status='running' AND owner_token=?").get(id, ownerToken));
  const assertOwner = () => { if (!isOwner()) throw new Error("Ingest execution owner changed"); };
  try {
    if (row.kind === IMAGE_BACKFILL_KIND) {
      try {
        const applied = await executeImageBackfill(store, id, String(row.payload_json), assertOwner);
        if (applied.size) {
          const target = articleTarget(store, {});
          const topicGroupIds = wikiCatalog(store, {}).plans.filter(plan => {
            if (!plan.sources.some(source => applied.has(source.id))) return false;
            const page = target(plan.topicGroupId);
            return page?.planned && !page.protected;
          }).map(plan => plan.topicGroupId);
          if (topicGroupIds.length) enqueueWikiGeneration(store, { topicGroupIds, triggerId: id, triggerKind: "automatic" });
        }
      } catch (error) {
        // Filesystem errors can contain the private source path.
        throw new Error(error instanceof BackfillUnavailable ? error.message : "Cannot process the original source. Check access and archive integrity, then scan again.");
      }
      return ingestJobSnapshot(store, id);
    }
    if (row.kind === "product_migration") {
      const payload = JSON.parse(String(row.payload_json)) as { migrationId: string; input: CreateFromLocalInput; runtimeBinding?: MigrationRuntimeBinding };
      const summarize = (value: Record<string, unknown>) => ({ migrationId: payload.migrationId, total: value.total ?? 0, mapped: value.mapped ?? 0, failed: value.failed ?? 0, withdrawn: value.withdrawn ?? 0, processed: Number(value.mapped ?? 0) + Number(value.failed ?? 0) + Number(value.withdrawn ?? 0), pending: value.pending ?? 0, yielded: value.yielded === true, ...(value.deferredUntil ? { deferredUntil: value.deferredUntil } : {}), ...(value.reason ? { reason: value.reason } : {}) });
      const progress = (value: Record<string, unknown>) => {
        assertOwner();
        const summary = summarize(value);
        store.db.prepare("UPDATE knowledge_ingest_jobs SET result_json=?,updated_at=? WHERE id=? AND status='running' AND owner_token=?").run(JSON.stringify(summary), new Date().toISOString(), id, ownerToken);
        return summary;
      };
      assertMigrationBinding(payload.runtimeBinding);
      const { managedControlPlane } = await import("./engine-service.js");
      const ingestor = managedControlPlane(store).ingestor, stageBatch = ingestor.stageBatch.bind(ingestor);
      ingestor.stageBatch = async (...args) => {
        assertOwner();
        const result = await stageBatch(...args);
        // Accepted external IDs remain recoverable in the ingestor, but a stale
        // attempt cannot write migration mappings after another owner takes over.
        assertOwner();
        return result;
      };
      let providerAuditWatermark=0;
      const migration = await new MigrationController(store).createFromLocal(payload.input, ingestor, progress, {
        maxDocumentsPerPass: 25,
        maxDurationMs: 300_000,
        beforeDocument: async document => {
          assertOwner();
          assertMigrationBinding(payload.runtimeBinding);
          providerAuditWatermark=(store.db.prepare("SELECT COALESCE(MAX(rowid),0) n FROM knowledge_audit").get() as {n:number}).n;
          if (!readEngineRuntime()) return undefined;
          const { assessMigrationDocumentCapacity } = await import("./migration-capacity.js");
          return assessMigrationDocumentCapacity(store, document);
        },
        afterDocumentFailure:async()=>{
          const providerId=payload.runtimeBinding?.embeddingBinding.providerId;
          if(!providerId)return;
          const {assertMigrationProviderHealthySince}=await import("./migration-capacity.js");
          assertMigrationProviderHealthySince(store,providerId,providerAuditWatermark);
        },
      });
      const result = summarize(migration.report), finished = new Date().toISOString();
      if (result.yielded) {
        const availableAt = String(result.deferredUntil);
        if (!Number.isFinite(Date.parse(availableAt))) throw new Error("Migration yield is missing a valid wake time");
        store.db.transaction(() => {
          store.db.prepare("UPDATE knowledge_ingest_jobs SET status='queued',available_at=?,result_json=?,error=NULL,finished_at=NULL,updated_at=? WHERE id=? AND status='running' AND owner_token=?").run(availableAt, JSON.stringify(result), finished, id, ownerToken);
        }).immediate();
        return ingestJobSnapshot(store, id);
      }
      const status = result.failed || result.withdrawn ? "failed" : "succeeded";
      const error = result.withdrawn ? "Migration has withdrawn documents; stage replacement sources in a new migration" : status === "failed" ? "Migration has failed documents; retry explicitly" : null;
      store.db.prepare("UPDATE knowledge_ingest_jobs SET status=?,error=?,result_json=?,finished_at=?,updated_at=? WHERE id=? AND status='running' AND owner_token=?").run(status, error, JSON.stringify(result), finished, finished, id, ownerToken);
      return ingestJobSnapshot(store, id);
    }
    if (row.kind === "wiki_generation") {
      const payload = JSON.parse(String(row.payload_json)) as {
        topicGroupIds: string[]; projectId?: string; environment?: string; cursor?: number; article?: unknown;
        chapterSources?:Record<string,string[]>; completedChapters?:Record<string,string[]>; chapterParents?:Record<string,string>;
        guideKeys?:Record<string,string>; guideMembers?:Record<string,string[]>; chapterVersions?:Record<string,string>;
        failedRequests?:Record<string,FailedWikiRequest>; completedPins?:Record<string,CompletedWikiPins>; catalogKey?:string;
      };
      const control = store.db.prepare("SELECT control_state,result_json FROM knowledge_ingest_jobs WHERE id=? AND status='running' AND owner_token=?").get(id, ownerToken) as { control_state?: string; result_json?: string } | undefined;
      if (!control) return ingestJobSnapshot(store, id);
      if (control.control_state === "paused" || control.control_state === "pause_requested") {
        const now = new Date().toISOString();
        store.db.prepare("UPDATE knowledge_ingest_jobs SET status='queued',control_state='paused',paused_at=COALESCE(paused_at,?),available_at=?,finished_at=NULL,owner_token=NULL,owner_pid=NULL,updated_at=? WHERE id=? AND status='running' AND owner_token=?").run(now, now, now, id, ownerToken);
        return ingestJobSnapshot(store, id);
      }
      const generated: unknown[] = [], failures: Array<{ topicGroupId: string; error: string }> = [];
      restoreWikiProgress(payload,control.result_json);
      const cursor = Math.max(0, Number(payload.cursor ?? 0));
      const inBatchVersions: Record<string,string> = Object.create(null);
      let nextCursor = cursor, catalogKey: string | undefined;
      const previousResult = control.result_json ? JSON.parse(control.result_json) as { generatedTotal?: unknown; failureTotal?: unknown; generated?: unknown; failures?: unknown } : {};
      const priorGenerated = Number(previousResult.generatedTotal ?? (Array.isArray(previousResult.generated) ? previousResult.generated.length : 0)) || 0;
      let priorFailures = Number(previousResult.failureTotal ?? (Array.isArray(previousResult.failures) ? previousResult.failures.length : 0)) || 0;
      const retireFailure = (topicGroupId:string) => {
        const previous = failures.findIndex(item=>item.topicGroupId === topicGroupId);
        if (previous >= 0) failures.splice(previous,1);
        else priorFailures = Math.max(0,priorFailures-1);
      };
      const progress = () => ({ processed:nextCursor, total:payload.topicGroupIds.length, generated, failures,
        generatedTotal:priorGenerated + generated.length, failureTotal:priorFailures + failures.length });
      const checkpoint = store.db.prepare(`UPDATE knowledge_ingest_jobs SET payload_json=?,result_json=?,updated_at=?
        WHERE id=? AND status='running' AND owner_token=?`);
      const checkpointCursor = store.db.prepare(`UPDATE knowledge_ingest_jobs SET result_json=?,updated_at=?
        WHERE id=? AND status='running' AND owner_token=?`);
      let savedPlan = String(row.payload_json);
      const reconcile = (catalog:ReturnType<typeof wikiCatalog>) => {
        const outstanding = pendingWikiWork(catalog,{...payload,cursor:nextCursor});
        payload.catalogKey = catalog.key;
        for (const old of outstanding.stalePins) {
          delete payload.completedPins![old];
          delete payload.completedChapters?.[old];
        }
        for (const old of outstanding.superseded) {
          retireFailure(old);
          delete payload.failedRequests![old];
          payload.chapterVersions![old] = "";
        }
        payload.topicGroupIds = [...payload.topicGroupIds.slice(0,nextCursor), ...outstanding.topicGroupIds];
        payload.chapterSources = outstanding.chapterSources;
        payload.chapterParents = outstanding.chapterParents;
        payload.guideKeys = outstanding.guideKeys;
        payload.guideMembers = outstanding.guideMembers;
        const single = payload.topicGroupIds.length === 1 && catalog.byId.get(payload.topicGroupIds[0]);
        if (single) payload.article = { title:articleLabel(single), sourceRefs:single.sources.map(source=>source.id) };
        else if (payload.topicGroupIds.length !== 1) delete payload.article;
      };
      for (let calls = 0; calls < 5 && nextCursor < payload.topicGroupIds.length; calls++) {
        assertOwner();
        // Inference yields to concurrent imports. Resolve unfinished work
        // again if the catalog changed before selecting the next chapter.
        const catalog = wikiCatalog(store,payload);
        if (catalog.key !== catalogKey) {
          reconcile(catalog);
          catalogKey = catalog.key;
          payload.cursor = nextCursor;
          // A batch boundary already saved the cursor and the outstanding
          // plan. Revalidate it, but avoid another multi-MB write on resume.
          const planJson = JSON.stringify(payload);
          const current = JSON.stringify(progress()), now = new Date().toISOString();
          const write = planJson === savedPlan ? checkpointCursor.run(current,now,id,ownerToken)
            : checkpoint.run(planJson,current,now,id,ownerToken);
          if (!write.changes) return ingestJobSnapshot(store,id);
          savedPlan = planJson;
        } else {
          const state = {...progress(),inBatchCursor:nextCursor,inBatchVersions};
          if (!checkpointCursor.run(JSON.stringify(state),new Date().toISOString(),id,ownerToken).changes)
            return ingestJobSnapshot(store,id);
        }
        const topicGroupId = payload.topicGroupIds[nextCursor];
        if (!topicGroupId) break;
        const plan = catalog.byId.get(topicGroupId);
        const attempted = Object.hasOwn(payload.guideMembers ?? {},topicGroupId)
          ? payload.guideMembers![topicGroupId] : Object.hasOwn(payload.chapterSources ?? {},topicGroupId)
            ? plan?.sources.map(source=>source.id) : undefined;
        let failure: string | undefined;
        let result: WikiGenerationResult | undefined;
        const dispatchedVersion = plan && catalog.chapterVersion(plan);
        try {
          result = await new WikiGenerationService(store).generate({ topicGroupId, projectId: payload.projectId, environment: payload.environment, assertOwner });
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
        }
        assertOwner();
        // An import may have moved the very member being generated. Keep
        // this cursor and its pins until the next pass resolves the new plan.
        // Count superseded calls toward the same five-call worker budget.
        const latest = wikiCatalog(store,payload);
        const live = latest.byId.get(topicGroupId);
        if (plan && (!live || latest.chapterVersion(live) !== dispatchedVersion)) continue;
        if (result && !result.skipped) generated.push(result);
        if (attempted) recordWikiAttempt(payload.completedChapters ??= {},topicGroupId,failure === undefined ? attempted : []);
        nextCursor++;
        const whole = plan && !attempted && Object.hasOwn(payload.chapterParents ?? {},topicGroupId);
        const siblings = whole ? latest.resolveIds(plan.apiParent!) : [];
        if (plan?.apiParent || (plan?.outlinePath && plan.guideKey && attempted)) {
          inBatchVersions[topicGroupId] = dispatchedVersion!;
          if (recordChapterResult(payload,topicGroupId,dispatchedVersion!,failure !== undefined)) retireFailure(topicGroupId);
        }
        if (failure !== undefined) failures.push({topicGroupId,error:failure});
        // An import can create siblings. Image analysis and reparsing can
        // also invalidate an earlier chapter without a catalog epoch change.
        const changed = whole && (latest.key !== catalog.key ||
          (siblings.every(id=>Object.hasOwn(payload.chapterVersions!,id)) &&
            siblings.some(id=>id !== topicGroupId && payload.chapterVersions![id] !== latest.chapterVersion(latest.byId.get(id)!))));
        // A pinned chapter may have been reparsed during the very last
        // call, even when that call was for an unrelated guide.
        const checkFailures = payload.failedRequests &&
          (latest.key !== catalog.key || nextCursor === payload.topicGroupIds.length);
        if (changed || checkFailures || (payload.completedPins && latest.key !== catalog.key)) {
          if (whole) payload.topicGroupIds.splice(nextCursor,0,topicGroupId);
          reconcile(latest);
          catalogKey = undefined;
          continue;
        }
        delete payload.chapterSources?.[topicGroupId];
        delete payload.chapterParents?.[topicGroupId];
        delete payload.guideKeys?.[topicGroupId];
        delete payload.guideMembers?.[topicGroupId];
      }
      assertOwner();
      const summary = progress();
      const {failureTotal} = summary;
      const afterBatch = store.db.prepare("SELECT control_state FROM knowledge_ingest_jobs WHERE id=? AND status='running' AND owner_token=?").get(id, ownerToken) as { control_state?: string } | undefined;
      if (afterBatch?.control_state === "pause_requested" || afterBatch?.control_state === "paused") {
        const pausedAt = new Date().toISOString(), nextPayload = { ...payload, cursor: nextCursor };
        store.db.prepare("UPDATE knowledge_ingest_jobs SET status='queued',control_state='paused',payload_json=?,result_json=?,error=NULL,finished_at=NULL,available_at=?,paused_at=?,owner_token=NULL,owner_pid=NULL,updated_at=? WHERE id=? AND status='running' AND owner_token=?").run(JSON.stringify(nextPayload), JSON.stringify(summary), pausedAt, pausedAt, pausedAt, id, ownerToken);
        return ingestJobSnapshot(store, id);
      }
      if (nextCursor < payload.topicGroupIds.length) {
        const nextPayload = { ...payload, cursor: nextCursor };
        store.db.prepare("UPDATE knowledge_ingest_jobs SET status='queued',payload_json=?,result_json=?,error=NULL,finished_at=NULL,available_at=?,updated_at=? WHERE id=? AND status='running' AND owner_token=?").run(JSON.stringify(nextPayload), JSON.stringify(summary), new Date().toISOString(), new Date().toISOString(), id, ownerToken);
        return ingestJobSnapshot(store, id);
      }
      const status = failureTotal ? "failed" : "succeeded", error = failureTotal ? `${failureTotal} Wiki topic generation(s) failed` : null, finished = new Date().toISOString();
      store.db.prepare("UPDATE knowledge_ingest_jobs SET status=?,error=?,payload_json=?,result_json=?,finished_at=?,updated_at=? WHERE id=? AND status='running' AND owner_token=?").run(status, error, JSON.stringify({...payload,cursor:nextCursor}), JSON.stringify(summary), finished, finished, id, ownerToken);
      return ingestJobSnapshot(store, id);
    }
    const options = JSON.parse(String(row.payload_json)) as ProductDocumentImportOptions; const kind = store.db.prepare("SELECT kind FROM knowledge_ingest_jobs WHERE id=?").get(id) as { kind: string };
    const result: ProductDocumentImportReport | ArtifactIngestReport = kind.kind === "artifact_set" ? ingestArtifactSet(store, options as never) : await importKnowledgeProductsAsync(store, { ...options, onProgress: (progress) => { assertOwner(); store.db.prepare("UPDATE knowledge_ingest_jobs SET result_json=?,updated_at=? WHERE id=? AND status='running' AND owner_token=?").run(JSON.stringify(progress), new Date().toISOString(), id, ownerToken); } });
    if (kind.kind === "product_documents") {
      const documentIds = (result as ProductDocumentImportReport).documents;
      if (options.classification) store.db.transaction(() => {
        if (options.classification === "project" && !options.sourceProjectId) throw new Error("Project material requires a source project");
        const get = store.db.prepare("SELECT classification FROM knowledge_product_classifications WHERE document_id=?");
        const classify = store.db.prepare("INSERT INTO knowledge_product_classifications(document_id,classification,reason,updated_at) VALUES(?,?,?,?) ON CONFLICT(document_id) DO NOTHING");
        for (const documentId of documentIds) {
          const existing = get.get(documentId) as { classification?: string } | undefined;
          if (existing && existing.classification !== options.classification) throw new Error("Existing document has a different classification; review it before importing");
          if (options.classification === "project") {
            const row = store.db.prepare("SELECT project_id FROM knowledge_documents WHERE id=?").get(documentId) as { project_id?: string | null } | undefined;
            if (row?.project_id && row.project_id !== options.sourceProjectId) throw new Error("Existing document belongs to a different project");
            store.db.prepare("UPDATE knowledge_documents SET project_id=? WHERE id=?").run(options.sourceProjectId, documentId);
            store.db.prepare("UPDATE knowledge_scope_bindings SET visibility='project',source_project_id=? WHERE document_id=?").run(options.sourceProjectId, documentId);
          } else if (options.sourceProjectId) {
            store.db.prepare("UPDATE knowledge_scope_bindings SET source_project_id=? WHERE document_id=?").run(options.sourceProjectId, documentId);
          }
          classify.run(documentId, options.classification, "Classified at import", new Date().toISOString());
        }
      })();
      if (documentIds.length && (options.classification === "product" || options.classification === "project")) {
        const projectId = options.classification === "project" ? options.sourceProjectId : undefined;
        const imported = new Set(documentIds);
        const topicGroupIds = wikiCatalog(store, { projectId }).plans
          .filter(plan => plan.sources.some(source => imported.has(source.id))).map(plan => plan.topicGroupId);
        enqueueWikiGeneration(store, { topicGroupIds, projectId, triggerId: (result as ProductDocumentImportReport).runId, triggerKind: "automatic" });
      }
    }
    const resultStatus = kind.kind === "artifact_set" ? "succeeded" : (result as ProductDocumentImportReport).status;
    // Item detail already lives in the import tables. Do not return tens of
    // thousands of source paths twice on each HTTP status poll.
    const summary = kind.kind === "product_documents" ? { ...result, documents: undefined, items: undefined } : result;
    store.db.prepare("UPDATE knowledge_ingest_jobs SET status=?,finished_at=?,result_json=?,updated_at=? WHERE id=? AND status='running' AND owner_token=?").run(resultStatus === "succeeded" ? "succeeded" : "failed", new Date().toISOString(), JSON.stringify(summary), new Date().toISOString(), id, ownerToken);
    return { id, kind: kind.kind, status: resultStatus, result };
  } catch (error) {
    if (!isOwner()) return ingestJobSnapshot(store, id);
    const providerFault=(error as {code?:string})?.code==="migration_provider_failure";
    const message = providerFault ? "Embedding provider failed; migration progress is preserved. Verify the provider before retrying." : error instanceof MigrationRuntimeBindingChangedError ? error.message : row.kind === "product_migration" ? "Migration execution failed; inspect migration progress and retry explicitly" : error instanceof Error ? error.message : String(error); store.db.prepare("UPDATE knowledge_ingest_jobs SET status='failed',finished_at=?,error=?,updated_at=? WHERE id=? AND status='running' AND owner_token=?").run(new Date().toISOString(), message, new Date().toISOString(), id, ownerToken); return ingestJobSnapshot(store, id);
  }
}
