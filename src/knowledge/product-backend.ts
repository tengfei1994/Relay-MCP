import { createHash, randomUUID } from "node:crypto";
import { diffLines } from "diff";
import { matchesCatalogText } from "./source-display.js";
import type { KnowledgeStore } from "./store.js";
import type { IntentEnvelope } from "./work-session.js";
import { MigrationController } from "./migration-control.js";
import { searchKnowledgeProducts, diffKnowledgeProducts, type ProductDocumentDiff, type ProductDocumentSearchRequest } from "./knowledge-products.js";
import { WeKnoraError, type WeKnoraClient, type WeKnoraReferenceMetadata, type KnowledgeReference } from "./weknora.js";
import { loadProductDocumentDomainObject, productDocumentEngineView, productDocumentPublicView, type ProductDocumentEngineState } from "./product-document.js";

import { routeProductSearchIntent } from "./search-intent.js";
import { comparePublications, distinctProductEditions, editionEvidence, editionInfo, engineCandidates, engineLocalId, sharedChunkReader, withPublishedEditions } from "./product-rag-search.js";
import { liveProductSources, publishedRagEditions, readyIndex } from "./product-rag-reuse.js";
import { compareDocumentImages, type ImageChange } from "./product-image-diff.js";
import { queryAndAugmentProductCandidates, type ProductGraphCandidate } from "./product-graph-augment.js";
export interface ProductBackendControlPlane {
  knowledgeBaseId: string;
  client: Pick<WeKnoraClient, "search" | "readDocument"> & Partial<Pick<WeKnoraClient,"getChunk">>;
}
export interface ProductBackendScope { userId: number; isAdmin?: boolean; projectId?: string; environment?: string; }
export type ProductBackendSearchInput = ProductDocumentSearchRequest & ProductBackendScope & {engineOnly?: boolean; productVersion?: string; intent?: Partial<IntentEnvelope>};
type Row = Record<string, unknown>;
function text(value: unknown): string | undefined { return typeof value === "string" && value.trim() ? value.trim() : undefined; }
function parse(value: unknown, fallback: unknown): unknown { try { return JSON.parse(String(value)); } catch { return fallback; } }
function chunkIds(row: Row): string[] {
  const ids = parse(row.external_chunk_ids_json, null);
  if (!Array.isArray(ids) || ids.some(id => typeof id !== "string")) throw new WeKnoraError("invalid_response", "Product source chunk mapping is invalid");
  return ids;
}
function assertScope(store: KnowledgeStore, input: ProductBackendScope): void {
  const projectId = text(input.projectId), environment = text(input.environment);
  if (environment && !projectId) throw new Error("environment requires projectId");
  if (!projectId || input.isAdmin) return;
  if (!store.canRead(input.userId, projectId)) throw new Error("Knowledge access denied");
}
export function assertProductScope(store: KnowledgeStore, input: ProductBackendScope): void { assertScope(store, input); }
export function productDocumentVisible(store: KnowledgeStore, row: Row, input: ProductBackendScope): boolean { return localAllowed(store, row, input); }
function localAllowed(store: KnowledgeStore, row: Row, input: ProductBackendScope): boolean {
  const id = text(row.local_document_id) ?? text(row.id) ?? text(row.document_id);
  const classification = id ? store.db.prepare("SELECT classification FROM knowledge_product_classifications WHERE document_id=?").get(id) as { classification?: string } | undefined : undefined;
  if (classification?.classification === "product") return true;
  const binding = id ? store.db.prepare("SELECT source_project_id FROM knowledge_scope_bindings WHERE document_id=? AND source_project_id IS NOT NULL ORDER BY updated_at DESC LIMIT 1").get(id) as {source_project_id?:string} | undefined : undefined;
  const projectId = text(row.project_id) ?? text(binding?.source_project_id), environment = text(row.environment);
  const requestedProject = text(input.projectId), requestedEnvironment = text(input.environment);
  if (!projectId && !environment) return false;
  if (!requestedProject || projectId !== requestedProject || environment !== requestedEnvironment) return false;
  return Boolean(input.isAdmin || store.canRead(input.userId, requestedProject));
}
async function engine<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    const code = error instanceof WeKnoraError ? error.code : "unavailable";
    throw new WeKnoraError(code, "Product Knowledge engine is unavailable or degraded (" + code + "); no local fallback was used");
  }
}
async function controlPlane(store: KnowledgeStore, injected?: ProductBackendControlPlane): Promise<ProductBackendControlPlane> {
  if (injected) return injected;
  return engine(async () => {
    const { managedControlPlane } = await import("./engine-service.js");
    return managedControlPlane(store);
  });
}
function legacyMetadataByDocument(store: KnowledgeStore): Map<string, Row> {
  const rows = store.db.prepare(`SELECT md.document_id,md.local_document_id,md.content_sha256,d.id AS local_exists,d.project_name_snapshot,d.source_commit,p.document_family_id,p.document_type,p.authority,p.diff_review_status
    FROM knowledge_migration_documents md JOIN knowledge_migrations m ON m.id=md.migration_id
    LEFT JOIN knowledge_documents d ON d.id=md.local_document_id AND d.kind='product_document'
    LEFT JOIN knowledge_product_documents p ON p.id=md.local_document_id
    WHERE md.status='published' AND m.status='published' AND md.document_id IS NOT NULL
    ORDER BY m.published_at DESC,md.local_document_id`).all() as Row[];
  const result = new Map<string, Row>();
  for (const row of rows) {
    const documentId = String(row.document_id);
    if (result.has(documentId)) continue;
    result.set(documentId, row.local_exists ? {
      content_sha256:row.content_sha256, project_name_snapshot: row.project_name_snapshot, source_commit: row.source_commit, document_family_id: row.document_family_id,
      document_type: row.document_type, authority: row.authority, diff_review_status: row.diff_review_status, localDocumentId: row.local_document_id,
    } : { localDocumentId: row.local_document_id });
  }
  return result;
}
function matchesProductFilters(input: ProductBackendSearchInput, source: Row, metadata: Row) {
  return (!input.product || metadata.project_name_snapshot === input.product) &&
    (!input.sampleManagerVersion || text(source.product_version) === input.sampleManagerVersion) &&
    (!input.productVersion || text(source.product_version) === input.productVersion) &&
    (!input.solution || text(source.solution) === input.solution) &&
    (!input.module || text(source.module) === input.module) &&
    (!input.language || text(source.language) === input.language) &&
    (!input.documentType || metadata.document_type === input.documentType) &&
    (!input.authority || metadata.authority === input.authority);
}
function publishedRows(store: KnowledgeStore, input: ProductBackendSearchInput, knowledgeBaseId: string, physicalOnly=false): Row[] {
  const projectId = text(input.projectId), environment = text(input.environment);
  const conditions = ["status='published'", "upstream_verified_at IS NOT NULL", "upstream_verified_at<>''", "external_knowledge_base_id=?"];
  const params: Array<string | null> = [knowledgeBaseId];
  const legacy = legacyMetadataByDocument(store);
  conditions.push(readyIndex("w"));
  const physical = (store.db.prepare("SELECT w.* FROM knowledge_weknora_documents w WHERE " + conditions.join(" AND ") + " ORDER BY updated_at DESC,id").all(...params) as Row[])
    .map(row => ({ ...row, legacy: legacy.get(String(row.id)) ?? {} }));
  return (physicalOnly ? physical : withPublishedEditions(store,knowledgeBaseId,physical))
    .filter(row => {
      const source = row as Row, metadata = source.legacy as Row;
      const key = text(metadata.localDocumentId) ?? String(source.id);
      const classification = store.db.prepare("SELECT classification FROM knowledge_product_classifications WHERE document_id=?").get(key) as { classification?: string } | undefined;
      const visible = classification?.classification === "product" || (classification?.classification === "project" && projectId && source.project_id === projectId && (source.environment ?? null) === (environment ?? null) && (input.isAdmin || store.canRead(input.userId, projectId)));
      return Boolean(visible) && matchesProductFilters(input,source,metadata);
    });
}
function metadata(row: Row): WeKnoraReferenceMetadata {
  return { title: text(row.title), version: text(row.product_version), topicId: text(row.topic_id), solution: text(row.solution),
    module: text(row.module), language: text(row.language), projectId: text(row.project_id), environment: text(row.environment),
    sourcePath: text(row.source_path), sourceSha256: text(row.raw_sha256) ?? text(row.normalized_content_sha256) };
}
function locatedSource(row: Row, locators?: KnowledgeReference["sourceLocators"]): string | undefined {
  const path = metadata(row).sourcePath, position = locators?.[0];
  if (!path) return undefined;
  if (position?.type === "pdf" && position.page) return `${path.split("#")[0]}#page=${position.page}`;
  if (position?.type === "text" && position.start !== undefined) return `${path.split("#")[0]}#char=${position.start}-${position.end ?? position.start}`;
  return path;
}
function dto(store: KnowledgeStore, row: Row, reference?: KnowledgeReference): Row {
  const legacy = (row.legacy ?? {}) as Row, id = text(legacy.localDocumentId) ?? String(row.id);
  const source = metadata(row), local = text(legacy.localDocumentId) ? loadProductDocumentDomainObject(store, String(legacy.localDocumentId)) : undefined;
  return {
    id, documentId: id, externalDocumentId: row.external_document_id, kind: "product_document", provider: "weknora",
    ...(row.rag_alias ? { sharedIndex:true } : {}),
    title: row.title, lifecycle: "approved", status: "published", projectId: source.projectId, environment: source.environment,
    sampleManagerVersion: source.version, version: source.version, topicId: source.topicId, topicGroupId: local?.topicGroupId ?? source.topicId, solution: source.solution, module: source.module, language: source.language,
    sourcePath: source.sourcePath, sourceLocator: locatedSource(row, reference?.sourceLocators), sourceSha256: source.sourceSha256,
    projectNameSnapshot: legacy.project_name_snapshot, sourceCommit: legacy.source_commit, documentFamilyId: legacy.document_family_id,
    documentType: legacy.document_type, authority: legacy.authority, diffReviewStatus: legacy.diff_review_status,
    parserVersion: local?.parserVersion ?? row.parser_version, engine: local ? productDocumentEngineView(local.engine) : ({ status: row.status === "published" ? "published" : "failed", externalDocumentId: text(row.external_document_id), chunkIds: chunkIds(row), attemptCount: Number(row.attempt_count ?? 0), updatedAt: text(row.updated_at) } satisfies ProductDocumentEngineState), createdAt: row.created_at, updatedAt: row.updated_at,
    snippet: reference?.snippet, summary: reference?.snippet ?? String(row.title), score: reference?.score,
    rank: reference?.score === undefined ? undefined : -reference.score, matchReason: reference?.matchReason,
    retrievalRunId: reference?.retrievalRunId, citation: locatedSource(row, reference?.sourceLocators), chunkId: reference?.chunkId,
    sourceLocators: reference?.sourceLocators, sections: [], metadata: { provider: "weknora", parserVersion: row.parser_version },
  };
}
function citation(row: Row, chunkId?: string, locators?: KnowledgeReference["sourceLocators"]): Row {
  const source = metadata(row);
  return { documentId: text((row.legacy as Row | undefined)?.localDocumentId) ?? String(row.id), chunkId, provider: "weknora",
    sourceLocator: locatedSource(row, locators), sourceSha256: source.sourceSha256, version: source.version, topicId: source.topicId, sourceLocators: locators };
}

type GraphProductRow = Row & ProductGraphCandidate;

async function augmentProductRows(store: KnowledgeStore, input: ProductBackendSearchInput, rows: Row[], injected?: ProductBackendControlPlane): Promise<Row[]> {
  const query = input.query?.trim();
  if (!query) return rows;
  const intent = routeProductSearchIntent({
    query,
    intent: input.intent,
    filters: {
      projectId: input.projectId,
      environment: input.environment,
      product: input.product,
      productVersion: input.productVersion,
      sampleManagerVersion: input.sampleManagerVersion,
      solution: input.solution,
      module: input.module,
    },
  });
  if (!intent.graphExpansion.enabled) return rows;
  const candidates = rows.map((row) => ({
    ...row,
    id: String(row.id),
    score: typeof row.score === "number" ? row.score : 0.5,
    matchReasons: Array.isArray(row.matchReasons) ? row.matchReasons.filter((value): value is string => typeof value === "string") : [],
  })) as GraphProductRow[];
  const augmented = await queryAndAugmentProductCandidates(store, {
    actorId: input.userId,
    isAdmin: input.isAdmin,
    projectId: input.projectId ?? "",
    environment: input.environment,
    productVersion: input.productVersion ?? input.sampleManagerVersion,
    solution: input.solution,
    module: input.module,
    query,
    limit: Math.max(1, Math.min(input.limit ?? 50, 100)),
    maxHops: intent.graphExpansion.maxHops,
    relationTypes: intent.graphExpansion.relationTypes,
  }, candidates, {
    maxNeighbors: intent.graphExpansion.maxEntities,
    maxHops: intent.graphExpansion.maxHops,
    maxAdded: Math.min(12, intent.graphExpansion.maxEntities),
    loadCandidates: async (documentIds) => {
      const loaded: GraphProductRow[] = [];
      for (const documentId of documentIds) {
        try {
          const row = await getProductBackend(store, { ...input, documentId }, injected);
          loaded.push({ ...row, id: String(row.id), score: typeof row.score === "number" ? row.score : 0.25, matchReasons: ["Product graph neighbor"] } as GraphProductRow);
        } catch {
          // Graph expansion is advisory; an unreadable source remains excluded.
        }
      }
      return loaded;
    },
  });
  return augmented?.candidates ?? rows;
}

/** Catalog metadata must describe the same published, scoped corpus as content reads. */
export async function productCatalogVisibility(store: KnowledgeStore, input: ProductBackendScope, injected?: ProductBackendControlPlane): Promise<{ provider: "relay_local" | "weknora"; documents: Array<{ documentId: string; productVersion?: string }> }> {
  assertScope(store, input);
  const provider = new MigrationController(store).activeProductProvider();
  if (provider === "relay_local") {
    const rows = store.db.prepare("SELECT id,project_id,environment FROM knowledge_documents WHERE kind='product_document' AND lifecycle IN ('approved','verified')").all() as Row[];
    return { provider, documents: rows.filter(row => localAllowed(store, row, input)).map(row => ({ documentId: String(row.id) })) };
  }
  const control = await controlPlane(store, injected); assertScope(store, input);
  const catalogue = publishedRows(store, input, control.knowledgeBaseId);
  const published = new Map(catalogue.filter(r => !r.rag_alias).map(row => [String(row.id), row]));
  const mappings = store.db.prepare(`SELECT md.document_id,md.local_document_id,d.project_id,d.environment FROM knowledge_migration_documents md
    JOIN knowledge_migrations m ON m.id=md.migration_id JOIN knowledge_documents d ON d.id=md.local_document_id
    WHERE md.status='published' AND m.status='published' AND d.kind='product_document'`).all() as Row[];
  const visible = new Map<string, { documentId: string; productVersion?: string }>();
  for (const row of catalogue.filter(r => r.rag_alias)) {
    const document = { documentId:engineLocalId(row), productVersion:text(row.product_version) };
    visible.set(JSON.stringify(document),document);
  }
  for (const mapping of mappings) {
    const row = published.get(String(mapping.document_id));
    if (!row || !localAllowed(store, mapping, input)) continue;
    const document = { documentId: String(mapping.local_document_id), productVersion: text(row.product_version) };
    visible.set(JSON.stringify(document), document);
  }
  return { provider, documents: [...visible.values()] };
}

/** Both old Product HTTP/MCP callers use this boundary after the explicit provider switch. */
export async function searchProductBackend(store: KnowledgeStore, input: ProductBackendSearchInput, injected?: ProductBackendControlPlane): Promise<Row[]> {
  assertScope(store, input);
  const limit = Math.max(1, Math.min(500, Math.trunc(input.limit ?? 50)));
  if (!input.engineOnly && new MigrationController(store).activeProductProvider() === "relay_local") {
    const allowedDocumentIds = (store.db.prepare("SELECT id,project_id,environment FROM knowledge_documents WHERE kind='product_document' AND lifecycle IN ('approved','verified')").all() as Row[])
      .filter(row => localAllowed(store,row,input)).map(row=>String(row.id));
    const localRows = searchKnowledgeProducts(store, { ...input, sampleManagerVersion:input.sampleManagerVersion ?? input.productVersion,
      scope: undefined, allowedDocumentIds, limit }).filter(result => {
      const row = store.db.prepare("SELECT id,project_id,environment FROM knowledge_documents WHERE id=?").get(result.id) as Row | undefined;
      return Boolean(row && localAllowed(store, row, input));
    });
    const augmented = await augmentProductRows(store, input, localRows, injected);
    if (augmented === localRows) return localRows.slice(0,limit);
    return distinctProductEditions(store,augmented,r => String(r.id),input.query ?? "",false,undefined,
      new Set(localRows.map(row=>String(row.id)))).slice(0, limit);
  }
  const control = await controlPlane(store, injected), rows = publishedRows(store, input, control.knowledgeBaseId);
  if (!rows.length) return [];
  // Unqueried listings are control-plane summaries; content is always read from the selected engine.
  if (!input.query?.trim()) return rows.slice(0, limit).map(row => dto(store, row));
  const byExternalId = engineCandidates(store,rows,input.query);
  const shared = [...byExternalId.values()].some(group=>group.some(r=>r.rag_alias));
  // Keep the engine's full document-search window. Shortening the chunk
  // window before grouping lets a long manual crowd out every other source.
  const result = await engine(() => control.client.search({ query: input.query!.trim(), knowledgeIds: [...byExternalId.keys()], limit: shared ? 200 : Math.min(200,limit), distinctDocuments: !shared,
    documentMetadata: Object.fromEntries([...byExternalId].map(([id,group]) => [id,metadata(group[0])])) }));
  if (result.degraded) throw new WeKnoraError("unavailable", "Product Knowledge search is degraded; no local fallback was used");
  const selected = new Set<string>(), resolved = new Set<string>();
  const candidateKey = (row:Row)=>String(row.fallbackFor ?? engineLocalId(row));
  const probe = editionEvidence(store,input.query);
  const references: {ref:KnowledgeReference;passage:string;ids:Set<string>}[] = [];
  const seen = new Set<string>();
  const documents = new Map<string,Awaited<ReturnType<typeof control.client.readDocument>>>();
  // Only a grounded hit occupies a result slot. A provisional owner keeps
  // its slot open for later passages from the preferred edition.
  const readShared=sharedChunkReader(result.references,id=>control.client.getChunk!(id));
  for (const [index,ref] of result.references.entries()) {
    if (resolved.size>=limit) break;
    const original = byExternalId.get(ref.documentId);
    if (!original) throw new WeKnoraError("invalid_response", "Product Knowledge returned a reference outside the authorized scope");
    const wanted = original.filter(row=>{
      const key=candidateKey(row);
      return !resolved.has(key) && (selected.has(key) ? !row.fallbackFor : selected.size<limit);
    });
    if (!wanted.length) continue;
    const chunkId = ref.chunkId;
    if (!chunkId || !chunkIds(original[0]).includes(chunkId))
      throw new WeKnoraError("invalid_response", "Product Knowledge returned an unverified chunk reference");
    const key = JSON.stringify([ref.documentId,chunkId]);
    if (seen.has(key)) continue;
    seen.add(key);
    let passage=ref.snippet ?? "";
    if (wanted.some(r=>r.rag_alias)) {
      const chunk = await engine(async () => {
        if (control.client.getChunk) return readShared(index,chunkIds(original[0]));
        let doc=documents.get(ref.documentId);
        if (!doc) {
          doc=await control.client.readDocument(ref.documentId,{expectedNormalizedSha256:String(original[0].normalized_content_sha256)});
          if (doc.documentId!==ref.documentId || doc.parseStatus!=="completed" ||
              createHash("sha256").update(doc.content).digest("hex")!==original[0].normalized_content_sha256) return;
          if (documents.size>=4) documents.delete(documents.keys().next().value!);
          documents.set(ref.documentId,doc);
        }
        return doc.chunks.find(c=>c.chunkId===chunkId);
      });
      if (!chunk || chunk.chunkId !== chunkId || chunk.documentId !== ref.documentId || chunk.isEnabled === false ||
          (chunk.indexStatus && chunk.indexStatus !== "ready")) throw new WeKnoraError("invalid_response","Invalid shared Product chunk");
      passage=chunk.content;
    }
    const ids=new Set<string>();
    for (const {row} of probe(wanted,passage)) {
      const target=candidateKey(row);
      if (!selected.has(target) && selected.size>=limit) continue;
      selected.add(target);
      if (!row.fallbackFor) resolved.add(target);
      ids.add(engineLocalId(row));
    }
    if (ids.size) references.push({ref,passage,ids});
  }
  // Repeat the evidence check in the final authorized snapshot after I/O.
  assertScope(store, input);
  const authorized = publishedRows(store,input,control.knowledgeBaseId);
  const current = engineCandidates(store,authorized,input.query);
  const found = new Map<string, Row>();
  const fallbacks = new Map<string,string>();
  const evidence = editionEvidence(store,input.query);
  for (const {ref,passage,ids} of references) {
    const candidates = current.get(ref.documentId);
    if (!candidates || !byExternalId.has(ref.documentId)) throw new WeKnoraError("invalid_response", "Product Knowledge returned a reference outside the authorized scope");
    for (const {row,local:chunk} of evidence(candidates.filter(row=>ids.has(engineLocalId(row))),passage)) {
      const id = engineLocalId(row);
      if (!byExternalId.get(ref.documentId)?.some(old => engineLocalId(old) === id && old.raw_sha256 === row.raw_sha256 &&
          old.rag_alias===row.rag_alias && old.normalized_content_sha256===row.normalized_content_sha256))
        throw new WeKnoraError("invalid_response", "Product publication changed during search");
      if (!ref.chunkId || !chunkIds(row).includes(ref.chunkId)) throw new WeKnoraError("invalid_response", "Product Knowledge returned an unverified chunk reference");
      const match = chunk ? {...ref,chunkId:chunk.id,snippet:chunk.content,sourceLocators:undefined} : ref;
      if (row.fallbackFor) fallbacks.set(id,String(row.fallbackFor));
      const previous = found.get(id);
      if (previous) (previous.citations as Row[]).push(citation(row, match.chunkId, match.sourceLocators));
      else found.set(id, { ...dto(store, row, match), ...editionInfo(row), citations: [citation(row, match.chunkId, match.sourceLocators)] });
    }
  }
  for (const [fallback,preferred] of fallbacks) if (found.has(preferred)) found.delete(fallback);
  const hits = [...selected].flatMap(key=>{
    const id=found.has(key) ? key : [...fallbacks].find(([,preferred])=>preferred===key)?.[0];
    const hit=id && found.get(id);
    return hit ? [hit] : [];
  });
  const augmented = await augmentProductRows(store, input, hits, injected);
  if (augmented === hits) return hits.slice(0,limit);
  assertScope(store,input);
  const publications = publishedRows(store,input,control.knowledgeBaseId);
  const visible = new Set(publications.map(engineLocalId));
  return distinctProductEditions(store,augmented.filter(row=>visible.has(String(row.id))),row => String(row.id),input.query,false,visible,
    new Set(hits.map(row=>String(row.id))),publications).slice(0, limit);
}

export async function getProductBackend(store: KnowledgeStore, input: ProductBackendScope & { documentId: string }, injected?: ProductBackendControlPlane): Promise<Row> {
  assertScope(store, input);
  const provider = new MigrationController(store).activeProductProvider();
  const directEngine = provider === "relay_local" && Boolean(store.db.prepare(`SELECT 1 FROM knowledge_weknora_documents
    WHERE (id=? OR external_document_id=?) AND project_id IS NULL AND environment IS NULL`).get(input.documentId, input.documentId));
  const control = provider === "weknora" || directEngine ? await controlPlane(store, injected) : undefined;
  const original = store.db.transaction(() => {
    const alias = control && publishedRagEditions(store, control.knowledgeBaseId, input.documentId)[0];
    if (control && !alias) return;
    assertScope(store,input);
    const row = store.db.prepare(`SELECT d.*,p.document_family_id,p.document_type,p.language,p.authority,p.source_path,p.version,p.sections_json,p.metadata_json,p.diff_review_status
      FROM knowledge_documents d LEFT JOIN knowledge_product_documents p ON p.id=d.id WHERE d.id=? AND d.kind='product_document' AND d.lifecycle IN ('approved','verified')`).get(input.documentId) as Row | undefined;
    if (!row || !localAllowed(store, row, input) || !matchesProductFilters(input,{...row,product_version:row.version ?? row.samplemanager_version},row))
      throw new Error("Product document not found or access denied");
    const unified = loadProductDocumentDomainObject(store, String(row.id));
    return { id: row.id, kind: "product_document", provider: alias ? "weknora" : "relay_local", title: row.title, body: row.body, lifecycle: row.lifecycle,
      ...(alias ? { documentId:row.id,externalDocumentId:alias.external_document_id,sharedIndex:true } : {}),
      projectId: text(row.project_id), environment: text(row.environment), projectNameSnapshot: row.project_name_snapshot,
      sampleManagerVersion: row.samplemanager_version, version: row.version, topicGroupId: unified?.topicGroupId, solution: row.solution, module: row.module,
      sourceLocator: row.source_locator, sourcePath: row.source_path, sourceSha256: row.source_sha256, sourceCommit: row.source_commit,
      documentFamilyId: row.document_family_id, documentType: row.document_type, language: row.language, authority: row.authority, diffReviewStatus:row.diff_review_status,
      sections: parse(row.sections_json, []), metadata: parse(row.metadata_json, {}), productDocument: unified ? productDocumentPublicView(unified) : undefined, engine: unified ? productDocumentEngineView(unified.engine) : undefined, createdAt: row.created_at, updatedAt: row.updated_at,
      citations: [{ documentId: row.id, sourceLocator: row.source_locator, sourceSha256: row.source_sha256, version: row.samplemanager_version }] };
  })();
  if (original) return original;
  if (!control) throw new Error("Product document not found or access denied");
  // Explicit engine IDs are permanent citations while the physical publication
  // remains authorized, even if search now prefers a newer generation.
  const rows = publishedRows(store, input, control.knowledgeBaseId,true);
  let row = rows.find(item => item.id === input.documentId || item.external_document_id === input.documentId);
  if (!row) {
    const mappings = store.db.prepare(`SELECT md.document_id FROM knowledge_migration_documents md JOIN knowledge_migrations m ON m.id=md.migration_id
      WHERE md.local_document_id=? AND md.status='published' AND m.status='published' ORDER BY m.published_at DESC`).all(input.documentId) as Row[];
    const publishedIds = new Set(mappings.map(mapping=>mapping.document_id));
    row = rows.filter(item=>publishedIds.has(item.id)).sort(comparePublications)[0];
    if (row) row = { ...row, legacy: { ...(row.legacy as Row), localDocumentId: input.documentId } };
  }
  if (!row) throw new Error("Published Product document not found or access denied; a published migration is required for legacy IDs");
  const expectedHash = text(row.normalized_content_sha256);
  if (!expectedHash || !/^[a-f0-9]{64}$/.test(expectedHash)) throw new WeKnoraError("invalid_response", "Product normalized source hash is invalid");
  const remote = await engine(() => control.client.readDocument(String(row!.external_document_id), { expectedNormalizedSha256: expectedHash }));
  assertScope(store, input);
  const refreshed = publishedRows(store, input, control.knowledgeBaseId,true).find(item => item.id === row!.id);
  if (!refreshed) throw new Error("Product publication changed or access denied during the read");
  row = { ...refreshed, legacy: row.legacy };
  if (remote.documentId !== row.external_document_id) throw new WeKnoraError("invalid_response", "Product Knowledge returned a mismatched document reference");
  if (remote.parseStatus !== "completed") throw new WeKnoraError("parse_failed", "Product document is not fully parsed and ready");
  const allowedChunks = new Set(chunkIds(row));
  if (!remote.chunks.length || remote.chunks.some(chunk => chunk.documentId !== row!.external_document_id || !allowedChunks.has(chunk.chunkId) || chunk.isEnabled === false))
    throw new WeKnoraError("invalid_response", "Product Knowledge returned an unverified or mismatched chunk reference");
  // Recheck after the network await against the current publication as well as
  // the identity captured before the read. Injected clients cannot bypass this.
  if (row.normalized_content_sha256 !== expectedHash || createHash("sha256").update(remote.content, "utf8").digest("hex") !== expectedHash)
    throw new WeKnoraError("invalid_response", "Product normalized source hash does not match the published identity");
  return { ...dto(store, row), body: remote.content, summary: remote.content.slice(0, 500),
    citations: remote.chunks.map(chunk => citation(row!, chunk.chunkId, chunk.sourceLocators)),
    sections: remote.chunks.map(chunk => ({ key: chunk.chunkId, path: text(row!.source_path), title: text(chunk.sourceLocators?.[0]?.title) ?? String(row!.title),
      text: chunk.content, chunkId: chunk.chunkId, sourceLocators: chunk.sourceLocators, seq: chunk.seq })),
  };
}


/** The named engine search and Context Pack share the same citation/ACL boundary as standard Product search. */
export async function searchEngineProductReferences(store:KnowledgeStore,input:ProductBackendSearchInput,injected?:ProductBackendControlPlane):Promise<{retrievalRunId:string;references:KnowledgeReference[];degraded?:Record<string,string>}> {
  let products:Row[];
  try { products=await searchProductBackend(store,{...input,engineOnly:true},injected); }
  catch(error) {
    if(!(error instanceof WeKnoraError)||!["timeout","unavailable","rate_limited","unauthorized"].includes(error.code))throw error;
    // Only the Product section degrades; callers can still return confirmed Relay memory.
    // ACL errors and malformed/unverified source references remain fail-closed.
    return {retrievalRunId:randomUUID(),references:[],degraded:{productKnowledge:error.code}};
  }
  const references: KnowledgeReference[]=products.map(row=>{
    const matchReasons = [row.matchReason, ...(Array.isArray(row.matchReasons)?row.matchReasons:[])].filter((reason): reason is string => typeof reason === "string" && Boolean(reason.trim()));
    return {
    provider:"weknora",documentId:String(row.sharedIndex ? row.id : row.externalDocumentId),chunkId:row.chunkId?String(row.chunkId):undefined,
    ...editionInfo(row), localDocumentId:String(row.id),
    title:String(row.title),snippet:row.snippet?String(row.snippet):undefined,score:typeof row.score==="number"?row.score:undefined,
    version:row.version?String(row.version):undefined,solution:row.solution?String(row.solution):undefined,module:row.module?String(row.module):undefined,
    topicId:row.topicId?String(row.topicId):undefined,language:row.language?String(row.language):undefined,
    projectId:row.projectId?String(row.projectId):undefined,environment:row.environment?String(row.environment):undefined,
    sourceLocator:row.sourceLocator?String(row.sourceLocator):undefined,sourceSha256:row.sourceSha256?String(row.sourceSha256):undefined,
    sourcePath:row.sourcePath?String(row.sourcePath):undefined,sourceLocators:row.sourceLocators as KnowledgeReference["sourceLocators"],
    matchReason:[...new Set(matchReasons)].join("; ")||undefined,
    citation:row.citation?String(row.citation):undefined,retrievalRunId:String(row.retrievalRunId??"engine-empty")
    };
  });
  return {retrievalRunId:references[0]?.retrievalRunId??"engine-empty",references};
}


export async function listEngineProductBackend(store: KnowledgeStore, input: ProductBackendSearchInput & { offset?: number; status?: string }, injected?: ProductBackendControlPlane) {
  assertScope(store,input);
  const limit=Math.max(1,Math.min(500,Math.trunc(input.limit??100))),offset=Math.max(0,Math.trunc(input.offset??0));
  // The public Product catalog contains only current verified publications.
  // UI lifecycle "approved" and engine "published" name that same state.
  const status=text(input.status);
  if(status&&!['approved','published'].includes(status))return {documents:[],page:{limit,offset,total:0},provider:"weknora"};
  const control=await controlPlane(store,injected); assertScope(store,input);
  const needle = input.query?.trim().toLowerCase();
  const published = publishedRows(store, input, control.knowledgeBaseId);
  const rows = needle ? published.filter(row => matchesCatalogText(row, needle)) : published;
  return {documents:rows.slice(offset,offset+limit).map(row=>dto(store, row)),page:{limit,offset,total:rows.length},provider:"weknora"};
}

export async function diffProductBackend(store:KnowledgeStore,input:ProductBackendScope & {leftId:string;rightId:string},injected?:ProductBackendControlPlane):Promise<ProductDocumentDiff & {imageChanges?: ImageChange[]}> {
  const left=await getProductBackend(store,{...input,documentId:input.leftId},injected);
  const right=await getProductBackend(store,{...input,documentId:input.rightId},injected);
  if(left.provider!==right.provider)throw new Error("Product provider changed during diff; retry the request");
  if(!left.documentFamilyId||left.documentFamilyId!==right.documentFamilyId)throw new Error("Product document diff requires the same document family");
  if (left.provider === "relay_local") {
    const imageChanges = input.projectId ? undefined : await compareDocumentImages(store, input.leftId, input.rightId);
    return { ...diffKnowledgeProducts(store,input.leftId,input.rightId), ...(imageChanges && { imageChanges }) };
  }
  // A shared read already returns its original. Compare the corresponding
  // authorized local sources, retaining comments and parser-specific syntax.
  const control = left.sharedIndex || right.sharedIndex ? await controlPlane(store,injected) : undefined;
  assertScope(store,input);
  if (control && new MigrationController(store).activeProductProvider()!=="weknora")
    throw new Error("Product provider changed during diff; retry the request");
  function comparisonBody(row:Row) {
    if (!left.sharedIndex && !right.sharedIndex) return String(row.body??"");
    if (!row.sharedIndex) {
      // A historical direct publication may predate offline reconciliation.
      // Its own published source hash and body digest prove the local text.
      const direct=store.db.prepare(`SELECT d.id,d.project_id,d.environment,d.body,md.content_sha256 FROM knowledge_documents d
        JOIN knowledge_product_documents p ON p.id=d.id AND p.source_sha256=d.source_sha256
        JOIN knowledge_migration_documents md ON md.local_document_id=d.id AND md.status='published'
        JOIN knowledge_migrations m ON m.id=md.migration_id AND m.status='published'
        JOIN knowledge_weknora_documents w ON w.id=md.document_id AND w.status='published' AND w.raw_sha256=d.source_sha256
        WHERE d.id=? AND d.source_sha256=? AND p.version=? AND p.document_family_id=? AND w.external_document_id=?
          AND w.external_knowledge_base_id=?
          AND d.kind='product_document' AND d.lifecycle IN ('approved','verified') AND ${readyIndex("w")}
        ORDER BY m.published_at DESC LIMIT 1`).get(row.id,row.sourceSha256,row.version,row.documentFamilyId,row.externalDocumentId,control?.knowledgeBaseId) as Row|undefined;
      if (direct && localAllowed(store,direct,input) &&
          createHash("sha256").update(String(direct.body)).digest("hex")===direct.content_sha256) return String(direct.body);
      throw new Error("Original Product edition is unavailable for comparison");
    }
    if (!control || !publishedRagEditions(store,control.knowledgeBaseId,String(row.id))
        .some(alias=>alias.external_document_id===row.externalDocumentId && alias.source_sha256===row.sourceSha256))
      throw new Error("Product publication changed during diff");
    const source=store.db.prepare(`SELECT d.body FROM ${liveProductSources} s
      JOIN knowledge_documents d ON d.id=s.document_id
      WHERE s.document_id=? AND s.source_sha256=? AND s.version=? AND s.document_family_id=?`)
      .pluck().get(row.id,row.sourceSha256,row.version,row.documentFamilyId);
    if (typeof source!=="string") throw new Error("Original Product edition is unavailable for comparison");
    return source;
  }
  const [a,b]=store.db.transaction(()=>[comparisonBody(left),comparisonBody(right)])();
  // A remote chunk's offsets refer to the normalized index. Cite the
  // corresponding original when comparing untouched local editions.
  const comparedCitations=(row:Row)=>control ? [{documentId:row.id,sourceLocator:row.sourceLocator,
    sourcePath:row.sourcePath,sourceSha256:row.sourceSha256,version:row.version}] : row.citations;
  return {leftId:input.leftId,rightId:input.rightId,leftVersion:text(left.version),rightVersion:text(right.version),leftSourceSha256:text(left.sourceSha256),rightSourceSha256:text(right.sourceSha256),reviewStatus:String(right.diffReviewStatus??"not_reviewed"),
    changes:[{key:"body",path:text(right.sourcePath),status:a===b?"unchanged":"modified",left:{text:a,citations:comparedCitations(left)},right:{text:b,citations:comparedCitations(right)},textDiff:diffLines(a,b).map(part=>({value:part.value,...(part.added?{added:true}:{}),...(part.removed?{removed:true}:{})}))}]};
}
