import type { ProjectMemory, TopicHistory, ChangeReview } from "./project-memory";
import { buildKnowledgeScope, withKnowledgeScope, type KnowledgeScope } from "../knowledge/integrated-search";

export interface WikiCleanupRules { draftDays:number; keepRevisions:number; jobDays:number }
interface WikiCleanupCounts { drafts:number; revisions:number; jobs:number }
export interface WikiCleanupPreview extends WikiCleanupCounts { waiting:number; busy:boolean; batchSize:number }
export interface WikiCleanupPolicy {
  enabled:boolean;
  version:number;
  rules:WikiCleanupRules;
  nextRun?:string;
  lastRun?:string;
  lastResult?:WikiCleanupCounts & {status:"completed"|"busy"|"failed";backup?:string};
}

export interface ImageBackfillJob {
  id: string;
  action: "scan" | "apply";
  status: "queued" | "running" | "failed" | "succeeded";
  updatedAt: string;
  error?: string;
  canApply: boolean;
  result?: {
    processed: number; total: number; linked?: number; matched?: number;
    unmatched?: number; existing?: number; skipped?: number; failed?: number;
  };
}

export interface RelayJob {
  id: string;
  userId?: number;
  username?: string;
  project: string;
  projectId?: string;
  environment?: string;
  kind: string;
  description?: string;
  status: string;
  phase?: string;
  startedAt: string;
  finishedAt?: string;
  lastHeartbeatAt?: string;
  errorCategory?: string;
  retrySafe: boolean;
  retryOf?: string;
}

export interface RelayJobLog {
  at: string;
  level: "info" | "stdout" | "stderr";
  message: string;
}

const BASE = "/api";

export type AgentSetupState = "unpaired" | "approved" | "waiting" | "online" | "offline";
export type ServerLinkSummary = { projectId: number; projectName: string; environment: string | null; instanceName: string | null };
export interface RelayServerSummary {
  status?: string;
  os?: string;
  host?: string;
  port?: number;
  sshUser?: string;
  instanceCount?: number;
  links?: ServerLinkSummary[];
  id: number;
  userId: number;
  name: string;
  agentId?: string;
  connectionMode: string;
  setupState?: AgentSetupState;
  setupRef?: string;
  hasCredentials?: boolean;
  pairingExpiresAt?: number;
  machine?: string;
  lastSeenAt?: string;
}
export type AgentTarget = { id: number; name: string; userId: number; agentId: string };
type AgentSetupInput = { name?: string; serverId?: number; projectId?: number; replace: boolean };

function getToken() {
  return localStorage.getItem("token");
}

function expireSession(token: string) {
  if (getToken() !== token) return;
  localStorage.removeItem("token");
  sessionStorage.setItem("relay-session-expired", "1");
  window.dispatchEvent(new Event("relay-session-expired"));
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
  options?: { signal?: AbortSignal; errorResult?: (status: number, body: unknown) => T | undefined },
): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const token = getToken();
  if (token) headers["Authorization"] = `Bearer ${token}`;
  Object.assign(headers, extraHeaders ?? {});

  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: options?.signal,
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    if (res.status === 401 && token && !path.startsWith("/auth/login") && !path.startsWith("/auth/register")) {
      expireSession(token);
    }
    const result = options?.errorResult?.(res.status, err);
    if (result !== undefined) return result;
    throw new Error(err.error ?? "Request failed");
  }
  return res.json();
}

async function requestBlob(path: string, signal?: AbortSignal): Promise<Blob> {
  const token = getToken();
  const res = await fetch(`${BASE}${path}`, { signal, headers: token ? { Authorization: `Bearer ${token}` } : undefined });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    if (res.status === 401 && token) expireSession(token);
    throw new Error(err.error ?? "Request failed");
  }
  return res.blob();
}

export interface ProviderConnection {
  id: string; name: string; baseUrl: string; models: string[]; includedModels: string[]; updatedAt: string;
}

export type ProviderSummary = Pick<ProviderConnection,"id" | "name" | "baseUrl" | "updatedAt"> & {hasModels:boolean};

export interface EngineStatus {
  phase: string; version?: string; ingestionProfile?: string; embeddingProviderId?: string;
  wikiProviderId?: string; rerankProviderId?: string;
}

export interface PendingReindex {
  provider: { id: string; provider: string; connectionName?: string };
  job: {id:string; fromModelId?:string; toModelId:string; indexVersion:number; status:string; createdAt:string; errorCode?:string};
}

export interface IntakeBinding {
  purpose: "candidate_llm" | "vision_llm"; providerId?: string; modelId?: string;
  generation: string; enabledAt?: string; ready: boolean;
}
export interface IntakeStats {
  memory: IntakeBinding; vision: IntakeBinding; sessions: number; evidence: number; observations: number;
  processed: number; legacy: number; fallback: number; described: number;
  submissions: Record<string,number>; jobs: Record<string,number>; insights: Record<string,number>;
  usage: Record<string,number>; confirmed: Record<string,number>; images: Record<string,number>;
}
export interface IntakeSelection {
  source:"legacy"|"observations"|"images"; projectId?:string; version?:string; limit:number; retryFailed?:boolean;
}
export interface IntakePreview {
  token:string; count:number; scanned:number; cached?:number; duplicate:number; noEvidence?:number; ineligible?:number;
  waiting:number; failed?:number; providerId?:string; modelId?:string; connectionName?:string;
  preview:Array<{projectId?:string;statement?:string;environment?:string;version?:string;title?:string;caption?:string;
    evidence?:number;sources?:number;width?:number;height?:number;documentId?:string;imageId?:string}>;
}

const topicUrl=(project:number,topic:string)=>`/knowledge/project-memory/${project}/topics/${encodeURIComponent(topic)}`;
export const api = {
  projectMemory: (project:number, review:boolean, signal?:AbortSignal) => request<ProjectMemory>("GET",`/knowledge/project-memory/${project}?view=${review ? "review" : "topics"}`,undefined,undefined,{signal}),
  projectReviewCount: (project:number, options?:{signal?:AbortSignal}) => request<{pending:number}>("GET",`/knowledge/project-memory/${project}/counts`,undefined,undefined,options),
  projectConsolidation: (project:number,enabled:boolean) => request<{ok:true}>("POST",`/knowledge/project-memory/${project}/settings`,{enabled}),
  topicHistory: (project:number,topic:string) => request<TopicHistory>("GET",topicUrl(project,topic)+"/history"),
  topicReview: (project:number,topic:string,body:ChangeReview) => request<{revision:number}>("POST",topicUrl(project,topic)+"/review",body),
  topicRetry: (project:number,topic:string) => request<{ok:true}>("POST",topicUrl(project,topic)+"/retry"),

  intakeStats: () => request<IntakeStats>("GET","/knowledge/operations/intake"),
  intakeConfigure: (changes: Array<{purpose:IntakeBinding["purpose"]; providerId:string|null; automatic:boolean; generation:string}>) =>
    request<{bindings:IntakeBinding[]}>("PUT","/knowledge/operations/intake",{changes,confirm:true}),
  intakePreview: (selection:IntakeSelection) => request<IntakePreview>("POST","/knowledge/operations/intake/preview",{selection}),
  intakeQueue: (selection:IntakeSelection,token:string) => request<{queued:number}>("POST","/knowledge/operations/intake/queue",{selection,token,confirm:true}),
  generalizeMemory: (id:string,title:string,statement:string) => request<{submission:{status:string}}>("POST",
    `/knowledge/confirmed-memories/${encodeURIComponent(id)}/generalize`,{title,statement,redacted:true}),
  health: (signal?: AbortSignal) => request<{ ok: boolean; version: string; commit: string; buildTime: string; process: string; ts: string }>("GET", "/health", undefined, undefined, { signal }),
  listJobs: (limit = 100, project?: string) => request<{ jobs: RelayJob[] }>("GET", "/jobs?limit=" + limit + (project ? "&project=" + encodeURIComponent(project) : "")),
  job: (id: string) => request<{ job: RelayJob & { logs: RelayJobLog[]; target?: { server: string; instance?: string | null } } }>("GET", "/jobs/" + encodeURIComponent(id)),
  // Auth
  login: (username: string, password: string) =>
    request<{ token: string; user: { id: number; username: string; isAdmin: boolean; knowledgeEnabled?: boolean } }>(
      "POST", "/auth/login", { username, password }
    ),
  register: (username: string, password: string) =>
    request<{ status: "pending" | "active"; token?: string; user?: { id: number; username: string; isAdmin: boolean; knowledgeEnabled?: boolean } }>(
      "POST", "/auth/register", { username, password }
    ),
  me: () =>
    request<{ user: { id: number; username: string; isAdmin: boolean; knowledgeEnabled?: boolean } }>("GET", "/auth/me"),

  // Projects
  listProjects: () =>
    request<{ projects: unknown[] }>("GET", "/projects"),
  listTools: () =>
    request<{ tools: unknown[]; categories: unknown[]; sampleManagerEntities: unknown[] }>("GET", "/tools"),
  createProject: (name: string, description?: string) =>
    request<{ project: unknown }>("POST", "/projects", { name, description }),
  deleteProject: (id: number) =>
    request<{ ok: boolean }>("DELETE", `/projects/${id}`),
  listFiles: (id: number, path = "", signal?: AbortSignal) =>
    request<{ path: string; entries: unknown[] }>(
      "GET", `/projects/${id}/files?path=${encodeURIComponent(path)}`, undefined, undefined, { signal }
    ),
  projectSize: (id: number) =>
    request<{ bytes: number }>("GET", `/projects/${id}/size`),
  previewFile: (id: number, path: string) =>
    request<{ path: string; name?: string; content: string; size: number; modifiedAt: string; truncated: boolean }>(
      "GET", `/projects/${id}/files/content?path=${encodeURIComponent(path)}`
    ),
  previewImage: (id: number, path: string) => requestBlob(`/projects/${id}/files/raw?path=${encodeURIComponent(path)}`),
  previewArchive: (id: number, path: string) => request<{ path: string; name?: string; size: number; modifiedAt: string; entries: Array<{ path: string; size: number; type: "file" | "directory" }> }>("GET", `/projects/${id}/files/archive?path=${encodeURIComponent(path)}`),
  setProjectFileTarget: (id: number, path: string, linkId: number | null) =>
    request<{ ok: boolean }>("PUT", "/projects/" + id + "/file-target", { path, linkId }),
  renameFile: (id: number, path: string, name: string) =>
    request<{ ok: boolean; path: string; name: string }>("PATCH", `/projects/${id}/files`, { path, name }),
  deleteFile: (id: number, path: string) =>
    request<{ ok: boolean; path: string }>("DELETE", `/projects/${id}/files?path=${encodeURIComponent(path)}`),

  // Knowledge governance plane
  memorySearch: (params: { projectId?: number | string; q: string; limit?: number; sampleManagerVersion?: string; solution?: string; module?: string; environment?: string; scopeType?: string; scopeKey?: string; kinds?: string; includeDeprecated?: boolean }) => {
    const query = new URLSearchParams({ q: params.q });
    if (params.projectId !== undefined && params.projectId !== "") query.set("projectId", String(params.projectId));
    for (const key of ["limit", "sampleManagerVersion", "solution", "module", "environment", "scopeType", "scopeKey", "kinds", "includeDeprecated"] as const) {
      const value = params[key];
      if (value !== undefined && value !== "") query.set(key, String(value));
    }
    return request<{ retrievalRunId: string; query: string; degraded: boolean; results: unknown[] }>("GET", `/memory/search?${query.toString()}`);
  },
  knowledgeDocument: (id: string, projectId?: number) => request<{ document: unknown; evidenceRefs: string[]; reviews: unknown[] }>("GET", `/knowledge/documents/${encodeURIComponent(id)}${projectId ? `?projectId=${projectId}` : ""}`),
  knowledgeDocuments: (projectId: number, kinds?: string, params: Record<string, string | number | undefined> = {}) => { const query = new URLSearchParams({ projectId: String(projectId) }); if (kinds) query.set("kinds", kinds); Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== "") query.set(key, String(value)); }); return request<{ documents: unknown[]; page?: unknown }>("GET", `/knowledge/documents?${query.toString()}`); },
  knowledgeEvidence: (id: string) => request<{ evidence: unknown }>("GET", `/knowledge/evidence/${encodeURIComponent(id)}`),
  knowledgeObservation: (id: string) => request<{ observation: unknown }>("GET", `/knowledge/observations/${encodeURIComponent(id)}`),
  knowledgeObservations: (projectId?: number | string, params: Record<string, string | number | undefined> = {}) => { const query = new URLSearchParams(); if (projectId !== undefined && projectId !== "") query.set("projectId", String(projectId)); Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== "") query.set(key, String(value)); }); return request<{ observations: unknown[]; page?: unknown }>("GET", `/knowledge/observations?${query.toString()}`); },
  knowledgeDocumentEvidence: (id: string, body: { evidenceId: string; operation: "attach" | "detach"; reason: string }, idempotencyKey?: string) => request<unknown>("POST", `/knowledge/documents/${encodeURIComponent(id)}/evidence`, body, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined),
  knowledgeEvidenceList: (projectId?: number, params: Record<string, string | number | undefined> = {}, options?: { signal?: AbortSignal }) => {
    const query = new URLSearchParams();
    if (projectId !== undefined) query.set("projectId", String(projectId));
    Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== "") query.set(key, String(value)); });
    return request<{ evidence: unknown[]; page?: unknown }>("GET", `/knowledge/evidence?${query.toString()}`, undefined, undefined, options);
  },
  knowledgeEvidenceSession: (id: string, maxBytes?: number) => request<{ sessionId: string; evidenceId: string; expiresAt: string; maxBytes: number; mimeType: string; sizeBytes: number; sha256: string }>("POST", `/knowledge/evidence/${encodeURIComponent(id)}/download-session`, maxBytes ? { maxBytes } : {}),
  knowledgeEvidenceContentUrl: (id: string, sessionId: string) => `/api/knowledge/evidence/${encodeURIComponent(id)}/content?sessionId=${encodeURIComponent(sessionId)}`,
  knowledgeRelations: (params: { projectId: number; objectId?: string; relationType?: string; verifiedOnly?: boolean; limit?: number }) => {
    const query = new URLSearchParams({ projectId: String(params.projectId) });
    for (const key of ["objectId", "relationType", "verifiedOnly", "limit"] as const) {
      const value = params[key];
      if (value !== undefined && value !== "") query.set(key, String(value));
    }
    return request<{ relations: unknown[] }>("GET", `/knowledge/relations?${query.toString()}`);
  },
  knowledgeImpact: (params: { projectId: number; objectId: string; maxDepth?: number; direction?: "upstream" | "downstream" | "both"; verifiedOnly?: boolean }) => {
    const query = new URLSearchParams({ projectId: String(params.projectId), objectId: params.objectId });
    for (const key of ["maxDepth", "direction", "verifiedOnly"] as const) {
      const value = params[key];
      if (value !== undefined) query.set(key, String(value));
    }
    return request<{ root: string; nodes: string[]; relations: unknown[] }>("GET", `/knowledge/relations/impact?${query.toString()}`);
  },
  knowledgeCandidates: (projectId: number, status?: string, params: Record<string, string | number | undefined> = {}) => { const query = new URLSearchParams({ projectId: String(projectId) }); if (status) query.set("status", status); Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== "") query.set(key, String(value)); }); return request<{ candidates: unknown[]; page: unknown }>("GET", `/knowledge/candidates?${query.toString()}`); },
  knowledgeIndexStatus: (projectId: number) => request<{ projectId: string; stale: boolean; counts: unknown[]; lastIngest?: unknown }>("GET", `/knowledge/index-status?projectId=${projectId}`),
  knowledgeDashboard: (projectId: number) => request<{ projectId: string; totals: unknown[]; counts: unknown[]; recent: unknown; capture: unknown }>("GET", `/knowledge/dashboard?projectId=${projectId}`),
  knowledgeDiagnostics: (projectId: number) => request<unknown>("GET", `/knowledge/diagnostics?projectId=${projectId}`),
  knowledgeIngestRuns: (projectId: number, limit = 50) => request<{ runs: unknown[] }>("GET", `/knowledge/ingest-runs?projectId=${projectId}&limit=${limit}`),
  productDocuments: (params: Record<string, string | number | undefined> = {}) => { const query = new URLSearchParams(); Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== "") query.set(key, String(value)); }); return request<{ documents: unknown[] }>("GET", `/knowledge/product-docs?${query.toString()}`); },
  productDocumentsList: (params: Record<string, string | number | undefined> = {}, options?: { signal?: AbortSignal }) => { const query = new URLSearchParams(); Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== "") query.set(key, String(value)); }); return request<{ documents: unknown[]; page?: unknown }>("GET", `/knowledge/product-documents?${query.toString()}`, undefined, undefined, options); },
  productDocumentImport: (body: Record<string, unknown>, idempotencyKey?: string) => request<unknown>("POST", "/knowledge/product-docs/import", body, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined),
  productDocumentImportGlobal: (body: Record<string, unknown>, idempotencyKey?: string) => request<unknown>("POST", "/knowledge/product-documents/import", body, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined),
  productDocument: (id: string, scope: KnowledgeScope = {}) => request<{ document: unknown; sections: unknown[] }>("GET", withKnowledgeScope(`/knowledge/product-docs/${encodeURIComponent(id)}`, scope)),
  productDocumentGlobal: (id: string, scope: KnowledgeScope = {}, imageOffset?: number) =>
    request<{ document: unknown; sections: unknown[] }>("GET", withKnowledgeScope(`/knowledge/product-documents/${encodeURIComponent(id)}${imageOffset === undefined ? "" : `?imageMode=refs&imageOffset=${imageOffset}`}`, scope)),
  productImagePreview: (id: string, imageId: string, signal?: AbortSignal) =>
    requestBlob(`/knowledge/product-documents/${encodeURIComponent(id)}/images/${encodeURIComponent(imageId)}/preview`, signal),
  describeProductImage: (id: string, imageId: string, providerId: string) =>
    request<{ vision: { summary: string; controls: string[]; keywords: string[] } }>("POST", `/knowledge/product-documents/${encodeURIComponent(id)}/images/${encodeURIComponent(imageId)}/describe`, { providerId }),
  productDocumentImports: (limit = 50) => request<{ runs: unknown[] }>("GET", `/knowledge/product-documents/imports?limit=${limit}`),
  productImageCleanup: (scan?: string) =>
    request<{ files: number; bytes: number; scan: string }>("POST", "/knowledge/product-documents/imports/image-cleanup",
      scan ? { action: "apply", scan } : { action: "scan" }, scan ? { "Idempotency-Key": crypto.getRandomValues(new Uint32Array(4)).join("-") } : undefined),
  productDocumentImportDetail: (id: string) => request<unknown>("GET", `/knowledge/product-documents/imports/${encodeURIComponent(id)}`),
  productImageBackfillStatus: (id: string) => request<{ job: ImageBackfillJob | null }>(
    "GET", `/knowledge/product-documents/imports/${encodeURIComponent(id)}/backfill-images`),
  productImageBackfill: (id: string, input: { action: "scan" } | { action: "apply"; scanId: string }) =>
    request<{ job: ImageBackfillJob }>("POST", `/knowledge/product-documents/imports/${encodeURIComponent(id)}/backfill-images`,
      input, { "Idempotency-Key": `image-backfill-${crypto.getRandomValues(new Uint32Array(4)).join("-")}` }),
  productDocumentRetry: (id: string, idempotencyKey?: string) => request<unknown>("POST", `/knowledge/product-documents/imports/${encodeURIComponent(id)}/retry`, {}, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined),
  productDocumentVersions: (params: Record<string, string | number | undefined> = {}) => { const query = new URLSearchParams(); Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== "") query.set(key, String(value)); }); return request<{ versions: unknown[]; page?: unknown }>("GET", `/knowledge/product-documents/versions?${query.toString()}`); },
  productDocumentDiffs: (left: string, right: string) => request<unknown>("GET", `/knowledge/product-documents/diffs?left=${encodeURIComponent(left)}&right=${encodeURIComponent(right)}`),
  productDocumentSearch: (params: Record<string, string | number | boolean | undefined> = {}, signal?: AbortSignal) => { const query = new URLSearchParams(); Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== "") query.set(key, String(value)); }); return request<{ results: unknown[]; page?: unknown }>("GET", `/knowledge/product-documents/search?${query.toString()}`, undefined, undefined, { signal }); },
  productDocumentDiff: (id: string, against: string) => request<unknown>("GET", `/knowledge/product-docs/${encodeURIComponent(id)}/diff?against=${encodeURIComponent(against)}`),
  productDocumentDiffReview: (id: string, body: { against: string; status: "accepted" | "rejected" | "needs_review"; reason: string }, idempotencyKey?: string) => request<unknown>("POST", `/knowledge/product-docs/${encodeURIComponent(id)}/diff-review`, body, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined),
  productTopics: (params: Record<string, string | number | undefined> = {}, options?: { signal?: AbortSignal }) => { const query = new URLSearchParams(); Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== "") query.set(key, String(value)); }); return request<{ topics: unknown[]; page?: unknown }>("GET", `/knowledge/product-topics?${query.toString()}`, undefined, undefined, options); },
  productTopic: (id: string, scope: KnowledgeScope = {}, options?: { signal?: AbortSignal }) => request<{ topic: unknown; versions: unknown[]; page?: unknown }>("GET", withKnowledgeScope(`/knowledge/product-topics/${encodeURIComponent(id)}?includeReview=true`, scope), undefined, undefined, options),
  productTopicBindingReview: (id: string, body: { status: "active" | "rejected"; reason: string }) => request<unknown>("POST", `/knowledge/product-topic-bindings/${encodeURIComponent(id)}/review`, body),
  knowledgeArtifactSets: (limit = 100) => request<{ sets: unknown[] }>("GET", `/knowledge/artifact-sets?limit=${limit}`),
  knowledgeArtifactImport: (body: Record<string, unknown>) => request<unknown>("POST", "/knowledge/artifact-sets/import", body),
  knowledgeArtifactPublish: (id: string) => request<unknown>("POST", `/knowledge/artifact-sets/${encodeURIComponent(id)}/publish`, {}),
  knowledgeIngestJob: (id: string) => request<unknown>("GET", `/knowledge/ingest-jobs/${encodeURIComponent(id)}`),
  knowledgeSourceBaselines: (limit = 100, offset = 0) => request<{ baselines: unknown[]; page: unknown }>("GET", `/knowledge/source-baselines?limit=${limit}&offset=${offset}`),
  knowledgeSourceBaselineFiles: (id: string, limit = 100, offset = 0) => request<unknown>("GET", `/knowledge/source-baselines/${encodeURIComponent(id)}/files?limit=${limit}&offset=${offset}`),
  knowledgeSourceSearch: (params: Record<string, string | number | undefined>) => { const q = new URLSearchParams(); Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== "") q.set(key, String(value)); }); return request<unknown>("GET", `/knowledge/source-search?${q.toString()}`); },
  knowledgeProjectSnapshots: (limit = 100, offset = 0) => request<{ snapshots: unknown[]; page: unknown }>("GET", `/knowledge/project-snapshots?limit=${limit}&offset=${offset}`),
  knowledgeProjectSnapshot: (body: Record<string, unknown>) => request<unknown>("POST", "/knowledge/project-snapshots/import", body),
  knowledgeUpgradeCompare: (body: Record<string, unknown>) => request<unknown>("POST", "/knowledge/source-baselines/compare", body),
  productDocumentMetadataCorrection: (body: Record<string, unknown>, idempotencyKey?: string) => request<unknown>("PATCH", "/knowledge/product-docs/metadata", body, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined),
  knowledgeIngest: (projectId: number, casebookRoot?: string, contextFiles?: string[]) => request<unknown>("POST", "/knowledge/ingest", { projectId, casebookRoot, contextFiles }),
  knowledgeReindex: (projectId: number) => request<unknown>("POST", "/knowledge/reindex", { projectId }),
  knowledgeReview: (body: Record<string, unknown>, idempotencyKey?: string) => request<unknown>("POST", "/knowledge/reviews", body, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined),
  knowledgeFeedback: (body: Record<string, unknown>, idempotencyKey?: string) => request<unknown>("POST", "/knowledge/feedback", body, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined),
  knowledgeOperationsCapture: (options?: { signal?: AbortSignal }) => request<unknown>("GET", "/knowledge/operations/capture", undefined, undefined, options),
  knowledgeOperationsCaptureEvents: (limit = 10, offset = 0) => request<unknown>("GET", `/knowledge/operations/capture/events?limit=${limit}&offset=${offset}`),
  knowledgeOperationsCaptureQueue: (limit = 20) => request<unknown>("GET", `/knowledge/operations/capture/queue?limit=${limit}`),
  knowledgeOperationsDeadLetters: (limit = 10, offset = 0) => request<unknown>("GET", `/knowledge/operations/capture/dead-letter?limit=${limit}&offset=${offset}`),
  knowledgeOperationsSmokeTest: (body: Record<string, unknown> = {}, idempotencyKey?: string) => request<unknown>("POST", "/knowledge/operations/capture/smoke-test", body, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined),
  knowledgeOperationsReplayCapture: (body: Record<string, unknown>, idempotencyKey?: string) => request<unknown>("POST", "/knowledge/operations/capture/replay", body, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined),
  knowledgeOperationsIngestRuns: (limit = 50, options?: { signal?: AbortSignal }) => request<unknown>("GET", `/knowledge/operations/ingest-runs?limit=${limit}`, undefined, undefined, options),
  knowledgeOperationsIngestRun: (id: string) => request<unknown>("GET", `/knowledge/operations/ingest-runs/${encodeURIComponent(id)}`),
  knowledgeOperationsRetryIngest: (id: string, idempotencyKey?: string) => request<unknown>("POST", `/knowledge/operations/ingest-runs/${encodeURIComponent(id)}/retry`, {}, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined),
  knowledgeOperationsIndex: (options?: { signal?: AbortSignal }) => request<unknown>("GET", "/knowledge/operations/index", undefined, undefined, options),
  knowledgeOperationsProviders: (options?: { signal?: AbortSignal }) => request<unknown>("GET", "/knowledge/operations/providers", undefined, undefined, options),
  knowledgeOperationsTestProvider: (provider?: string, idempotencyKey?: string) => request<unknown>("POST", "/knowledge/operations/providers/test", provider ? { provider } : {}, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined),
  knowledgeOperationsRebuildIndex: (projectId?: number, idempotencyKey?: string) => request<unknown>("POST", "/knowledge/operations/index/rebuild", projectId ? { projectId } : {}, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined),
  knowledgeOperationsInvalidateEmbeddings: (projectId?: number, idempotencyKey?: string) => request<unknown>("POST", "/knowledge/operations/index/invalidate-embeddings", projectId ? { projectId } : {}, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined),
  knowledgeSessions: (limit = 50) => request<{ sessions: unknown[] }>("GET", `/knowledge/sessions?limit=${limit}`),
  knowledgeSession: (id: string) => request<{ session: unknown }>("GET", `/knowledge/sessions/${encodeURIComponent(id)}`),
  knowledgeSessionEvents: (id: string) => request<{ events: unknown[] }>("GET", `/knowledge/sessions/${encodeURIComponent(id)}/events`),
  knowledgeEngine: () => request<EngineStatus>("GET", "/knowledge/engine"),
  knowledgeEngineInitialize: (body: Record<string, string | null> = {}) => request<EngineStatus>("POST", "/knowledge/engine/initialize", body),
  knowledgeManagedProviders: () => request<{ providers: unknown[]; visionProviderId?: string; intake?: Pick<IntakeStats, "memory" | "vision"> }>("GET", "/knowledge/providers/managed"),
  knowledgeProviderSummaries: () => request<{ connections: ProviderSummary[] }>("GET", "/knowledge/providers/connections?view=summary"),
  knowledgeConnections: (view: "catalog" | "selected") =>
    request<{ connections: ProviderConnection[] }>("GET", "/knowledge/providers/connections?view=" + view),
  knowledgeConnectionCreate: (body: { name: string } & ({ baseUrl: string; token: string } | { providerId: string })) =>
    request<ProviderConnection>("POST", "/knowledge/providers/connections", body),
  knowledgeConnectionEdit: (id: string, body: { name: string; baseUrl: string; token?: string }) =>
    request<ProviderConnection>("PUT", `/knowledge/providers/connections/${encodeURIComponent(id)}`, body),
  knowledgeAddModels: (id: string, modelIds: string[]) =>
    request<ProviderConnection>("POST", `/knowledge/providers/connections/${encodeURIComponent(id)}/models`, { modelIds }),
  knowledgeRemoveModel: (id: string, modelId: string) =>
    request<{ deleted: boolean }>("DELETE", `/knowledge/providers/connections/${encodeURIComponent(id)}/models`, { modelId }),
  knowledgeConnectionRefresh: (id: string, token?: string) =>
    request<ProviderConnection>("POST", `/knowledge/providers/connections/${encodeURIComponent(id)}/refresh`, { token }),
  knowledgeConnectionDelete: (id: string) =>
    request<{ deleted: boolean }>("DELETE", `/knowledge/providers/connections/${encodeURIComponent(id)}`),
  knowledgePrepareModel: (id: string, kind: string, modelId: string, enableId?: string) =>
    request<{ providerId: string }>("POST", `/knowledge/providers/connections/${encodeURIComponent(id)}/prepare`, { kind, modelId, enableId }),
  knowledgeManagedProvidersReindex: () => request<{ jobs: PendingReindex[] }>("GET", "/knowledge/providers/managed/reindex"),
  knowledgeManagedProviderUpsert: (id: string, body: Record<string, unknown>) => request<{ provider: unknown }>("PUT", `/knowledge/providers/managed/${encodeURIComponent(id)}`, body),
  knowledgeManagedProviderTest: (id: string) => request<{ report: { ok: boolean; errorCode?: string; httpStatus?: number; failureMessage?: string } }>("POST", `/knowledge/providers/managed/${encodeURIComponent(id)}/test`, {}),
  knowledgeManagedProviderRotate: (id: string, secretRef: string) => request<{ provider: unknown }>("POST", `/knowledge/providers/managed/${encodeURIComponent(id)}/rotate`, { secretRef }),
  knowledgeManagedProviderDisable: (id: string) => request<{ provider: unknown }>("POST", `/knowledge/providers/managed/${encodeURIComponent(id)}/disable`, {}),
  knowledgeManagedProviderDelete: (id: string) => request<{ id: string; deleted: boolean }>("DELETE", `/knowledge/providers/managed/${encodeURIComponent(id)}`),
  knowledgeManagedProviderReindexComplete: (jobId: string) => request<{ job: unknown }>("POST", `/knowledge/providers/managed/reindex/${encodeURIComponent(jobId)}/complete`, {}),
  knowledgeCandidateInsights: (projectId?: string | number, params: Record<string, string | number | undefined> = {}, options?: { signal?: AbortSignal }) => { const query = new URLSearchParams(); if (projectId !== undefined && projectId !== "") query.set("projectId", String(projectId)); Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== "") query.set(key, String(value)); }); return request<{ insights: unknown[] }>("GET", `/knowledge/candidate-insights?${query.toString()}`, undefined, undefined, options); },
  knowledgeCandidateInsight: (id: string) => request<{ insight: unknown; sourceSession?: unknown }>("GET", `/knowledge/candidate-insights/${encodeURIComponent(id)}`),
  knowledgeCandidateInsightHistory: (id: string) => request<{ history: unknown[] }>("GET", `/knowledge/candidate-insights/${encodeURIComponent(id)}/history`),
  knowledgeCandidateInsightCompile: (body: Record<string, unknown>) => request<unknown>("POST", "/knowledge/candidate-insights/compile", body),
  knowledgeCandidateInsightConfirm: (id: string, reason: string) => request<{ insight: unknown }>("POST", `/knowledge/candidate-insights/${encodeURIComponent(id)}/confirm`, { reason }),
  knowledgeCandidateInsightReject: (id: string, reason: string) => request<{ insight: unknown }>("POST", `/knowledge/candidate-insights/${encodeURIComponent(id)}/reject`, { reason }),
  knowledgeCandidateInsightEdit: (id: string, patch: Record<string, unknown>, reason: string) => request<{ insight: unknown }>("PATCH", `/knowledge/candidate-insights/${encodeURIComponent(id)}`, { patch, reason }),
  knowledgeCandidateInsightReviewScope: (id: string, reason: string, expectedSessionUpdatedAt: string) => request<{ insight: unknown }>("POST", `/knowledge/candidate-insights/${encodeURIComponent(id)}/review-scope`, { reason, expectedSessionUpdatedAt }),
  knowledgeCandidateInsightPromote: (id: string, body: { target: "fact" | "decision" | "case" | "pattern"; reason: string; title?: string }) => request<{ promotion: unknown }>("POST", `/knowledge/candidate-insights/${encodeURIComponent(id)}/promote`, body),
  knowledgeConfirmedMemories: (projectId?: string | number, params: Record<string, string | number | undefined> = {}) => { const query = new URLSearchParams(); if (projectId !== undefined && projectId !== "") query.set("projectId", String(projectId)); Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== "") query.set(key, String(value)); }); return request<{ memories: unknown[]; page: { limit: number; offset: number; total: number }; generalAccess: string }>("GET", `/knowledge/confirmed-memories?${query.toString()}`); },
  knowledgeConfirmedMemory: (id: string) => request<{ memory: unknown }>("GET", `/knowledge/confirmed-memories/${encodeURIComponent(id)}`),
  memorySubmissions: (offset = 0, status?: string, limit = 50, options?: { signal?: AbortSignal }) => request<{ submissions: unknown[]; page?: { total: number } }>("GET", "/knowledge/memory-submissions?" + new URLSearchParams({ standalone:"true", limit: String(limit), offset: String(offset), ...(status ? { status } : {}) }), undefined, undefined, options),
  legacyCandidatesForReview: (offset = 0) => request<{ candidates: unknown[] }>("GET", `/knowledge/legacy-candidates/review?limit=50&offset=${offset}`),
  legacyCandidateReview: (id:string, body:{action:"approve"|"reject"|"needs_info";reason:string;scope?:"project"|"general";title?:string;statement?:string;memoryType?:"Fact"|"Decision"|"Case"|"Pattern";evidenceRefs?:string[]}) => request<unknown>("POST", `/knowledge/legacy-candidates/${encodeURIComponent(id)}/review`,body),
  memorySubmissionReview: (id: string, body: { action: "approve" | "reject" | "needs_info"; reason: string; scope?: "project" | "general"; title?: string; statement?: string }) => request<{ submission: unknown }>("POST", `/knowledge/memory-submissions/${encodeURIComponent(id)}/review`, body),
  legacyMemoryScopeQueue: (offset = 0) => request<{ memories: unknown[] }>("GET", `/knowledge/confirmed-memories/scope-review?limit=50&offset=${offset}`),
  legacyMemoryScopeReview: (id: string, body: { scope: "project" | "general"; reason: string; title: string; statement: string }) => request<unknown>("POST", `/knowledge/confirmed-memories/${encodeURIComponent(id)}/scope-review`, body),
  productClassifications: (offset = 0) => request<{ documents: unknown[] }>("GET", `/knowledge/product-classifications?limit=50&offset=${offset}`),
  productClassificationReport: (offset = 0, options?: { summaryOnly?: boolean; signal?: AbortSignal }) => request<{ documents: unknown[]; totals: { total: number; pending: number; product: number; project: number }; page: { total: number; limit: number; offset: number } }>("GET", `/knowledge/product-classifications/report?limit=50&offset=${offset}${options?.summaryOnly ? "&summaryOnly=true" : ""}`, undefined, undefined, options),
  productClassificationPreview: (id: string, offset = 0) => request<{document:unknown;page:unknown}>("GET", `/knowledge/product-classifications/${encodeURIComponent(id)}/preview?offset=${offset}`),
  productClassify: (id: string, classification: "product" | "project", reason: string) => request<{ ok: boolean }>("POST", `/knowledge/product-classifications/${encodeURIComponent(id)}`, { classification, reason }),
  knowledgeSearch: (body: Record<string, unknown>) => request<unknown>("POST", "/knowledge/search", body),
  knowledgeWikiNavigation: (params: Record<string, string | number | undefined> = {}, options?: { signal?: AbortSignal }) => { const query = new URLSearchParams(); Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== "") query.set(key, String(value)); }); return request<unknown>("GET", `/knowledge/wiki/navigation?${query.toString()}`, undefined, undefined, options); },
  knowledgeWikiDirectory: (params: Record<string, string | number | undefined> = {}) => { const query = new URLSearchParams(); Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== "") query.set(key, String(value)); }); return request<unknown>("GET", `/knowledge/wiki/directory?${query.toString()}`); },
  knowledgeWikiPages: (params: Record<string, string | number | undefined> = {}) => { const query = new URLSearchParams(); Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== "") query.set(key, String(value)); }); return request<{ items: unknown[]; total: number; limit: number; offset: number }>("GET", `/knowledge/wiki?${query.toString()}`); },
  knowledgeWikiGeneration: (params: Record<string, string | number | undefined> = {}) => { const query = new URLSearchParams(); Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== "") query.set(key, String(value)); }); return request<unknown>("GET", `/knowledge/wiki/generation?${query.toString()}`); },
  knowledgeWikiGenerationStart: (body: Record<string, unknown>) => request<unknown>("POST", "/knowledge/wiki/generation", body),
  wikiCleanupPolicy: (scope:KnowledgeScope) => request<WikiCleanupPolicy>("GET",withKnowledgeScope("/knowledge/wiki/retention",scope)),
  previewWikiCleanup: (scope:KnowledgeScope,rules:WikiCleanupRules) =>
    request<WikiCleanupPreview|{needsIndex:true}>("POST","/knowledge/wiki/retention/preview",{scope:buildKnowledgeScope(scope),rules}),
  prepareWikiCleanupIndex: (signal:AbortSignal) =>
    request<{ready:boolean;busy:boolean}>("POST","/knowledge/wiki/retention/index",{},undefined,{signal}),
  saveWikiCleanup: (scope:KnowledgeScope,rules:WikiCleanupRules,enabled:boolean,version:number) =>
    request<WikiCleanupPolicy>("PUT","/knowledge/wiki/retention",{scope:buildKnowledgeScope(scope),rules,enabled,version}),
  knowledgeWikiGenerationControl: (id: string, action: "pause" | "resume") => request<{ job: unknown }>("POST", `/knowledge/ingest-jobs/${encodeURIComponent(id)}/control`, { action }),
  knowledgeWikiCreate: (body: Record<string, unknown>) => request<{ page: unknown }>("POST", "/knowledge/wiki", body),
  knowledgeWikiPage: (id: string, scope: KnowledgeScope = {}, options?: { signal?: AbortSignal }) => request<{ page: unknown }>("GET", withKnowledgeScope(`/knowledge/wiki/${encodeURIComponent(id)}`, scope), undefined, undefined, options),
  knowledgeWikiResolve: (pageKey: string, scope: KnowledgeScope, options?: { signal?: AbortSignal }) => request<{ page: unknown }>("GET", withKnowledgeScope(`/knowledge/wiki/resolve?pageKey=${encodeURIComponent(pageKey)}`, scope), undefined, undefined, options),
  knowledgeWikiEdit: (id: string, body: { title?: string; body?: string; reason: string }, scope: KnowledgeScope = {}) => request<{ page: unknown }>("PATCH", `/knowledge/wiki/${encodeURIComponent(id)}`, { ...body, ...buildKnowledgeScope(scope) }),
  knowledgeWikiPublish: (id: string, reason: string, scope: KnowledgeScope = {}) => request<{ page: unknown }>("POST", `/knowledge/wiki/${encodeURIComponent(id)}/publish`, { reason, ...buildKnowledgeScope(scope) }),
  knowledgeWikiDeprecate: (id: string, reason: string, scope: KnowledgeScope = {}) => request<{ page: unknown }>("POST", `/knowledge/wiki/${encodeURIComponent(id)}/deprecate`, { reason, ...buildKnowledgeScope(scope) }),
  knowledgeWikiRevisions: (id: string, scope: KnowledgeScope = {}) => request<{ revisions: unknown[] }>("GET", withKnowledgeScope(`/knowledge/wiki/${encodeURIComponent(id)}/revisions`, scope)),
  knowledgeWikiDiff: (id: string, fromRevision: number, toRevision: number, scope: KnowledgeScope = {}) => request<{ diff: string }>("GET", withKnowledgeScope(`/knowledge/wiki/${encodeURIComponent(id)}/diff?fromRevision=${fromRevision}&toRevision=${toRevision}`, scope)),
  knowledgeWikiRollback: (id: string, revision: number, reason: string, scope: KnowledgeScope = {}) => request<{ page: unknown }>("POST", `/knowledge/wiki/${encodeURIComponent(id)}/rollback`, { revision, reason, ...buildKnowledgeScope(scope) }),
  knowledgeReleaseGates: () => request<unknown>("GET", "/knowledge/release-gates"),

  // Project-Server links
  listProjectServers: (projectId: number) =>
    request<{ servers: unknown[] }>("GET", `/projects/${projectId}/servers`),
  linkServer: (projectId: number, serverId: number, remotePath: string, environment: string, connectionMode: "ssh" | "agent", limsInstanceId: number | undefined, expectedSetupRef: string, expectedInstanceRevision?: string) =>
    request<{ link: unknown }>("POST", `/projects/${projectId}/servers`, { serverId, remotePath, environment, connectionMode, limsInstanceId, expectedSetupRef, expectedInstanceRevision }),
  updateProjectServer: (projectId: number, linkId: number, data: { remotePath?: string; environment?: string; connectionMode?: "ssh" | "agent"; limsInstanceId?: number | null }) =>
    request<{ link: unknown }>("PUT", `/projects/${projectId}/servers/${linkId}`, data),
  unlinkServer: (projectId: number, linkId: number) =>
    request<{ ok: boolean }>("DELETE", `/projects/${projectId}/servers/${linkId}`),

  // Servers
  listServers: (overview = false) =>
    request<{ servers: RelayServerSummary[] }>("GET", overview ? "/servers?overview=1" : "/servers"),
  getServer: (id: number, signal?: AbortSignal) =>
    request<{ server: RelayServerSummary }>("GET", "/servers/" + id, undefined, undefined, { signal }),
  reviewAgent: (code: string) =>
    request<{ machine: string; expiresAt: number }>("POST", "/agent-pairings/review", { code }),
  approveAgent: (input: AgentSetupInput & { code: string; machine: string }) =>
    request<{ server: AgentTarget; expiresAt: number; setupRef: string }>("POST", "/agent-pairings/approve", input),
  setupManualAgent: (input: AgentSetupInput) =>
    request<{ server: AgentTarget; token: string; setupRef: string }>("POST", "/agent-pairings/manual", input),
  addServer: (data: { name: string; host?: string; port?: number; sshUser?: string; os?: "linux" | "windows"; connectionMode?: "ssh" | "agent"; agentId?: string }) =>
    request<{ server: unknown; publicKey: string; instructions: string }>(
      "POST", "/servers", data
    ),
  updateServer: (id: number, data: { name?: string; host?: string; port?: number; sshUser?: string; os?: "linux" | "windows"; connectionMode?: "ssh" | "agent"; agentId?: string }) =>
    request<{ server: unknown; publicKey?: string }>("PUT", `/servers/${id}`, data),
  testServer: (id: number, expectedSetupRef?: string) =>
    request<{ ok: boolean; output?: string; error?: string }>(
      "POST", `/servers/${id}/test`, expectedSetupRef ? { expectedSetupRef } : undefined, undefined, {
        // The SSH endpoint records a negative test before returning this specific 502 payload.
        // An intermediary's 502 or a network interruption does not establish connection status.
        errorResult: (status, body) => {
          if (status === 502 && body && typeof body === "object" && "ok" in body && body.ok === false &&
              "error" in body && typeof body.error === "string") {
            return { ok: false, error: body.error || "SSH test failed." };
          }
        },
      }
    ),
  pushKey: (id: number, password: string, expectedSetupRef: string) =>
    request<{ ok: boolean; message?: string }>(
      "POST", `/servers/${id}/push-key`, { password, expectedSetupRef }
    ),
  deleteServer: (id: number) =>
    request<{ ok: boolean }>("DELETE", `/servers/${id}`),
  listInstances: (serverId: number) =>
    request<{ instances: unknown[] }>("GET", `/servers/${serverId}/instances`),
  discoverInstances: (serverId: number, rootHints: string[], expectedSetupRef: string) =>
    request<{ serverId: number; scannedAt: string; readOnly: boolean; instances: unknown[] }>(
      "POST", `/servers/${serverId}/instances/discover`, { rootHints, expectedSetupRef }
    ),
  saveInstance: (serverId: number, instance: Record<string, unknown>, createOnly = false) =>
    request<{ instance: unknown }>("POST", `/servers/${serverId}/instances${createOnly ? "?createOnly=1" : ""}`, instance),
  updateInstance: (id: number, instance: Record<string, unknown>) =>
    request<{ instance: unknown }>("PUT", `/instances/${id}`, instance),
  deleteInstance: (id: number) =>
    request<{ ok: boolean }>("DELETE", `/instances/${id}`),
  setupServer: async (
    id: number,
    password: string,
    expectedSetupRef: string,
    onMessage: (type: "log" | "success" | "error", message: string) => void
  ): Promise<void> => {
    const token = getToken();
    const res = await fetch(`${BASE}/servers/${id}/setup`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ password, expectedSetupRef }),
    });
    if (!res.ok || !res.body) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error ?? "Request failed");
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("data: ")) {
          try {
            const { type, message } = JSON.parse(line.slice(6));
            onMessage(type, message);
          } catch {}
        }
      }
    }
  },

  // MCP API keys (legacy API route and database names remain token-based)
  listTokens: () =>
    request<{ tokens: unknown[] }>("GET", "/tokens"),
  createToken: (data: {
    name: string;
    projectId?: number;
    projectIds?: number[];
    projectServerId?: number;
    defaultServerId?: number;
    serverIds: number[];
    environment?: string;
    allowAllProjects?: boolean;
    canCreateProjects?: boolean;
    permission?: "read_only" | "read_write";
  }) =>
    request<{ token: string; profile: unknown }>("POST", "/tokens", data),
  updateToken: (id: number, data: {
    name: string;
    projectId?: number;
    projectIds?: number[];
    projectServerId?: number;
    defaultServerId?: number;
    serverIds: number[];
    environment?: string;
    allowAllProjects?: boolean;
    canCreateProjects?: boolean;
    permission?: "read_only" | "read_write";
  }) =>
    request<{ profile: unknown }>("PUT", `/tokens/${id}`, data),
  deleteApiKey: (id: number) =>
    request<{ ok: boolean }>("DELETE", `/tokens/${id}`),

  // Agent tokens
  listAgentTokens: () =>
    request<{ tokens: unknown[] }>("GET", "/agent-tokens"),
  createAgentToken: (data: { name: string; serverId: number }) =>
    request<{ token: string; profile: unknown }>("POST", "/agent-tokens", data),
  revokeAgentToken: (id: number) =>
    request<{ ok: boolean }>("DELETE", `/agent-tokens/${id}`),

  // Users (admin)
  listUsers: () =>
    request<{ users: unknown[] }>("GET", "/users"),
  createUser: (username: string, password: string, isAdmin = false, knowledgeEnabled = false) =>
    request<{ user: unknown }>("POST", "/users", { username, password, isAdmin, knowledgeEnabled }),
  changePassword: (id: number, password: string, currentPassword?: string) =>
    request<{ ok: boolean }>("PATCH", `/users/${id}/password`, { password, currentPassword }),
  setUserStatus: (id: number, status: "active" | "rejected" | "disabled", reason?: string) =>
    request<{ ok: boolean; status: string; reviewedAt: string; reviewedBy: number; reviewReason: string | null }>("PATCH", `/users/${id}/status`, { status, reason }),
  toggleAdmin: (id: number, isAdmin: boolean) =>
    request<{ ok: boolean }>("PATCH", `/users/${id}/admin`, { isAdmin }),
  toggleKnowledge: (id: number, knowledgeEnabled: boolean) =>
    request<{ ok: boolean; knowledgeEnabled: boolean }>("PATCH", `/users/${id}/knowledge`, { knowledgeEnabled }),
  deleteUser: (id: number) =>
    request<{ ok: boolean }>("DELETE", `/users/${id}`),
};
