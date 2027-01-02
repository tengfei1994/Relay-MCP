import type { KnowledgeStore } from "./store.js";
import { MigrationController } from "./migration-control.js";
import { localProductMatches, visualImageScore } from "./product-search-local.js";
import { managedControlPlane } from "./engine-service.js";
import { WeKnoraError, type WeKnoraChunk, type WeKnoraClient, type WeKnoraReferenceMetadata, type WeKnoraSourceLocator } from "./weknora.js";
import { productImageLookup, type ImageSelection } from "./product-images.js";
import { publicSourceLocation } from "./source-display.js";
import { imageSignatures, uniqueSearchImages } from "./product-image-similarity.js";
import { comparePublications, editionEvidence, editionInfo, engineCandidates, engineLocalId, sharedChunkReader, withPublishedEditions } from "./product-rag-search.js";
import { publishedRagEditions, readyIndex, republishedCitation } from "./product-rag-reuse.js";
import { localChunkRanges } from "./product-chunks.js";

type Row = Record<string, unknown>;
type Control = { knowledgeBaseId: string; client: Pick<WeKnoraClient, "search" | "getChunk" | "readDocument" | "requestJson"> };
export interface ProductSearchInput { query: string; productVersion?: string; solution?: string; module?: string; language?: string; limit?: number; imageMode?: "refs" | "none"; }

function imageSource(row: Row, chunk?: WeKnoraChunk) {
  return { rawSha: String(row.raw_sha256), normalizedSha: String(row.normalized_content_sha256), version: String(row.product_version),
    parserVersion: String(row.parser_version), locators: chunk?.sourceLocators, textRange: chunk?.textRange };
}

function engineRows(store: KnowledgeStore, knowledgeBaseId: string, input: Partial<ProductSearchInput> = {}, id?:string): Row[] {
  const rows = store.db.prepare(`SELECT w.*,link.local_document_id,link.content_sha256 FROM knowledge_weknora_documents w
    LEFT JOIN knowledge_migration_documents link ON link.rowid=(
      SELECT md.rowid FROM knowledge_migration_documents md JOIN knowledge_migrations m ON m.id=md.migration_id
      WHERE md.document_id=w.id AND md.status='published' AND m.status='published' ORDER BY m.published_at DESC LIMIT 1)
    JOIN knowledge_product_classifications c ON c.document_id=COALESCE(link.local_document_id,w.id) AND c.classification='product'
    LEFT JOIN knowledge_documents d ON d.id=link.local_document_id
    WHERE w.status='published' AND w.upstream_verified_at<>'' AND w.external_knowledge_base_id=?
      AND ${readyIndex("w")}
      AND (link.local_document_id IS NULL OR (d.kind='product_document' AND d.lifecycle IN ('approved','verified')))
      ${id ? "AND (w.id=? OR w.external_document_id=? OR link.local_document_id=?)" : ""} ORDER BY w.id`)
    .all(knowledgeBaseId,...(id ? [id,id,id] : [])) as Row[];
  if (id) return rows;
  return withPublishedEditions(store,knowledgeBaseId,rows).filter(row => {
    return (!input.productVersion || row.product_version === input.productVersion)
      && (!input.solution || row.solution === input.solution) && (!input.module || row.module === input.module)
      && (!input.language || row.language === input.language);
  });
}
function chunks(row: Row): string[] {
  try { const value = JSON.parse(String(row.external_chunk_ids_json)); return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []; } catch { return []; }
}
function sourceMetadata(row: Row): WeKnoraReferenceMetadata {
  return { title: String(row.title ?? ""), version: row.product_version ? String(row.product_version) : undefined,
    solution: row.solution ? String(row.solution) : undefined, module: row.module ? String(row.module) : undefined,
    language: row.language ? String(row.language) : undefined, sourcePath: publicSourceLocation(row.source_path),
    sourceSha256: String(row.raw_sha256 ?? row.normalized_content_sha256 ?? "") };
}
function activeControl(store: KnowledgeStore, injected?: Control): Control { return injected ?? managedControlPlane(store); }
async function engine<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    const code = error instanceof WeKnoraError ? error.code : "unavailable";
    throw new WeKnoraError(code, `Product Knowledge engine is unavailable or degraded (${code}); no local fallback was used`);
  }
}
function unchanged(original: Row, current: Row | undefined): boolean {
  return Boolean(current && [
    "id", "local_document_id", "external_document_id", "external_knowledge_base_id", "external_chunk_ids_json",
    "product_version", "parser_version", "normalized_content_sha256", "raw_sha256", "upstream_verified_at", "source_path", "rag_alias",
  ].every(key => current[key] === original[key]) && JSON.stringify(current.versionSources) === JSON.stringify(original.versionSources));
}

/** Product retrieval is independent of project scope; only reviewed product classifications are eligible. */
export async function searchPublicProductChunks(store: KnowledgeStore, input: ProductSearchInput, injected?: Control) {
  const query = input.query.trim(); if (!query) throw new Error("query is required");
  const limit = Math.max(1, Math.min(100, Math.trunc(input.limit ?? 10)));
  if (new MigrationController(store).activeProductProvider() === "relay_local") {
    const load = store.db.transaction(() => localProductMatches(store, input,
      input.imageMode === "refs" ? productImageLookup(store) : undefined).slice(0, limit));
    // Decode outside SQLite transactions. A write from this connection or
    // another process during decoding requires a fresh authorized snapshot.
    const revision = () => store.db.prepare("SELECT total_changes() || '-' || data_version AS rev FROM pragma_data_version").pluck().get();
    const before = input.imageMode === "refs" ? revision() : undefined;
    let rows = load();
    if (input.imageMode === "refs") {
      const signatures = rows.length > 1 ? await imageSignatures(store, rows.flatMap(r => r.figures?.images ?? [])) : new Map();
      if (revision() !== before) {
        if (new MigrationController(store).activeProductProvider() !== "relay_local") throw new Error("Product provider changed during search");
        rows = load();
      }
      uniqueSearchImages(rows.map(r => r.figures!), signatures);
    }
    return { provider: "relay_local", references: rows.map(({ row, score, figures, ...edition }) => ({
      documentId: row.document_id, chunkId: row.chunk_id, title: row.title, snippet: row.content, version: row.samplemanager_version,
      solution: row.solution, module: row.module, language: row.language, sourceLocator: publicSourceLocation(row.source_locator),
      sourcePath: publicSourceLocation(row.source_path), sourceSha256: row.source_sha256, ordinal:row.ordinal,
      citation:{ documentId:row.document_id, chunkId:row.chunk_id, ordinal:row.ordinal, sourceLocator:publicSourceLocation(row.source_locator) }, score,
      ...editionInfo(edition), ...figures,
    })) };
  }
  const images = input.imageMode === "refs" ? productImageLookup(store) : undefined;
  const figureRanking = {limit:12,score:images ? visualImageScore(query) : undefined};
  const control = await engine(async () => activeControl(store, injected)), rows = engineRows(store, control.knowledgeBaseId, input);
  if (!rows.length) {
    // An empty authorized catalogue must still distinguish an unreachable
    // engine from a healthy engine that simply has no eligible documents.
    await engine(() => control.client.requestJson("GET",`/api/v1/knowledge-bases/${encodeURIComponent(control.knowledgeBaseId)}`));
    return { provider: "weknora", references: [] };
  }
  const byExternal = engineCandidates(store,rows,query,!!images);
  const metadata = Object.fromEntries([...byExternal].map(([id,editions]) => [id, sourceMetadata(editions[0])]));
  const shared = [...byExternal.values()].some(group=>group.some(row=>row.rag_alias));
  const result = await engine(() => control.client.search({ query, knowledgeIds: [...byExternal.keys()], documentMetadata: metadata, limit:shared ? 200 : limit, distinctDocuments: false }));
  if (result.degraded) throw new Error("Product Knowledge engine is unavailable");
  const collected = [];
  let confirmed = 0;
  const preferred = new Set<string>();
  const pending = new Set<string>();
  const provisionalRank = new Map<string,number>();
  const seen = new Set<string>();
  const evidence = editionEvidence(store,query);
  const readShared=sharedChunkReader(result.references,id=>control.client.getChunk(id));
  for (const [index,ref] of result.references.entries()) {
    if (confirmed >= limit && !pending.size) break;
    const editions = byExternal.get(ref.documentId)?.filter(row=>!row.fallbackFor || !preferred.has(String(row.fallbackFor)));
    if (editions && !editions.length) continue;
    if (confirmed+pending.size >= limit && !editions?.some(row=>pending.has(engineLocalId(row)))) continue;
    if (!editions || !ref.chunkId || !chunks(editions[0]).includes(ref.chunkId)) throw new Error("Product Knowledge returned an unverified chunk");
    const chunk = await engine(() => editions.some(row=>row.rag_alias)
      ? readShared(index,chunks(editions[0])) : control.client.getChunk(ref.chunkId!));
    if (chunk.chunkId !== ref.chunkId || chunk.documentId !== ref.documentId || chunk.isEnabled === false || (chunk.indexStatus && chunk.indexStatus !== "ready")) throw new Error("Product Knowledge returned an invalid chunk");
    for (const {row,local} of evidence(editions,chunk.content,limit-confirmed)) {
      const documentId = engineLocalId(row);
      const source = local ? { documentId, chunk: local.content, ordinal: local.ordinal }
        : { documentId, chunk: chunk.content, engine: imageSource(row, chunk) };
      const chunkId = local ? local.id : ref.chunkId;
      const figures = images?.(source, {}, figureRanking);
      const key = JSON.stringify([documentId,chunkId,figures?.images.map(image => image.sha256)]);
      if (seen.has(key)) continue;
      seen.add(key);
      const sourceLocators = local ? undefined : chunk.sourceLocators;
      const reference = { provider:"weknora" as const, documentId, externalDocumentId:ref.documentId, chunkId,
        ...editionInfo(row), ...sourceMetadata(row), snippet:source.chunk, sourceLocators, score:ref.score, retrievalRunId:result.retrievalRunId,
        citation:{documentId,chunkId,sourceLocators,ordinal:local?.ordinal,sourceLocator:local && publicSourceLocation(row.source_locator)},
        ...figures };
      const rank:number = row.rag_alias && pending.has(documentId) ? provisionalRank.get(documentId)! : collected.length;
      if (row.rag_alias) { preferred.add(documentId); pending.delete(documentId); }
      if (row.fallbackFor && !provisionalRank.has(String(row.fallbackFor))) provisionalRank.set(String(row.fallbackFor),rank);
      if (row.fallbackFor && !preferred.has(String(row.fallbackFor))) pending.add(String(row.fallbackFor));
      if (!row.fallbackFor) confirmed++;
      collected.push({ reference, source, row, rank });
    }
  }
  // Decide across all chunks of a shared article before applying the user limit.
  const hits = collected.filter(hit => !hit.row.fallbackFor || !preferred.has(String(hit.row.fallbackFor)))
    .sort((a,b)=>a.rank-b.rank).slice(0,limit);
  const references = hits.map(hit => hit.reference);
  if (images) {
    const signatures = await imageSignatures(store, references.flatMap(r => r.images ?? []));
    const lookup = productImageLookup(store);
    for (const { reference, source } of hits) Object.assign(reference, lookup(source, {}, figureRanking));
    uniqueSearchImages(references, signatures);
  }
  // Publication/classification may change while waiting for the engine.
  const current = engineCandidates(store,engineRows(store,control.knowledgeBaseId,input),query,!!images);
  if (new MigrationController(store).activeProductProvider() !== "weknora" ||
      hits.some(({reference:ref,row}) => !unchanged(row,current.get(ref.externalDocumentId)?.find(r => engineLocalId(r) === ref.documentId))))
    throw new Error("Product publication changed during search");
  return { provider: "weknora", retrievalRunId: result.retrievalRunId, references };
}

export async function readPublicProduct(store: KnowledgeStore, input: { documentId: string; chunkId?: string } & ImageSelection, injected?: Control) {
  const images = input.imageMode === "refs" ? productImageLookup(store) : undefined;
  const local = new MigrationController(store).activeProductProvider() === "relay_local";
  const control = local ? undefined : await engine(async () => activeControl(store, injected));
  // A shared remote index only locates the article. Read the authorized
  // edition itself so chunk IDs, source hashes and screenshots stay together.
  const readEdition = store.db.transaction(() => {
    if (control && input.chunkId && !store.db.prepare("SELECT 1 FROM knowledge_chunks WHERE document_id=? AND id=?")
        .get(input.documentId,input.chunkId)) return;
    if (control && !publishedRagEditions(store,control.knowledgeBaseId,input.documentId,input.chunkId).length &&
        !(input.chunkId && republishedCitation(store,control.knowledgeBaseId,input.documentId,input.chunkId))) return;
    const row = store.db.prepare(`SELECT d.*,p.source_path,p.version,p.language FROM knowledge_documents d
      JOIN knowledge_product_documents p ON p.id=d.id JOIN knowledge_product_classifications c ON c.document_id=d.id
      WHERE d.id=? AND d.kind='product_document' AND d.lifecycle IN ('approved','verified') AND c.classification='product'`).get(input.documentId) as Row | undefined;
    if (!row) throw new Error("Product document not found or access denied");
    const chunk = input.chunkId ? store.db.prepare("SELECT id,content,ordinal FROM knowledge_chunks WHERE id=? AND document_id=?").get(input.chunkId, input.documentId) as Row | undefined : undefined;
    if (input.chunkId && !chunk) throw new Error("Product chunk not found");
    if (control && chunk) {
      const range = localChunkRanges(String(row.body))[Number(chunk.ordinal)];
      if (!range || String(row.body).slice(range.start,range.end)!==chunk.content) throw new Error("Product chunk not found");
    }
    return { id: row.id, documentId: row.id, chunkId: chunk?.id, title: row.title, body: chunk ? chunk.content : row.body, version: row.version, language: row.language, sourceLocator: publicSourceLocation(row.source_locator), sourcePath: publicSourceLocation(row.source_path), sourceSha256: row.source_sha256,
      ...images?.({ documentId: input.documentId, chunk: chunk?.content as string | undefined, ordinal: chunk?.ordinal as number | undefined }, input),
      citations:[{documentId:row.id,chunkId:chunk?.id,sourceLocator:publicSourceLocation(row.source_locator),sourcePath:publicSourceLocation(row.source_path),sourceSha256:row.source_sha256,version:row.version,ordinal:chunk?.ordinal}] };
  });
  const edition = readEdition();
  if (edition) return edition;
  if (!control) throw new Error("Product document not found or access denied");
  const rows = engineRows(store, control.knowledgeBaseId, {}, input.documentId);
  const authorized = rows.filter(item => !item.rag_alias && [item.id, item.local_document_id, item.external_document_id].some(id => id === input.documentId))
    .sort(comparePublications);
  const row = input.chunkId ? authorized.find(item=>chunks(item).includes(input.chunkId!)) : authorized[0];
  if (!row) {
    if (input.chunkId && (authorized.length || publishedRagEditions(store,control.knowledgeBaseId,input.documentId).length))
      throw new Error("Product chunk not found");
    throw new Error("Product document not found or access denied");
  }
  const documentId = String(row.external_document_id), allowed = chunks(row);
  let body: string, sourceLocators: WeKnoraSourceLocator[] | undefined, sourceChunk: WeKnoraChunk | undefined;
  if (input.chunkId) {
    if (!allowed.includes(input.chunkId)) throw new Error("Product chunk not found");
    const chunk = await engine(() => control.client.getChunk(input.chunkId!));
    if (chunk.chunkId !== input.chunkId || chunk.documentId !== documentId || chunk.isEnabled === false || (chunk.indexStatus && chunk.indexStatus !== "ready")) throw new Error("Product chunk is unavailable");
    body = chunk.content; sourceLocators = chunk.sourceLocators; sourceChunk = chunk;
  } else {
    const doc = await engine(() => control.client.readDocument(documentId, { expectedNormalizedSha256: String(row.normalized_content_sha256) }));
    if (doc.documentId !== documentId || doc.parseStatus !== "completed" || !doc.chunks.length || doc.chunks.some(chunk => chunk.documentId !== documentId || !allowed.includes(chunk.chunkId) || chunk.isEnabled === false || (chunk.indexStatus && chunk.indexStatus !== "ready"))) throw new Error("Product document contains unverified chunks");
    body = doc.content; sourceLocators = doc.chunks.flatMap(chunk => chunk.sourceLocators ?? []);
  }
  if (!unchanged(row,engineRows(store, control.knowledgeBaseId, {}, input.documentId).find(item => item.id === row.id))) throw new Error("Product publication changed during read");
  const canonicalId = String(row.local_document_id ?? row.id);
  return { documentId: canonicalId, externalDocumentId: documentId, chunkId: input.chunkId, title: row.title, body, ...sourceMetadata(row), sourceLocators,
    ...images?.({ documentId: canonicalId, chunk: sourceChunk?.content, engine: imageSource(row, sourceChunk) }, input),
    citations:[{documentId:canonicalId,chunkId:input.chunkId,sourceLocators}] };
}
