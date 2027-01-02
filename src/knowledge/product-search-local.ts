import type { KnowledgeStore } from "./store.js";
import type { ProductSearchInput } from "./product-search-v2.js";
import { tokenize } from "./providers.js";
import { distinctProductEditions } from "./product-rag-search.js";
import { IMAGE_DESCRIPTION_VERSION, type ProductImage, type productImageLookup } from "./product-images.js";

type ImageLookup = ReturnType<typeof productImageLookup>;
interface Hit {
  document_id: string; chunk_id: string; content: string; ordinal: number; title: string;
  samplemanager_version: string | null; solution: string | null; module: string | null; language: string;
  source_locator: string | null; source_sha256: string | null; source_path: string; has_images: number;
}

const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const fts = (s: string) => '"' + s.replaceAll('"', '""') + '"';
const stopWord = /^(?:a|an|and|for|in|of|on|the|to|with)$/;
const qualifier = /^(?:designer|editor|page|screen|dialog|window|screenshot|settings)$/;
const poolSize = 128;
const versionOrder = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

function querySignals(tokens: string[]) {
  const phrase = words(tokens.join(" ")).join(" ");
  const terms = [...new Set(phrase.split(" "))].filter(term => !stopWord.test(term));
  const topic = terms.filter(term => !qualifier.test(term));
  const keys = topic.length ? topic : terms;
  const api = /\b(?:api|namespace|class|interface|overload|constructor|enum)\b|\b(?:method|property)$/.test(phrase)
    || tokens.some(token => /\p{L}[\p{L}\d]*\.\p{L}/u.test(token));
  function coverage(text: string) {
    const found = new Set(text.split(" "));
    return keys.filter(term => found.has(term)).length / Math.max(1, keys.length);
  }
  function match(text: string) { return (" " + text + " ").includes(" " + phrase + " "); }
  const visualTerms = keys.filter(key=>key.length>1).slice(0,8);
  function visualScore(image: ProductImage) {
    const vision = image.vision;
    if (!vision || !visualTerms.length || api) return 0;
    const labels = [...vision.keywords,...vision.controls].map(value=>words(value).join(" "));
    const body = words([vision.summary,...labels].join(" ")).join(" ");
    const found = visualTerms.filter(term => /\p{Script=Han}/u.test(term) ? body.includes(term) : (" "+body+" ").includes(" "+term+" "));
    if (!found.length) return 0;
    return 16*found.length/visualTerms.length + (labels.includes(phrase) ? 12 : body.includes(phrase) ? 5 : 0);
  }
  function imageScore(image: ProductImage) {
    // Score only already verified figures. Prefer readable screenshots over
    // icons and use the source caption to choose between similar figures.
    const screenshot = image.width >= 400 && image.height >= 180;
    return (screenshot ? 10 : 1) + (image.relation === "inline" ? 3 : 0)
      + 5 * coverage(words(image.caption).join(" ")) + visualScore(image);
  }
  return { phrase, api, coverage, match, imageScore, visualScore, visualTerms };
}

/** Hosted retrieval keeps upstream chunk order and can rank only the figures
 * already verified against the returned chunk. */
export function visualImageScore(query: string) {
  const tokens = tokenize(query).slice(0,32).filter(token=>words(token).length);
  return tokens.length ? querySignals(tokens).visualScore : undefined;
}

/** Use a fixed pool so requesting one result gives the same winner as requesting 100.
 * Each retrieval path applies publication, scope and live chunk checks before its cap.
 * Keep FTS5's rank as the only SQL sort key so it can stream hits in BM25 order
 * instead of materializing the entire joined corpus for frequent words. */
export function localProductMatches(store: KnowledgeStore, input: ProductSearchInput, images?: ImageLookup) {
  const tokens = tokenize(input.query).slice(0, 32).filter(token => words(token).length);
  if (!tokens.length) return [];
  const q = querySignals(tokens);
  const where = ["knowledge_product_chunk_fts MATCH ?", "d.kind='product_document'", "d.lifecycle IN ('approved','verified')", "classification.classification='product'"];
  const params: string[] = [];
  for (const [column, value] of [["d.samplemanager_version", input.productVersion], ["d.solution", input.solution],
    ["d.module", input.module], ["p.language", input.language]] as const) {
    if (value) { where.push(column + "=?"); params.push(value); }
  }
  const hasImages = "EXISTS(SELECT 1 FROM knowledge_product_images i WHERE i.document_id=f.document_id)";
  const sql = `SELECT d.id AS document_id,c.id AS chunk_id,c.content,c.ordinal,d.title,d.samplemanager_version,
      d.solution,d.module,d.source_locator,d.source_sha256,p.language,p.source_path,${images ? hasImages : "0"} AS has_images
    FROM knowledge_product_chunk_fts f
    CROSS JOIN knowledge_documents d ON d.id=f.document_id AND d.title=f.title
    CROSS JOIN knowledge_product_documents p ON p.id=d.id
    CROSS JOIN knowledge_product_classifications classification ON classification.document_id=d.id
    CROSS JOIN knowledge_chunks c ON c.id=f.chunk_id AND c.document_id=d.id AND c.content=f.body
    WHERE ${where.join(" AND ")}`;
  const pool = new Map<string, { row: Hit; position: number }>();
  function collect(match: string, extra = "", bindings: string[] = []) {
    const hits = store.db.prepare(sql + extra + " ORDER BY f.rank LIMIT ?").all(match, ...params, ...bindings, poolSize) as Hit[];
    hits.forEach((row, position) => {
      const previous = pool.get(row.chunk_id);
      if (!previous || position < previous.position) pool.set(row.chunk_id, { row, position });
    });
    return hits.length === poolSize;
  }
  const any = [...new Set(tokens)].map(fts).join(" OR ");
  const full = collect(any);
  const preferred = !input.productVersion && process.env.RELAY_KNOWLEDGE_PREFERRED_VERSION?.trim();
  if (full && preferred) collect(any, " AND d.samplemanager_version=?", [preferred]);
  function versionPreference() {
    if (input.productVersion) return;
    const versions = [...new Set([...pool.values()].map(({ row }) => row.samplemanager_version))];
    if (versions.length < 2) return;
    if (preferred && versions.includes(preferred)) return preferred;
    return versions.filter((v): v is string => !!v && /^v?\d+(?:\.\d+)*$/i.test(v)).sort(versionOrder.compare).at(-1);
  }
  // All supplemental pools are subsets of the first query. Only widen the
  // search if BM25 may have truncated a useful match.
  if (full) collect("title : " + fts(tokens.join(" ")));
  if (full && !q.api) {
    const topics = tokens.filter(token => !stopWord.test(token) && !qualifier.test(token));
    const match = topics.length ? topics.map(fts).join(" OR ") : any;
    // Reserve this pool for manual steps. Repeated headers and generated
    // symbols can otherwise fill it before any illustrated step is examined.
    const steps = "title : (" + match + ") AND body : (" + any + ") NOT title : (namespace OR class OR interface)";
    const manual = " AND trim(c.content,'# ')<>trim(d.title) AND p.source_path NOT LIKE '%Developer Documentation%'";
    if (collect(steps, manual)) {
      const filter = images ? manual + " AND " + hasImages : manual;
      const crowded = !images || collect(steps, filter);
      // Multiple editions of the same short header can crowd out every
      // illustrated step from the preferred edition before scoring.
      const version = versionPreference();
      if (crowded && version) collect(steps, filter + " AND d.samplemanager_version=?", [version]);
    }
  }

  // A Chinese label can be absent from an English manual. The JSON match
  // only proposes sources. Re-use the authorized lookup to validate schema,
  // digest, current chunk range and proximity before admitting any hit.
  if (images && !q.api && q.visualTerms.length) {
    const terms = q.visualTerms.map(()=>"instr(lower(a.analysis_json),?)>0").join(" OR ");
    const candidates = store.db.prepare(`WITH visual AS MATERIALIZED (
        SELECT DISTINCT i.document_id FROM knowledge_image_descriptions a
        JOIN knowledge_provider_configs v ON v.id=a.provider_id AND v.model_id=a.model_id AND v.status='ready' AND v.kind='vision_llm'
        JOIN knowledge_product_images i ON i.sha256=a.sha256
        WHERE a.input_version=? AND (${terms}))
      SELECT d.id document_id,c.id chunk_id,c.content,c.ordinal,d.title,d.samplemanager_version,
        d.solution,d.module,d.source_locator,d.source_sha256,p.language,p.source_path,1 has_images
      FROM visual CROSS JOIN knowledge_documents d ON d.id=visual.document_id
      CROSS JOIN knowledge_product_documents p ON p.id=d.id
      CROSS JOIN knowledge_product_classifications classification ON classification.document_id=d.id
      CROSS JOIN knowledge_chunks c ON c.document_id=d.id
      WHERE ${where.slice(1).join(" AND ")} LIMIT ?`)
      .all(IMAGE_DESCRIPTION_VERSION,...q.visualTerms,...params,poolSize*8) as Hit[];
    let added=0;
    for (const row of candidates) {
      if (pool.has(row.chunk_id)) continue;
      const figures = images({documentId:row.document_id,chunk:row.content,ordinal:row.ordinal},{},{limit:1,score:q.visualScore});
      if (figures.images[0] && q.visualScore(figures.images[0])>0) {
        pool.set(row.chunk_id,{row,position:poolSize});
        if (++added>=poolSize) break;
      }
    }
  }

  // A preference is a small relevance boost, never an authorization filter.
  // Compare version components numerically (21.10 follows 21.9).
  const target = versionPreference();
  const ranked = [...pool.values()].map(({ row, position }) => {
    const title = words(row.title).join(" "), text = words(row.content).join(" ");
    const developer = /developer documentation/i.test(row.source_path)
      || /\b(?:namespace|class|interface|method|property|constructor|enumeration)(?: inheritance hierarchy)?$/i.test(row.title);
    // BM25 values from different MATCH expressions are not comparable. Use
    // their position as a bounded tie-breaker after lexical relevance.
    let relevance = 6 / (1 + position / 24) + 32 * q.coverage(title) + 16 * q.coverage(text);
    if (title === q.phrase || (q.api && title.replace(/ (?:namespace|class|interface|method|property|constructor|enumeration)$/, "") === q.phrase)) relevance += 36;
    else if (q.match(title)) relevance += 20;
    if (q.match(text)) relevance += 10;
    if (text === title) relevance -= 16;
    if (developer) relevance += q.api ? 12 : -24;
    if (target && row.samplemanager_version === target) relevance += 7;

    const figures = images && (row.has_images
      ? images({ documentId: row.document_id, chunk: row.content, ordinal: row.ordinal }, {}, { limit: 12, score: q.imageScore })
      : { images: [], imageCount: 0 });
    if (figures?.images.length && !q.api) relevance += q.imageScore(figures.images[0]);
    // Preserve the local convention that a smaller score is a better match.
    return { row, title, score: -relevance, figures };
  });
  const compare = (a: typeof ranked[number], b: typeof ranked[number]) =>
    a.score - b.score || a.row.document_id.localeCompare(b.row.document_id) || a.row.ordinal - b.row.ordinal;
  const counts = new Map<string, number>();
  const editions = distinctProductEditions(store,ranked,r => r.row.document_id,input.query,!!images);
  for (const entry of editions.sort(compare)) {
    // Keep additional steps available, but avoid a single long topic filling
    // the first page with nearly identical sections.
    const seen = counts.get(entry.title) ?? 0;
    entry.score += 12 * Math.min(seen, 3);
    counts.set(entry.title, seen + 1);
  }
  const seenChunks = new Set<string>();
  return editions.sort(compare).filter(({row,figures}) => {
    const key = JSON.stringify([row.document_id,row.chunk_id,figures?.images.map(i => i.sha256)]);
    if (seenChunks.has(key)) return false;
    seenChunks.add(key);
    return true;
  });
}
