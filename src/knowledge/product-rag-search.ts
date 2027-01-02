import { createHash } from "node:crypto";
import type { KnowledgeStore } from "./store.js";
import { localChunkRanges } from "./product-chunks.js";
import { liveProductSources, publishedRagEditions } from "./product-rag-reuse.js";
import { routeProductSearchIntent } from "./search-intent.js";
import { isRenderedProductParser, normalizeProductMarkup } from "./weknora-markdown.js";
import type { KnowledgeReference, WeKnoraChunk } from "./weknora.js";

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
    query: string, visual = false, publishedIds?:Set<string>, previouslyDistinct?: Set<string>, publications?:Row[]): (T & EditionInfo)[] {
  if (!query.trim() || !rows.length || routeProductSearchIntent({ query }).intent === "version_comparison") return rows;
  const selected = new Set(rows.map(idOf).filter(Boolean));
  // Graph expansion may reintroduce a suppressed edition. Recheck the
  // complete authorized membership before grouping the augmented results.
  const previous = new Map<string,string>();
  for (const row of rows as (T & EditionInfo)[]) {
    for (const source of row.versionSources ?? []) {
      if (!publishedIds || publishedIds.has(source.documentId)) previous.set(source.documentId,source.sourceSha256);
    }
  }
  const ids = [...new Set([...selected,...previous.keys()])];
  if (ids.length < 2 && !rows.some(row=>(row as EditionInfo).versionSources)) return rows;
  const sources = store.db.prepare(`SELECT document_id,content_key,source_sha256,body_sha256,version,product,solution,module,language,authority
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
  // A restored extraction may now have a valid fingerprint while an older
  // direct publication still indexes an edited body. Keep that hit separate.
  const receipts = publications && new Map(publications.map(row=>[engineLocalId(row),row]));
  for (const s of sources) {
    if (!selected.has(String(s.document_id)) && previous.get(String(s.document_id))!==s.source_sha256) continue;
    if (receipts) {
      const row=receipts.get(String(s.document_id));
      if (!row || row.raw_sha256!==s.source_sha256 || row.product_version!==s.version ||
          (!row.rag_alias && (row.content_sha256 ?? (row.legacy as Row|undefined)?.content_sha256)!==s.body_sha256)) continue;
    }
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
    // A previous pass saw all matches before applying its limit. If it
    // retained both IDs, a same-version ambiguity may now be out of view.
    if (previouslyDistinct && group.filter(s=>previouslyDistinct.has(String(s.document_id))).length>1) continue;
    const versionSources = group.map(s => ({ version:String(s.version),documentId:String(s.document_id),sourceSha256:String(s.source_sha256) }))
      .sort((a,b) => compareEditions(a.version,b.version));
    const winner = versionSources.find(s=>selected.has(s.documentId) && previouslyDistinct?.has(s.documentId))
      ?? versionSources.find(s=>selected.has(s.documentId));
    if (!winner) continue;
    for (const other of versionSources) if (other !== winner) skip.add(other.documentId);
    metadata.set(winner.documentId,{versionSources,availableVersions:versionSources.map(s => s.version)});
  }
  return rows.filter(row => !skip.has(idOf(row))).map(row => {
    const info = metadata.get(idOf(row));
    if (info) return { ...row, ...info };
    if (!(row as EditionInfo).versionSources) return row;
    const clean = {...row} as T & EditionInfo;
    delete clean.versionSources;
    delete clean.availableVersions;
    return clean;
  });
}

/** Expand only published aliases of this authorized physical catalogue, before
 * applying the requested version. The physical identity stays on the owner. */
export function withPublishedEditions(store: KnowledgeStore, kb: string, rows: Row[]) {
  const aliases = publishedRagEditions(store,kb);
  const byId = new Map(rows.map(row => [row.id,row]));
  const current = new Map<string,Row>();
  for (const row of rows) {
    const key = JSON.stringify([engineLocalId(row),row.project_id,row.environment]);
    const previous = current.get(key);
    if (!previous || comparePublications(row,previous)<0) current.set(key,row);
  }
  const present = new Set<string>();
  for (const a of aliases) {
    const owner = byId.get(a.engine_id);
    if (!owner || engineLocalId(owner) !== a.owner_id || present.has(String(a.document_id))) continue;
    present.add(String(a.document_id));
    // publishedRagEditions has already compared generation and publication
    // time against verified direct mappings. Replace historical global indexes.
    current.set(JSON.stringify([String(a.document_id),null,null]),{ ...owner, local_document_id:a.document_id, rag_alias:true, rag_owner_id:a.owner_id, product_version:a.version,
      title:a.title, raw_sha256:a.source_sha256, source_path:a.source_path, source_locator:a.source_locator, alias_parser:a.alias_parser,
      topic_id:a.topic_id, legacy:{ localDocumentId:a.document_id, project_name_snapshot:a.product, source_commit:a.source_commit,
        document_type:a.document_type, document_family_id:a.document_family_id, authority:a.authority, diff_review_status:a.diff_review_status } });
  }
  return [...current.values()];
}

function indexGeneration(row:Row):number {
  try { return Number(JSON.parse(String(row.model_provenance_json)).indexVersion) || 0; } catch { return 0; }
}

export function comparePublications(a:Row,b:Row) {
  return indexGeneration(b)-indexGeneration(a) ||
    String(b.published_at ?? "").localeCompare(String(a.published_at ?? "")) ||
    String(a.id).localeCompare(String(b.id));
}

export function engineLocalId(row: Row) {
  return String(row.local_document_id ?? (row.legacy as Row | undefined)?.localDocumentId ?? row.id);
}
export function engineCandidates(store: KnowledgeStore, rows: Row[], query: string, visual = false) {
  const result = new Map<string,(Row & EditionInfo)[]>();
  const owners = new Map(rows.filter(row => !row.rag_alias && row.project_id==null && row.environment==null)
    .map(row => [engineLocalId(row),row]));
  for (const row of distinctProductEditions(store,rows,engineLocalId,query,visual,undefined,undefined,rows)) {
    const id = String(row.external_document_id);
    const group = result.get(id) ?? [];
    group.push(row);
    result.set(id,group);
    // Only an owner already in the same authorized, version-filtered group
    // can supply a citation when its preferred alias cannot prove the span.
    if (!row.rag_alias || !row.versionSources) continue;
    const eligible = row.versionSources.flatMap(source=>{
      const direct = owners.get(source.documentId);
      return direct && direct.product_version===source.version && direct.raw_sha256===source.sourceSha256 ? [direct] : [];
    });
    // If the original owner has itself moved to a shared publication, use a
    // current direct member of the same authorized group. Never follow aliases.
    const owner = eligible.find(r=>engineLocalId(r)===row.rag_owner_id) ?? eligible[0];
    if (owner) {
      // The owner may have been republished. Only its current, authorized
      // physical ID can supply fallback evidence, including across generations.
      const physicalId = String(owner.external_document_id);
      const fallback = result.get(physicalId) ?? [];
      fallback.push({...owner,...editionInfo(row),fallbackFor:engineLocalId(row)});
      result.set(physicalId,fallback);
    }
  }
  return result;
}

export function editionInfo(row: EditionInfo) {
  return row.versionSources ? { availableVersions:row.availableVersions,versionSources:row.versionSources } : {};
}

/** Read the first match on demand. For repeated hits in the same shared
 * manual, fetch small batches of verified IDs and consume in engine order.
 * Never speculate across documents or surface errors from unused hits. */
export function sharedChunkReader(refs:KnowledgeReference[],read:(id:string)=>Promise<WeKnoraChunk>) {
  let batch=new Map<number,PromiseSettledResult<WeKnoraChunk>>();
  let previous:string|undefined;
  return async (index:number,allowed:string[])=>{
    if (!batch.has(index)) {
      const documentId=refs[index].documentId;
      const ids:string[]=[];
      const end=previous===documentId ? Math.min(refs.length,index+4-index%4) : index+1;
      for (let i=index;i<end;i++) {
        const ref=refs[i];
        if (ref.documentId!==documentId || !ref.chunkId || !allowed.includes(ref.chunkId)) break;
        ids.push(ref.chunkId);
      }
      if (!ids.length) throw new Error("Unverified shared Product chunk");
      previous=documentId;
      const loaded=await Promise.allSettled(ids.map(async id=>read(id)));
      batch=new Map(loaded.map((entry,i)=>[index+i,entry]));
    }
    const result=batch.get(index)!;
    if (result.status==="rejected") throw result.reason;
    return result.value;
  };
}

// The remote chunk proves the match, not the position in another edition.
// Return a real chunk from the requested original, including its own ordinal.
type LocalChunk = { id:string;content:string;ordinal:number };
type LocalEvidence = LocalChunk | { id:undefined;content:string;ordinal:undefined };
// html-3 may render a linked code sample as a safe HTML tree, whereas
// html-2 emits its literal text. Compare visible spans only after both
// originals have passed the independent source and publication checks.
function visibleSpan(text:string) {
  const entities:Record<string,string> = {"&quot;":'"',"&lt;":"<","&gt;":">","&amp;":"&","&nbsp;":" ","&#39;":"'"};
  const markup = /<\/?(?:a|span|pre|code|b|i|em|strong|div|p|tr|td|th|table|tbody|thead)(?:\s[^<>]*)?>|<br\s*\/?>|\[(?=[^\[\]\n]+\]\([^()\n]+\))|\]\([^()\n]+\)|&(?:quot|lt|gt|amp|nbsp|#39);|\s+/gi;
  const offsets = new Uint32Array(text.length);
  // Treat Markdown code fences and inline code as literal bytes. A token
  // such as <b> inside a sample is part of the example, not presentation.
  const literals = text.matchAll(/^[ \t]{0,3}(\x60{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]{0,3}\1[ \t]*$|(?![\s\S]))|(?<!\x60)(\x60+)(?!\x60)[^\n]*?(?<!\x60)\2(?!\x60)/gm);
  let literal = literals.next().value;
  let value = "", cursor = 0;
  function copy(end:number) {
    for (let i=cursor; i<end; i++) offsets[value.length+i-cursor]=i;
    value+=text.slice(cursor,end);
  }
  for (const match of text.matchAll(markup)) {
    while (literal && match.index>=literal.index+literal[0].length) literal=literals.next().value;
    if (literal && match.index+match[0].length>literal.index) continue;
    copy(match.index);
    const token = match[0];
    const replacement = entities[token.toLowerCase()] ?? (/^(?:\s|<br)/i.test(token) ? " " : "");
    if (replacement && !(replacement === " " && value.endsWith(" "))) {
      offsets[value.length] = match.index;
      value += replacement;
    }
    cursor = match.index + token.length;
  }
  copy(text.length);
  // Project an exact source range through its enclosing Markdown context.
  // A partial sample has no delimiters of its own, and a URL may be invisible.
  function visibleOffset(position:number) {
    let low=0,high=value.length;
    while (low<high) {
      const middle=Math.floor((low+high)/2);
      if (offsets[middle]<position) low=middle+1;
      else high=middle;
    }
    return low;
  }
  return {value,offsets,visibleOffset};
}

export function editionEvidence(store: KnowledgeStore,query:string) {
  type Source = {body:string;ranges:ReturnType<typeof localChunkRanges>;valid:LocalChunk[];rendered?:ReturnType<typeof visibleSpan>;normalized?:string};
  const cache = new Map<string,Source>();
  const phrase = visibleSpan(query).value.trim().toLowerCase();
  const terms = [...new Set(phrase.match(/[\p{L}\p{N}_]+/gu) ?? [])].slice(0,32);
  function load(id:string) {
    const cached = cache.get(id);
    if (cached) return cached;
    const body = store.db.prepare("SELECT body FROM knowledge_documents WHERE id=?").pluck().get(id);
    if (typeof body !== "string") return;
    const ranges = localChunkRanges(body);
    const rows = store.db.prepare("SELECT id,content,ordinal FROM knowledge_chunks WHERE document_id=? ORDER BY ordinal")
      .all(id) as LocalChunk[];
    const valid = rows.filter(({content,ordinal}) => {
      const range = ranges[ordinal];
      return range && content === body.slice(range.start,range.end);
    });
    const source: Source = {body,ranges,valid};
    // Reuse adjacent passages without retaining a full search window of manuals and offset arrays.
    if (cache.size>=4) cache.delete(cache.keys().next().value!);
    cache.set(id,source);
    return source;
  }
  // The two splitters have different boundaries. Locate the entire quotation
  // exactly once, then cite the local chunks it intersects in source order.
  function locate(row:Row,match:string,remaining:number) {
    const passage = match.trim();
    const source = load(engineLocalId(row));
    if (!source || !passage) return [];
    const {body,ranges,valid} = source;
    const indexed = isRenderedProductParser(String(row.alias_parser)) ? body : (source.normalized ??= normalizeProductMarkup(body));
    const start = body.indexOf(passage);
    const article = (): LocalEvidence[] => [{id:undefined,content:body.slice(0,2000),ordinal:undefined}];
    function ranked(chunks:LocalChunk[],kind:"partial"|"identical"|"different",from=0,to=body.length): LocalEvidence[] {
      if (kind==="partial" && chunks.length<=remaining) return chunks;
      const original = visibleSpan(match).value.toLowerCase();
      const shared = terms.filter(term => original.includes(term));
      // A complete semantic hit with no lexical anchor proves the article
      // only. A conflicting anchor missing from the target still fails below.
      if (kind==="different" && !shared.length) return article();
      const ranked = chunks.map(chunk => {
        const range=ranges[chunk.ordinal];
        const value = visibleSpan(body.slice(Math.max(range.start,from),Math.min(range.end,to))).value.toLowerCase();
        const exact = phrase && original.includes(phrase) && value.includes(phrase);
        const score = shared.filter(term => value.includes(term)).length + (exact ? terms.length : 0);
        // Changed renderings need a common passage covering the query. A
        // keyword elsewhere in the article cannot establish correspondence.
        if (kind==="different" && !(exact && phrase.length>=8)) {
          const grounded = shared.length && chunk.content.split("\n").some(line => {
            const span = visibleSpan(line).value.trim().toLowerCase();
            return span.length>=8 && shared.every(term=>span.includes(term)) && original.includes(span);
          });
          if (!grounded) return {chunk,score:-1};
        }
        return {chunk,score};
      }).filter(hit=>hit.score>=0).sort((a,b)=>b.score-a.score);
      // A document-only hit carries a bounded preview. The full original is
      // available through a read without a chunk ID.
      if (kind!=="partial" && ranked.length>1 && ranked[0].score===ranked[1].score) return article();
      return (kind==="partial" ? ranked : ranked.slice(0,1)).map(hit=>hit.chunk);
    }
    function intersect(start:number,end:number) {
      const matches = valid.filter(({ordinal}) => {
        const range = ranges[ordinal];
        return range.start < end && range.end > start;
      });
      return matches.length === ranges.filter(r => r.start < end && r.end > start).length ? ranked(matches,"partial",start,end) : [];
    }
    // A whole-document hit identifies one article. Always rank its passages
    // before choosing the citation, independently of the remaining budget.
    if (createHash("sha256").update(match).digest("hex") === row.normalized_content_sha256) {
      if (ranges.length!==valid.length) return [];
      // Use the published edition's own parser contract. A generic Markdown
      // index can omit comments that remain present in the local original.
      // A comment or other omitted markup can contain the only occurrence
      // of the query in a local chunk. Without a verified offset map, cite
      // the article instead of scoring chunks that differ from the index.
      if (valid.length>1 && indexed.trim()!==body.trim())
        return indexed===match || body.trim()===passage ? article() : [];
      const identical = indexed===match || body.trim()===passage ||
        (source.rendered ??= visibleSpan(body)).value.trim()===visibleSpan(passage).value.trim();
      return ranked(valid,identical ? "identical" : "different");
    }
    // Check that the literal is retained at the exact indexed position.
    // A comment elsewhere is harmless. Replacing a hit inside a removed
    // comment or tag cannot produce the same edit in the normalized text.
    if (indexed.trim()!==body.trim()) {
      const at=indexed.indexOf(passage);
      if (start<0 || start!==body.lastIndexOf(passage) || at<0 || at!==indexed.lastIndexOf(passage)) return [];
      const marker="\uE002relayPassage\uE003";
      if (body.includes(marker) || indexed.includes(marker) ||
          normalizeProductMarkup(body.slice(0,start)+marker+body.slice(start+passage.length))!==
            indexed.slice(0,at)+marker+indexed.slice(at+passage.length)) return [];
    }
    if (start>=0) {
      if (start!==body.lastIndexOf(passage)) return [];
      // A legacy parser flattens links. A unique plain-text hit may have a
      // second, equally valid location inside the newer edition's markup.
      const rendered = source.rendered ??= visibleSpan(body);
      const span=rendered.value.slice(rendered.visibleOffset(start),rendered.visibleOffset(start+passage.length)).trim();
      if (!span || rendered.value.indexOf(span)!==rendered.value.lastIndexOf(span)) return [];
      return intersect(start,start+passage.length);
    }
    // A partial engine span can begin inside code, without its opening
    // delimiter. Do not erase apparent HTML and match unrelated prose.
    if (/<\/?(?:a|span|pre|code|b|i|em|strong|div|p|tr|td|th|table|tbody|thead|br)(?:\s[^<>]*)?\/?>/i.test(passage)) return [];
    const span = visibleSpan(passage).value.trim();
    if (span.length < 8) return [];
    const rendered = source.rendered ??= visibleSpan(body);
    const offset = rendered.value.indexOf(span);
    if (offset < 0 || offset !== rendered.value.lastIndexOf(span)) return [];
    return intersect(rendered.offsets[offset],rendered.offsets[offset+span.length-1]+1);
  }
  return (editions:(Row & EditionInfo)[],match:string,remaining=1) => {
    const found: {row:Row & EditionInfo; local?:LocalEvidence}[] = [];
    for (const row of editions) {
      if (row.fallbackFor && found.some(hit => engineLocalId(hit.row) === row.fallbackFor)) continue;
      if (!row.rag_alias) { found.push({row}); continue; }
      for (const local of locate(row,match,remaining)) found.push({row,local});
    }
    return found;
  };
}
