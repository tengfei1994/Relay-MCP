import type { KnowledgeStore } from "./store.js";
import { liveProductSources, publishedRagEditions } from "./product-rag-reuse.js";
import { routeProductSearchIntent } from "./search-intent.js";

type Row = Record<string,unknown>;
export type EditionInfo = {
  availableVersions?: string[];
  versionSources?: { version: string; documentId: string; sourceSha256: string }[];
};

const versions = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
export function compareEditions(a: string, b: string) {
  const preferred = process.env.RELAY_KNOWLEDGE_PREFERRED_VERSION?.trim();
  return Number(b === preferred) - Number(a === preferred) || versions.compare(b,a);
}

/** Collapse only already authorized candidates. Keep separate steps from the
 * chosen edition. Different pictures remain discoverable in visual searches. */
export function distinctProductEditions<T extends object>(store: KnowledgeStore, rows: T[], idOf: (row: T) => string,
    query: string, visual = false): (T & EditionInfo)[] {
  if (!query.trim() || rows.length < 2 || routeProductSearchIntent({ query }).intent === "version_comparison") return rows;
  const ids = [...new Set(rows.map(idOf).filter(Boolean))];
  if (ids.length < 2) return rows;
  const sources = store.db.prepare(`SELECT document_id,content_key,source_sha256,version,product,solution,module,language,authority
    FROM ${liveProductSources} WHERE document_id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(ids)) as Row[];
  const groups = new Map<string,Row[]>();
  const images = new Map<unknown,string[]>();
  if (visual && sources.length > 1) {
    const entries = store.db.prepare(`SELECT document_id,sha256 FROM knowledge_product_images
      WHERE document_id IN (SELECT value FROM json_each(?)) ORDER BY document_id,start_offset,variant`)
      .all(JSON.stringify(sources.map(s => s.document_id))) as {document_id:string;sha256:string}[];
    for (const image of entries) {
      const figures = images.get(image.document_id) ?? [];
      figures.push(image.sha256);
      images.set(image.document_id,figures);
    }
  }
  for (const s of sources) {
    const key = JSON.stringify([s.content_key,s.product,s.solution,s.module,s.language,s.authority,images.get(s.document_id)]);
    const group = groups.get(key) ?? [];
    group.push(s);
    groups.set(key,group);
  }
  const skip = new Set<string>(), metadata = new Map<string,EditionInfo>();
  for (const group of groups.values()) {
    // Multiple entries for the same edition can be distinct objects. Retain
    // ambiguous matches rather than attributing evidence to the wrong source.
    if (group.length < 2 || new Set(group.map(s => s.version)).size !== group.length) continue;
    const versionSources = group.map(s => ({ version:String(s.version),documentId:String(s.document_id),sourceSha256:String(s.source_sha256) }))
      .sort((a,b) => compareEditions(a.version,b.version));
    for (const other of versionSources.slice(1)) skip.add(other.documentId);
    metadata.set(versionSources[0].documentId,{versionSources,availableVersions:versionSources.map(s => s.version)});
  }
  return rows.filter(row => !skip.has(idOf(row))).map(row => {
    const info = metadata.get(idOf(row));
    return info ? { ...row, ...info } : row;
  });
}

/** Expand only published aliases of this authorized physical catalogue, before
 * applying the requested version. The physical identity stays on the owner. */
export function withPublishedEditions(store: KnowledgeStore, kb: string, rows: Row[]) {
  const aliases = publishedRagEditions(store,kb);
  if (!aliases.length) return rows;
  const byId = new Map(rows.map(row => [row.id,row]));
  const result = [...rows];
  const present = new Set(rows.map(engineLocalId));
  for (const a of aliases) {
    const owner = byId.get(a.engine_id);
    if (!owner || engineLocalId(owner) !== a.owner_id || present.has(String(a.document_id))) continue;
    present.add(String(a.document_id));
    result.push({ ...owner, local_document_id:a.document_id, rag_alias:true, product_version:a.version,
      title:a.title, raw_sha256:a.source_sha256, source_path:a.source_path, source_locator:a.source_locator,
      topic_id:a.topic_id, legacy:{ localDocumentId:a.document_id, project_name_snapshot:a.product, source_commit:a.source_commit,
        document_type:a.document_type, document_family_id:a.document_family_id, authority:a.authority, diff_review_status:a.diff_review_status } });
  }
  return result;
}

export function engineLocalId(row: Row) {
  return String(row.local_document_id ?? (row.legacy as Row | undefined)?.localDocumentId ?? row.id);
}
export function engineCandidates(store: KnowledgeStore, rows: Row[], query: string, visual = false) {
  const result = new Map<string,(Row & EditionInfo)[]>();
  for (const row of distinctProductEditions(store,rows,engineLocalId,query,visual)) {
    const id = String(row.external_document_id);
    const group = result.get(id) ?? [];
    group.push(row);
    result.set(id,group);
  }
  return result;
}

export function editionInfo(row: EditionInfo) {
  return row.versionSources ? { availableVersions:row.availableVersions,versionSources:row.versionSources } : {};
}

// The remote chunk proves the match, not the position in another edition.
// Return a real chunk from the requested original, including its own ordinal.
export function editionChunk(store: KnowledgeStore, id: string, query: string, match: string) {
  const rows = store.db.prepare(`SELECT c.id,c.content,c.ordinal FROM knowledge_chunks c
    JOIN knowledge_documents d ON d.id=c.document_id WHERE c.document_id=? AND instr(d.body,c.content)>0 ORDER BY c.ordinal`)
    .all(id) as { id:string;content:string;ordinal:number }[];
  const terms = (text:string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);
  const wanted = terms(query), context = terms(match);
  const scores = rows.map(row => {
    const text = terms(row.content);
    let score = row.content === match ? Infinity : 0;
    for (const term of text) score += (wanted.has(term) ? 10 : 0) + (context.has(term) ? 1 : 0);
    return { row,score };
  });
  const best = scores.sort((a,b) => b.score-a.score)[0];
  if (!best) throw new Error("Shared Product source chunk is unavailable");
  return best.row;
}
