import { WorkSessionService } from "./work-session.js";
import type { IntentEnvelope } from "./work-session.js";
import { MigrationController } from "./migration-control.js";
import { CANDIDATE_CASE_SCOPE_GUARD_SQL } from "./candidate-scope.js";
import { searchProductBackend } from "./product-backend.js";
import { distinctProductEditions, editionInfo } from "./product-rag-search.js";
import { confirmedRows, memoryConstraints, memoryMatch, topicMetadata } from "./memory-find.js";
import type { ConfirmedMemoryType } from "./confirmed-memory.js";
import { createHash, randomUUID } from "crypto";
import type { KnowledgeStore } from "./store.js";
import { defaultKnowledgeProviders, tokenize, type KnowledgeProviders } from "./providers.js";

export interface KnowledgeSearchRequest {
  userId: number;
  workSessionId?: string;
  projectId: string;
  query: string;
  limit?: number;
  sampleManagerVersion?: string;
  solution?: string;
  module?: string;
  environment?: string;
  scopeType?: string;
  scopeKey?: string;
  intent?: Partial<IntentEnvelope>;
  kinds?: Array<"candidate" | "case" | "pattern" | "playbook" | "fact" | "decision" | "confirmed_memory">;
  memoryTypes?: ConfirmedMemoryType[];
  includeDeprecated?: boolean;
  typeQuotas?: Partial<Record<"candidate" | "case" | "pattern" | "playbook" | "fact" | "decision" | "confirmed_memory", number>>;
  providers?: KnowledgeProviders;
}

export interface KnowledgeSearchResult {
  retrievalRunId: string;
  query: string;
  degraded: boolean;
  degradedReasons?: {productKnowledge?: string};
  results: Array<{
    id: string;
    kind: string;
    title: string;
    summary: string;
    score: number;
    lifecycle: string;
    versionMatch: boolean;
    matchReasons: string[];
    applicability: { sampleManagerVersion?: string; solution?: string; module?: string; environment?: string };
    evidenceRefs: string[];
    scope: { scopeType?: string; scopeKey?: string; visibility?: string; sourceProjectId?: string; redactionStatus?: string; specificity: number };
    memoryType?: ConfirmedMemoryType;
    topic?: ReturnType<typeof topicMetadata>["topic"];
  }>;
}

function escapeFtsQuery(query: string): string {
  const tokens = tokenize(query).slice(0, 32);
  return tokens.length ? tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" OR ") : '""';
}

function documentFingerprint(row: Record<string, unknown>): string {
  return String(row.source_sha256 ?? createHash("sha256").update(`${String(row.title ?? "")}\n${String(row.body ?? "")}`, "utf8").digest("hex"));
}

function evidenceRefs(store: KnowledgeStore, row: Record<string, unknown>): string[] {
  const kind = String(row.kind ?? "");
  const id = String(row.id ?? "");
  const linked = (store.db.prepare("SELECT evidence_id FROM knowledge_entity_evidence WHERE entity_type = ? AND entity_id = ? ORDER BY created_at").all(kind, id) as Array<{ evidence_id: string }>).map((item) => item.evidence_id);
  const table = kind === "candidate" ? "knowledge_candidates" : kind === "case" ? "knowledge_cases" : kind === "pattern" ? "knowledge_patterns" : kind === "playbook" ? "knowledge_playbooks" : undefined;
  if (!table) return [...new Set(linked)];
  const projection = store.db.prepare(`SELECT evidence_refs_json FROM ${table} WHERE id = ?`).get(id) as { evidence_refs_json?: string } | undefined;
  let projected: string[] = [];
  try { const parsed = projection?.evidence_refs_json ? JSON.parse(projection.evidence_refs_json) : []; if (Array.isArray(parsed)) projected = parsed.filter((value): value is string => typeof value === "string"); } catch { /* ignore malformed legacy metadata */ }
  return [...new Set([...linked, ...projected])];
}

function scopeFor(store: KnowledgeStore, row: Record<string, unknown>): { scopeType?: string; scopeKey?: string; visibility?: string; sourceProjectId?: string; redactionStatus?: string; specificity: number } {
  const binding = store.getScopeBinding(String(row.id));
  let memoryScope: { scopeType?: string; scopeKey?: string; visibility?: string } | undefined;
  if (String(row.kind ?? "") === "confirmed_memory") {
    try { memoryScope = JSON.parse(String(row.scope_json ?? "{}")); } catch { /* legacy malformed metadata remains readable */ }
  }
  const scopeType = binding?.scopeType ?? memoryScope?.scopeType;
  const specificity = scopeType === "environment" ? 5 : scopeType === "project" ? 4 : scopeType === "module" || scopeType === "solution" ? 3 : scopeType === "version" ? 2 : scopeType === "system" ? 1 : 0;
  return { scopeType, scopeKey: binding?.scopeKey ?? memoryScope?.scopeKey, visibility: binding?.visibility ?? memoryScope?.visibility, sourceProjectId: binding?.sourceProjectId ?? (row.project_id ? String(row.project_id) : undefined), redactionStatus: binding?.redactionStatus, specificity };
}

function isCrossProjectGlobal(row: Record<string, unknown>, request: KnowledgeSearchRequest, scope: ReturnType<typeof scopeFor>): boolean {
  return Boolean(scope.visibility === "global" || scope.visibility === "organization") && String(scope.sourceProjectId ?? row.project_id ?? "") !== String(request.projectId);
}

function visibleEvidenceRefs(store: KnowledgeStore, row: Record<string, unknown>, request: KnowledgeSearchRequest, scope: ReturnType<typeof scopeFor>): string[] {
  const refs = evidenceRefs(store, row);
  if (!isCrossProjectGlobal(row, request, scope)) return refs;
  // Cross-project results may expose the card and provenance metadata, but
  // private source Evidence never crosses the source Project ACL boundary.
  return refs.filter((evidenceId) => Boolean(store.db.prepare("SELECT 1 FROM knowledge_evidence_acl WHERE evidence_id = ? AND project_id = ?").get(evidenceId, request.projectId)));
}

function readRows(store: KnowledgeStore, request: KnowledgeSearchRequest): Array<Record<string, unknown>> {
  const conditions = ["(d.project_id = @projectId OR EXISTS (SELECT 1 FROM knowledge_scope_bindings sb WHERE sb.document_id = d.id AND sb.visibility IN ('global','organization') AND d.lifecycle IN ('verified','approved')))"];
  conditions.push(CANDIDATE_CASE_SCOPE_GUARD_SQL);
  const params: Record<string, unknown> = { projectId: request.projectId };
  if (!request.includeDeprecated) conditions.push("d.lifecycle <> 'deprecated'");
  if (request.sampleManagerVersion) { conditions.push("(d.samplemanager_version IS NULL OR d.samplemanager_version = @sampleManagerVersion)"); params.sampleManagerVersion = request.sampleManagerVersion; }
  if (request.solution) { conditions.push("(d.solution IS NULL OR d.solution = @solution)"); params.solution = request.solution; }
  if (request.module) { conditions.push("(d.module IS NULL OR d.module = @module)"); params.module = request.module; }
  if (request.environment) { conditions.push("(d.environment IS NULL OR d.environment = @environment)"); params.environment = request.environment; }
  if (request.scopeType) { conditions.push("EXISTS (SELECT 1 FROM knowledge_scope_bindings sf WHERE sf.document_id = d.id AND sf.scope_type = @scopeType)"); params.scopeType = request.scopeType; }
  if (request.scopeKey) { conditions.push("EXISTS (SELECT 1 FROM knowledge_scope_bindings sk WHERE sk.document_id = d.id AND sk.scope_key = @scopeKey)"); params.scopeKey = request.scopeKey; }
  const documentKinds = request.kinds?.filter((kind) => kind !== "fact");
  if (request.kinds?.length && documentKinds?.length === 0) {
    // The caller explicitly requested facts only; avoid broadening the ACL
    // filtered query to every document kind.
    return readFactRows(store, request);
  }
  if (documentKinds?.length) { conditions.push(`d.kind IN (${documentKinds.map((_, index) => `@kind${index}`).join(",")})`); documentKinds.forEach((kind, index) => { params[`kind${index}`] = kind; }); }
  const includeFacts = !request.kinds?.length || request.kinds.includes("fact");
  // Keep a wider lexical candidate pool so vector/lexical fusion can select
  // the final page without sending ACL-filtered content to a provider.
  const limit = Math.max(1, Math.min(request.limit ?? 20, 100));
  const candidateLimit = Math.min(500, Math.max(limit * 5, 50));
  try {
    // Score each matching FTS cursor row before windowing: FTS5 auxiliary
    // functions cannot run inside aggregates. Keep the best chunk per document.
    const query = `WITH scored AS MATERIALIZED (
      SELECT d.id, knowledge_fts.rowid AS match_rowid, bm25(knowledge_fts) AS rank
      FROM knowledge_fts JOIN knowledge_documents d ON d.id = knowledge_fts.document_id
      WHERE knowledge_fts MATCH @match AND ${conditions.join(" AND ")}
    ), best AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY id ORDER BY rank, match_rowid) AS chunk_rank FROM scored
    )
    SELECT d.*, best.rank FROM best JOIN knowledge_documents d ON d.id = best.id
    WHERE best.chunk_rank = 1 ORDER BY best.rank, d.id LIMIT ${candidateLimit}`;
    const rows = store.db.prepare(query).all({ ...params, match: escapeFtsQuery(request.query) }) as Array<Record<string, unknown>>;
    if (!includeFacts) return rows;
    try {
      const factConditions = ["f.project_id = @projectId"];
      const factParams: Record<string, unknown> = { projectId: request.projectId, match: escapeFtsQuery(request.query) };
      if (request.kinds?.length && !request.kinds.includes("fact")) return rows;
      const facts = store.db.prepare(`SELECT f.*, bm25(knowledge_facts_fts) AS rank FROM knowledge_facts_fts JOIN knowledge_facts f ON f.id = knowledge_facts_fts.fact_id WHERE knowledge_facts_fts MATCH @match AND ${factConditions.join(" AND ")} ORDER BY rank LIMIT ${limit}`).all(factParams) as Array<Record<string, unknown>>;
      return [...rows, ...facts.map((fact) => ({ ...fact, id: fact.id, kind: "fact", title: `Fact: ${String(fact.text).slice(0, 120)}`, body: fact.text, lifecycle: fact.status === "resolved" ? "verified" : "draft", source_locator: fact.source_locator, samplemanager_version: null, solution: null, module: null, environment: null }))].slice(0, limit);
    } catch { return rows; }
  } catch {
    const terms = tokenize(request.query).slice(0, 8);
    if (!terms.length) return [];
    conditions.push(`(${terms.map((_, index) => `(lower(d.title) LIKE @term${index} OR lower(d.body) LIKE @term${index})`).join(" OR ")})`);
    terms.forEach((term, index) => { params[`term${index}`] = `%${term}%`; });
    const rows = store.db.prepare(`SELECT d.*, 0 AS rank FROM knowledge_documents d WHERE ${conditions.join(" AND ")} ORDER BY d.updated_at DESC LIMIT ${candidateLimit}`).all(params) as Array<Record<string, unknown>>;
    if (!includeFacts) return rows;
    try {
      const terms = tokenize(request.query).slice(0, 8);
      const factConditions = ["f.project_id = @projectId", `(${terms.map((_, index) => `lower(f.text) LIKE @factTerm${index} OR lower(f.tags_json) LIKE @factTerm${index}`).join(" OR ")})`];
      const factParams: Record<string, unknown> = { projectId: request.projectId };
      terms.forEach((term, index) => { factParams[`factTerm${index}`] = `%${term}%`; });
      const facts = terms.length ? store.db.prepare(`SELECT f.*, 0 AS rank FROM knowledge_facts f WHERE ${factConditions.join(" AND ")} ORDER BY f.created_at DESC LIMIT ${limit}`).all(factParams) as Array<Record<string, unknown>> : [];
      return [...rows, ...facts.map((fact) => ({ ...fact, kind: "fact", title: `Fact: ${String(fact.text).slice(0, 120)}`, body: fact.text, lifecycle: fact.status === "resolved" ? "verified" : "draft", source_locator: fact.source_locator, samplemanager_version: null, solution: null, module: null, environment: null }))].slice(0, limit);
    } catch { return rows; }
  }
}

function readFactRows(store: KnowledgeStore, request: KnowledgeSearchRequest): Array<Record<string, unknown>> {
  const limit = Math.max(1, Math.min(request.limit ?? 20, 100));
  const terms = tokenize(request.query).slice(0, 8);
  if (!terms.length) return [];
  const params: Record<string, unknown> = { projectId: request.projectId, match: escapeFtsQuery(request.query) };
  try {
    return store.db.prepare(`SELECT f.*, bm25(knowledge_facts_fts) AS rank FROM knowledge_facts_fts JOIN knowledge_facts f ON f.id = knowledge_facts_fts.fact_id WHERE knowledge_facts_fts MATCH @match AND f.project_id = @projectId ORDER BY rank LIMIT ${limit}`).all(params).map((fact: any) => ({ ...fact, kind: "fact", title: `Fact: ${String(fact.text).slice(0, 120)}`, body: fact.text, lifecycle: fact.status === "resolved" ? "verified" : "draft", source_locator: fact.source_locator, samplemanager_version: null, solution: null, module: null, environment: null })) as Array<Record<string, unknown>>;
  } catch {
    terms.forEach((term, index) => { params[`term${index}`] = `%${term}%`; });
    return store.db.prepare(`SELECT f.*, 0 AS rank FROM knowledge_facts f WHERE f.project_id = @projectId AND (${terms.map((_, index) => `lower(f.text) LIKE @term${index} OR lower(f.tags_json) LIKE @term${index}`).join(" OR ")}) ORDER BY f.created_at DESC LIMIT ${limit}`).all(params).map((fact: any) => ({ ...fact, kind: "fact", title: `Fact: ${String(fact.text).slice(0, 120)}`, body: fact.text, lifecycle: fact.status === "resolved" ? "verified" : "draft", source_locator: fact.source_locator, samplemanager_version: null, solution: null, module: null, environment: null })) as Array<Record<string, unknown>>;
  }
}

function readConfirmedMemoryRows(store: KnowledgeStore, request: KnowledgeSearchRequest): Array<Record<string, unknown>> {
  const requested = request.memoryTypes ?? request.kinds?.filter((kind): kind is "fact" | "decision" | "case" | "pattern" => ["fact", "decision", "case", "pattern"].includes(kind)).map((kind) => kind === "fact" ? "Fact" : kind === "decision" ? "Decision" : kind === "case" ? "Case" : "Pattern") as ConfirmedMemoryType[];
  const params: unknown[] = [request.projectId];
  const conditions = ["(project_id = ? OR (topic_id IS NULL AND json_extract(scope_json, '$.visibility') IN ('global','organization')))"];
  memoryConstraints({...request,version:request.sampleManagerVersion},conditions,params);
  if (requested?.length) { conditions.push(`memory_type IN (${requested.map(() => "?").join(",")})`); params.push(...requested); }
  conditions.push(memoryMatch(request.query,params,"OR"));
  const rows = store.db.prepare(`SELECT * FROM ${confirmedRows} WHERE ${conditions.join(" AND ")} ORDER BY confirmed_at DESC LIMIT ?`).all(...params, Math.max(1, Math.min((request.limit ?? 20) * 5, 100))) as Array<Record<string, unknown>>;
  return rows.filter((row) => {
    const sourceProjectId = String(row.project_id ?? "");
    if (sourceProjectId === String(request.projectId)) return true;
    let refs: string[] = [];
    try { const parsed = JSON.parse(String(row.evidence_refs_json ?? "[]")); refs = Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : []; } catch { return false; }
    return refs.every((evidenceId) => Boolean(store.db.prepare("SELECT 1 FROM knowledge_evidence_acl WHERE evidence_id = ? AND project_id = ?").get(evidenceId, request.projectId)));
  }).map((row) => ({
    ...row, id: row.id, kind: "confirmed_memory", title: row.title, body: row.statement, lifecycle: "confirmed", memory_type: row.memory_type,
    source_locator: `confirmed-memory:${String(row.id)}`, project_id: row.project_id, samplemanager_version: row.topic_version, solution: null, module: row.topic_module, environment: row.environment,
  }));
}

export async function searchKnowledge(store: KnowledgeStore, request: KnowledgeSearchRequest): Promise<KnowledgeSearchResult> {
  if (!store.canRead(request.userId, request.projectId)) throw new Error("Knowledge access denied for project");
  if (request.workSessionId) new WorkSessionService(store).assertSessionUsable({actorId:request.userId,sessionId:request.workSessionId,projectId:request.projectId,environment:request.environment});
  const startedAt = Date.now();
  const retrievalRunId = `retrieval-${randomUUID()}`;
  const providers = { ...defaultKnowledgeProviders(), ...(request.providers ?? {}) };
  const engineProduct = new MigrationController(store).activeProductProvider() === "weknora";
  const includeConfirmed = !request.kinds?.length || Boolean(request.memoryTypes?.length) || request.kinds.includes("confirmed_memory") || request.kinds.some((kind) => ["fact", "decision", "case", "pattern"].includes(kind));
  const candidates = [...readRows(store, request), ...(includeConfirmed ? readConfirmedMemoryRows(store, request) : [])].filter(row => !engineProduct || row.kind !== "product_document");
  const rows = distinctProductEditions(store,candidates,row => row.kind === "product_document" ? String(row.id) : "",request.query);
  const queryTokens = new Set(tokenize(request.query));
  let degraded = false;
  let degradedReasons: KnowledgeSearchResult["degradedReasons"];
  const vectorScores = new Map<string, number>();
  let embeddingModelId: string | undefined;
  // Vector generation happens only after readRows has applied project ACL,
  // lifecycle and version/environment predicates.
  if (providers.embedding && rows.length) {
    try {
      embeddingModelId = providers.embedding.capabilities.modelId;
      const [queryVector] = await providers.embedding.embed([request.query]);
      const documents = rows.filter((row) => !["fact", "confirmed_memory"].includes(String(row.kind)));
      const missing = documents.filter((row) => {
        const cached = store.db.prepare("SELECT model_id,dimensions,vector_json,source_sha256 FROM knowledge_embeddings WHERE document_id = ?").get(String(row.id)) as { model_id?: string; dimensions?: number; vector_json?: string; source_sha256?: string } | undefined;
        const fingerprint = documentFingerprint(row);
        if (!cached || cached.model_id !== embeddingModelId || cached.dimensions !== queryVector.length || cached.source_sha256 !== fingerprint) return true;
        try { vectorScores.set(String(row.id), cosine(queryVector, JSON.parse(cached.vector_json!))); return false; } catch { return true; }
      });
      if (missing.length) {
        const vectors = await providers.embedding.embed(missing.map((row) => `${String(row.title ?? "")}\n${String(row.body ?? "")}`));
        const now = new Date().toISOString();
        const save = store.db.prepare("INSERT INTO knowledge_embeddings(document_id,model_id,dimensions,vector_json,source_sha256,created_at,updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(document_id) DO UPDATE SET model_id=excluded.model_id,dimensions=excluded.dimensions,vector_json=excluded.vector_json,source_sha256=excluded.source_sha256,updated_at=excluded.updated_at");
        const tx = store.db.transaction(() => missing.forEach((row, index) => { const vector = vectors[index]; save.run(String(row.id), embeddingModelId, vector.length, JSON.stringify(vector), documentFingerprint(row), now, now); vectorScores.set(String(row.id), cosine(queryVector, vector)); })); tx();
      }
    } catch {
      // Missing/unavailable vectors are an expected FTS-only degradation.
      degraded = true;
    }
  } else if (!providers.embedding) degraded = true;
  const resultRows: KnowledgeSearchResult["results"] = rows.map((row) => {
    const card = String(row.kind) === "candidate" ? store.getCandidateCard(String(row.id)) : undefined;
    const body = card?.summary ?? String(row.body ?? "");
    const title = card?.summary ? String(row.title ?? card.summary) : String(row.title ?? "");
    const overlap = tokenize(`${title} ${body}`).filter((token) => queryTokens.has(token)).length;
    const rank = Number(row.rank);
    const lexicalScore = Number.isFinite(rank) && rank !== 0 ? 1 / (1 + Math.max(0, rank)) + overlap / 100 : overlap / Math.max(1, queryTokens.size);
    const vectorScore = vectorScores.get(String(row.id));
    const versionMatch = !request.sampleManagerVersion || !row.samplemanager_version || row.samplemanager_version === request.sampleManagerVersion;
    // Exact scope matches receive a small deterministic boost over unscoped
    // knowledge while still allowing generally applicable records through.
    const scopedBoost = request.sampleManagerVersion && row.samplemanager_version === request.sampleManagerVersion ? 0.1 : 0;
    const scope = scopeFor(store, row);
    const score = Math.max(0, Math.min(1, (vectorScore === undefined ? lexicalScore : (0.55 * lexicalScore + 0.45 * ((vectorScore + 1) / 2))) + scopedBoost + scope.specificity / 100));
    const reasons = overlap ? [`${overlap} query token${overlap === 1 ? "" : "s"} matched`] : ["FTS/lexical match"];
    if (versionMatch && request.sampleManagerVersion && row.samplemanager_version) reasons.push("SampleManager version matched");
    if (row.lifecycle === "verified" || row.lifecycle === "approved") reasons.push(`${row.lifecycle} knowledge`);
    return {
      id: String(row.id), kind: String(row.kind), title, summary: body.length > 500 ? `${body.slice(0, 500)}…` : body,
      ...editionInfo(row),
      score, lifecycle: String(row.lifecycle), versionMatch, matchReasons: reasons,
      applicability: { sampleManagerVersion: row.samplemanager_version ? String(row.samplemanager_version) : undefined, solution: row.solution ? String(row.solution) : undefined, module: row.module ? String(row.module) : undefined, environment: row.environment ? String(row.environment) : undefined },
      evidenceRefs: visibleEvidenceRefs(store, row, request, scope),
      scope,
      ...(row.memory_type ? { memoryType: String(row.memory_type) as ConfirmedMemoryType } : {}),
      ...(row.kind==="confirmed_memory" ? topicMetadata(row) : {}),
    };
  });
  if (providers.rerank && resultRows.length > 1) {
    try {
      const reranked = await providers.rerank.rerank(request.query, resultRows.map((result) => ({ id: result.id, text: `${result.title}\n${result.summary}`, score: result.score })));
      const byId = new Map(reranked.map((item) => [item.id, item]));
      resultRows.sort((a, b) => (byId.get(b.id)?.score ?? b.score) - (byId.get(a.id)?.score ?? a.score));
      for (const result of resultRows) { const item = byId.get(result.id); if (item?.reason) result.matchReasons.push(item.reason); if (item) result.score = item.score; }
    } catch { degraded = true; }
  }
  if (engineProduct && !request.kinds?.length) {
    try {
      const products = await searchProductBackend(store, {userId:request.userId,projectId:request.projectId,environment:request.environment,query:request.query,intent:request.intent,sampleManagerVersion:request.sampleManagerVersion,solution:request.solution,module:request.module,limit:request.limit});
      for (const product of products) {
        const graphReasons = Array.isArray(product.matchReasons) ? product.matchReasons.filter((reason): reason is string => typeof reason === "string") : [];
        resultRows.push({
          ...product,
          id: String(product.id),
          kind: "product_document",
          title: String(product.title),
          summary: String(product.snippet ?? product.summary ?? ""),
          score: Number(product.score ?? 0.5),
          lifecycle: "approved",
          versionMatch: true,
          matchReasons: [...new Set(["Published Product Knowledge engine", ...graphReasons])],
          applicability: {sampleManagerVersion:product.sampleManagerVersion ? String(product.sampleManagerVersion) : undefined,solution:product.solution ? String(product.solution) : undefined,module:product.module ? String(product.module) : undefined,environment:product.environment ? String(product.environment) : undefined},
          evidenceRefs: [],
          scope: {specificity:0},
        });
      }
      resultRows.sort((a,b)=>b.score-a.score);
    } catch { degraded=true;degradedReasons={productKnowledge:"unavailable"}; }
  }
  const quotas = request.typeQuotas ?? {};
  const quotaCounts = new Map<string, number>();
  const quotaResults = resultRows.filter((result) => {
    const quota = quotas[result.kind as keyof typeof quotas];
    if (quota === undefined) return true;
    const used = quotaCounts.get(result.kind) ?? 0;
    if (used >= Math.max(0, Math.trunc(quota))) return false;
    quotaCounts.set(result.kind, used + 1); return true;
  });
  const finalResults = quotaResults.slice(0, Math.max(1, Math.min(request.limit ?? 20, 100)));
  const queryHash = createHash("sha256").update(request.query, "utf8").digest("hex");
  const metadata = {
    schemaVersion: 1, queryHash, queryLength: [...request.query].length,
    queryBytes: Buffer.byteLength(request.query, "utf8"), resultCount: finalResults.length,
    latencyMs: Math.max(0, Date.now() - startedAt), degraded,
    ...(degradedReasons ? { degradedReasons } : {}),
    productProvider: engineProduct ? "weknora" : "relay_local",
    embeddingModelId, rerankModelId: providers.rerank?.capabilities.modelId,
  };
  // Explicit telemetry allowlist, separate from the content-bearing response.
  // Titles, snippets and provider match reasons can echo private requests.
  const resultMetadata = finalResults.map((result, index) => {
    const reference = result as KnowledgeSearchResult["results"][number] & Record<string, unknown>;
    return {
      id: result.id, kind: result.kind, rank: index + 1, score: result.score,
      lifecycle: result.lifecycle, versionMatch: result.versionMatch,
      applicability: { sampleManagerVersion: result.applicability.sampleManagerVersion, solution: result.applicability.solution, module: result.applicability.module, environment: result.applicability.environment },
      scope: { scopeType: result.scope.scopeType, scopeKey: result.scope.scopeKey, visibility: result.scope.visibility, sourceProjectId: result.scope.sourceProjectId, redactionStatus: result.scope.redactionStatus, specificity: result.scope.specificity },
      evidenceRefs: result.evidenceRefs,
      ...(typeof reference.externalDocumentId === "string" ? { externalDocumentId: reference.externalDocumentId } : {}),
      ...(typeof reference.chunkId === "string" ? { chunkId: reference.chunkId } : {}),
      ...(typeof reference.retrievalRunId === "string" ? { upstreamRetrievalRunId: reference.retrievalRunId } : {}),
      ...(typeof reference.sourceSha256 === "string" && /^[a-f0-9]{64}$/i.test(reference.sourceSha256) ? { sourceSha256: reference.sourceSha256 } : {}),
    };
  });
  try {
    // New rows use a tagged digest in the legacy NOT NULL query column.
    // Historical content is untouched; cleanup requires an explicit operation.
    store.db.prepare("INSERT OR REPLACE INTO knowledge_retrieval_runs(id,project_id,query,provider_model_id,degraded,results_json,created_at) VALUES (?,?,?,?,?,?,?)").run(retrievalRunId, request.projectId, `sha256:${queryHash}`, embeddingModelId ?? null, degraded ? 1 : 0, JSON.stringify({ ...metadata, results: resultMetadata }), new Date().toISOString());
  } catch { /* older stores may not have the optional replay table */ }
  if (request.workSessionId) new WorkSessionService(store).recordRetrieval({actorId:request.userId,sessionId:request.workSessionId,projectId:request.projectId,environment:request.environment,query:request.query,sourceRunId:retrievalRunId,resultCount:finalResults.length,degraded});
  store.audit({ actorId: request.userId, projectId: request.projectId, action: "memory.search", entityType: "retrieval", entityId: retrievalRunId, details: metadata });
  return { retrievalRunId, query: request.query, degraded, ...(degradedReasons?{degradedReasons}:{}), results: finalResults };
}

function cosine(a: number[], b: number[]): number {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) throw new Error("Embedding dimensions do not match");
  let dot = 0, an = 0, bn = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; an += a[i] * a[i]; bn += b[i] * b[i]; }
  return dot / ((Math.sqrt(an) * Math.sqrt(bn)) || 1);
}
