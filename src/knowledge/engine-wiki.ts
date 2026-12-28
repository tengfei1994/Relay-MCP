import { createHash, randomUUID } from "node:crypto";
import { createTwoFilesPatch } from "diff";
import { scanCandidateContent } from "./candidate-insight.js";
import type { KnowledgeStore } from "./store.js";
import { wikiEngineSourceEpoch, wikiSourceVisible, type WikiAccessSnapshot, type WikiEngineSnapshot } from "./wiki-access.js";
import type { WikiCitation, WikiPage, WikiPageListQuery, WikiPageRevision, WikiPageStatus } from "./wiki.js";
import { canonicalWikiRow, canonicalWikiRows } from "./wiki-identity.js";

/** Auth is owned by the managed engine; this callback must return the raw parsed JSON. */
export type EngineWikiTransport = (method: "GET" | "POST" | "PUT", path: string, body?: unknown, signal?: AbortSignal) => Promise<unknown>;
export interface EngineWikiOptions { knowledgeBaseId: string; request: EngineWikiTransport; maxListPages?: number; assertCurrent?: () => void; }
export interface EngineWikiCitation {
  documentId: string; title: string; sourceLocator?: string; sourceSha256?: string;
  productVersion?: string; topicId?: string; chunkIds: string[];
}
export interface EngineWikiPage extends WikiPage { environment?: string; citations: EngineWikiCitation[]; }
export type EngineWikiPageSummary = Omit<EngineWikiPage, "body">;
type Row = Record<string, unknown>;
type Source = { row: Row; chunks: string[] };
type Scope = { projectId?: string; environment?: string; productVersion?: string; topicId?: string; solution?: string; module?: string };
type PageInput = { actorId: number; isAdmin?: boolean; id: string; projectId?: string; environment?: string; signal?: AbortSignal };
type ChangeInput = PageInput & { reason: string };
class WikiSourceError extends Error {}
export class EngineWikiError extends Error {
  constructor(readonly code: "unavailable" | "invalid_response" | "conflict", message: string) { super(message); this.name = "EngineWikiError"; }
}
function object(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new EngineWikiError("invalid_response", "Knowledge engine returned an invalid Wiki response");
  return value as Row;
}
function optional(value: unknown): string | undefined { return typeof value === "string" && value.trim() ? value.trim() : undefined; }
function strings(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some(item => typeof item !== "string")) throw new EngineWikiError("invalid_response", "Knowledge engine returned invalid Wiki references");
  return value as string[];
}
function storedStrings(value: unknown): string[] {
  try { return strings(JSON.parse(String(value ?? "[]"))); } catch { throw new Error("Wiki reference mapping is invalid"); }
}
function citationOrigin(row: Row): string {
  return JSON.stringify([row.external_document_id, row.title, row.source_path, row.raw_sha256,
    row.normalized_content_sha256, row.product_version, row.topic_id, row.__wiki_epoch]);
}
function version(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new EngineWikiError("invalid_response", "Knowledge engine returned an invalid Wiki revision");
  return Number(value);
}
function safeContent(value: Row): void {
  const result = scanCandidateContent(value);
  if (result) throw new Error("Wiki content contains " + result);
}
function reason(value: string): string {
  const text = value?.trim();
  if (!text) throw new Error("A change reason is required");
  safeContent({ reason: text });
  return text.slice(0, 2000);
}

type CheckedCitation = Pick<WikiCitation, "documentId" | "chunkIds"> & { origin?: string };
export type EngineListCheck = {
  knowledgeBaseId: string;
  items: Array<Scope & Pick<WikiPage, "sourceRefs" | "status"> & { citations: CheckedCitation[] }>;
};

function engineScope(row: Row): Scope {
  return { projectId: optional(row.project_id), environment: optional(row.environment), productVersion: optional(row.product_version), topicId: optional(row.topic_id), solution: optional(row.solution), module: optional(row.module) };
}
function globalScope(scope: Scope): boolean { return !scope.projectId && !scope.environment; }
function checkSource(row: Row | undefined, knowledgeBaseId: string): Row {
  if (!row || row.status !== "published" || !optional(row.upstream_verified_at) ||
      row.external_knowledge_base_id !== knowledgeBaseId ||
      (row.project_id != null && !optional(row.project_id)) || (row.environment != null && !optional(row.environment)) ||
      (!optional(row.project_id) && Boolean(optional(row.environment)))) {
    throw new WikiSourceError("Wiki source citation is unknown, unpublished or outside the authorized scope");
  }
  return row;
}
function checkSourceScope(sourceScope: Scope, scope: Scope): void {
  if ((!globalScope(sourceScope) && (sourceScope.projectId !== scope.projectId || sourceScope.environment !== scope.environment)) ||
      (["productVersion", "topicId", "solution", "module"] as const).some(key => scope[key] && sourceScope[key] !== scope[key])) {
    throw new WikiSourceError("Wiki source citation is outside the authorized scope");
  }
}
/** Check all upstream candidates together, including those ultimately hidden.
 * A changed source invalidates the earlier hydration, while a stable restriction
 * only removes that page from the merged list. */
export function authorizedEngineEntries(store: KnowledgeStore, { knowledgeBaseId, items }: EngineListCheck, canProduct: boolean, access: Pick<WikiAccessSnapshot,"projectReview"|"globalReview">): number[] {
  // Keep references to existing citations. Never retain the entire chunk
  // catalog for every document contributing to a merged total.
  const used = new Map<string, { scopes: Scope[]; citations: CheckedCitation[] }>();
  const denied = new Set<Scope>();
  for (const item of items) {
    if (item.status !== "published" && !(item.projectId ? access.projectReview : access.globalReview))
      throw new Error("Wiki page is not published");
    const refs = new Set(item.sourceRefs);
    for (const id of refs) {
      if (!used.has(id)) used.set(id, { scopes: [], citations: [] });
      used.get(id)!.scopes.push(item);
    }
    for (const citation of item.citations ?? []) {
      if (!refs.has(citation.documentId)) throw new WikiSourceError("Wiki source citation changed");
      used.get(citation.documentId)!.citations.push(citation);
    }
  }
  if (!used.size) return items.map((_, index) => index);
  const query = store.db.prepare(`SELECT w.id,w.status,w.upstream_verified_at,w.external_knowledge_base_id,
    w.external_document_id,w.title,w.source_path,w.raw_sha256,w.normalized_content_sha256,e.epoch AS __wiki_epoch,
    w.project_id,w.environment,w.product_version,w.topic_id,w.solution,w.module,c.classification,
    CASE WHEN w.id IN (SELECT value FROM json_each(?)) THEN w.external_chunk_ids_json END AS chunks,
    CASE WHEN d.id IS NULL THEN 'approved' ELSE d.lifecycle END AS lifecycle,
    CASE WHEN d.id IS NULL THEN w.project_id ELSE COALESCE(d.project_id,
      (SELECT s.source_project_id FROM knowledge_scope_bindings s WHERE s.document_id=d.id
        AND s.source_project_id IS NOT NULL ORDER BY s.updated_at DESC LIMIT 1)) END AS source_project_id
    FROM knowledge_weknora_documents w
    LEFT JOIN knowledge_wiki_engine_source_epochs e ON e.document_id=w.id
    LEFT JOIN knowledge_documents d ON d.id=COALESCE(
      (SELECT id FROM knowledge_documents WHERE id=w.id AND kind='product_document'),
      (SELECT m.local_document_id FROM knowledge_migration_documents m
        JOIN knowledge_documents mapped ON mapped.id=m.local_document_id
        WHERE m.document_id=w.id ORDER BY (m.status='published') DESC LIMIT 1))
    LEFT JOIN knowledge_product_classifications c ON c.document_id=COALESCE(d.id,w.id)
    WHERE w.id IN (SELECT value FROM json_each(?))`);
  // One prepared statement, bounded parameter batches and one live source
  // row at a time. Only fetch chunk catalogs when a chunk was cited.
  const ids = [...used.keys()];
  for (let start = 0; start < ids.length; start += 128) {
    const batch = ids.slice(start, start + 128);
    const withChunks = batch.filter(id => used.get(id)!.citations.some(c => c.chunkIds.length));
    let count = 0;
    for (const value of query.iterate(JSON.stringify(withChunks), JSON.stringify(batch))) {
      const row = checkSource(value as Row, knowledgeBaseId);
      const { scopes, citations } = used.get(String(row.id))!;
      const sourceScope = engineScope(row);
      const visible = { project_id: row.source_project_id, lifecycle: row.lifecycle, classification: row.classification };
      for (const scope of scopes) {
        checkSourceScope(sourceScope, scope);
        if (!wikiSourceVisible(visible, scope.projectId, canProduct)) denied.add(scope);
      }
      const origin = citationOrigin(row);
      const required = new Set<string>();
      for (const citation of citations) {
        if (citation.origin !== origin) throw new WikiSourceError("Wiki source citation changed");
        for (const chunk of citation.chunkIds) required.add(chunk);
      }
      if (required.size) {
        for (const chunk of storedStrings(row.chunks)) required.delete(chunk);
        if (required.size) throw new WikiSourceError("Wiki chunk citation changed");
      }
      count++;
    }
    if (count !== batch.length) throw new WikiSourceError("Wiki source citation changed");
  }
  return items.flatMap((item, index) => denied.has(item) ? [] : [index]);
}

/**
 * Upstream owns page content and revision history. Existing Wiki rows hold only
 * Relay identity, scope, publication and audit metadata; their body stays empty.
 * Legacy local Wiki IDs require an explicit migration and are never a fallback.
 */
export class EngineWikiService {
  private readonly prefix: string;
  private readonly base: string;
  // Keep the upstream binding with the hydrated citation through pagination
  // without exposing engine identifiers in the response.
  private readonly citationOrigins = new WeakMap<WikiCitation, string>();
  // Preserve the upstream response only until list discovery resumes. It
  // can then recheck local state without another remote call after commit.
  private readonly discoveryResponses = new WeakMap<EngineWikiPage, Row>();
  constructor(private readonly store: KnowledgeStore, private readonly options: EngineWikiOptions, private readonly clock: () => Date = () => new Date()) {
    if (!options.knowledgeBaseId.trim()) throw new Error("Managed Wiki knowledge base is required");
    this.prefix = "engine-wiki:" + createHash("sha256").update(options.knowledgeBaseId).digest("hex").slice(0, 16) + ":";
    this.base = "/api/v1/knowledgebase/" + encodeURIComponent(options.knowledgeBaseId) + "/wiki";
  }

  private async request(method: "GET" | "POST" | "PUT", path: string, body?: unknown, signal?: AbortSignal): Promise<Row> {
    signal?.throwIfAborted();
    this.options.assertCurrent?.();
    let result: unknown;
    try { result = await this.options.request(method, this.base + path, body, signal); }
    catch (error) {
      signal?.throwIfAborted();
      const status = error && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
      if (status === 409) throw new EngineWikiError("conflict", "Wiki was changed concurrently; reload and retry");
      throw new EngineWikiError("unavailable", "Knowledge engine Wiki is unavailable; retry when the engine is healthy");
    }
    signal?.throwIfAborted();
    return object(result);
  }
  private inContext(scope: Scope, context: Pick<Scope, "projectId" | "environment">): boolean {
    const projectId = optional(context.projectId), environment = optional(context.environment);
    if (!projectId) return globalScope(scope) && !environment;
    return globalScope(scope) || (scope.environment === environment && scope.projectId === projectId);
  }
  private canRead(actorId: number, projectId?: string): boolean {
    return projectId ? this.store.canRead(actorId, projectId) : true;
  }
  private reviewer(actorId: number, projectId?: string, isAdmin = false): boolean {
    if (!projectId && isAdmin) return true;
    const row = projectId
      ? this.store.db.prepare("SELECT can_review FROM knowledge_acl WHERE user_id=? AND project_id=? AND can_read=1").get(actorId, projectId)
      : this.store.db.prepare("SELECT can_review FROM knowledge_acl WHERE user_id=? AND can_read=1 AND can_review=1 LIMIT 1").get(actorId);
    return Number((row as Row | undefined)?.can_review) === 1;
  }
  private assertReviewer(actorId: number, projectId?: string, isAdmin = false): void {
    if (!this.canRead(actorId, projectId)) throw new Error("Knowledge access denied");
    if (!this.reviewer(actorId, projectId, isAdmin)) throw new Error("Wiki changes require reviewer permission");
  }
  private load(input: PageInput, write = false): Row {
    const row = this.store.db.prepare("SELECT * FROM knowledge_wiki_pages WHERE id=?").get(input.id) as Row | undefined;
    if (!row || !String(row.id).startsWith(this.prefix)) throw new Error("Engine Wiki page not found; local pages require explicit migration");
    const scope = engineScope(row);
    const strictScope = input.isAdmin !== undefined;
    const context = strictScope ? input : { projectId: input.projectId ?? scope.projectId, environment: input.environment ?? scope.environment };
    if (!this.canRead(input.actorId, scope.projectId) || !this.inContext(scope, context) ||
        (input.projectId && !this.canRead(input.actorId, input.projectId))) throw new Error("Knowledge access denied");
    if (write) this.assertReviewer(input.actorId, scope.projectId, input.isAdmin);
    else if (!this.reviewer(input.actorId, scope.projectId, input.isAdmin) && row.status !== "published") throw new Error("Wiki page is not published");
    return row;
  }
  private slug(row: Row): string { return optional(row.external_slug) ?? "relay-" + String(row.id).slice(this.prefix.length); }
  private engineRows(): Row[] {
    return this.store.db.prepare("SELECT rowid AS __wiki_rowid,* FROM knowledge_wiki_pages WHERE id LIKE ?").all(this.prefix + "%") as Row[];
  }

  private duplicateOf(row: Row): string | undefined {
    const canonical = canonicalWikiRow(this.engineRows(), row);
    return String(canonical.id) === String(row.id) ? undefined : String(canonical.id);
  }

  private sourceRows(refs: string[], external = false): Source[] {
    return [...new Set(refs)].map(ref => {
      const identity = external ? ref.split("|", 1)[0] : ref;
      const column = external ? "external_document_id" : "id";
      const row = checkSource(this.store.db.prepare(`SELECT w.*,e.epoch AS __wiki_epoch FROM knowledge_weknora_documents w
        LEFT JOIN knowledge_wiki_engine_source_epochs e ON e.document_id=w.id WHERE w.${column}=?`).get(identity) as Row | undefined, this.options.knowledgeBaseId);
      return { row, chunks: storedStrings(row.external_chunk_ids_json) };
    });
  }
  private sources(refs: string[], scope: Scope, external = false): Source[] {
    const sources = this.sourceRows(refs, external);
    for (const source of sources) checkSourceScope(engineScope(source.row), scope);
    return sources;
  }
  /** Serialize only the source bindings required by the read worker. */
  listSourceCheck(items: Array<Pick<WikiPage, "sourceRefs" | "status" | "citations"> & Scope>): EngineListCheck {
    return { knowledgeBaseId: this.options.knowledgeBaseId, items: items.map(item => ({
      projectId: item.projectId, environment: item.environment, productVersion: item.productVersion,
      topicId: item.topicId, solution: item.solution, module: item.module,
      status: item.status, sourceRefs: item.sourceRefs,
      citations: (item.citations ?? []).map(citation => ({
        documentId: citation.documentId, chunkIds: citation.chunkIds, origin: this.citationOrigins.get(citation),
      })),
    })) };
  }
  private hydrate(row: Row, remote: Row, actorId: number, isAdmin = false, identity?: { duplicateOf?: string; combinedRefs?: string[] }): EngineWikiPage {
    const current = this.store.db.prepare("SELECT * FROM knowledge_wiki_pages WHERE id=?").get(row.id) as Row | undefined;
    if (current) {
      if (optional(current.project_id) !== optional(row.project_id) || optional(current.environment) !== optional(row.environment)) throw new Error("Knowledge access denied");
      row = current;
    }
    if (!this.canRead(actorId, optional(row.project_id))) throw new Error("Knowledge access denied");
    if (!this.reviewer(actorId, optional(row.project_id), isAdmin) && row.status !== "published") throw new Error("Wiki page is not published");
    if (remote.slug !== this.slug(row) || (remote.knowledge_base_id !== undefined && remote.knowledge_base_id !== this.options.knowledgeBaseId) ||
        typeof remote.title !== "string" || typeof remote.content !== "string") throw new EngineWikiError("invalid_response", "Knowledge engine returned a mismatched Wiki page");
    const currentRevision = version(remote.version);
    const scope = engineScope(row);
    const sources = [...this.sources(identity?.combinedRefs ?? storedStrings(row.source_refs_json), scope), ...this.sources(strings(remote.source_refs), scope, true)];
    const byId = new Map(sources.map(source => [String(source.row.id), source]));
    const knownChunks = new Set([...byId.values()].flatMap(source => source.chunks));
    const citedChunks = new Set(strings(remote.chunk_refs));
    if ([...citedChunks].some(chunk => !knownChunks.has(chunk))) throw new WikiSourceError("Wiki chunk citation is unknown or outside the authorized source documents");
    if (row.status === "published" && Number(row.current_revision) !== currentRevision && !this.reviewer(actorId, scope.projectId, isAdmin)) throw new Error("Wiki revision has changed and requires review");
    const status = row.status === "published" && Number(row.current_revision) !== currentRevision ? "draft" : row.status as WikiPageStatus;
    safeContent({ title: remote.title, body: remote.content });
    const duplicateOf = identity ? identity.duplicateOf : this.duplicateOf(row);
    return {
      id: String(row.id), pageKey: String(row.page_key), title: remote.title, body: remote.content, status,
      ...scope, sourceRefs: [...byId.keys()], currentRevision, createdBy: Number(row.created_by),
      createdAt: String(row.created_at), updatedAt: optional(remote.updated_at) ?? String(row.updated_at),
      publishedAt: status === "published" ? optional(row.published_at) : undefined,
      deprecatedAt: optional(row.deprecated_at),
      citations: [...byId.values()].map(({ row: source, chunks }) => {
        const citation = {
          documentId: String(source.id), title: String(source.title), sourceLocator: optional(source.source_path),
          sourceSha256: optional(source.raw_sha256) ?? optional(source.normalized_content_sha256),
          productVersion: optional(source.product_version), topicId: optional(source.topic_id), chunkIds: chunks.filter(chunk => citedChunks.has(chunk)),
        };
        this.citationOrigins.set(citation, citationOrigin(source));
        return citation;
      }),
      ...(duplicateOf ? { duplicateOf } : {}),
    };
  }
  private readRemote(row: Row, signal?: AbortSignal): Promise<Row> { return this.request("GET", "/pages/" + encodeURIComponent(this.slug(row)), undefined, signal); }
  private audit(actorId: number, row: Row, action: string, changeReason: string, revision: number, extra: Row = {}): void {
    this.store.audit({ actorId, projectId: optional(row.project_id), action, entityType: "wiki_page", entityId: String(row.id), details: { reason: changeReason, revision, ...extra } });
  }
  async get(input: PageInput): Promise<EngineWikiPage> {
    const row = this.load(input), remote = await this.readRemote(row, input.signal);
    this.load(input); // Recheck the caller's project context after awaiting the engine.
    return this.hydrate(row, remote, input.actorId, input.isAdmin);
  }
  async getByKey(input: Omit<PageInput, "id"> & { pageKey: string }): Promise<EngineWikiPage> {
    const row = this.store.db.prepare("SELECT id FROM knowledge_wiki_pages WHERE page_key=?").get(input.pageKey) as Row | undefined;
    if (!row) throw new Error("Wiki page not found");
    return this.get({ ...input, id: String(row.id) });
  }
  async create(input: Scope & { actorId: number; isAdmin?: boolean; pageKey: string; title: string; body: string; sourceRefs?: string[]; reason: string }): Promise<EngineWikiPage> {
    this.assertReviewer(input.actorId, input.projectId, input.isAdmin);
    const changeReason = reason(input.reason), pageKey = input.pageKey?.trim(), title = input.title?.trim();
    if (!pageKey || pageKey.length > 300 || !title || title.length > 500 || !input.body?.trim()) throw new Error("Wiki page key, title and body are required");
    safeContent({ title, body: input.body });
    const existing = this.store.db.prepare("SELECT id FROM knowledge_wiki_pages WHERE page_key=?").get(pageKey) as Row | undefined;
    if (existing) return this.get({ actorId: input.actorId, isAdmin: input.isAdmin, id: String(existing.id), projectId: input.projectId, environment: input.environment });
    const refs = [...new Set(input.sourceRefs ?? [])];
    if (refs.length > 100) throw new Error("Too many Wiki source citations");
    const sourceRows = this.sources(refs, input);
    const id = this.prefix + randomUUID(), now = this.clock().toISOString();
    const row: Row = { id, page_key: pageKey, title, body: "", status: "draft", project_id: input.projectId ?? null, environment: input.environment ?? null,
      product_version: input.productVersion ?? null, topic_id: input.topicId ?? null, solution: input.solution ?? null, module: input.module ?? null,
      source_refs_json: JSON.stringify(refs), current_revision: 1, created_by: input.actorId, created_at: now, updated_at: now };
    row.external_slug = this.slug(row);
    const existingTopics = this.engineRows().filter(candidate => canonicalWikiRow([candidate, row], candidate).id === candidate.id);
    const canonical = existingTopics.length ? canonicalWikiRow(existingTopics, row) : row;
    if (String(canonical.id) !== id) return this.get({ actorId: input.actorId, isAdmin: input.isAdmin, id: String(canonical.id), projectId: input.projectId, environment: input.environment });
    const remote = await this.request("POST", "/pages", { slug: this.slug(row), title, content: input.body, page_type: "concept",
      source_refs: sourceRows.map(({ row: source }) => String(source.external_document_id) + "|" + String(source.title)),
      chunk_refs: [...new Set(sourceRows.flatMap(source => source.chunks))] });
    const page = this.hydrate(row, remote, input.actorId, input.isAdmin);
    this.store.db.transaction(() => {
      this.store.db.prepare("INSERT INTO knowledge_wiki_pages(id,page_key,title,body,status,project_id,environment,product_version,topic_id,solution,module,source_refs_json,current_revision,created_by,created_at,updated_at,external_slug) VALUES (?,?,?,'','draft',?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(id, pageKey, page.title, input.projectId ?? null, input.environment ?? null, input.productVersion ?? null, input.topicId ?? null, input.solution ?? null, input.module ?? null, JSON.stringify(page.sourceRefs), page.currentRevision, input.actorId, now, now, row.external_slug);
      this.store.db.prepare("INSERT OR IGNORE INTO knowledge_wiki_revision_sources(page_id,revision,source_refs_json) VALUES (?,?,?)").run(page.id,page.currentRevision,JSON.stringify(page.sourceRefs));
      this.audit(input.actorId, row, "wiki.create", changeReason, page.currentRevision);
    })();
    return page;
  }

  /** Adopt a synthesized page only after all sources prove its Relay review scope. */
  async adopt(input: Scope & { actorId: number; isAdmin?: boolean; slug: string; reason: string }): Promise<EngineWikiPage> {
    return this.adoptFromEngine(input, false);
  }
  private async adoptFromEngine(input: Scope & { actorId: number; isAdmin?: boolean; slug: string; reason: string; signal?: AbortSignal }, fromList: boolean, retry = true): Promise<EngineWikiPage> {
    input.signal?.throwIfAborted();
    this.assertReviewer(input.actorId, input.projectId, input.isAdmin);
    const changeReason = reason(input.reason), slug = input.slug?.trim();
    if (!slug || slug.length > 255 || /[\r\n]/.test(slug)) throw new Error("A valid upstream Wiki slug is required");
    const existing = this.store.db.prepare("SELECT id FROM knowledge_wiki_pages WHERE external_slug=? AND id LIKE ?").get(slug, this.prefix + "%") as Row | undefined;
    if (existing) return this.get({ actorId: input.actorId, isAdmin: input.isAdmin, id: String(existing.id), projectId: input.projectId, environment: input.environment, signal: input.signal });
    const remote = await this.request("GET", "/pages/" + encodeURIComponent(slug), undefined, input.signal);
    input.signal?.throwIfAborted();
    const refs = strings(remote.source_refs);
    if (!refs.length || refs.length > 100) throw new WikiSourceError("Generated Wiki requires bounded, verified source citations");
    this.assertReviewer(input.actorId, input.projectId, input.isAdmin);
    const sources = this.sourceRows(refs, true);
    const scoped = sources.map(source => engineScope(source.row)).filter(scope => !globalScope(scope));
    const scopes = new Map(scoped.map(scope => [JSON.stringify([scope.projectId ?? null, scope.environment ?? null]), scope]));
    if (scopes.size > 1) throw new WikiSourceError("Generated Wiki source citations span multiple project or environment scopes");
    const sourceScope = [...scopes.values()][0] ?? {};
    if ((!globalScope(sourceScope) && ((input.projectId && sourceScope.projectId !== input.projectId) ||
          (input.environment && sourceScope.environment !== input.environment))) ||
        (fromList && !this.inContext(sourceScope, input)) || !this.reviewer(input.actorId, sourceScope.projectId, input.isAdmin)) {
      throw new WikiSourceError("Generated Wiki source citations are outside the authorized review scope");
    }
    const common = (column: string): string | undefined => {
      const values = [...new Set(sources.map(source => optional(source.row[column])))];
      return values.length === 1 ? values[0] : undefined;
    };
    const binding: Scope = { projectId: sourceScope.projectId, environment: sourceScope.environment,
      productVersion: input.productVersion ?? common("product_version"), topicId: input.topicId ?? common("topic_id"),
      solution: input.solution ?? common("solution"), module: input.module ?? common("module") };
    this.sources(refs, binding, true);
    const id = this.prefix + createHash("sha256").update(slug).digest("hex"), now = this.clock().toISOString();
    const row: Row = { id, page_key: this.prefix + slug, external_slug: slug, body: "", status: "draft",
      project_id: binding.projectId ?? null, environment: binding.environment ?? null, product_version: binding.productVersion ?? null,
      topic_id: binding.topicId ?? null, solution: binding.solution ?? null, module: binding.module ?? null,
      source_refs_json: JSON.stringify([...new Set(sources.map(source => String(source.row.id)))]),
      current_revision: remote.version, created_by: input.actorId, created_at: now, updated_at: now };
    // Classify outside the writer lock. Verify the scope version under the
    // lock before reusing that identity for the two hydrated pages.
    // A canonical identity belongs to exactly one scope. Its discovery
    // doesn't depend on display assignments or on other scopes' pages.
    const version = this.store.db.prepare("SELECT engine_epoch FROM knowledge_wiki_read_epochs WHERE project_id=? AND environment=?").pluck();
    const scopeVersion = () => version.get(binding.projectId ?? "", binding.environment ?? "") ?? 0;
    const epoch = scopeVersion();
    const canonical = canonicalWikiRow(this.engineRows(), row);
    const duplicateOf = String(canonical.id) === id ? undefined : String(canonical.id);
    // Complete the last cancellable read before persisting a discovered draft
    // or adding its references to a canonical page.
    const canonicalRemote = duplicateOf ? await this.readRemote(canonical, input.signal) : undefined;
    input.signal?.throwIfAborted();
    // Another reviewer can finish the same discovery during either remote
    // read. Reuse an identical draft only after releasing our transaction.
    const resolveConcurrentDiscovery = async (): Promise<EngineWikiPage> => {
      input.signal?.throwIfAborted();
      this.assertReviewer(input.actorId, input.projectId, input.isAdmin);
      this.assertReviewer(input.actorId, binding.projectId, input.isAdmin);
      const winner = this.store.db.prepare("SELECT * FROM knowledge_wiki_pages WHERE id=? OR (external_slug=? AND id LIKE ?)")
        .get(id, slug, this.prefix + "%") as Row | undefined;
      // An unrelated edit in this scope also invalidates the classification.
      // Restart once outside the lock, including source and permission checks.
      if (!winner && retry) return this.adoptFromEngine(input, fromList, false);
      const keys = ["id","external_slug","page_key","project_id","environment","product_version","topic_id","solution","module",
        "status","source_refs_json","current_revision"];
      if (!winner || keys.some(key => winner[key] !== row[key]))
        throw new EngineWikiError("conflict", "Wiki discovery changed concurrently; reload and retry");
      const context = {actorId:input.actorId, isAdmin:input.isAdmin, projectId:input.projectId, environment:input.environment, signal:input.signal};
      const saved = await this.get({...context, id});
      return saved.duplicateOf ? this.get({...context, id:saved.duplicateOf}) : saved;
    };
    // Hydrate against a single read snapshot. Content scanning and chunk
    // parsing must finish before taking the SQLite writer lock.
    const snapshot = this.store.db.transaction(() => {
      const resolved = this.sources(refs, binding, true);
      if (resolved.some(({ row: live }, i) =>
            live.id !== sources[i].row.id || citationOrigin(live) !== citationOrigin(sources[i].row) ||
            live.project_id !== sources[i].row.project_id || live.environment !== sources[i].row.environment ||
            live.solution !== sources[i].row.solution || live.module !== sources[i].row.module)) {
        throw new EngineWikiError("conflict", "Wiki discovery changed concurrently; reload and retry");
      }
      if (epoch !== scopeVersion()) return;
      const page = this.hydrate(row, remote, input.actorId, input.isAdmin, { duplicateOf });
      const combinedRefs = [...new Set([...storedStrings(canonical.source_refs_json), ...page.sourceRefs])];
      const retained = canonicalRemote
        ? this.hydrate(canonical, canonicalRemote, input.actorId, input.isAdmin, { combinedRefs })
        : page;
      const ids = JSON.stringify([...new Set([...page.sourceRefs, ...retained.sourceRefs])]);
      return { page, retained, combinedRefs, ids, sourceEpoch: wikiEngineSourceEpoch(this.store, ids) };
    })();
    if (!snapshot) return resolveConcurrentDiscovery();
    const { page, retained, combinedRefs, ids, sourceEpoch } = snapshot;
    input.signal?.throwIfAborted();
    const saved = this.store.db.transaction(() => {
      input.signal?.throwIfAborted();
      this.assertReviewer(input.actorId, input.projectId, input.isAdmin);
      this.assertReviewer(input.actorId, binding.projectId, input.isAdmin);
      const present = this.store.db.prepare("SELECT id FROM knowledge_wiki_pages WHERE id=? OR (external_slug=? AND id LIKE ?)").get(id, slug, this.prefix + "%");
      if (sourceEpoch !== wikiEngineSourceEpoch(this.store, ids))
        throw new EngineWikiError("conflict", "Wiki discovery changed concurrently; reload and retry");
      if (present || epoch !== scopeVersion()) return;
      this.store.db.prepare("INSERT INTO knowledge_wiki_pages(id,page_key,title,body,status,project_id,environment,product_version,topic_id,solution,module,source_refs_json,current_revision,created_by,created_at,updated_at,external_slug) VALUES (?,?,?,'','draft',?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(id, row.page_key, page.title, row.project_id, row.environment, row.product_version, row.topic_id, row.solution, row.module,
          JSON.stringify(page.sourceRefs), page.currentRevision, input.actorId, now, now, slug);
      this.store.db.prepare("INSERT OR IGNORE INTO knowledge_wiki_revision_sources(page_id,revision,source_refs_json) VALUES (?,?,?)").run(page.id,page.currentRevision,JSON.stringify(page.sourceRefs));
      this.audit(input.actorId, row, duplicateOf ? "wiki.discover_duplicate" : "wiki.discover", changeReason, page.currentRevision,
        duplicateOf ? { canonicalId: duplicateOf } : {});
      if (duplicateOf) this.store.db.prepare("UPDATE knowledge_wiki_pages SET source_refs_json=?,updated_at=? WHERE id=?")
        .run(JSON.stringify(combinedRefs), now, duplicateOf);
      return canonicalRemote && !optional(canonicalRemote.updated_at) ? { ...retained, updatedAt: now } : retained;
    }).immediate();
    if (!saved) return resolveConcurrentDiscovery();
    if (fromList) this.discoveryResponses.set(saved, canonicalRemote ?? remote);
    return saved;
  }

  async edit(input: ChangeInput & { title?: string; body?: string }): Promise<EngineWikiPage> {
    const row = this.load(input, true), changeReason = reason(input.reason);
    const remote = await this.readRemote(row);
    const page = this.hydrate(row, remote, input.actorId, input.isAdmin);
    const title = input.title?.trim() ?? page.title, body = input.body ?? page.body;
    if (!title || title.length > 500 || !body.trim()) throw new Error("Wiki title and body are required");
    safeContent({ title, body });
    this.assertMutationSnapshot(input, row, page);
    if (title === page.title && body === page.body) return this.store.db.transaction(() => { this.assertMutationSnapshot(input, row, page); return page; }).immediate();
    const updated = await this.request("PUT", "/pages/" + encodeURIComponent(this.slug(row)), { title, content: body, version: page.currentRevision });
    const changed = this.hydrate({ ...row, status: "draft" }, updated, input.actorId, input.isAdmin);
    this.recordChange(input, row, changed, "wiki.edit", changeReason);
    return changed;
  }
  /** Recheck the local review snapshot while holding the writer lock at commit.
   * Upstream requests stay outside SQLite transactions; a conflict leaves their
   * new revision unreviewed rather than overwriting a newer local decision.
   */
  private assertMutationSnapshot(input: ChangeInput, expected: Row, page: EngineWikiPage): Row {
    const current = this.load(input, true);
    if (current.status === "deprecated" && expected.status !== "deprecated") throw new EngineWikiError("conflict", "Wiki was deprecated concurrently; reload and retry");
    for (const key of ["status", "current_revision", "source_refs_json", "project_id", "environment", "product_version", "topic_id", "solution", "module", "external_slug", "updated_at"] as const) {
      if ((current[key] ?? null) !== (expected[key] ?? null)) throw new EngineWikiError("conflict", "Wiki review state changed concurrently; reload and retry");
    }
    this.sources(page.sourceRefs, engineScope(current));
    return current;
  }
  private recordChange(input: ChangeInput, row: Row, page: EngineWikiPage, action: string, changeReason: string, extra: Row = {}): void {
    this.store.db.transaction(() => {
      const current = this.assertMutationSnapshot(input, row, page);
      if (current.status === "deprecated") throw new Error("A deprecated Wiki page cannot be changed");
      const result = this.store.db.prepare("UPDATE knowledge_wiki_pages SET title=?,body='',status='draft',current_revision=?,source_refs_json=?,updated_at=?,published_at=NULL WHERE id=? AND status=? AND current_revision=? AND source_refs_json=?")
        .run(page.title, page.currentRevision, JSON.stringify(page.sourceRefs), this.clock().toISOString(), page.id, current.status, current.current_revision, current.source_refs_json);
      if (!result.changes) throw new EngineWikiError("conflict", "Wiki review state changed concurrently; reload and retry");
      this.store.db.prepare("INSERT OR IGNORE INTO knowledge_wiki_revision_sources(page_id,revision,source_refs_json) VALUES (?,?,?)").run(page.id,page.currentRevision,JSON.stringify(page.sourceRefs));
      this.audit(input.actorId, row, action, changeReason, page.currentRevision, extra);
    }).immediate();
  }
  async publish(input: ChangeInput): Promise<EngineWikiPage> { return this.changeStatus(input, "published"); }
  async deprecate(input: ChangeInput): Promise<EngineWikiPage> { return this.changeStatus(input, "deprecated"); }
  private async changeStatus(input: ChangeInput, status: "published" | "deprecated"): Promise<EngineWikiPage> {
    const row = this.load(input, true), changeReason = reason(input.reason);
    if (status === "published" && this.duplicateOf(row)) throw new Error(`Duplicate Wiki page cannot be published; canonical page is ${this.duplicateOf(row)}`);
    const page = this.hydrate(row, await this.readRemote(row), input.actorId, input.isAdmin);
    if (page.status === "deprecated" && status === "published") throw new Error("A deprecated Wiki page cannot be published");
    if (status === "published" && !page.sourceRefs.length) throw new Error("Wiki publication requires at least one verified source citation");
    const now = this.clock().toISOString();
    return this.store.db.transaction(() => {
      const current = this.assertMutationSnapshot(input, row, page);
      if (current.status === "deprecated" && status !== "deprecated") throw new Error("A deprecated Wiki page cannot be published");
      if (page.status === status) return page;
      const result = this.store.db.prepare("UPDATE knowledge_wiki_pages SET status=?,title=?,current_revision=?,source_refs_json=?,updated_at=?,published_at=?,deprecated_at=? WHERE id=? AND status=? AND current_revision=? AND source_refs_json=?")
        .run(status, page.title, page.currentRevision, JSON.stringify(page.sourceRefs), now, status === "published" ? now : current.published_at ?? null, status === "deprecated" ? now : null, page.id, current.status, current.current_revision, current.source_refs_json);
      if (!result.changes) throw new EngineWikiError("conflict", "Wiki review state changed concurrently; reload and retry");
      this.audit(input.actorId, row, status === "published" ? "wiki.publish" : "wiki.deprecate", changeReason, page.currentRevision);
      return { ...page, status, publishedAt: status === "published" ? now : page.publishedAt, deprecatedAt: status === "deprecated" ? now : undefined };
    }).immediate();
  }
  private publishedVersions(row: Row): Set<number> {
    const audits = this.store.db.prepare("SELECT details_json FROM knowledge_audit WHERE entity_id=? AND action='wiki.publish'").all(row.id) as Row[];
    return new Set(audits.flatMap(audit => { try { const rev = JSON.parse(String(audit.details_json)).revision; return Number.isSafeInteger(rev) ? [rev] : []; } catch { return []; } }));
  }
  private async revision(row: Row, revision: number, actorId: number, current: Row, isAdmin = false): Promise<WikiPageRevision> {
    version(revision);
    if (!this.reviewer(actorId, optional(row.project_id), isAdmin) && !this.publishedVersions(row).has(revision)) throw new Error("Wiki revision has not been reviewed");
    // v0.8.3 stores only superseded snapshots. The current body belongs to the page.
    const remote = revision === version(current.version) ? current : await this.request("GET", "/revisions/" + encodeURIComponent(this.slug(row)) + "?version=" + revision);
    if (remote.slug !== this.slug(row) || version(remote.version) !== revision || typeof remote.content !== "string" || typeof remote.title !== "string") throw new EngineWikiError("invalid_response", "Knowledge engine returned a mismatched Wiki revision");
    safeContent({ title: remote.title, body: remote.content });
    const audits = this.store.db.prepare("SELECT actor_id,details_json FROM knowledge_audit WHERE entity_id=? AND action IN ('wiki.create','wiki.edit','wiki.rollback') ORDER BY occurred_at DESC").all(row.id) as Row[];
    const audit = audits.map(value => { try { return { actor: Number(value.actor_id), details: JSON.parse(String(value.details_json)) as Row }; } catch { return undefined; } }).find(value => value?.details.revision === revision);
    return { id: String(row.id) + ":r" + revision, pageId: String(row.id), revision, title: remote.title, body: remote.content,
      changeReason: optional(audit?.details.reason) ?? "Upstream revision", authorId: audit?.actor ?? 0, createdAt: optional(remote.edited_at) ?? optional(remote.updated_at) ?? optional(remote.created_at) ?? "" };
  }
  async listRevisions(input: PageInput & { limit?: number; offset?: number }): Promise<WikiPageRevision[]> {
    const row = this.load(input);
    const current = await this.readRemote(row);
    const page = this.hydrate(row, current, input.actorId, input.isAdmin);
    const limit = Math.max(1, Math.min(100, Math.trunc(input.limit ?? 50))), offset = Math.max(0, Math.trunc(input.offset ?? 0));
    const revisions: WikiPageRevision[] = [];
    const allowed = this.reviewer(input.actorId, optional(row.project_id), input.isAdmin) ? undefined : this.publishedVersions(row);
    const visible = !allowed || allowed.has(page.currentRevision) ? [page.currentRevision] : [];
    const seen = new Set([page.currentRevision]);
    let historyOffset = 0, previous = page.currentRevision;
    // Filter reviewed versions before slicing, so hidden drafts do not create
    // empty pages. Fetch metadata in bounded pages; only fetch selected bodies.
    while (visible.length < offset + limit) {
      if (historyOffset >= 20_000) throw new EngineWikiError("unavailable", "Wiki history exceeds the safe pagination limit");
      const result = await this.request("GET", "/revisions/" + encodeURIComponent(this.slug(row)) + "?limit=200&offset=" + historyOffset);
      if (!Array.isArray(result.revisions) || !Number.isSafeInteger(result.total) || Number(result.total) < 0) throw new EngineWikiError("invalid_response", "Knowledge engine returned invalid Wiki history");
      if (version(result.current_version) !== page.currentRevision) throw new EngineWikiError("conflict", "Wiki changed while reading history; reload and retry");
      for (const raw of result.revisions) {
        const rev = version(object(raw).version);
        if (seen.has(rev) || rev >= previous) throw new EngineWikiError("invalid_response", "Knowledge engine returned inconsistent Wiki history");
        seen.add(rev); previous = rev;
        if (!allowed || allowed.has(rev)) visible.push(rev);
      }
      historyOffset += result.revisions.length;
      if (historyOffset >= Number(result.total)) break;
      if (!result.revisions.length) throw new EngineWikiError("invalid_response", "Wiki history ended before its reported total");
    }
    for (const rev of visible.slice(offset, offset + limit)) revisions.push(await this.revision(row, rev, input.actorId, current, input.isAdmin));
    this.load(input);
    this.hydrate(row, current, input.actorId, input.isAdmin);
    return revisions;
  }
  async diffRevisions(input: PageInput & { fromRevision: number; toRevision: number }): Promise<string> {
    const row = this.load(input);
    const current = await this.readRemote(row);
    this.hydrate(row, current, input.actorId, input.isAdmin);
    const from = await this.revision(row, input.fromRevision, input.actorId, current, input.isAdmin), to = await this.revision(row, input.toRevision, input.actorId, current, input.isAdmin);
    this.load(input);
    return createTwoFilesPatch(String(row.page_key) + "@r" + from.revision, String(row.page_key) + "@r" + to.revision, from.body, to.body, "", "");
  }
  async rollback(input: ChangeInput & { revision: number }): Promise<EngineWikiPage> {
    const row = this.load(input, true), changeReason = reason(input.reason);
    if (row.status === "deprecated") throw new Error("A deprecated Wiki page cannot be rolled back");
    const current = await this.readRemote(row);
    const page = this.hydrate(row, current, input.actorId, input.isAdmin);
    version(input.revision);
    this.assertMutationSnapshot(input, row, page);
    if (input.revision === page.currentRevision) return this.store.db.transaction(() => { this.assertMutationSnapshot(input, row, page); return page; }).immediate();
    await this.revision(row, input.revision, input.actorId, current, input.isAdmin);
    const remote = await this.request("POST", "/revert", { slug: this.slug(row), version: input.revision });
    const changed = this.hydrate({ ...row, status: "draft" }, remote, input.actorId, input.isAdmin);
    this.recordChange(input, row, changed, "wiki.rollback", changeReason, { rolledBackTo: input.revision });
    return changed;
  }
  list(input: WikiPageListQuery & { signal?: AbortSignal }) {
    return this.selectPages(input, false);
  }
  /** Internal merge result, bounded by the same upstream page and size caps. */
  async listForMerge(input: WikiPageListQuery & { signal?: AbortSignal }) {
    const rejected: WikiEngineSnapshot[] = [];
    const result = await this.selectPages(input, true, rejected);
    return { ...result, rejected };
  }
  private async selectPages(input: WikiPageListQuery & { signal?: AbortSignal }, merge: boolean, rejected?: WikiEngineSnapshot[]): Promise<{ items: EngineWikiPageSummary[]; total: number; limit: number; offset: number }> {
    input.signal?.throwIfAborted();
    const limit = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 50))), offset = Math.max(0, Math.min(1_000_000, Math.trunc(input.offset ?? 0)));
    const candidates = this.store.db.prepare("SELECT rowid AS __wiki_rowid,* FROM knowledge_wiki_pages WHERE id LIKE ?").all(this.prefix + "%") as Row[];
    const knownSlugs = new Set(candidates.map(row => this.slug(row)));
    const visible = input.visiblePageIds && new Set(input.visiblePageIds);
    const bySlug = new Map(canonicalWikiRows(candidates).filter(row => {
      const scope = engineScope(row);
      return (!visible || visible.has(String(row.id))) && this.canRead(input.actorId, scope.projectId) && this.inContext(scope, input) &&
        (!input.status || row.status === input.status) && (this.reviewer(input.actorId, scope.projectId, input.isAdmin) || row.status === "published") &&
        (["productVersion", "topicId", "solution", "module"] as const).every(key => !input[key] || scope[key] === input[key]);
    }).map(row => [this.slug(row), row]));
    const items: EngineWikiPageSummary[] = [];
    let total = 0;
    // -1 denotes an earlier result outside the requested public window.
    const seenCanonical = new Map<string, number>();
    const maxPages = Math.max(1, Math.min(1000, this.options.maxListPages ?? 100));
    for (let page = 1; page <= maxPages; page++) {
      const params = new URLSearchParams({ page: String(page), page_size: "100", sort_by: "updated_at", sort_order: "desc" });
      if (input.search?.trim()) params.set("query", input.search.trim());
      const result = await this.request("GET", "/pages?" + params, undefined, input.signal);
      input.signal?.throwIfAborted();
      if (!this.canRead(input.actorId, input.projectId)) throw new Error("Knowledge access denied");
      if (!Array.isArray(result.pages) || result.pages.length > 100 || !Number.isSafeInteger(result.total_pages) || Number(result.total_pages) < 0) throw new EngineWikiError("invalid_response", "Knowledge engine returned invalid Wiki pagination");
      // Observe raw aliases before hydration. An unverified or missing
      // document cannot contribute a hydrated citation to the final check.
      let window: WikiEngineSnapshot | undefined;
      if (rejected && visible && this.options.assertCurrent) {
        const refs = new Set<string>();
        for (const value of result.pages) {
          const remote = object(value), row = bySlug.get(String(remote.slug));
          if (!row) continue;
          for (const ref of storedStrings(row.source_refs_json)) refs.add(ref);
          for (const ref of strings(remote.source_refs)) refs.add(ref.split("|", 1)[0]);
        }
        if (refs.size) {
          const ids = JSON.stringify([...refs]);
          window = { ids, epoch: wikiEngineSourceEpoch(this.store, ids) };
        }
      }
      for (const value of result.pages) {
        const remote = object(value);
        let row = bySlug.get(String(remote.slug));
        let discovered: EngineWikiPage | undefined;
        if (!row && !input.visiblePageIds && !knownSlugs.has(String(remote.slug)) && this.reviewer(input.actorId, input.projectId, input.isAdmin)) {
          try {
            discovered = await this.adoptFromEngine({ actorId: input.actorId, isAdmin: input.isAdmin, slug: String(remote.slug), projectId: input.projectId, environment: input.environment,
              productVersion: input.productVersion, topicId: input.topicId, solution: input.solution, module: input.module,
              signal: input.signal, reason: "Discovered source-verified engine Wiki draft" }, true);
            input.signal?.throwIfAborted();
            row = this.load({ actorId: input.actorId, isAdmin: input.isAdmin, id: discovered.id, projectId: input.projectId, environment: input.environment });
            bySlug.set(String(remote.slug), row); knownSlugs.add(String(remote.slug));
          } catch (error) { if (error instanceof WikiSourceError) continue; throw error; }
        }
        if (!row) continue;
        if (!this.canRead(input.actorId, input.projectId)) throw new Error("Knowledge access denied");
        const previous = seenCanonical.get(String(row.id));
        if (previous !== undefined && !discovered) continue;
        // The HTTP snapshot rechecks its catalog version before serialization.
        const identity = visible && this.options.assertCurrent ? {} : undefined;
        let hydrated: EngineWikiPage;
        try {
          const source = discovered && this.discoveryResponses.get(discovered);
          const live = source ?? (this.slug(row) === String(remote.slug) ? remote : await this.readRemote(row, input.signal));
          hydrated = this.hydrate(row, live, input.actorId, input.isAdmin, identity);
        } catch (error) {
          if (identity && error instanceof WikiSourceError) {
            if (window) { rejected?.push(window); window = undefined; }
            continue;
          }
          throw error;
        }
        if (input.status && hydrated.status !== input.status) {
          if (previous !== undefined) throw new EngineWikiError("conflict", "Wiki review state changed during discovery");
          continue;
        }
        const { body: _body, ...summary } = hydrated;
        // A new slug can extend the citations of an earlier canonical page.
        if (previous !== undefined) {
          if (previous >= 0) items[previous] = summary;
          continue;
        }
        const include = merge || (total >= offset && items.length < limit);
        seenCanonical.set(String(row.id), include ? items.length : -1);
        if (include) items.push(summary);
        total++;
      }
      input.signal?.throwIfAborted();
      if (page >= Number(result.total_pages)) return { items, total, limit: merge ? total : limit, offset: merge ? 0 : offset };
    }
    throw new EngineWikiError("unavailable", "Wiki result set exceeds the safe pagination limit; narrow the search");
  }
}
