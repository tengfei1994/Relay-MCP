import { fromMarkdown } from "mdast-util-from-markdown";
import { productImageLookup, type ProductImage } from "./product-images.js";
import { comparePixels, imageSignatures } from "./product-image-similarity.js";
import type { KnowledgeStore } from "./store.js";
import type { WikiPage } from "./wiki.js";

export interface WikiFigure {
  documentId: string;
  imageId: string;
  productVersion: string;
  caption: string;
  afterBlock?: number;
  number?: number;
}

export interface FigurePlacement extends WikiFigure {
  chunkId: string;
  sha256: string;
  afterBlock: number;
}
interface Candidate extends ProductImage { chunkId: string; documentId: string; productVersion: string }

export async function articleImages(store: KnowledgeStore, sources: Array<{
  id: string; version: string; publicSource: number; chunks: { id: string; content: string; ordinal: number }[];
}>) {
  const lookup = productImageLookup(store), candidates: Candidate[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    if (!source.publicSource) continue;
    for (const chunk of source.chunks) {
      const { images } = lookup({ documentId: source.id, chunk: chunk.content, ordinal: chunk.ordinal }, { imageMode: "refs" });
      for (const image of images) {
        const key = source.version + "/" + image.sha256;
        if (image.relation !== "inline" || image.width < 120 || image.height < 64 || seen.has(key)) continue;
        if (/^(?:logo|icon|bullet|spacer|徽标|图标)(?:\s|$)/i.test(image.caption)) continue;
        seen.add(key);
        candidates.push({ ...image, chunkId: chunk.id, documentId: source.id, productVersion: source.version });
      }
      if (candidates.length >= 64) break;
    }
    if (candidates.length >= 64) break;
  }
  const signatures = await imageSignatures(store, candidates);
  const selected: Candidate[] = [];
  for (const image of candidates) {
    if (selected.some(other => other.productVersion === image.productVersion && comparePixels(other, image, signatures, true)?.similar)) continue;
    selected.push(image);
    if (selected.length === 32) break;
  }
  return selected;
}

export function figurePlanner(images: Candidate[]) {
  const used = new Set<string>();
  return (body: string, chunks: string[], suggestions: unknown[]): FigurePlacement[] => {
    if (!suggestions.length || used.size >= 8) return [];
    // The reader uses the same top-level Markdown block order, counting a
    // list by its direct items so a screenshot can follow a particular step.
    const count = fromMarkdown(body).children.reduce((n, node) =>
      n + (node.type === "list" ? node.children.length : node.type === "definition" ? 0 : 1), 0);
    const placements: FigurePlacement[] = [];
    for (const item of suggestions) {
      if (!item || typeof item !== "object") continue;
      const { imageId, chunkId, caption, afterBlock } = item as Record<string, unknown>;
      const image = images.find(i => i.imageId === imageId && i.chunkId === chunkId && chunks.includes(i.chunkId));
      if (!image || typeof afterBlock !== "number" || !Number.isInteger(afterBlock) || afterBlock < 1 || afterBlock > count) continue;
      const key = image.productVersion + "/" + image.sha256;
      if (used.has(key) || placements.filter(p => p.afterBlock === afterBlock).length >= 2) continue;
      const label = typeof caption === "string" && !/[<>\r\n]|https?:|data:/i.test(caption) ? caption.trim() : "";
      used.add(key);
      placements.push({ documentId: image.documentId, imageId: image.imageId, chunkId: image.chunkId,
        productVersion: image.productVersion, sha256: image.sha256, afterBlock,
        caption: (label || image.caption || image.sectionPath || "Product screenshot").slice(0, 200) });
      if (placements.length >= 4 || used.size >= 8) break;
    }
    return placements.sort((a,b) => a.afterBlock - b.afterBlock);
  };
}

/** Called on authorized reader responses only. The preview endpoint checks
 * publication and access again before delivering any bytes. */
export function attachWikiFigures(store: KnowledgeStore, page: WikiPage): void {
  if (!page.sections?.length || page.id.startsWith("engine-wiki:")) return;
  for (const section of page.sections) delete section.figures;
  const revision = store.db.prepare("SELECT layout_json FROM knowledge_wiki_article_revisions WHERE page_id=? AND revision=?")
    .get(page.id, page.currentRevision) as { layout_json: string } | undefined;
  const layout: Record<string, FigurePlacement[]> | undefined = revision && JSON.parse(revision.layout_json);
  const chunks = store.db.prepare(`SELECT s.id AS sectionId,d.id AS documentId,p.version,k.id AS chunkId,k.ordinal,k.content
    FROM knowledge_wiki_sections s
    JOIN knowledge_wiki_section_citations c ON c.section_id=s.id
    JOIN knowledge_documents d ON d.id=c.document_id AND d.source_sha256=c.quote_hash
    JOIN knowledge_product_documents p ON p.id=d.id AND p.version=c.product_version
    JOIN knowledge_product_classifications a ON a.document_id=d.id AND a.classification='product'
    JOIN knowledge_chunks k ON k.document_id=d.id AND k.id=c.chunk_id
    WHERE s.page_id=? AND d.kind='product_document' AND d.lifecycle IN ('approved','verified')
      AND (s.product_version IS NULL OR s.product_version=p.version)
      AND EXISTS (SELECT 1 FROM knowledge_product_images i WHERE i.document_id=d.id)
    ORDER BY s.sort_order,p.version DESC,d.id,k.ordinal`).all(page.id) as Array<{
      sectionId: string; documentId: string; version: string; chunkId: string; ordinal: number; content: string;
    }>;
  const lookup = productImageLookup(store);
  if (layout) {
    let number = 0;
    for (const section of page.sections) {
      if (!Object.hasOwn(layout, section.key)) continue;
      for (const placement of layout[section.key]) {
        const chunk = chunks.find(row => row.sectionId === section.id && row.documentId === placement.documentId
          && row.chunkId === placement.chunkId && row.version === placement.productVersion);
        if (!chunk) continue;
        const { documentId, ordinal, content, version } = chunk;
        const { images } = lookup({ documentId, chunk: content, ordinal }, { imageMode: "refs" });
        if (!images.some(i => i.relation === "inline" && i.imageId === placement.imageId && i.sha256 === placement.sha256)) continue;
        (section.figures ??= []).push({ documentId, productVersion: version, imageId: placement.imageId,
          caption: placement.caption, afterBlock: placement.afterBlock, number: ++number });
      }
    }
    return;
  }
  const seen = new Set<string>();
  const sections = new Map(page.sections.map(section => [section.id, section]));
  for (const { sectionId, documentId, version, ordinal, content } of chunks) {
    const section = sections.get(sectionId);
    if (!section || section.figures?.some(figure => figure.productVersion === version)) continue;
    const { images } = lookup({ documentId, chunk: content, ordinal }, { imageMode: "refs" });
    const image = images.find(item => item.relation === "inline" && !seen.has(item.sha256));
    if (!image) continue;
    seen.add(image.sha256);
    (section.figures ??= []).push({
      documentId, productVersion: version, imageId: image.imageId,
      caption: image.caption || image.sectionPath || section.title,
    });
    if (seen.size >= 6) break;
  }
}
