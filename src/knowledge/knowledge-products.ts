import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, rmSync, openSync, closeSync, readSync, writeSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { extname, join, relative, resolve, sep } from "node:path";
import { Unzip, UnzipInflate } from "fflate";
import { parse as parseYaml } from "yaml";
import { diffLines } from "diff";
import type { KnowledgeStore } from "./store.js";
import { parseHelpHtml, parsePdfBytes, type ParsedHelpHtml } from "./parsers.js";
import { productContentKey } from "./product-content-identity.js";
import { distinctProductEditions } from "./product-rag-search.js";
import { liveProductSources } from "./product-rag-reuse.js";
import { routeProductSearchIntent } from "./search-intent.js";
import { cleanChmText, PDF_PARSER_VERSION, productTextIssue } from "./product-text.js";
import { isOutlineScript, outlineBookKey, outlineSourcePath, outlineWriter, parseHelpOutlines, type SourceOutline } from "./wiki-source-outline.js";
import { resolveChmExtractor, chmExtractionArguments } from "./chm-extractor.js";
import { IMAGE_EXTENSIONS, MAX_IMAGE_BYTES, refreshProductImages, type ProductImageImportStats } from "./product-image-import.js";
import { legacyHtmlBody } from "./product-image-html2.js";
import { imageUsageTracker, type ImageUsage } from "./product-image-maintenance.js";
import { extractProductGraph, persistProductGraph } from "./product-graph.js";
import { loadProductDocumentDomainObject, productDocumentEngineView, productDocumentPublicView } from "./product-document.js";

const SUPPORTED = new Set([".md", ".markdown", ".html", ".htm", ".pdf", ".chm"]);

export interface ProductDocumentImportOptions {
  onProgress?: (progress: { runId: string; processed: number; total: number; imported: number; unchanged: number; currentFile?: string }) => void;
  root: string;
  classification?: "product" | "project";
  sourceProjectId?: string;
  product?: string;
  sampleManagerVersion: string;
  solution?: string;
  module?: string;
  language?: string;
  authority?: string;
  documentFamilyId?: string;
  manifestPath?: string;
  idempotencyKey?: string;
  sourceCommit?: string;
}

export interface ProductDocumentImportReport {
  runId: string;
  status: "queued" | "running" | "succeeded" | "partial" | "failed";
  imported: number;
  updated: number;
  unchanged: number;
  deprecated: number;
  failed: number;
  parsing?: { pdfFiles: number; chmArchives: number; chmHtmlFiles: number; zipArchives: number };
  images?: ProductImageImportStats;
  imageUsage?: ImageUsage;
  warnings: string[];
  errors: Array<{ path: string; error: string }>;
  documents: string[];
  items: Array<{ path: string; id?: string; status: string; warning?: string; error?: string }>;
}

interface ManifestRule {
  path?: string;
  glob?: string;
  product?: string;
  sampleManagerVersion?: string;
  solution?: string;
  module?: string;
  language?: string;
  authority?: string;
  documentFamilyId?: string;
  documentType?: string;
}

interface ParsedDocument {
  title: string;
  body: string;
  sections: Array<{ key: string; path: string; title: string; text: string; anchor: string }>;
  documentType: string;
  familyId: string;
  module?: string;
  confidence: number;
  reasons: string[];
  sourceFormat: string;
  stableIdentifiers: Record<string, string>;
}

export const HTML_PARSER_VERSION = "html-3";

function sha256(content: Buffer | string): string { return createHash("sha256").update(content).digest("hex"); }
function safeJson(value: unknown, fallback: unknown): unknown { try { return JSON.parse(String(value ?? "")); } catch { return fallback; } }
function hasColumn(store: KnowledgeStore, table: string, column: string): boolean { return (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((item) => item.name === column); }
function sameImportScope(store:KnowledgeStore,documentId:string,options:ProductDocumentImportOptions):boolean {
  const row=store.db.prepare(`SELECT COALESCE(d.project_id,(SELECT s.source_project_id FROM knowledge_scope_bindings s WHERE s.document_id=d.id AND s.source_project_id IS NOT NULL ORDER BY s.updated_at DESC LIMIT 1)) AS project_id,c.classification
    FROM knowledge_documents d LEFT JOIN knowledge_product_classifications c ON c.document_id=d.id WHERE d.id=?`).get(documentId) as {project_id?:string|null;classification?:string|null}|undefined;
  if(!row) return false;
  if(options.classification === "project") return Boolean(options.sourceProjectId && row.project_id === options.sourceProjectId && row.classification !== "product");
  return row.classification === "product" || (!row.project_id && row.classification !== "project");
}

/** Advance the current version pointer only along the same source lineage and access scope. */
function advanceCurrentProductBinding(store: KnowledgeStore, documentId: string, familyId: string, version: string, sourcePath: string, now: string,options:ProductDocumentImportOptions): boolean {
  // Preserve the binding's identity and reviewed matching metadata. The old
  // document and revision remain addressable; only the current pointer moves.
  // A replay of a deprecated source must not roll a later current source back.
  const candidates=store.db.prepare(`SELECT b.id,b.document_id FROM knowledge_product_document_bindings b JOIN knowledge_product_documents previous ON previous.id=b.document_id
    WHERE b.document_id<>? AND b.product_version=? AND b.source_path=? AND previous.document_family_id=? AND previous.version=? AND previous.source_path=?`).all(documentId,version,sourcePath,familyId,version,sourcePath) as Array<{id:string;document_id:string}>;
  const prior=candidates.find(row=>sameImportScope(store,row.document_id,options));
  if(prior) store.db.prepare(`UPDATE knowledge_product_document_bindings SET document_id=?,updated_at=? WHERE id=?
    AND EXISTS (SELECT 1 FROM knowledge_documents current WHERE current.id=? AND current.lifecycle<>'deprecated')
    AND NOT EXISTS (SELECT 1 FROM knowledge_product_document_bindings assigned WHERE assigned.document_id=?)`).run(documentId,now,prior.id,documentId,documentId);
  return Boolean(store.db.prepare("SELECT 1 FROM knowledge_product_document_bindings WHERE document_id=?").get(documentId));
}

function files(root: string): string[] {
  const result: string[] = [];
  if (statSync(root).isFile()) return [root];
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    const info = lstatSync(path);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) result.push(...files(path));
    else if (SUPPORTED.has(extname(entry).toLowerCase()) || isOutlineScript(path)) result.push(path);
  }
  return result;
}
/** Only for comparing an older stored value. Never index this output. */
export function legacyPdfBody(raw: Buffer): string {
  const source = raw.toString("latin1");
  const literals = [...source.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g)].map((match) => match[1]
    .replace(/\\([\\()])/g, "$1").replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\t/g, "\t"));
  return literals.filter((value) => /[A-Za-z0-9]/.test(value)).join(" ").replace(/\s+/g, " ").trim() || `[PDF source: ${raw.length} bytes; text extraction unavailable]`;
}
function headingSections(body: string): Array<{ key: string; path: string; title: string; text: string; anchor: string }> {
  const matches: Array<{depth:number;title:string;index:number;length:number;anchor?:string}> = [];
  let offset=0,fence:string|undefined,anchor:string|undefined;
  for(const line of body.split(/(?<=\n)/)){
    const bare=line.replace(/\r?\n$/,"");
    const delimiter=bare.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
    if(fence){if(delimiter&&delimiter[1][0]===fence[0]&&delimiter[1].length>=fence.length&&!delimiter[2].trim())fence=undefined;}
    else if(delimiter){fence=delimiter[1];anchor=undefined;}
    else{
      const explicit=bare.match(/^\s*<a\s+id="([^"]+)"\s*><\/a>\s*$/i),heading=bare.match(/^(#{1,6})\s+(.+)$/);
      if(explicit)anchor=explicit[1].replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&amp;/g,"&");
      else if(heading){matches.push({depth:heading[1].length,title:heading[2].trim(),index:offset,length:bare.length,anchor});anchor=undefined;}
      else if(bare.trim())anchor=undefined;
    }
    offset+=line.length;
  }
  const stack: string[] = [];
  return matches.map((match, index) => {
    const depth = match.depth;
    stack.splice(depth - 1);
    stack[depth - 1] = match.title;
    const path = stack.filter(Boolean).join(" / ");
    const title = match.title;
    const anchor = match.anchor??title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    return { key: `${depth}:${path.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, path, title, anchor, text: body.slice(match.index + match.length, matches[index + 1]?.index ?? body.length).trim() };
  });
}
function infer(relativePath: string, body: string, familyOverride?: string, typeOverride?: string, moduleOverride?: string, sourceMarkup?: string, htmlMetadata?: ParsedHelpHtml): ParsedDocument {
  const lower = `${relativePath}\n${body.slice(0, 6000)}`.toLowerCase();
  const sourceFormat = extname(relativePath).slice(1).toLowerCase();
  const module = moduleOverride ?? ["samplemanager", "lims", "stability", "inventory", "quality", "environmental", "process", "security"].find((item) => lower.includes(item));
  const documentType = typeOverride ?? (sourceFormat === "pdf" ? "pdf" : /release\s*note|what['’]s\s*new|changelog/.test(lower) ? "release_notes" : /install|upgrade|deployment/.test(lower) ? "deployment_guide" : /api|reference|command/.test(lower) ? "reference" : "guide");
  const stableIdentifiers: Record<string, string> = {...htmlMetadata?.stableIdentifiers};
  for (const match of (sourceMarkup ?? "").matchAll(/<meta\s+[^>]*name=["']([^"']+)["'][^>]*content=["']([^"']*)["'][^>]*>/gi)) {
    const key = match[1].toLowerCase();
    if (["ait_topic_id", "microsoft.help.id", "microsoft.help.f1", "title", "product"].includes(key)) stableIdentifiers[key] ??= match[2].trim();
  }
  // Version directories are common in vendor documentation batches (for
  // example `21.1 Docs/` and `21.3 Docs/`). Remove those segments before
  // deriving the family so equivalent topics across releases compare.
  const withoutVersion = relativePath
    .replace(/\.[^.]+$/, "")
    .replace(/(?:^|[\\/])v?\d+(?:\.\d+)+(?:[-_ ]+docs?)?(?=[\\/]|$)/gi, "$1")
    .replace(/(?:[-_])?v?\d+(?:\.\d+)+$/i, "");
  const stableFamily = stableIdentifiers["ait_topic_id"] ? `ait:${stableIdentifiers["ait_topic_id"]}` : stableIdentifiers["microsoft.help.id"] ? `help:${stableIdentifiers["microsoft.help.id"]}` : undefined;
  const familyId = familyOverride ?? stableFamily ?? `family-${withoutVersion.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
  const reasons = [`document type inferred from ${sourceFormat || "source"}`];
  if (module) reasons.push(`module keyword '${module}' found in source`); else reasons.push("no known module keyword found");
  if (familyOverride) reasons.push("document family supplied by batch metadata or manifest"); else reasons.push("document family inferred from normalized source path");
  if (stableFamily) reasons.push(`stable documentation identifier '${stableFamily}' extracted from source metadata`);
  return { title: htmlMetadata?.title ?? body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? stableIdentifiers.title ?? relativePath.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, ""), body, sections: headingSections(body), documentType, familyId, module, confidence: module ? (familyOverride || stableFamily ? 0.95 : 0.82) : (familyOverride || stableFamily ? 0.9 : 0.58), reasons, sourceFormat, stableIdentifiers };
}
function matchRule(relativePath: string, rules: ManifestRule[]): ManifestRule | undefined {
  return rules.find((rule) => rule.path === relativePath || rule.path === relativePath.replaceAll("\\", "/") || (rule.glob && new RegExp(`^${rule.glob.replace(/[.+^${}()|[\]\\*]/g, "\\$&").replace(/\\\*/g, ".*")}$`).test(relativePath)));
}
function loadManifest(root: string, explicit?: string): { defaults: ManifestRule; rules: ManifestRule[] } {
  const path = explicit ?? ["manifest.yaml", "manifest.yml"].map((name) => join(root, name)).find(existsSync);
  if (!path || !existsSync(path)) return { defaults: {}, rules: [] };
  const parsed = parseYaml(readFileSync(path, "utf8")) as Record<string, unknown> | null;
  const defaults = (parsed?.defaults ?? parsed ?? {}) as ManifestRule;
  const documents = Array.isArray(parsed?.documents) ? parsed?.documents : [];
  return { defaults, rules: documents.filter((value): value is ManifestRule => Boolean(value && typeof value === "object")) };
}
function extractionDirectory(path: string, expanded: string[]) {
  // These names are part of existing document identities. Never adopt or
  // clean up an extraction directory owned by a user or another import.
  const output = `${path}.expanded-${sha256(path).slice(0, 12)}`;
  mkdirSync(output);
  expanded.push(output);
  return output;
}

function expandZip(path: string, expanded: string[], budget: { bytes: number; entries: number }): string {
  // ZIP byte buffers live outside V8's heap. Release the previous archive's
  // buffers before opening the next one in a memory-limited worker.
  global.gc?.();
  const output = extractionDirectory(path, expanded);
  const root = resolve(output);
  const handles = new Set<number>();
  const unzip = new Unzip((file) => {
    budget.entries++;
    if (budget.entries > 150_000) throw new Error("ZIP exceeds entry limit");
    const entry = file.name.replaceAll("\\", "/");
    const target = resolve(output, entry);
    if (entry === "./") return;
    if (entry.includes("\0") || entry.includes(":") || entry.startsWith("/") || !target.startsWith(root + sep)) throw new Error(`ZIP entry escapes extraction root: ${entry}`);
    const entryExt = extname(entry).toLowerCase();
    const isToc = entryExt === ".js" && /(?:^|\/)(?:_toc|Data\/Tocs)(?:\/|$)/i.test(entry);
    const image = IMAGE_EXTENSIONS.has(entryExt);
    if (entry.endsWith("/") || (!image && ![...SUPPORTED, ".zip", ".yaml", ".yml"].includes(entryExt) && !isToc)) return;
    if (image && (file.originalSize ?? 0) > MAX_IMAGE_BYTES) return;
    if ((file.originalSize ?? 0) > 512 * 1024 ** 2) throw new Error("ZIP entry exceeds size limit");
    mkdirSync(join(target, ".."), { recursive: true });
    const fd = openSync(target, "w"); handles.add(fd);
    let written = 0;
    file.ondata = (error, data, final) => {
      if (error) throw error;
      budget.bytes += data.length; written += data.length;
      if (budget.bytes > 2 * 1024 ** 3 || written > 512 * 1024 ** 2) throw new Error("ZIP exceeds extraction limits");
      const tooLarge = image && written > MAX_IMAGE_BYTES;
      let offset = 0;
      while (!tooLarge && offset < data.length) offset += writeSync(fd, data, offset, data.length - offset);
      if (final) { closeSync(fd); handles.delete(fd); if (tooLarge) unlinkSync(target); }
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  const input = openSync(path, "r");
  try {
    // Feed bounded chunks; never hold the full outer ZIP and its inner ZIPs
    // together in memory. Each entry is written directly to disk.
    while (true) {
      const chunk = Buffer.allocUnsafe(64 * 1024);
      const count = readSync(input, chunk, 0, chunk.length, null);
      if (!count) break;
      unzip.push(chunk.subarray(0, count));
    }
    unzip.push(new Uint8Array(), true);
    if (handles.size) throw new Error("Truncated ZIP archive");
  } finally { closeSync(input); for (const fd of handles) closeSync(fd); }
  return output;
}
function expandNestedZips(root: string, expanded: string[], depth = 0, budget = { bytes: 0, entries: 0 }): void {
  if (depth > 5) throw new Error("ZIP nesting exceeds 5 levels");
  if (!statSync(root).isDirectory()) return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory() && !entry.name.includes(".expanded-")) expandNestedZips(path, expanded, depth, budget);
    else if (entry.isFile() && extname(path).toLowerCase() === ".zip") {
      const output = expandZip(path, expanded, budget);
      expandNestedZips(output, expanded, depth + 1, budget);
    }
  }
}
function expandChm(path: string, expanded: string[]): string | undefined {
  const output = extractionDirectory(path, expanded);
  const extractor = resolveChmExtractor();
  const args = chmExtractionArguments(extractor, output, path);
  try { execFileSync(extractor, args, { timeout: 120_000, stdio: "ignore", windowsHide: true }); return files(output).some((file) => /\.html?$/i.test(file)) ? output : undefined; }
  catch { return undefined; }
}

interface PreparedProductSource { root: string; inputFiles: string[]; expanded: string[]; warnings: string[]; containers:string[]; }

function imageRoot(file: string, root: string, expanded: string[]): string {
  let boundary = root;
  for (const item of expanded) {
    if (item.length > boundary.length && file.startsWith(item + sep)) boundary = item;
  }
  return boundary;
}

function openProductSource(source: string, expanded: string[]) {
  let root = resolve(source);
  if (lstatSync(root).isSymbolicLink()) throw new Error("Product source must not be a symbolic link");
  const budget = { bytes: 0, entries: 0 };
  if (statSync(root).isFile() && extname(root).toLowerCase() === ".zip") root = expandZip(root, expanded, budget);
  return { root, expanded, budget };
}

function prepareProductSource({ root, expanded, budget }: ReturnType<typeof openProductSource>) {
  expandNestedZips(root, expanded, 0, budget);
  const parsing = { pdfFiles: 0, chmArchives: 0, chmHtmlFiles: 0, zipArchives: expanded.length };
  const inputFiles = files(root);
  const warnings: string[] = [];
  const containers = inputFiles.filter(path => extname(path).toLowerCase() === ".chm");
  for (const path of containers) {
    const extracted = expandChm(path, expanded);
    if (!extracted) throw new Error("CHM extraction failed; configure RELAY_CHM_EXTRACTOR with 7zz or the native Windows help extractor");
    const extractedFiles = files(extracted);
    inputFiles.push(...extractedFiles);
    parsing.chmArchives++;
    parsing.chmHtmlFiles += extractedFiles.filter(file => /\.html?$/i.test(file)).length;
  }
  // A compiled help file is a container. Only its extracted topics are sources.
  return { root, inputFiles: inputFiles.filter(file => !/\.chm$/i.test(file)), expanded, warnings, parsing, containers };
}

async function withProductSource<T>(source: string, use: (input: ReturnType<typeof prepareProductSource>) => Promise<T>): Promise<T> {
  const expanded: string[] = [];
  try {
    return await use(prepareProductSource(openProductSource(source, expanded)));
  } finally {
    for (const path of expanded.reverse()) rmSync(path, { recursive: true, force: true });
  }
}

/** Expand the actual archive entry point before PDF parsing, then reuse the same persisted source identities. */
export async function importKnowledgeProductsAsync(store: KnowledgeStore, options: ProductDocumentImportOptions): Promise<ProductDocumentImportReport> {
  return withProductSource(options.root, async prepared => {
    const pdfText = new Map<string, { body: string; sourceHash: string }>();
    const { inputFiles, parsing } = prepared;
    for (const path of inputFiles.filter(path => extname(path).toLowerCase() === ".pdf")) {
      const bytes = readFileSync(path);
      const sourceHash = sha256(bytes);
      pdfText.set(path, { body: await parsePdfBytes(bytes), sourceHash });
      parsing.pdfFiles++;
    }
    return { ...importPreparedProducts(store, options, prepared.root, () => prepared, pdfText), parsing };
  });
}

function sourceOutlines(root:string, source:string, paths:string[], warn:(message:string)=>void, scannedBooks:Set<string>, version:string) {
  let bytes=0;
  return parseHelpOutlines(paths.filter(isOutlineScript).map(file=>({
    path:relative(root,file),
    read() {
      const size=statSync(file).size;
      if (size>8*1024*1024 || bytes+size>64*1024*1024) throw Error("TOC size limit exceeded");
      bytes+=size;
      return new TextDecoder("utf-8",{fatal:true}).decode(readFileSync(file));
    },
  })),warn,scannedBooks,resolve(source),version);
}

/** Source archives for pre-outline imports. Do not re-import documents,
 * execute CHM tools, touch images/embeddings or enqueue generation. */
export function backfillWikiOutline(store:KnowledgeStore, rootPath:string, version:string, apply=false) {
  const expanded:string[]=[];
  try {
    const {root,budget}=openProductSource(rootPath,expanded);
    expandNestedZips(root,expanded,0,budget);
    const paths=files(root), warnings:string[]=[];
    const scannedBooks=new Set<string>();
    const entries=sourceOutlines(root,rootPath,paths,message=>warnings.push(message),scannedBooks,version);
    if (!scannedBooks.size && !entries.size) throw Error(warnings.join("; ") || "No official outline found");
    // An HTML page may have been removed from a current book's menu or
    // listed under multiple parents. Match its bytes before dropping its link.
    const verified=new Map<string,SourceOutline|undefined>();
    const duplicates=new Set<string>();
    for (const path of paths) {
      if (!/\.html?$/i.test(path)) continue;
      const key=outlineSourcePath(relative(root,path)), entry=entries.get(key);
      const identity=sha256(readFileSync(path))+"|"+key;
      if (verified.has(identity)) duplicates.add(identity);
      verified.set(identity,entry);
    }
    const scan=store.db.transaction(()=>{
      const docs=store.db.prepare("SELECT p.id,p.source_path,p.source_sha256 FROM knowledge_product_documents p INDEXED BY idx_wiki_source_products "+
        "JOIN knowledge_documents d INDEXED BY idx_wiki_source_documents ON d.id=p.id "+
        "JOIN knowledge_product_classifications c ON c.document_id=p.id "+
        "WHERE d.kind='product_document' AND d.lifecycle IN ('approved','verified') AND c.classification='product' "+
        "AND d.source_sha256=p.source_sha256 AND p.version=?").all(version) as {id:string;source_path:string;source_sha256:string}[];
      // A shared relative path and identical bytes do not establish the
      // owner of reused help pages. Honor recorded archive provenance and
      // leave ambiguous matches untouched, even on the first backfill.
      // Unlike chapter grouping, backfill must retain the edition token.
      const archiveName=(path:string)=>outlineSourcePath(path).split("/").filter(Boolean).at(-1);
      const archive=archiveName(resolve(rootPath));
      if (!archive) throw Error("Missing source archive name");
      const history=new Map<string,Set<string>>();
      const runs=store.db.prepare("SELECT id,source_root FROM knowledge_ingest_runs WHERE source_root IS NOT NULL").all() as {id:string;source_root:string}[];
      const members=store.db.prepare("SELECT document_id FROM knowledge_product_document_items WHERE run_id=? AND document_id IS NOT NULL").pluck();
      const allowed=new Set(docs.map(doc=>doc.id));
      for (const run of runs) {
        const owner=archiveName(run.source_root);
        if (!owner) continue;
        for (const id of members.iterate(run.id) as Iterable<string>) {
          if (!allowed.has(id)) continue;
          if (!history.has(id)) history.set(id,new Set());
          history.get(id)!.add(owner);
        }
      }
      const candidates=new Map<string,string>();
      for (const doc of docs) {
        const owners=history.get(doc.id);
        if (!owners || owners.size!==1 || !owners.has(archive)) continue;
        const key=doc.source_sha256+"|"+outlineSourcePath(doc.source_path);
        if (candidates.has(key)) duplicates.add(key);
        candidates.set(key,doc.id);
      }
      const write=apply ? outlineWriter(store.db) : undefined;
      const previous=apply ? store.db.prepare("SELECT entry_json FROM knowledge_wiki_source_outline WHERE document_id=?").pluck() : undefined;
      let matched=0,changed=0,unlisted=0;
      for(const [key,id] of candidates) {
        if (!verified.has(key) || duplicates.has(key)) continue;
        const entry=verified.get(key);
        if (entry) matched++;
        else unlisted++;
        if (!write) continue;
        // A valid outer book might also link into a missing or corrupt
        // nested book. Don't transfer its existing links to the outer book.
        const old=previous?.get(id);
        if (typeof old==="string") {
          const oldBook=outlineBookKey(JSON.parse(old));
          const path=key.slice(key.indexOf("|")+1);
          if (!scannedBooks.has(oldBook) && !entries.ambiguous.get(path)?.has(oldBook) &&
              (!entry || outlineBookKey(entry)!==oldBook)) continue;
        }
        if (entry || old) changed+=write(id,entry);
      }
      return {version,applied:apply,matched,changed,unlisted,unmatched:docs.length-matched-unlisted,warnings};
    });
    return apply ? scan.immediate() : scan();
  } finally {
    for (const path of expanded.reverse()) rmSync(path,{recursive:true,force:true});
  }
}

// Extraction directories contain machine-specific hashes. Match the full
// logical archive path and digest, never just the topic number or basename.
const sourceKey = (path: string, sha: string) => sha + "|" + path.replaceAll("\\", "/").replace(/((?:\.zip|\.chm))\.expanded-[0-9a-f]{12}\//ig, "$1/");

function ragSourceWriter(store:KnowledgeStore) {
  return store.db.prepare(`INSERT INTO knowledge_product_rag_sources(document_id,source_sha256,body_sha256,content_key)
    SELECT d.id,d.source_sha256,?,? FROM knowledge_documents d WHERE d.id=? AND d.source_sha256=? AND d.body=? AND d.title=?
    ON CONFLICT(document_id) DO UPDATE SET source_sha256=excluded.source_sha256,body_sha256=excluded.body_sha256,
      content_key=excluded.content_key WHERE content_key<>excluded.content_key OR body_sha256<>excluded.body_sha256 OR source_sha256<>excluded.source_sha256`);
}

/** Offline only. Recompute from the original archive and prove that the local
 * body is still the output of its own parser. Never import caller-supplied keys. */
export async function backfillProductContent(store:KnowledgeStore, rootPath:string, version:string, apply=false) {
  return withProductSource(rootPath,async ({root,inputFiles}) => {
    const docs = store.db.prepare(`SELECT p.id,p.source_path,p.source_sha256,p.parser_version,d.title
      FROM knowledge_product_documents p JOIN knowledge_documents d ON p.id=d.id AND d.source_sha256=p.source_sha256
      JOIN knowledge_product_classifications c ON c.document_id=d.id AND c.classification='product'
      WHERE p.version=? AND d.samplemanager_version=p.version AND d.kind='product_document' AND d.lifecycle IN ('approved','verified')
      AND d.project_id IS NULL AND d.environment IS NULL`).all(version) as Array<{
        id:string;source_path:string;source_sha256:string;parser_version:string;title:string;
      }>;
    const bySource = new Map<string,typeof docs[number]|null>();
    for (const doc of docs) {
      const key = sourceKey(doc.source_path,doc.source_sha256);
      bySource.set(key,bySource.has(key) ? null : doc);
    }
    const verify = store.db.prepare("SELECT 1 FROM knowledge_documents WHERE id=? AND source_sha256=? AND body=? AND title=?");
    const write = ragSourceWriter(store);
    const summary = { version,applied:apply,matched:0,changed:0,unmatched:0,unverified:0 };
    for (const path of inputFiles.filter(path => /\.(?:html?|md|markdown)$/i.test(path))) {
      const raw = readFileSync(path), sourceSha = sha256(raw), sourcePath = relative(root,path);
      const doc = bySource.get(sourceKey(sourcePath,sourceSha));
      if (!doc) { summary.unmatched++; continue; }
      const html = /\.html?$/i.test(path) ? raw.toString("utf8") : undefined;
      if (html && !["html-2",HTML_PARSER_VERSION].includes(doc.parser_version)) { summary.unverified++; continue; }
      const parsed = html !== undefined && doc.parser_version === HTML_PARSER_VERSION ? parseHelpHtml(html) : undefined;
      let body = html === undefined ? raw.toString("utf8") : parsed?.text ?? legacyHtmlBody(html);
      // Some html-3 originals predate separator cleanup. Prove the stored
      // extraction exactly and preserve its existing chunks and receipts.
      if (html && doc.parser_version === HTML_PARSER_VERSION && /\.chm\.expanded-[a-f0-9]{12}[\\/]/i.test(path) &&
          !verify.get(doc.id,sourceSha,body,doc.title)) {
        try { body = cleanChmText(body,raw); }
        catch { summary.unverified++; continue; }
      }
      // html-2 inferred the title from the first heading, meta or basename.
      // Use the same title derivation as the original import for each parser.
      const title = infer(sourcePath,body,undefined,undefined,undefined,html,parsed).title;
      if (title !== doc.title || !verify.get(doc.id,sourceSha,body,title)) { summary.unverified++; continue; }
      const bodySha = sha256(body);
      const key = productContentKey({title:doc.title,sourcePath,html,sourceSha,bodySha});
      summary.matched++;
      if (apply) summary.changed += write.run(bodySha,key,doc.id,sourceSha,body,doc.title).changes;
    }
    return summary;
  });
}

type ImageBackfillOptions = { root: string; apply?: boolean; progress?: (processed: number, total: number) => void;
  onPageError?: (path: string, error: unknown) => void } & (
  { version: string } |
  { runId: string; checkPlan: (documentId: string, fingerprint: string) => void; progress: (processed: number, total: number) => void }
);

/** The CLI matches a version. The Web action can only touch members of one recorded batch. */
export async function backfillProductImages(store: KnowledgeStore, options: ImageBackfillOptions) {
  return withProductSource(options.root, async ({ root, inputFiles, expanded }) => {
    const summary = { applied: !!options.apply, matched: 0, unmatched: 0, existing: 0, linked: 0, skipped: 0, failed: 0 };
    // Nested extraction names contain a digest of the absolute path on the original host.
    const bySource = new Map<string, { id: string; parser_version: string } | null>();
    const candidates = store.db.prepare(
      "SELECT p.id,p.source_path,p.source_sha256,p.parser_version FROM knowledge_product_documents p JOIN knowledge_documents d ON d.id=p.id " +
      ("runId" in options ? "JOIN knowledge_product_document_items i ON i.document_id=p.id AND i.source_sha256=p.source_sha256 AND i.relative_path=p.source_path " : "") +
      "JOIN knowledge_product_classifications c ON c.document_id=d.id WHERE c.classification='product' AND d.kind='product_document' " +
      "AND d.lifecycle IN ('approved','verified') AND d.source_sha256=p.source_sha256 AND " +
      ("runId" in options ? "i.run_id=?" : "p.version=?")
    ).all("runId" in options ? options.runId : options.version) as { id: string; source_path: string; source_sha256: string; parser_version: string }[];
    for (const doc of candidates) {
      const key = sourceKey(doc.source_path, doc.source_sha256);
      bySource.set(key, bySource.has(key) ? null : doc);
    }
    const exists = store.db.prepare("SELECT 1 FROM knowledge_product_images WHERE document_id=? LIMIT 1");
    const pages = inputFiles.filter(file => /\.(html?|md|markdown)$/i.test(file));
    for (const [index, file] of pages.entries()) {
      if (index % 50 === 0) options.progress?.(index, pages.length);
      try {
        const raw = readFileSync(file), sourceSha = sha256(raw);
        const matched = bySource.get(sourceKey(relative(root, file), sourceSha));
        if (!matched) { summary.unmatched++; continue; }
        const documentId = matched.id;
        const existing = exists.get(documentId);
        if (existing && !("runId" in options)) { summary.existing++; continue; }
        const text = raw.toString("utf8"), html = /\.html?$/i.test(file);
        const legacyHtml = html && matched.parser_version === "html-2" ? text : undefined;
        const body = legacyHtml !== undefined ? legacyHtmlBody(legacyHtml) : html ? parseHelpHtml(text).text : text;
        const images = refreshProductImages(store, { documentId, root: imageRoot(file, root, expanded), file, body, sourceSha, legacyHtml,
          backfill: options.apply ? "apply" : "dry-run", checkPlan: "runId" in options ? options.checkPlan : undefined });
        if (existing && !images.linked) summary.existing++;
        else summary.matched++;
        summary.linked += images.linked;
        summary.skipped += images.skipped;
      } catch (error) { summary.failed++; options.onPageError?.(relative(root, file), error); }
    }
    options.progress?.(pages.length, pages.length);
    return summary;
  });
}

export function importKnowledgeProducts(store: KnowledgeStore, options: ProductDocumentImportOptions): ProductDocumentImportReport {
  const expanded: string[] = [];
  try {
    const source = openProductSource(options.root, expanded);
    return importPreparedProducts(store, options, source.root, () => prepareProductSource(source));
  } finally {
    for (const path of expanded.reverse()) rmSync(path, { recursive: true, force: true });
  }
}

function importPreparedProducts(store: KnowledgeStore, options: ProductDocumentImportOptions, root: string, prepare: () => PreparedProductSource,
    pdfText?: Map<string, { body: string; sourceHash: string }>): ProductDocumentImportReport {
  const loaded = loadManifest(root, options.manifestPath ? resolve(root, options.manifestPath) : undefined);
  const base = { ...loaded.defaults, ...options };
  if (!options.sampleManagerVersion) base.sampleManagerVersion = loaded.defaults.sampleManagerVersion ?? "";
  const runId = `product-docs-${sha256(JSON.stringify({ root, product: base.product, version: base.sampleManagerVersion, solution: base.solution, module: base.module, language: base.language, authority: base.authority, family: base.documentFamilyId, idempotencyKey: options.idempotencyKey ?? null })).slice(0, 20)}`;
  const now = new Date().toISOString();
  const report: ProductDocumentImportReport = { runId, status: "queued", imported: 0, updated: 0, unchanged: 0, deprecated: 0, failed: 0, warnings: [], errors: [], documents: [], items: [] };
  const hasBatchTables = Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge_product_document_items'").get());
  const hasIdempotencyColumn = hasColumn(store, "knowledge_ingest_runs", "operation_idempotency_key");
  const existingRun = options.idempotencyKey && hasIdempotencyColumn ? store.db.prepare("SELECT id,status,imported,skipped,failed,error,batch_metadata_json FROM knowledge_ingest_runs WHERE operation_idempotency_key = ?").get(options.idempotencyKey) as Record<string, unknown> | undefined : undefined;
  if (existingRun) report.imageUsage = (safeJson(existingRun.batch_metadata_json, {}) as {imageUsage?: ImageUsage}).imageUsage;
  if (existingRun) return { ...report, runId: String(existingRun.id), status: String(existingRun.status) as ProductDocumentImportReport["status"], imported: Number(existingRun.imported ?? 0), unchanged: Number(existingRun.skipped ?? 0), failed: Number(existingRun.failed ?? 0), errors: safeJson(existingRun.error, []) as ProductDocumentImportReport["errors"] };
  const batchMeta = JSON.stringify({ product: base.product, sampleManagerVersion: base.sampleManagerVersion, solution: base.solution, module: base.module, language: base.language, authority: base.authority, documentFamilyId: base.documentFamilyId, manifestPath: options.manifestPath, classification:options.classification, sourceProjectId:options.sourceProjectId });
  if (hasIdempotencyColumn && hasColumn(store, "knowledge_ingest_runs", "batch_metadata_json") && hasColumn(store, "knowledge_ingest_runs", "source_root") && hasColumn(store, "knowledge_ingest_runs", "source_commit")) store.db.prepare("INSERT OR IGNORE INTO knowledge_ingest_runs(id,source_locator,status,started_at,operation_idempotency_key,batch_metadata_json,source_root,source_commit) VALUES (?,?,?,?,?,?,?,?)").run(runId, `product-docs:${options.root}`, "queued", now, options.idempotencyKey ?? null, batchMeta, options.root, options.sourceCommit ?? null);
  else store.db.prepare("INSERT OR IGNORE INTO knowledge_ingest_runs(id,source_locator,status,started_at) VALUES (?,?,?,?)").run(runId, `product-docs:${options.root}`, "queued", now);
  store.db.prepare("UPDATE knowledge_ingest_runs SET status=? WHERE id=?").run("running", runId); report.status = "running";
  const sourceHashes: string[] = [];
  try {
    if (!base.sampleManagerVersion) throw new Error("sampleManagerVersion is required (or provide it in manifest.yaml)");
    // Synchronous imports record nested archive errors on the existing ingest run.
    const { inputFiles: filesToImport, expanded: imageRoots, warnings, containers } = prepare();
    const inputFiles=filesToImport.filter(file=>!isOutlineScript(file));
    if (!pdfText && inputFiles.some(file => /\.pdf$/i.test(file))) throw new Error("Use importKnowledgeProductsAsync for PDF sources");
    const usage = options.classification === "project" || !inputFiles.some(file => /\.(?:html?|md|markdown)$/i.test(file))
      ? undefined : imageUsageTracker(store);
    if (usage) report.imageUsage = usage.result;
    const scannedBooks=new Set<string>();
    const incomplete:string[]=[];
    const outline=sourceOutlines(root,options.root,filesToImport,message=>incomplete.push(message),scannedBooks,base.sampleManagerVersion);
    report.warnings.push(...incomplete);
    // A missing or unrecognized index cannot authorize removing an
    // unchanged document's mapping. Reconcile only verified books.
    const oldOutline=store.db.prepare("SELECT entry_json FROM knowledge_wiki_source_outline WHERE document_id=?").pluck();
    const writeOutline=outlineWriter(store.db);
    const rememberContent = ragSourceWriter(store);
    report.warnings.push(...warnings);
    global.gc?.();
    store.db.exec("CREATE INDEX IF NOT EXISTS idx_knowledge_topics_lower_title ON knowledge_topics(lower(canonical_title))");
    store.db.exec("CREATE INDEX IF NOT EXISTS idx_product_binding_source ON knowledge_product_document_bindings(product_version,source_path,document_id)");
    let processed = 0;
    const progress = (currentFile?: string) => {
      store.db.prepare("UPDATE knowledge_ingest_runs SET imported=?,skipped=? WHERE id=?").run(report.imported + report.updated, report.unchanged, runId);
      options.onProgress?.({ runId, processed, total: inputFiles.length, imported: report.imported + report.updated, unchanged: report.unchanged, currentFile });
    };
    progress();
    for (const path of inputFiles) {
      if (processed % 100 === 0) progress(relative(root, path));
      processed++;
      const relativePath = relative(root, path).replaceAll("\\", "/");
      const rule = matchRule(relativePath, loaded.rules) ?? {};
      const local = { ...base, ...rule };
      const raw = readFileSync(path);
      const ext = extname(path).toLowerCase();
      const htmlParsed = ext === ".html" || ext === ".htm" ? parseHelpHtml(raw.toString("utf8")) : undefined;

      const sourceHash = sha256(raw);
      const pdf = pdfText?.get(path);
      if (ext === ".pdf" && (!pdf || pdf.sourceHash !== sourceHash)) throw new Error("PDF changed after extraction");
      let historicalChm: string | undefined;
      if (htmlParsed && /\.chm\.expanded-[a-f0-9]{12}[\\/]/i.test(path)) {
        const original = htmlParsed.text;
        htmlParsed.text = cleanChmText(htmlParsed.text,raw);
        if (original !== htmlParsed.text) historicalChm = original;
        const issue = productTextIssue(htmlParsed.text);
        if (issue) throw new Error("Invalid CHM topic: " + issue);
      }
      const body = pdf?.body ?? htmlParsed?.text ?? raw.toString("utf8");
      const parserVersion = pdf ? PDF_PARSER_VERSION : HTML_PARSER_VERSION;
      sourceHashes.push(`${relativePath}:${sourceHash}`);
      const parsed = infer(relativePath, body, local.documentFamilyId, local.documentType, local.module, ext === ".html" || ext === ".htm" ? raw.toString("utf8") : undefined, htmlParsed);
      const version = String(local.sampleManagerVersion);
      // Older imports included version directory names in inferred PDF families.
      // Resolve by exact path, version, raw bytes and scope before deriving the ID.
      let familyId = parsed.familyId;
      if (pdf && !local.documentFamilyId) {
        const matches = (store.db.prepare("SELECT id,document_family_id FROM knowledge_product_documents WHERE version=? AND source_path=? AND source_sha256=?")
          .all(version, relativePath, sourceHash) as Array<{id:string;document_family_id:string}>)
          .filter(row => sameImportScope(store, row.id, options));
        if (matches.length > 1) throw new Error("Ambiguous PDF source identity");
        if (matches.length === 1) familyId = matches[0].document_family_id;
      }
      // Code case, indentation, string whitespace and structural Markdown are
      // part of content identity. Parser generations must never share a cache
      // entry merely because the old text-only normalizer collapsed them.
      const normalizedContentSha256 = sha256(parsed.body);
      const contentKey = productContentKey({ title: parsed.title, sourcePath: relativePath, html: htmlParsed && raw.toString("utf8"),
        sourceSha: sourceHash, bodySha: normalizedContentSha256 });
      const proposedRevisionId = `product-revision-${sha256(`${parserVersion}\0${normalizedContentSha256}`).slice(0, 32)}`;
      const scopeKey=options.classification === "project" ? `\0project:${options.sourceProjectId ?? ""}` : "";
      if(options.classification === "project" && !options.sourceProjectId) throw new Error("Project material requires a source project");
      const id = `product-document-${sha256(`${familyId}\0${version}\0${relativePath}\0${sourceHash}${htmlParsed?`\0${HTML_PARSER_VERSION}`:""}${scopeKey}`).slice(0, 32)}`;
      const graphInput = {
        documentId: id,
        title: parsed.title,
        body: parsed.body,
        metadata: { stableIdentifiers: parsed.stableIdentifiers, links: htmlParsed?.links ?? [], references: htmlParsed?.links ?? [] },
        sourceLocator: `product-doc:${relativePath}`,
        sourceSha256: sourceHash,
        product: local.product,
        productVersion: version,
        solution: local.solution,
        module: parsed.module ?? local.module,
      };
      let priorDocumentId: string | undefined;
      // Resolve the legacy row and FTS keys before taking SQLite's writer lock.
      // A changed document must still pass the source and body checks below.
      const priorPdf = pdf && store.db.prepare(`SELECT d.body,p.metadata_json FROM knowledge_documents d
        JOIN knowledge_product_documents p ON p.id=d.id AND p.source_sha256=d.source_sha256
        WHERE d.id=? AND d.kind='product_document' AND d.source_sha256=? AND p.source_path=? AND p.version=?`)
        .get(id, sourceHash, relativePath, version) as { body: string; metadata_json: string } | undefined;
      const replacePdfBody = priorPdf && priorPdf.body !== body &&
        (safeJson(priorPdf.metadata_json, {}) as Record<string, unknown>).pdfExtraction !== "pdf-parse" &&
        priorPdf.body === legacyPdfBody(raw) ? store.prepareProductBodyReplacement(id, priorPdf.body) : undefined;
      const persistSource = () => {
      store.db.prepare(`INSERT INTO knowledge_product_revisions(id,normalized_content_sha256,raw_sha256,title,body,sections_json,parser_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(normalized_content_sha256,parser_version) DO UPDATE SET updated_at=excluded.updated_at`).run(proposedRevisionId, normalizedContentSha256, sourceHash, parsed.title, parsed.body, JSON.stringify(parsed.sections), parserVersion, now, now);
      // Restored or seeded revisions may have an earlier ID for these exact
      // bytes. Reference the persisted identity rather than the proposed ID.
      const revisionId = (store.db.prepare("SELECT id FROM knowledge_product_revisions WHERE normalized_content_sha256=? AND parser_version=?").get(normalizedContentSha256, parserVersion) as {id:string}).id;
      const existing = store.db.prepare("SELECT source_sha256 FROM knowledge_product_documents WHERE id = ?").get(id) as { source_sha256?: string } | undefined;
      if (existing) {
        if (options.classification && !sameImportScope(store,id,options)) throw new Error("Existing document belongs to a different access scope; review it before importing");
        advanceCurrentProductBinding(store, id, familyId, version, relativePath, now,options);
        // Re-run native extraction for legacy PDF rows without changing their
        // source identity, review state or access scope. Only replace output
        // that is still exactly the old fallback; preserve authored corrections.
        if (pdf) {
          const current = store.db.prepare(`SELECT d.body,d.source_sha256,p.metadata_json,p.parser_version,p.revision_id,p.normalized_content_sha256,p.engine_external_document_id
            FROM knowledge_documents d JOIN knowledge_product_documents p ON p.id=d.id
            WHERE d.id=? AND d.kind='product_document' AND p.source_path=? AND p.version=?`).get(id, relativePath, version) as Record<string, unknown> | undefined;
          if (!current || current.source_sha256 !== sourceHash || existing.source_sha256 !== sourceHash) throw new Error("PDF source identity changed");
          const oldMetadata = safeJson(current.metadata_json, {}) as Record<string, unknown>;
          // Older native imports used an HTML revision label even if their
          // extracted PDF text was correct. Upgrade that proof without an FTS rewrite.
          const sameText = current.body === body;
          const staleRevision = current.parser_version !== parserVersion || current.revision_id !== revisionId ||
            current.normalized_content_sha256 !== normalizedContentSha256 || oldMetadata.pdfExtraction !== "pdf-parse" ||
            oldMetadata.parserVersion !== parserVersion || oldMetadata.normalizedContentSha256 !== normalizedContentSha256;
          const repair = !sameText && oldMetadata.pdfExtraction !== "pdf-parse" ? replacePdfBody : undefined;
          if ((sameText && staleRevision) || repair) {
            repair?.(body, now);
            const metadata: Record<string, unknown> = { ...oldMetadata, normalizedContentSha256, parserVersion, pdfExtraction: "pdf-parse" };
            if (!sameText) delete metadata.engineAcceptance;
            store.db.prepare("UPDATE knowledge_product_documents SET revision_id=?,normalized_content_sha256=?,parser_version=?,sections_json=?,metadata_json=?,updated_at=? WHERE id=?")
              .run(revisionId, normalizedContentSha256, parserVersion, JSON.stringify(parsed.sections), JSON.stringify(metadata), now, id);
            if (repair && (current.engine_external_document_id || store.db.prepare("SELECT 1 FROM knowledge_migration_documents WHERE local_document_id=?").get(id))) {
              invalidateEngineProductMappings(store, [id], now);
            }
            report.updated++; report.documents.push(id); report.items.push({ path: relativePath, id, status: "updated" });
            if (hasBatchTables) store.db.prepare("INSERT OR REPLACE INTO knowledge_product_document_items(id,run_id,relative_path,document_id,status,source_sha256,metadata_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)").run(`${runId}:${relativePath}`, runId, relativePath, id, "updated", sourceHash, JSON.stringify(metadata), now, now);
            return;
          } else if (current.body !== body) {
            // Later graph maintenance must not replace a reviewed correction
            // with freshly parsed text that was intentionally not persisted.
            graphInput.body = String(current.body);
          }
        }
        report.unchanged++; report.documents.push(id); report.items.push({ path: relativePath, id, status: "unchanged" });
        if (hasBatchTables) store.db.prepare("INSERT OR IGNORE INTO knowledge_product_document_items(id,run_id,relative_path,document_id,status,source_sha256,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)")
          .run(`${runId}:${relativePath}`, runId, relativePath, id, "unchanged", sourceHash, now, now);
        return;
      }
      const prior = (store.db.prepare("SELECT d.id,d.lifecycle FROM knowledge_documents d JOIN knowledge_product_documents p ON p.id=d.id WHERE p.document_family_id=? AND p.version=? AND p.source_path=? AND d.id<>? ORDER BY d.updated_at DESC").all(familyId,version,relativePath,id) as Array<{id:string;lifecycle:string}>).find(row=>sameImportScope(store,row.id,options));
      const createdAt = now;
      store.upsertDocument({ id, kind: "product_document", title: parsed.title, body, lifecycle: "approved", projectNameSnapshot: local.product, sampleManagerVersion: version, solution: local.solution, module: parsed.module, visibility: "global", scopeType: "version", scopeKey: version, locator: `product-doc:${relativePath}`, commit: options.sourceCommit, sha256: sourceHash, createdAt, updatedAt: createdAt });
      const metadata = { confidence: parsed.confidence, reasons: parsed.reasons, module: parsed.module, sourceFormat: htmlParsed?.sourceFormat ?? parsed.sourceFormat, sourcePath: relativePath, sourceHash, normalizedContentSha256, parserVersion, ...(pdf ? { pdfExtraction: "pdf-parse" } : {}), stableIdentifiers: parsed.stableIdentifiers, links: htmlParsed?.links ?? [], images: htmlParsed?.images ?? [], tocEntries: [], manifestRule: rule };
      store.db.prepare(`INSERT INTO knowledge_product_documents(id,document_family_id,document_type,language,authority,source_path,source_sha256,version,sections_json,metadata_json,revision_id,topic_group_id,normalized_content_sha256,parser_version,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET normalized_content_sha256=excluded.normalized_content_sha256,parser_version=excluded.parser_version,updated_at=excluded.updated_at`).run(id, familyId, parsed.documentType, local.language ?? "en", local.authority ?? "official", relativePath, sourceHash, version, JSON.stringify(parsed.sections), JSON.stringify(metadata), revisionId, `family:${familyId}`, normalizedContentSha256, parserVersion, createdAt, createdAt);
      if (!advanceCurrentProductBinding(store, id, familyId, version, relativePath, now,options)) {
        // A document family is the compatibility identity used by the first
        // generation importer. Keep it as the fallback topic identity while
        // allowing later stable-ID matching to merge families safely.
        const titleKey = parsed.title.toLowerCase().replace(/\s+/g, " ").trim();
        const titleMatch = store.db.prepare("SELECT id,canonical_key FROM knowledge_topics WHERE lower(canonical_title)=? LIMIT 1").get(titleKey) as { id?: string; canonical_key?: string } | undefined;
        const topicId = titleMatch?.id ?? `topic-${sha256(`product:${familyId}`).slice(0, 24)}`;
        const canonicalKey = titleMatch?.canonical_key ?? `product:${familyId}`;
        store.db.prepare(`INSERT INTO knowledge_topics(id,canonical_key,canonical_title,kind,domain,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?) ON CONFLICT(canonical_key) DO UPDATE SET canonical_title=excluded.canonical_title,updated_at=excluded.updated_at`)
          .run(topicId, canonicalKey, parsed.title, "product_document", "product", createdAt, createdAt);
        const persistedTopic = store.db.prepare("SELECT id FROM knowledge_topics WHERE canonical_key = ?").get(canonicalKey) as { id?: string } | undefined;
        const bindingTopicId = String(persistedTopic?.id ?? topicId);
        const matchConfidence = titleMatch ? 0.78 : (local.documentFamilyId ? 0.95 : 0.7);
        store.db.prepare(`INSERT OR IGNORE INTO knowledge_product_document_bindings
          (id,topic_id,document_id,product,product_version,source_path,match_method,match_confidence,status,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
          .run(`binding-${sha256(`${bindingTopicId}\0${version}\0${id}`).slice(0, 24)}`, bindingTopicId, id, local.product ?? null, version, relativePath, titleMatch ? "title_module" : "family_id", matchConfidence, matchConfidence < 0.8 ? "pending_review" : "active", createdAt, createdAt);
        store.db.prepare("UPDATE knowledge_product_documents SET topic_group_id=?,updated_at=? WHERE id=?").run(bindingTopicId, createdAt, id);
      }
      if (prior?.id) { priorDocumentId = prior.id; store.db.prepare("UPDATE knowledge_documents SET lifecycle='deprecated',updated_at=? WHERE id=? AND lifecycle<>'deprecated'").run(now, prior.id); report.deprecated++; }
      if (prior?.id) report.updated++; else report.imported++;
      report.documents.push(id); report.items.push({ path: relativePath, id, status: prior?.id ? "updated" : "imported" });
      if (hasBatchTables) store.db.prepare("INSERT OR REPLACE INTO knowledge_product_document_items(id,run_id,relative_path,document_id,status,source_sha256,metadata_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)").run(`${runId}:${relativePath}`, runId, relativePath, id, prior?.id ? "updated" : "imported", sourceHash, JSON.stringify(metadata), now, now);
      };
      store.db.transaction(() => {
        persistSource();
        if (historicalChm && store.db.prepare(`SELECT 1 FROM knowledge_documents d JOIN knowledge_product_documents p ON p.id=d.id
            WHERE d.id=? AND d.body=? AND p.parser_version=? AND d.source_sha256=? AND p.source_sha256=d.source_sha256`)
            .get(id,historicalChm,HTML_PARSER_VERSION,sourceHash)) {
          const originalSha = sha256(historicalChm);
          const originalKey = productContentKey({title:parsed.title,sourcePath:relativePath,html:raw.toString("utf8"),
            sourceSha:sourceHash,bodySha:originalSha});
          rememberContent.run(originalSha,originalKey,id,sourceHash,historicalChm,parsed.title);
          graphInput.body = historicalChm;
          return;
        }
        rememberContent.run(normalizedContentSha256, contentKey, id, sourceHash, body, parsed.title);
      })();
      // Unchanged HTML can move in the publisher's table of contents.
      if (htmlParsed) {
        const targetPath=outlineSourcePath(relativePath);
        const entry=outline.get(targetPath);
        const old=oldOutline.get(id);
        const book=typeof old==="string" ? outlineBookKey(JSON.parse(old)) : undefined;
        if (!book || scannedBooks.has(book) || outline.ambiguous.get(targetPath)?.has(book) ||
            (entry && outlineBookKey(entry)===book)) writeOutline(id,entry);
      }
      // Also run on unchanged documents. Sibling images can change independently
      // of the HTML digest, including on a re-import of pre-image documents.
      if (options.classification !== "project" && (htmlParsed || ext === ".md" || ext === ".markdown")) {
        try {
          const images = refreshProductImages(store, { documentId: id, root: imageRoot(path, root, imageRoots), file: path, body:graphInput.body, sourceSha: sourceHash,
            onStored: figures => usage?.record(familyId, relativePath, local.language ?? "en", version, figures) });
          report.images ??= { linked: 0, skipped: 0 };
          report.images.linked += images.linked;
          report.images.skipped += images.skipped;
        } catch { report.warnings.push(`Could not refresh product images for ${relativePath}`); }
      }
      try { persistProductGraph(store, extractProductGraph(graphInput)); }
      catch (error) { report.warnings.push(`Product graph extraction skipped for ${relativePath}: ${error instanceof Error ? error.message : String(error)}`); }
      if (priorDocumentId) invalidateEngineProductMappings(store, [priorDocumentId], now);
    }
    // Only after successful extraction and topic import retire an exact legacy
    // archive stub in this scope. Keep edited documents and other editions.
    for (const container of containers) {
      const path = relative(root,container).replaceAll("\\","/");
      const version = matchRule(path,loaded.rules)?.sampleManagerVersion ?? base.sampleManagerVersion;
      const raw = readFileSync(container), digest = sha256(raw);
      const placeholder = `[CHM archive: ${raw.length} bytes; extraction is staged for the CHM parser]`;
      store.db.transaction(() => {
        const rows = store.db.prepare(`SELECT d.id,p.source_path FROM knowledge_documents d
          JOIN knowledge_product_documents p ON p.id=d.id AND p.source_sha256=d.source_sha256
          WHERE p.version=? AND d.samplemanager_version=p.version AND d.kind='product_document'
            AND d.lifecycle IN ('approved','verified') AND d.source_sha256=? AND d.body=?`)
          .all(version,digest,placeholder) as {id:string;source_path:string}[];
        for (const old of rows) {
          if (sourceKey(old.source_path,digest)!==sourceKey(path,digest) || !sameImportScope(store,old.id,options)) continue;
          store.db.prepare("UPDATE knowledge_documents SET lifecycle='deprecated',updated_at=? WHERE id=?").run(now,old.id);
          invalidateEngineProductMappings(store,[old.id],now);
          report.deprecated++;
        }
      }).immediate();
    }
    progress();
    report.status = report.failed ? (report.imported || report.updated ? "partial" : "failed") : "succeeded";
  } catch (error) {
    report.failed++; report.status = "failed"; const message = error instanceof Error ? error.message : String(error); report.errors.push({ path: options.root, error: message }); report.warnings.push(message);
  } finally {
    const aggregateSourceHash = sourceHashes.length ? sha256(sourceHashes.sort().join("\n")) : null;
    if (report.imageUsage && hasColumn(store, "knowledge_ingest_runs", "batch_metadata_json")) {
      store.db.prepare("UPDATE knowledge_ingest_runs SET batch_metadata_json=json_set(COALESCE(batch_metadata_json,'{}'),'$.imageUsage',json(?)) WHERE id=?")
        .run(JSON.stringify(report.imageUsage), runId);
    }
    if (hasColumn(store, "knowledge_ingest_runs", "source_sha256")) store.db.prepare("UPDATE knowledge_ingest_runs SET status=?,imported=?,skipped=?,failed=?,finished_at=?,error=?,source_sha256=COALESCE(?,source_sha256) WHERE id=?").run(report.status, report.imported + report.updated, report.unchanged, report.failed, new Date().toISOString(), report.errors.length ? JSON.stringify(report.errors) : report.warnings.length ? JSON.stringify(report.warnings) : null, aggregateSourceHash, runId);
    else store.db.prepare("UPDATE knowledge_ingest_runs SET status=?,imported=?,skipped=?,failed=?,finished_at=?,error=? WHERE id=?").run(report.status, report.imported + report.updated, report.unchanged, report.failed, new Date().toISOString(), report.errors.length ? JSON.stringify(report.errors) : report.warnings.length ? JSON.stringify(report.warnings) : null, runId);
  }
  return report;
}

export interface ProductDocumentSearchScope { projectId?: string; environment?: string; }
export interface ProductDocumentSearchRequest { query?: string; sampleManagerVersion?: string; product?: string; solution?: string; module?: string; documentType?: string; language?: string; authority?: string; limit?: number; includeDeprecated?: boolean; scope?: ProductDocumentSearchScope; allowedDocumentIds?:string[]; }
export function searchKnowledgeProducts(store: KnowledgeStore, request: ProductDocumentSearchRequest): Array<Record<string, unknown>> {
  if (request.query?.trim() && !store.db.inTransaction) return store.db.transaction(() => searchKnowledgeProducts(store,request))();
  const conditions = ["d.kind='product_document'"]; const params: Record<string, unknown> = {};
  if (request.allowedDocumentIds) {
    conditions.push("d.id IN (SELECT value FROM json_each(@allowedDocumentIds))");
    params.allowedDocumentIds=JSON.stringify(request.allowedDocumentIds);
  }
  if (request.scope) {
    const projectId = request.scope.projectId ?? null, environment = request.scope.environment ?? null;
    if (projectId === null) conditions.push("d.project_id IS NULL", "d.environment IS NULL");
    else {
      conditions.push("((d.project_id IS @scopeProject AND d.environment IS @scopeEnvironment) OR (d.project_id IS NULL AND d.environment IS NULL))");
      params.scopeProject = projectId; params.scopeEnvironment = environment;
    }
  }
  const filters: Array<[string, string, string]> = [["d.samplemanager_version", "sampleManagerVersion", "version"], ["d.project_name_snapshot", "product", "product"], ["d.solution", "solution", "solution"], ["d.module", "module", "module"], ["p.document_type", "documentType", "documentType"], ["p.language", "language", "language"], ["p.authority", "authority", "authority"]];
  for (const [column, key] of filters) { const value = request[key as keyof ProductDocumentSearchRequest]; if (value) { conditions.push(`${column}=@${key}`); params[key] = value; } }
  conditions.push(request.includeDeprecated ? "d.lifecycle IN ('approved','verified','deprecated')" : "d.lifecycle IN ('approved','verified')");
  const limit = Math.max(1, Math.min(500, Math.trunc(request.limit ?? 50)));
  let rows: Array<Record<string, unknown>> = [];
  if (request.query?.trim()) {
    const tokens = request.query.trim().split(/\s+/).filter(Boolean).slice(0, 24).map((value) => `"${value.replaceAll('"', '""')}"`);
    params.match = tokens.join(" OR ");
    // Group lightweight authorized matches before limiting. Hydrate sections
    // and produce snippets only for the winning row of each returned source.
    type Candidate = {id:string;match_rowid?:number;rank:number;position:number};
    const compare = routeProductSearchIntent({query:request.query}).intent === "version_comparison";
    // Only aggregate small IDs and scores. Even a very broad search sends
    // at most the winning groups (with every matching edition) to JS.
    const groups = (sql:string) => {
      const selected = store.db.prepare(`WITH best AS (${sql})
        SELECT json_group_array(json_object('id',best.id,'match_rowid',best.match_rowid,'rank',best.rank,'position',best.position)) AS members
        FROM best LEFT JOIN ${liveProductSources} s ON s.document_id=best.id
        GROUP BY ${compare ? "best.id" : "COALESCE(s.content_key,best.id),s.product,s.language,s.authority,s.solution,s.module"}
        ORDER BY MIN(best.position),MIN(best.id) LIMIT ${limit}`).all(params) as {members:string}[];
      return selected.flatMap(group => JSON.parse(group.members) as Candidate[]);
    };
    let candidates:Candidate[];
    let useFts = true;
    try {
      // SQLite takes bare columns from the row holding the single MIN.
      // The rowid and score therefore refer to the very same matching chunk.
      candidates = groups(`SELECT id,match_rowid,rank,rank AS position FROM (
        SELECT d.id,knowledge_fts.rowid AS match_rowid,MIN(knowledge_fts.rank) AS rank
        FROM knowledge_fts JOIN knowledge_documents d ON d.id=knowledge_fts.document_id
        JOIN knowledge_product_documents p ON p.id=d.id
        WHERE knowledge_fts MATCH @match AND ${conditions.join(" AND ")}
        GROUP BY d.id)`);
    } catch {
      useFts = false;
      const likeTerms = request.query.trim().split(/\s+/).filter(Boolean).slice(0, 8);
      const like = likeTerms.map((_, index) => `(lower(d.title) LIKE @like${index} OR lower(d.body) LIKE @like${index})`).join(" OR ");
      likeTerms.forEach((term, index) => { params[`like${index}`] = `%${term.toLowerCase()}%`; });
      candidates = like ? groups(`SELECT d.id,NULL AS match_rowid,0 AS rank,-julianday(d.updated_at) AS position
        FROM knowledge_documents d JOIN knowledge_product_documents p ON p.id=d.id
        WHERE (${like}) AND ${conditions.join(" AND ")}`) : [];
    }
    // A same-version ambiguity prevents collapse. Rank those documents by
    // their own scores, never by the position of another member of the group.
    const positions = new Map(candidates.map(c=>[c.id,c.position]));
    const selected = distinctProductEditions(store,candidates,c => c.id,request.query).map(c => {
      const position = c.versionSources?.reduce((p,s)=>Math.min(p,positions.get(s.documentId) ?? p),c.position) ?? c.position;
      return {...c,position};
    }).sort((a,b)=>a.position-b.position || a.id.localeCompare(b.id)).slice(0,limit);
    const snippet = useFts ? `(SELECT snippet(knowledge_fts,2,'<mark>','</mark>','…',36)
      FROM knowledge_fts WHERE knowledge_fts MATCH @match AND knowledge_fts.rowid=CAST(@rowid AS INTEGER) AND document_id=d.id)` : "d.body";
    const details = store.db.prepare(`SELECT d.id,d.title,d.lifecycle,d.samplemanager_version,d.solution,d.module,d.project_name_snapshot,
      d.source_locator,d.source_commit,d.source_sha256,d.created_at,d.updated_at,p.document_family_id,p.document_type,p.language,
      p.authority,p.source_path,p.version,p.sections_json,p.metadata_json,p.diff_review_status,
      ${snippet} AS snippet
      FROM knowledge_documents d JOIN knowledge_product_documents p ON p.id=d.id WHERE d.id=@id`);
    rows = selected.map(({match_rowid,position:_position,...candidate}) => ({
      ...candidate,...details.get({id:candidate.id,rowid:match_rowid ?? null,match:params.match}) as Record<string,unknown>
    }));
  } else rows = store.db.prepare(`SELECT d.id,d.title,d.lifecycle,d.samplemanager_version,d.solution,d.module,d.project_name_snapshot,d.source_locator,d.source_commit,d.source_sha256,d.created_at,d.updated_at,p.document_family_id,p.document_type,p.language,p.authority,p.source_path,p.version,p.sections_json,p.metadata_json,p.diff_review_status FROM knowledge_documents d JOIN knowledge_product_documents p ON p.id=d.id WHERE ${conditions.join(" AND ")} ORDER BY d.updated_at DESC LIMIT ${limit}`).all(params) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const unified = loadProductDocumentDomainObject(store, String(row.id));
    const sections = safeJson(row.sections_json, []) as Array<Record<string, unknown>>;
    const firstSection = Array.isArray(sections) ? sections[0] : undefined;
    return {
      ...row,
      // Keep the stable DTO discriminator explicit so the native UI can
      // route Product results back to Product Knowledge instead of treating
      // them as project Cases.
      kind: "product_document",
      // Search results cross the SQL/API boundary, so expose the same
      // camelCase provenance fields used by the Product Knowledge UI while
      // retaining the raw columns above for compatibility.
      topicGroupId: unified?.topicGroupId, engine: unified ? productDocumentEngineView(unified.engine) : undefined, productDocument: unified ? productDocumentPublicView(unified) : undefined,
      sampleManagerVersion: row.samplemanager_version,
      projectNameSnapshot: row.project_name_snapshot,
      sourceLocator: row.source_locator,
      sourceCommit: row.source_commit,
      sourceSha256: row.source_sha256,
      sourcePath: row.source_path,
      documentFamilyId: row.document_family_id,
      documentType: row.document_type,
      language: row.language,
      authority: row.authority,
      version: row.version,
      diffReviewStatus: row.diff_review_status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      summary: String(row.snippet ?? row.title ?? ""),
      sectionPath: firstSection?.path ? String(firstSection.path) : undefined,
      sectionTitle: firstSection?.title ? String(firstSection.title) : undefined,
      sectionAnchor: firstSection?.anchor ? String(firstSection.anchor) : undefined,
      sections,
      metadata: safeJson(row.metadata_json, {}),
    };
  });
}

export type ProductDiffStatus = "unchanged" | "added" | "removed" | "modified" | "moved" | "renamed" | "metadata_only";
export interface ProductDocumentDiff { leftId: string; rightId: string; leftVersion?: string; rightVersion?: string; leftSourceSha256?: string; rightSourceSha256?: string; changes: Array<{ key: string; path?: string; status: ProductDiffStatus; left?: unknown; right?: unknown; textDiff?: Array<{ value: string; added?: boolean; removed?: boolean }> }>; reviewStatus: string; }
export function diffKnowledgeProducts(store: KnowledgeStore, leftId: string, rightId: string): ProductDocumentDiff {
  const load = (id: string) => { const row = store.db.prepare("SELECT p.document_family_id,p.version,p.source_sha256,d.source_commit,d.source_sha256 AS document_source_sha256,p.sections_json,p.metadata_json,p.diff_review_status FROM knowledge_product_documents p JOIN knowledge_documents d ON d.id=p.id WHERE p.id=?").get(id) as Record<string, unknown> | undefined; if (!row) throw new Error("Product document not found"); const value = safeJson(row.sections_json, []) as Array<Record<string, unknown>>; return { familyId: String(row.document_family_id ?? ""), version: String(row.version ?? ""), sourceSha256: String(row.source_sha256 ?? row.document_source_sha256 ?? ""), sections: new Map(value.map((section) => [String(section.key), section])), metadata: safeJson(row.metadata_json, {}), reviewStatus: String(row.diff_review_status ?? "not_reviewed") }; };
  const left = load(leftId), right = load(rightId); const keys = [...new Set([...left.sections.keys(), ...right.sections.keys()])].sort();
  if (!left.familyId || left.familyId !== right.familyId) throw new Error("Product document diff requires the same document family");
  const changes: ProductDocumentDiff["changes"] = keys.map((key) => { const a = left.sections.get(key), b = right.sections.get(key); if (!a) return { key, path: String(b?.path ?? ""), status: "added", right: b }; if (!b) return { key, path: String(a?.path ?? ""), status: "removed", left: a }; const textDiff = diffLines(String(a.text ?? ""), String(b.text ?? "")).map((part) => ({ value: part.value, ...(part.added ? { added: true } : {}), ...(part.removed ? { removed: true } : {}) })); const same = JSON.stringify(a) === JSON.stringify(b); return { key, path: String(b.path ?? a.path ?? ""), status: same ? "unchanged" : "modified", left: a, right: b, ...(same ? {} : { textDiff }) }; });
  const removed = changes.filter((change) => change.status === "removed"); const added = changes.filter((change) => change.status === "added");
  for (const oldChange of removed) { const match = added.find((candidate) => String((candidate.right as Record<string, unknown> | undefined)?.text ?? "") === String((oldChange.left as Record<string, unknown> | undefined)?.text ?? "")); if (!match) continue; oldChange.status = String((oldChange.left as Record<string, unknown> | undefined)?.title ?? "") === String((match.right as Record<string, unknown> | undefined)?.title ?? "") ? "moved" : "renamed"; match.status = "metadata_only"; }
  const report = { leftId, rightId, leftVersion: left.version, rightVersion: right.version, leftSourceSha256: left.sourceSha256, rightSourceSha256: right.sourceSha256, changes, reviewStatus: right.reviewStatus };
  const revisionId = `product-revision-${sha256(`${leftId}\0${rightId}`).slice(0, 24)}`;
  if (store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge_product_document_revisions'").get()) store.db.prepare("INSERT INTO knowledge_product_document_revisions(id,document_id,against_document_id,report_json,review_status,created_at,updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(document_id,against_document_id) DO UPDATE SET report_json=excluded.report_json,updated_at=excluded.updated_at").run(revisionId, rightId, leftId, JSON.stringify(report), right.reviewStatus, new Date().toISOString(), new Date().toISOString());
  return report;
}

export function updateProductDocumentLifecycle(store: KnowledgeStore, id: string, lifecycle: "approved" | "deprecated", now = new Date().toISOString()): Record<string, unknown> {
  const row = store.db.prepare("SELECT lifecycle FROM knowledge_documents WHERE id=? AND kind='product_document'").get(id) as { lifecycle?: string } | undefined;
  if (!row) throw new Error("Product document not found");
  if (lifecycle === "deprecated") invalidateEngineProductMappings(store,[id],now);
  if (row.lifecycle === lifecycle) return { id, lifecycle, changed: false, updatedAt: now };
  if (lifecycle === "approved" && row.lifecycle !== "draft" && row.lifecycle !== "verified" && row.lifecycle !== "reproduced") throw new Error(`Cannot publish product document from ${row.lifecycle}`);
  store.db.prepare("UPDATE knowledge_documents SET lifecycle=?,updated_at=? WHERE id=?").run(lifecycle, now, id);
  return { id, lifecycle, changed: true, updatedAt: now };
}


/** A corrected/retired local source must be revalidated before its engine mapping can be published again. */
export function invalidateEngineProductMappings(store:KnowledgeStore,ids:string[],now=new Date().toISOString()):number {
  const update=store.db.prepare("UPDATE knowledge_weknora_documents SET status='deprecated',deprecated_at=?,updated_at=? WHERE status!='deprecated' AND id IN (SELECT document_id FROM knowledge_migration_documents WHERE local_document_id=?)");
  const unified = store.db.prepare("UPDATE knowledge_product_documents SET engine_status='deprecated',engine_deprecated_at=?,engine_updated_at=?,updated_at=? WHERE id=? AND engine_status<>'deprecated'");
  return store.db.transaction(() => ids.reduce((count, id) => {
    const legacyChanges = Number(update.run(now, now, id).changes);
    const reused = store.db.prepare(`UPDATE knowledge_migration_documents SET status='withdrawn',withdrawn_at=?,updated_at=?,
      withdrawal_reason='alias_source_deprecated' WHERE local_document_id=? AND document_id IS NULL
      AND (status IN ('staged','published') OR (status='withdrawn' AND withdrawal_reason='shared_source_deprecated'))
      AND migration_id IN (SELECT migration_id FROM knowledge_product_rag_reuse WHERE local_document_id=?)`).run(now,now,id,id).changes;
    const projectionChanges = Number(unified.run(now, now, now, id).changes);
    return count + (legacyChanges > 0 || projectionChanges > 0 || reused > 0 ? 1 : 0);
  }, 0))();
}


export function correctProductMetadata(store:KnowledgeStore,input:{ids:string[];module?:string|null;documentType?:string|null;language?:string|null;authority?:string|null;reason:string},now=new Date().toISOString()) {
  return store.db.transaction(()=>{
    let updated=0,engineRepublishRequired=0;
    for(const id of input.ids){
      const row=store.db.prepare("SELECT p.document_type,p.language,p.authority,d.module FROM knowledge_product_documents p JOIN knowledge_documents d ON d.id=p.id WHERE p.id=?").get(id) as Record<string,unknown>|undefined;
      if(!row)continue;
      const module=input.module===undefined?row.module:input.module,language=input.language===undefined?row.language:input.language;
      updated+=Number(store.db.prepare("UPDATE knowledge_product_documents SET document_type=?,language=?,authority=?,metadata_json=json_set(COALESCE(metadata_json,'{}'),'$.corrected',json('true'),'$.correctionReason',?),updated_at=? WHERE id=?").run(input.documentType===undefined?row.document_type:input.documentType,language,input.authority===undefined?row.authority:input.authority,input.reason,now,id).changes);
      if(input.module!==undefined)store.db.prepare("UPDATE knowledge_documents SET module=?,updated_at=? WHERE id=?").run(module,now,id);
      // Type/authority are read live from Relay; only an actual source-identity correction requires a new migration.
      if(module!==row.module||language!==row.language)engineRepublishRequired+=invalidateEngineProductMappings(store,[id],now);
    }
    return {ok:true,updated,correctedAt:now,engineRepublishRequired};
  })();
}
