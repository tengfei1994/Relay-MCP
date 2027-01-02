import { createHash } from "node:crypto";
import { z } from "zod";
import type { KnowledgeStore } from "./store.js";
import { localChunkRanges } from "./product-chunks.js";
import type { WeKnoraChunk, WeKnoraSourceLocator } from "./weknora.js";
import { normalizeProductMarkup, RENDERED_HTML2_PARSER, isRenderedProductParser } from "./weknora-markdown.js";

export const IMAGE_DESCRIPTION_VERSION = "product-image-1";
const imageDescription = z.object({
  summary: z.string().trim().min(1).max(400),
  controls: z.array(z.string().trim().min(1).max(100)).max(20),
  keywords: z.array(z.string().trim().min(1).max(60)).max(12),
}).strict();
type ImageDescription = z.infer<typeof imageDescription>;

export function parseImageDescription(value: string): ImageDescription | undefined {
  // A malformed model response or cache entry must never break source access.
  try { return imageDescription.safeParse(JSON.parse(value)).data; }
  catch { return undefined; }
}

export interface ProductImage {
  imageId: string;
  variant: "inline" | "linked";
  relation: "inline" | "nearby" | "document";
  sectionPath: string;
  caption: string;
  sha256: string;
  mimeType: "image/png" | "image/jpeg";
  width: number;
  height: number;
  bytes: number;
  vision?: ImageDescription & { source: "vision_llm" };
}
export interface ImageSelection {
  imageMode?: "none" | "refs";
  imageIds?: string[];
  imageOffset?: number;
}

type SearchSelection = { limit: number; score?: (image: ProductImage) => number };
interface ImageRow extends Omit<ProductImage, "relation"> {
  start: number; end: number; sectionStart: number; sectionEnd: number;
  analysis: string | null;
}
interface Source {
  documentId: string;
  chunk?: string;
  ordinal?: number;
  engine?: { rawSha: string; normalizedSha: string; version: string; parserVersion?: string;
    locators?: WeKnoraSourceLocator[]; textRange?: WeKnoraChunk["textRange"] };
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

// WeKnora's citation can include the previous paragraph or omit a newline.
// Its text chunk offsets refer to the actual indexed substring, in Go runes.
function indexedRange(text: string, chunk: string, { textRange, locators }: NonNullable<Source["engine"]>) {
  if (!textRange || !chunk.trim()) return;
  const { start, end } = textRange;
  const runes = /[\uD800-\uDBFF]/.test(text) ? [...text] : undefined;
  const size = runes?.length ?? text.length;
  if (end > size || (runes ? runes.slice(start, end).join("") : text.slice(start, end)) !== chunk) return;
  for (const loc of locators ?? []) {
    if (loc.type !== "text" || (loc.start === undefined && loc.end === undefined)) continue;
    // The engine omits a zero start position. Reject conflicting citations.
    const from = loc.start ?? 0, to = loc.end;
    if (!Number.isSafeInteger(from) || from < 0 || to === undefined || !Number.isSafeInteger(to) ||
        to <= from || to > size || to <= start || from >= end) return;
  }
  const offset = runes ? runes.slice(0, start).join("").length : start;
  return { start: offset, end: offset + chunk.length };
}

function engineRange(body: string, chunk: string, locators: WeKnoraSourceLocator[] = []) {
  if (!chunk.trim()) return;
  const first = body.indexOf(chunk);
  if (first < 0) return;
  const positions = locators.filter(loc => loc.type === "text" && loc.start !== undefined && loc.end !== undefined);
  if (!positions.length) {
    if (body.indexOf(chunk, first + 1) < 0) return { start: first, end: first + chunk.length };
    return;
  }
  // Repeated text requires an exact position. Accommodate both JS UTF-16
  // offsets and Go rune offsets, but abstain if they select different matches.
  const starts = new Set<number>();
  const runes = /[\uD800-\uDBFF]/.test(body) ? [...body] : undefined;
  for (const { start, end } of positions) {
    if (start === undefined || end === undefined || !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) || start < 0 || end <= start || end > body.length) continue;
    if (body.slice(start, end) === chunk) starts.add(start);
    if (runes && end <= runes.length && runes.slice(start, end).join("") === chunk) starts.add(runes.slice(0, start).join("").length);
  }
  const [start] = starts;
  if (starts.size === 1) return { start, end: start + chunk.length };
}

function load(store: KnowledgeStore, documentId: string) {
  const document = store.db.prepare(
    "SELECT d.body,d.source_sha256,p.version,p.parser_version FROM knowledge_documents d JOIN knowledge_product_documents p ON p.id=d.id WHERE d.id=? AND p.source_sha256=d.source_sha256"
  ).get(documentId) as { body: string; source_sha256: string; version: string; parser_version: string } | undefined;
  if (!document) return;
  const bodySha = hash(document.body);
  const rows = store.db.prepare(
    "SELECT i.id AS imageId, i.start_offset AS start, i.end_offset AS end, i.section_start AS sectionStart, i.section_end AS sectionEnd, " +
    "i.variant, i.section_path AS sectionPath, i.caption, i.sha256, b.mime_type AS mimeType,b.width,b.height,b.bytes, " +
    "(SELECT a.analysis_json FROM knowledge_image_descriptions a JOIN knowledge_provider_configs p ON p.id=a.provider_id " +
    "WHERE a.sha256=i.sha256 AND a.input_version=? AND p.kind='vision_llm' AND p.status='ready' AND p.model_id=a.model_id " +
    "ORDER BY a.created_at DESC,a.provider_id LIMIT 1) AS analysis " +
    "FROM knowledge_product_images i JOIN knowledge_image_blobs b ON b.sha256=i.sha256 " +
    "WHERE i.document_id=? AND i.body_sha256=? AND i.source_sha256=? ORDER BY i.start_offset,b.width*b.height DESC,i.id"
  ).all(IMAGE_DESCRIPTION_VERSION, documentId, bodySha, document.source_sha256) as ImageRow[];
  let normalized: string | undefined, normalizedSha: string | undefined;
  let ranges: ReturnType<typeof localChunkRanges> | undefined;
  return {
    ...document, rows,
    localRange: (ordinal: number) => (ranges ??= localChunkRanges(document.body))[ordinal],
    normalizedHash: (parser?: string) => isRenderedProductParser(parser)
      ? (document.parser_version === (parser === RENDERED_HTML2_PARSER ? "html-2" : "html-3") ? bodySha : undefined)
      : normalizedSha ??= hash(normalized ??= normalizeProductMarkup(document.body)),
    upstreamRange(chunk: string, engine: NonNullable<Source["engine"]>) {
      // The engine indexes normalized Markdown. Account for trimmed boundaries
      // before translating a verified position back to the stored source.
      const text = isRenderedProductParser(engine.parserVersion) ? document.body : normalized ??= normalizeProductMarkup(document.body);
      if (!text) return;
      const { locators, textRange } = engine;
      const offset = document.body.indexOf(text);
      if (textRange !== undefined) {
        const range = indexedRange(text, chunk, engine);
        if (!range) return;
        if (offset >= 0) return { start: offset + range.start, end: offset + range.end };
        // Markup removed during normalization may shift positions. Require
        // a unique literal match in both representations before translating.
        if (text.indexOf(chunk) !== text.lastIndexOf(chunk)) return;
        return engineRange(document.body, chunk);
      }
      if (offset < 0) {
        if (locators?.some(loc => loc.type === "text" && loc.start !== undefined)) return;
        return engineRange(document.body, chunk);
      }
      const range = engineRange(text, chunk, locators);
      if (range) return { start: offset + range.start, end: offset + range.end };
    },
  };
}

// Instantiate per authorized request. Never use file names, topic titles or a
// global image digest to bind an upstream hit to a local source.
export function productImageLookup(store: KnowledgeStore) {
  const cache = new Map<string, ReturnType<typeof load>>();
  function candidates(source: Source): ProductImage[] {
    if (!cache.has(source.documentId)) cache.set(source.documentId, load(store, source.documentId));
    const doc = cache.get(source.documentId);
    if (!doc?.rows.length) return [];
    const { engine, chunk, ordinal } = source;
    if (engine && (engine.rawSha !== doc.source_sha256 || engine.version !== doc.version ||
        engine.normalizedSha !== doc.normalizedHash(engine.parserVersion))) return [];
    const range = chunk === undefined ? undefined : engine ? doc.upstreamRange(chunk, engine)
      : ordinal === undefined ? undefined : doc.localRange(ordinal);
    if (chunk !== undefined && (!range || doc.body.slice(range.start, range.end) !== chunk)) return [];

    const ranked: { distance: number; image: ProductImage }[] = [];
    for (const { start, end, sectionStart, sectionEnd, analysis, ...image } of doc.rows) {
      const inline = range && start < range.end && end > range.start;
      const distance = !range || inline ? 0 : 1 + Math.max(range.start - end, start - range.end);
      if (range && !inline && (distance > 400 || range.end <= sectionStart || range.start >= sectionEnd)) continue;
      const description = analysis && parseImageDescription(analysis);
      if (description) image.vision = { ...description, source: "vision_llm" };
      ranked.push({ distance, image: { ...image, relation: !range ? "document" : inline ? "inline" : "nearby" } });
    }
    return ranked.sort((a, b) => a.distance - b.distance).map(item => item.image);
  }
  return (source: Source, options: ImageSelection, search?: SearchSelection) => {
    const images = candidates(source);
    if (search) {
      const seen = new Set<string>(), selected: ProductImage[] = [];
      // Stable ties retain distance/source order. Reads and pagination always
      // use the original order, including the caller's explicit image IDs.
      const { score } = search;
      const ordered = score ? images.map(image => ({ image, score: score(image) }))
        .sort((a, b) => b.score - a.score).map(item => item.image) : images;
      for (const image of ordered) {
        if (seen.has(image.sha256)) continue;
        seen.add(image.sha256);
        selected.push(image);
        if (selected.length === search.limit) break;
      }
      return { images: selected, imageCount: images.length };
    }
    const offset = options.imageOffset ?? 0;
    const selected = options.imageIds
      ? options.imageIds.map(id => {
          const image = images.find(item => item.imageId === id);
          if (!image) throw new Error("Product image not found in the authorized source");
          return image;
        })
      : images.slice(offset, offset + 20);
    return { images: selected, imageCount: images.length };
  };
}
