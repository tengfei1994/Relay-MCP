import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { imageSize } from "image-size";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";
import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
import type { KnowledgeStore } from "./store.js";
import { legacyHtmlFigures } from "./product-image-html2.js";
import type { StoredFigure } from "./product-image-maintenance.js";

export const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg"]);
export const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 24_000_000;
const MAX_DOCUMENT_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_OCCURRENCES = 256;
const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

export interface Figure {
  src: string;
  linked?: string;
  caption: string;
  start: number;
  end: number;
  section: { start: number; end: number; path: string };
}

function plain(node: Nodes): string {
  if ("children" in node) return node.children.map(plain).join("");
  return node.type === "text" || node.type === "inlineCode" ? node.value : "";
}

// Offsets refer to the exact persisted Markdown, not to the HTML or the search index.
// Keep occurrences (including repeats), nested links and canonical HTML tables.
function figures(body: string): Figure[] {
  if (!/!\[|<img\b/i.test(body)) return [];
  if (body.length > 4 * 1024 * 1024) throw new Error("Image source is too large");
  const tree = fromMarkdown(body);
  const definitions = new Map<string, string>();
  function index(node: Nodes) {
    if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if ("children" in node) node.children.forEach(index);
  }
  index(tree);
  const found: Figure[] = [];
  const headings: string[] = [];
  let section: Figure["section"] = { start: 0, end: body.length, path: "" };

  function html(node: DefaultTreeAdapterMap["node"], base: number, linked?: string) {
    if ("tagName" in node) {
      if (["code", "pre", "script", "style", "template"].includes(node.tagName)) return;
      const attr = (key: string) => node.attrs.find(item => item.name === key)?.value;
      if (node.tagName === "a") linked = attr("href");
      const loc = node.sourceCodeLocation;
      if (node.tagName === "img" && loc && attr("src")) {
        found.push({ src: attr("src")!, linked, caption: attr("alt") || attr("title") || "",
          start: base + loc.startOffset, end: base + loc.endOffset, section });
      }
    }
    if ("childNodes" in node) for (const child of node.childNodes) html(child, base, linked);
  }
  function walk(node: Nodes, linked?: string) {
    const start = node.position?.start.offset, end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    if (node.type === "heading") {
      section.end = start;
      headings.length = node.depth - 1;
      headings.push(plain(node).trim());
      section = { start, end: body.length, path: headings.filter(Boolean).join(" / ").slice(0, 400) };
    }
    if (node.type === "image" || node.type === "imageReference") {
      const src = node.type === "image" ? node.url : definitions.get(node.identifier);
      if (src) found.push({ src, linked, caption: node.alt || (node.type === "image" && node.title) || "", start, end, section });
    }
    if (node.type === "html" && /<img\b/i.test(node.value)) {
      html(parseFragment(body.slice(start, end), { sourceCodeLocationInfo: true }), start, linked);
    }
    if (node.type === "link") linked = node.url;
    if (node.type === "linkReference") linked = definitions.get(node.identifier);
    if ("children" in node) for (const child of node.children) walk(child, linked);
  }
  walk(tree);
  return found;
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !!rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

// A valid IHDR and IEND can surround a completely empty PNG. Walk the
// chunk boundaries without inflating pixels in the synchronous importer.
function hasPngImageData(bytes: Buffer): boolean {
  let hasPixels = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    if (offset + 12 + length > bytes.length) return false;
    const type = bytes.readUInt32BE(offset + 4);
    if (type === 0x49444154 && length > 0) hasPixels = true; // IDAT
    if (type === 0x49454e44) { // IEND
      // The 21.1 and 21.3 help packages contain up to ten trailing NULs.
      // Keep the original bytes for hashing. Reject any other trailing data.
      const tail = bytes.subarray(offset + 12);
      return hasPixels && length === 0 && bytes.readUInt32BE(offset + 8) === 0xae426082 &&
        tail.length <= 10 && tail.every(byte => byte === 0);
    }
    offset += 12 + length;
  }
  return false;
}

// Restrict lookup to the innermost extracted package, even inside a nested ZIP or CHM.
function readAsset(root: string, source: string, url: string, remaining: number) {
  const name = decodeURIComponent(url.split(/[?#]/, 1)[0]).replaceAll("\\", "/");
  if (!name || /[:\x00-\x1f\x7f]/.test(name) || name.startsWith("/") ||
      !IMAGE_EXTENSIONS.has(extname(name).toLowerCase()) || /(?:^|\/)(?:Images-CSS-Skin|GeneratedImages\/Equations)\//i.test(name)) return;
  const path = resolve(dirname(source), name);
  if (!inside(root, path)) return;
  let current = root;
  for (const part of relative(root, path).split(sep)) {
    current = resolve(current, part);
    if (lstatSync(current).isSymbolicLink()) return;
  }
  if (!inside(realpathSync(root), realpathSync(path))) return;
  const info = lstatSync(path);
  if (!info.isFile() || info.size < 32 || info.size > Math.min(remaining, MAX_IMAGE_BYTES)) return;
  const bytes = readFileSync(path);
  if (bytes.length !== info.size) return;
  const png = extname(name).toLowerCase() === ".png";
  if (png ? !bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
      !hasPngImageData(bytes)
    : bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return;
  const { width, height, type } = imageSize(bytes);
  if (type !== (png ? "png" : "jpg") || !width || !height ||
      width * height > MAX_IMAGE_PIXELS || Math.max(width, height) > 16384 || Math.min(width, height) < 32) return;
  return { bytes, sha: digest(bytes), width, height, mime: png ? "image/png" : "image/jpeg" };
}

export interface ProductImageImportStats { linked: number; skipped: number; }

export function refreshProductImages(store: KnowledgeStore, input: {
  documentId: string; root: string; file: string; body: string; sourceSha: string; backfill?: "dry-run" | "apply";
  legacyHtml?: string;
  onStored?: (figures: StoredFigure[]) => void;
  checkPlan?: (documentId: string, fingerprint: string) => void;
}): ProductImageImportStats {
  const { documentId, root, file, body, sourceSha } = input;
  const previous = store.db.prepare("SELECT id,sha256 FROM knowledge_product_images WHERE document_id=?")
    .all(documentId) as { id: string; sha256: string }[];
  const occurrences = input.backfill && input.legacyHtml !== undefined ? legacyHtmlFigures(input.legacyHtml, body) : figures(body);
  const stats = { linked: 0, skipped: Math.max(0, occurrences.length - MAX_OCCURRENCES) };
  if (!occurrences.length && !previous.length && !input.backfill) return stats;
  const bodySha = digest(body);
  type Asset = NonNullable<ReturnType<typeof readAsset>>;
  const rows = new Map<string, { asset: Asset; figure: Figure; variant: string }>();
  let remaining = MAX_DOCUMENT_IMAGE_BYTES;
  for (const figure of occurrences.slice(0, MAX_OCCURRENCES)) {
    let inlineSha: string | undefined;
    for (const variant of ["inline", "linked"] as const) {
      const url = variant === "inline" ? figure.src : figure.linked;
      if (!url) continue;
      let asset: Asset | undefined;
      try { asset = readAsset(root, file, url, remaining); } catch { /* Missing or malformed sibling. */ }
      if (!asset) {
        if (variant === "inline" || /\.(?:png|jpe?g)(?:$|[?#])/i.test(url)) stats.skipped++;
        continue;
      }
      remaining -= asset.bytes.length;
      if (asset.sha === inlineSha) continue;
      if (variant === "inline") inlineSha = asset.sha;
      // A linked image can depict a different screen. Keep its own ID and preview.
      const id = "fig-" + digest(JSON.stringify([documentId, sourceSha, bodySha, figure.start, variant, asset.sha]));
      rows.set(id, { asset, figure, variant });
    }
  }
  stats.linked = rows.size;
  const inserted = new Set<string>();
  const record = () => input.onStored?.([...rows].map(([id, { asset, figure, variant }]) => ({
    sha256: asset.sha, bytes: asset.bytes.length, inserted: inserted.has(id), variant,
    section: figure.section.path, caption: figure.caption.trim().slice(0, 500),
  })));
  if (!input.backfill && previous.length === rows.size && previous.every(row => rows.has(row.id))) {
    record();
    return stats;
  }
  const update = store.db.transaction(() => {
    const current = store.db.prepare("SELECT body,source_sha256 FROM knowledge_documents WHERE id=?").get(documentId) as
      { body: string; source_sha256: string } | undefined;
    if (!current || current.body !== body || current.source_sha256 !== sourceSha) throw new Error("Image source changed");
    if (input.backfill) {
      if (!store.db.prepare(
        "SELECT 1 FROM knowledge_documents d JOIN knowledge_product_classifications c ON c.document_id=d.id " +
        "WHERE d.id=? AND d.kind='product_document' AND c.classification='product' AND d.lifecycle IN ('approved','verified')"
      ).get(documentId)) throw new Error("Product is no longer eligible for image backfill");
      // Never replace an existing occurrence, even if the source has changed
      // or an ordinary import finished while we were reading the images.
      const currentImages = store.db.prepare("SELECT id FROM knowledge_product_images WHERE document_id=?").all(documentId) as {id: string}[];
      if (!input.checkPlan && currentImages.length) throw new Error("Product images already exist");
      for (const existing of currentImages) {
        if (!rows.delete(existing.id)) throw new Error("Existing image changed or disappeared");
      }
      stats.linked = rows.size;
      if (rows.size) input.checkPlan?.(documentId, digest(JSON.stringify([...rows.keys()].sort())));
    }
    if (input.backfill === "dry-run" || (!rows.size && (input.backfill || !previous.length))) return;
    const remove = store.db.prepare("DELETE FROM knowledge_product_images WHERE document_id=? AND id=?");
    if (!input.backfill) for (const old of previous) if (!rows.has(old.id)) remove.run(documentId, old.id);
    const blob = store.db.prepare("INSERT OR IGNORE INTO knowledge_image_blobs(sha256,mime_type,width,height,bytes,content) VALUES(?,?,?,?,?,?)");
    const link = store.db.prepare(
      "INSERT INTO knowledge_product_images(id,document_id,body_sha256,source_sha256,sha256,start_offset,end_offset,section_start,section_end,section_path,caption,variant) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING");
    for (const [id, { asset, figure, variant }] of rows) {
      if (blob.run(asset.sha, asset.mime, asset.width, asset.height, asset.bytes.length, asset.bytes).changes) inserted.add(id);
      link.run(id, documentId, bodySha, sourceSha, asset.sha, figure.start, figure.end,
        figure.section.start, figure.section.end, figure.section.path, figure.caption.trim().slice(0, 500), variant);
    }
    const prune = store.db.prepare("DELETE FROM knowledge_image_blobs WHERE sha256=? AND NOT EXISTS (SELECT 1 FROM knowledge_product_images WHERE sha256=?)");
    if (!input.backfill) for (const old of previous) if (!rows.has(old.id)) prune.run(old.sha256, old.sha256);
  });
  if (input.backfill === "dry-run") update.deferred();
  else update.immediate();
  if (!input.backfill) record();
  return stats;
}
