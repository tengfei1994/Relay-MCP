import { randomUUID } from "node:crypto";
import { createTwoFilesPatch } from "diff";
import { assertReviewer } from "./domain.js";
import { scanCandidateContent } from "./candidate-insight.js";
import type { KnowledgeStore } from "./store.js";
import { canonicalWikiRow, canonicalWikiRows } from "./wiki-identity.js";
import { buildWikiDirectoryPath, buildWikiDirectoryPaths } from "./wiki-directory.js";
import { assignmentsByPage, refreshWikiDirectoryAssignments } from "./wiki-directory-assignments.js";
import { readingOrder } from "./wiki-topics.js";
import type { WikiFigure, FigurePlacement } from "./wiki-figures.js";
import { articleTarget } from "./wiki-plans.js";
export const WIKI_SECTION_KINDS = ["common", "version", "difference"] as const;
export type WikiSectionKind = (typeof WIKI_SECTION_KINDS)[number];
export interface WikiCitation {
  documentId: string;
  externalDocumentId?: string;
  title?: string;
  productVersion?: string;
  sourceLocator?: string;
  sourceSha256?: string;
  chunkIds: string[];
}
export interface WikiSection {
  id: string;
  key: string;
  kind: WikiSectionKind;
  productVersion?: string;
  title: string;
  body: string;
  sortOrder: number;
  currentRevision: number;
  citations: WikiCitation[];
  figures?: WikiFigure[];
}

export interface WikiGenerationInput {
  topicGroupId: string;
  pageKey: string;
  title: string;
  body: string;
  projectId?: string;
  environment?: string;
  solution?: string;
  module?: string;
  supportedVersions: string[];
  sourceRefs: string[];
  sections: Array<Omit<WikiSection, "id" | "currentRevision" | "citations"> & { citations: WikiCitation[] }>;
  directoryPath?: string;
  fingerprint: string;
  article?: { memberTopics: string[]; layout: Record<string, FigurePlacement[]> };
}

export const WIKI_PAGE_STATUSES = ["draft", "published", "deprecated"] as const;
export type WikiPageStatus = (typeof WIKI_PAGE_STATUSES)[number];

/**
 * Stable DTO returned to HTTP/MCP adapters. It intentionally carries no
 * provider internals: no WeKnora token, knowledge-base id or raw provider
 * payload ever leaves this service.
 */
export interface WikiPage {
  id: string;
  pageKey: string;
  title: string;
  body: string;
  status: WikiPageStatus;
  projectId?: string;
  environment?: string;
  productVersion?: string;
  topicId?: string;
  topicGroupId?: string;
  supportedVersions?: string[];
  solution?: string;
  module?: string;
  sourceRefs: string[];
  citations?: WikiCitation[];
  sections?: WikiSection[];
  generationStatus?: string;
  generationFingerprint?: string;
  directoryPath?: string;
  directoryContext?: string;
  sectionCount?: number;
  sourceCount?: number;
  currentRevision: number;
  createdBy: number;
  createdAt: string;
  updatedAt: string;
  publishedAt?: string;
  deprecatedAt?: string;
  /** Present for a retained duplicate; normal lists omit duplicate rows. */
  duplicateOf?: string;
}

export type WikiPageSummary = Omit<WikiPage, "body">;

export interface WikiPageRevision {
  id: string;
  pageId: string;
  revision: number;
  title: string;
  body: string;
  changeReason: string;
  authorId: number;
  createdAt: string;
}

export interface WikiPageListQuery {
  actorId: number;
  visiblePageIds?: string[];
  isAdmin?: boolean;
  projectId?: string;
  environment?: string;
  status?: WikiPageStatus;
  productVersion?: string;
  topicId?: string;
  topicGroupId?: string;
  solution?: string;
  module?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface WikiPageListResult {
  items: WikiPageSummary[];
  total: number;
  limit: number;
  offset: number;
}
export interface WikiNavigationQuery extends WikiPageListQuery {
  path?: string;
  readTopic?: boolean;
}

export interface WikiNavigationNode {
  key: string;
  path: string[];
  label: string;
  count: number;
  pageCount: number;
  hasChildren: boolean;
  readingCount: number;
}

export interface WikiNavigationResult {
  path: string[];
  nodes: WikiNavigationNode[];
  pages: WikiPageSummary[];
  articles?: WikiPage[];
  total: number;
  descendantTotal: number;
  readingCount: number;
  versions: string[];
  limit: number;
  offset: number;
  search: boolean;
}

function directorySegments(value: unknown): string[] {
  return String(value ?? "").split(/[\\/]+/).map((part) => part.trim()).filter(Boolean);
}

export type WikiOutlineLevel = Pick<WikiNavigationResult, "path" | "nodes" | "descendantTotal" | "readingCount" | "versions" | "search"> & {
  ids: string[];
  readable: boolean;
};
export type WikiOutlineIndex = Map<string, WikiOutlineLevel>;

function isReadingTopic(row: Record<string,unknown>) {
  return row.classification_source === "reading_topic" || row.classification_source === "api_topic" || row.classification_source === "official_topic";
}

function pageFromRow(row: Record<string, unknown>, duplicateOf?: string): WikiPage {
  const page: WikiPage = {
    id: String(row.id),
    pageKey: String(row.page_key),
    title: String(row.title),
    body: String(row.body),
    status: String(row.status) as WikiPageStatus,
    projectId: row.project_id ? String(row.project_id) : undefined,
    environment: row.environment ? String(row.environment) : undefined,
    productVersion: row.product_version ? String(row.product_version) : undefined,
    topicId: row.topic_id ? String(row.topic_id) : undefined,
    topicGroupId: row.topic_group_id ? String(row.topic_group_id) : undefined,
    supportedVersions: parseStrings(row.supported_versions_json),
    solution: row.solution ? String(row.solution) : undefined,
    module: row.module ? String(row.module) : undefined,
    sourceRefs: parseStrings(row.source_refs_json),
    sections: [],
    generationStatus: row.generation_status ? String(row.generation_status) : undefined,
    generationFingerprint: row.generation_fingerprint ? String(row.generation_fingerprint) : undefined,
    directoryPath: row.directory_path ? String(row.directory_path) : undefined,
    sectionCount: row.__section_count == null ? undefined : Number(row.__section_count),
    sourceCount: row.__source_count == null ? undefined : Number(row.__source_count),
    currentRevision: Number(row.current_revision),
    createdBy: Number(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    publishedAt: row.published_at ? String(row.published_at) : undefined,
    deprecatedAt: row.deprecated_at ? String(row.deprecated_at) : undefined,
  };
  if (duplicateOf) page.duplicateOf = duplicateOf;
  return page;
}

function parseStrings(value: unknown): string[] {
  try {
    const parsed = JSON.parse(String(value ?? "[]"));
    return Array.isArray(parsed) ? [...new Set(parsed.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map(item => item.trim()))] : [];
  } catch {
    return [];
  }
}

// Hide a former machine draft only when this reader can open a replacement
// covering all its sources. Explicit lookups and revision history still work.
function withoutCoveredDrafts(store: KnowledgeStore, rows: Record<string, unknown>[]) {
  if (rows.length === 0) return rows;
  const ids = JSON.stringify(rows.map(row => row.id));
  // SQLite preserves CROSS JOIN order. Expand current article memberships
  // before comparing sources, never every draft against every visible page.
  const covered = store.db.prepare(`SELECT DISTINCT old.id
    FROM knowledge_wiki_pages p
    CROSS JOIN knowledge_wiki_article_revisions r ON r.page_id=p.id AND r.revision=p.current_revision
    CROSS JOIN json_each(r.member_topics_json) m
    CROSS JOIN knowledge_wiki_pages old INDEXED BY idx_wiki_article_topic ON old.topic_group_id=m.value
      AND old.project_id IS p.project_id AND old.environment IS p.environment
    WHERE p.id IN (SELECT value FROM json_each(?)) AND p.status<>'deprecated'
      AND old.id<>p.id AND old.status='draft' AND old.created_by=0 AND old.generation_status='succeeded'
      AND NOT EXISTS(SELECT 1 FROM knowledge_wiki_page_revisions h WHERE h.page_id=old.id AND h.author_id<>0)
      AND NOT EXISTS(SELECT value FROM json_each(old.source_refs_json) EXCEPT SELECT value FROM json_each(p.source_refs_json))`)
    .pluck().all(ids);
  const hidden = new Set(covered);
  return rows.filter(row => !hidden.has(row.id));
}

function revisionFromRow(row: Record<string, unknown>): WikiPageRevision {
  return {
    id: String(row.id),
    pageId: String(row.page_id),
    revision: Number(row.revision),
    title: String(row.title),
    body: String(row.body),
    changeReason: String(row.change_reason),
    authorId: Number(row.author_id),
    createdAt: String(row.created_at),
  };
}

function summaryFromRow(row: Record<string, unknown>): WikiPageSummary {
  const { body: _body, ...summary } = pageFromRow(row);
  return summary;
}

function hydratePage(store: KnowledgeStore, page: WikiPage): WikiPage {
  const assignment = assignmentsByPage(store, { projectId: page.projectId, environment: page.environment }).get(page.id);
  if (assignment) {
    page.directoryPath = assignment.displayPath.join("/");
    if (assignment.directoryContext) page.directoryContext = assignment.directoryContext;
  } else if (page.sourceRefs.length > 0) {
    try {
      page.directoryPath = buildWikiDirectoryPath(store, { title: page.title, sourceRefs: page.sourceRefs, solution: page.solution, module: page.module });
    } catch {
      // Keep the persisted path when older graph projections are unavailable.
    }
  }
  return hydrateSections(store, page);
}

function hydrateSections(store: KnowledgeStore, page: WikiPage): WikiPage {
  const sectionRows = store.db.prepare("SELECT * FROM knowledge_wiki_sections WHERE page_id=? ORDER BY sort_order,id").all(page.id) as Array<Record<string, unknown>>;
  const citationRows = store.db.prepare(`SELECT c.section_id,c.document_id,c.external_document_id,c.chunk_id,c.product_version,c.quote_hash,
    d.title,d.source_locator,d.source_sha256,p.version,p.source_path,p.engine_external_document_id
    FROM knowledge_wiki_section_citations c
    LEFT JOIN knowledge_documents d ON d.id=c.document_id
    LEFT JOIN knowledge_product_documents p ON p.id=c.document_id
    WHERE c.section_id IN (${sectionRows.map(() => "?").join(",")}) ORDER BY c.created_at,c.id`).all(...sectionRows.map(row => String(row.id))) as Array<Record<string, unknown>>;
  const bySection = new Map<string, Map<string, WikiCitation>>();
  for (const row of citationRows) {
    const sectionId = String(row.section_id), documentId = String(row.document_id);
    const key = `${documentId}\u0000${String(row.external_document_id ?? "")}`;
    let citations = bySection.get(sectionId);
    if (!citations) { citations = new Map(); bySection.set(sectionId, citations); }
    let citation = citations.get(key);
    if (!citation) {
      citation = {
        documentId,
        externalDocumentId: row.external_document_id ? String(row.external_document_id) : row.engine_external_document_id ? String(row.engine_external_document_id) : undefined,
        title: row.title ? String(row.title) : undefined,
        productVersion: row.product_version ? String(row.product_version) : row.version ? String(row.version) : undefined,
        sourceLocator: row.source_locator ? String(row.source_locator) : row.source_path ? String(row.source_path) : undefined,
        sourceSha256: row.source_sha256 ? String(row.source_sha256) : undefined,
        chunkIds: [],
      };
      citations.set(key, citation);
    }
    if (row.chunk_id && !citation.chunkIds.includes(String(row.chunk_id))) citation.chunkIds.push(String(row.chunk_id));
  }
  page.sections = sectionRows.map(row => ({
    id: String(row.id), key: String(row.section_key), kind: String(row.section_kind) as WikiSectionKind,
    productVersion: row.product_version ? String(row.product_version) : undefined, title: String(row.title), body: String(row.body),
    sortOrder: Number(row.sort_order), currentRevision: Number(row.current_revision),
    citations: [...(bySection.get(String(row.id))?.values() ?? [])],
  }));
  page.citations = [...new Map(page.sections.flatMap(section => section.citations).map(citation => [`${citation.documentId}\u0000${citation.externalDocumentId ?? ""}`, citation])).values()];
  return page;
}

function requireReason(reason: string): string {
  const trimmed = String(reason ?? "").trim();
  if (!trimmed) throw new Error("A change reason is required");
  return trimmed.slice(0, 2_000);
}

function editedArticle(body: string, sections: WikiGenerationInput["sections"], layout: string) {
  // A free-form rewrite becomes a plain Markdown article. When the author
  // keeps the generated outline, retain the unaffected section illustrations.
  const parts = body.trim().split(/^## /m);
  if (parts.length !== sections.length + 1 || !/^# [^\n]+$/.test(parts[0].trim())) return;
  const placements = JSON.parse(layout) as Record<string, FigurePlacement[]>;
  const next: WikiGenerationInput["sections"] = [];
  for (const [index, section] of sections.entries()) {
    const part = parts[index + 1];
    const heading = part.indexOf("\n");
    if (heading === -1 || part.slice(0, heading).trim() !== section.title) return;
    const content = part.slice(heading + 1).trim();
    if (!content) return;
    if (content !== section.body) delete placements[section.key];
    next.push({ ...section, body: content });
  }
  return { sections: next, layout: JSON.stringify(placements) };
}

function optionalText(value: string | undefined, max: number): string | undefined {
  const trimmed = String(value ?? "").trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}


/**
 * Relay-native Wiki core service (#54). Pages have a stable page_key identity
 * and an append-only revision history: edits, publishes, deprecations and
 * rollbacks are ACL-checked, transactional and audited. Rollback always
 * appends a new revision. Only the separate, opt-in retention worker can
 * archive and remove untouched machine drafts and their old revisions.
 */
export class WikiService {
  constructor(private readonly store: KnowledgeStore, private readonly clock: () => Date = () => new Date()) {}

  private loadRow(id: string): Record<string, unknown> {
    const row = this.store.db.prepare("SELECT * FROM knowledge_wiki_pages WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error("Wiki page not found");
    return row;
  }
  private localRows(): Array<Record<string, unknown>> {
    return this.store.db.prepare("SELECT rowid AS __wiki_rowid,* FROM knowledge_wiki_pages WHERE id NOT LIKE 'engine-wiki:%'").all() as Array<Record<string, unknown>>;
  }

  private duplicateOf(row: Record<string, unknown>): string | undefined {
    // A page detail request only needs identity and rank, never the bodies
    // of all other articles. Keep the same canonical key for legacy pages.
    const rows = this.store.db.prepare(`SELECT rowid AS __wiki_rowid,id,page_key,project_id,environment,status,created_at,
      topic_group_id,topic_id,external_slug,source_refs_json,title,product_version,solution,module
      FROM knowledge_wiki_pages WHERE id NOT LIKE 'engine-wiki:%'`).all() as Record<string, unknown>[];
    const canonical = canonicalWikiRow(rows, row);
    return String(canonical.id) === String(row.id) ? undefined : String(canonical.id);
  }

  private assertCanonical(row: Record<string, unknown>): void {
    const duplicateOf = this.duplicateOf(row);
    if (duplicateOf) throw new Error(`Duplicate Wiki page cannot be published; canonical page is ${duplicateOf}`);
  }


  /** Global pages are public once published; project ACL controls draft reads. */
  private canReadPage(actorId: number, projectId: string | undefined, status: WikiPageStatus = "published", isAdmin = false, environment?: string): boolean {
    if (!projectId && environment) return false;
    if (projectId) {
      const acl = this.store.db.prepare("SELECT can_read FROM knowledge_acl WHERE project_id = ? AND user_id = ?").get(projectId, actorId) as { can_read?: number } | undefined;
      return acl?.can_read === 1;
    }
    if (status === "published") return true;
    if (isAdmin) return true;
    return Boolean(this.store.db.prepare("SELECT 1 FROM knowledge_acl WHERE user_id = ? AND can_read = 1 LIMIT 1").get(actorId));
  }

  private assertReader(actorId: number, projectId: string | undefined, status?: WikiPageStatus, isAdmin = false, environment?: string): void {
    if (!this.canReadPage(actorId, projectId, status, isAdmin, environment)) throw new Error("Knowledge access denied");
  }

  private assertRequestedScope(row: Record<string, unknown>, projectId?: string, environment?: string, strict = true): void {
    const requestedProject = optionalText(projectId, 200);
    const requestedEnvironment = optionalText(environment, 200);
    if (requestedEnvironment && !requestedProject) throw new Error("Knowledge access denied");
    // Older direct callers did not carry scope. Keep those calls compatible,
    // while ActiveWiki/HTTP callers pass isAdmin and therefore use strict
    // exact-scope enforcement.
    if (!strict && !requestedProject && !requestedEnvironment) return;
    const pageProject = row.project_id ? String(row.project_id) : undefined;
    const pageEnvironment = row.environment ? String(row.environment) : undefined;
    // An omitted scope is safe only for a truly global page in strict mode.
    if (requestedProject !== pageProject || requestedEnvironment !== pageEnvironment) throw new Error("Knowledge access denied");
  }

  private assertPageReviewer(actorId: number, projectId: string | undefined, isAdmin = false): void {
    if (projectId) {
      this.assertReader(actorId, projectId);
      const acl = this.store.db.prepare("SELECT can_review FROM knowledge_acl WHERE project_id = ? AND user_id = ?").get(projectId, actorId) as { can_review?: number } | undefined;
      assertReviewer(acl?.can_review === 1);
      return;
    }
    if (isAdmin) return;
    const acl = this.store.db.prepare("SELECT 1 FROM knowledge_acl WHERE user_id = ? AND can_read = 1 AND can_review = 1 LIMIT 1").get(actorId);
    assertReviewer(Boolean(acl));
  }

  private hasColumn(columnName: string): boolean {
    return (this.store.db.prepare("PRAGMA table_info(knowledge_wiki_pages)").all() as Array<{ name?: unknown }>).some(column => column.name === columnName);
  }

  private hasEnvironmentColumn(): boolean {
    return this.hasColumn("environment");
  }

  private assertNoSecrets(content: Record<string, unknown>): void {
    const disallowed = scanCandidateContent(content);
    if (disallowed) throw new Error(`Wiki content contains ${disallowed}`);
  }

  /** Server-side pagination, filtering and title/body search with ACL. */
  list(input: WikiPageListQuery): WikiPageListResult {
    return this.selectPages(input, false);
  }

  /** Internal full local result for a cross-provider merge. Public pages remain capped. */
  listForMerge(input: WikiPageListQuery): WikiPageListResult {
    return this.selectPages(input, true);
  }

  private selectPages(input: WikiPageListQuery, merge: boolean): WikiPageListResult {
    const limit = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 50)));
    const offset = merge ? 0 : Math.max(0, Math.trunc(input.offset ?? 0));
    const projectId = optionalText(input.projectId, 200);
    const environment = optionalText(input.environment, 200);
    if (projectId) this.assertReader(input.actorId, projectId, "published", input.isAdmin, environment);
    const environmentSql = this.hasEnvironmentColumn() ? "p.environment" : "NULL";
    const where: string[] = ["p.id NOT LIKE 'engine-wiki:%'"];
    const params: Record<string, unknown> = { actorId: input.actorId, isAdmin: input.isAdmin ? 1 : 0, projectId: projectId ?? null, environment: environment ?? null };
    // Fetch the complete ACL-visible scope first. Canonical selection must
    // happen before status/search filters, otherwise a matching duplicate can
    // incorrectly displace its retained canonical row.
    if (projectId) {
      where.push(`(
        (p.project_id IS NULL AND ${environmentSql} IS NULL AND
          (p.status = 'published' OR @isAdmin = 1 OR EXISTS (
            SELECT 1 FROM knowledge_acl a WHERE a.user_id = @actorId AND a.can_read = 1
          )))
        OR
        (p.project_id = @projectId AND
          ((@environment IS NULL AND ${environmentSql} IS NULL) OR ${environmentSql} = @environment) AND
          EXISTS (
            SELECT 1 FROM knowledge_acl a WHERE a.project_id = @projectId AND a.user_id = @actorId AND a.can_read = 1
          ))
      )`);
    } else {
      where.push(`(
        p.project_id IS NULL AND ${environmentSql} IS NULL AND
        (p.status = 'published' OR @isAdmin = 1 OR EXISTS (
          SELECT 1 FROM knowledge_acl a WHERE a.user_id = @actorId AND a.can_read = 1
        ))
      )`);
    }
    if (input.visiblePageIds) { where.push("p.id IN (SELECT value FROM json_each(@visiblePageIds))"); params.visiblePageIds = JSON.stringify(input.visiblePageIds); }
    const predicate = where.join("\n AND ");
    const optionalColumn = (column: string): string => this.hasColumn(column) ? `p.${column}` : `NULL AS ${column}`;
    const summaryColumns = [
      "p.id", "p.page_key", "p.title", "p.status", "p.project_id", optionalColumn("environment"),
      "p.product_version", "p.topic_id", optionalColumn("topic_group_id"), "p.solution", "p.module",
      "p.source_refs_json", optionalColumn("supported_versions_json"), optionalColumn("generation_status"),
      optionalColumn("generation_fingerprint"), optionalColumn("directory_path"), optionalColumn("external_slug"),
      "p.current_revision", "p.created_by", "p.created_at", "p.updated_at", "p.published_at", "p.deprecated_at",
    ].join(",");
    // Keep body out of the summary candidate scan. A body predicate, when
    // requested, runs as one bounded SQL candidate query after canonical rows
    // and metadata filters have been selected.
    const rows = this.store.db.prepare(`SELECT p.rowid AS __wiki_rowid,${summaryColumns},
      (SELECT COUNT(*) FROM knowledge_wiki_sections s WHERE s.page_id=p.id) AS __section_count,
      (SELECT COUNT(DISTINCT c.document_id) FROM knowledge_wiki_section_citations c JOIN knowledge_wiki_sections s ON s.id=c.section_id WHERE s.page_id=p.id) AS __source_count
      FROM knowledge_wiki_pages p WHERE ${predicate} ORDER BY p.updated_at DESC, p.id`).all(params) as Array<Record<string, unknown>>;
    let canonical = withoutCoveredDrafts(this.store, canonicalWikiRows(rows));
    if (input.status) canonical = canonical.filter(row => row.status === input.status);
    if (input.productVersion) {
      const candidateIds = JSON.stringify(canonical.map(row => String(row.id)));
      const sectionIds = new Set((this.store.db.prepare(`SELECT DISTINCT s.page_id
        FROM knowledge_wiki_sections s
        WHERE s.product_version=? AND s.page_id IN (SELECT value FROM json_each(?))`).all(input.productVersion, candidateIds) as Array<{ page_id: unknown }>).map(row => String(row.page_id)));
      canonical = canonical.filter(row => row.product_version === input.productVersion || parseStrings(row.supported_versions_json).includes(input.productVersion!) || sectionIds.has(String(row.id)));
    }
    if (input.topicId) canonical = canonical.filter(row => row.topic_id === input.topicId || row.topic_group_id === input.topicId);
    if (input.topicGroupId) canonical = canonical.filter(row => row.topic_group_id === input.topicGroupId);
    if (input.solution) canonical = canonical.filter(row => row.solution === input.solution);
    if (input.module) canonical = canonical.filter(row => row.module === input.module);
    const term = input.search?.trim();
    if (term) {
      const escaped = term.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
      const pattern = `%${escaped}%`;
      const matchingIds = new Set((this.store.db.prepare(`SELECT p.id
        FROM knowledge_wiki_pages p
        WHERE p.id IN (SELECT value FROM json_each(?))
          AND (LOWER(p.title) LIKE ? ESCAPE '\\' OR LOWER(p.body) LIKE ? ESCAPE '\\')`)
        .all(JSON.stringify(canonical.map(row => String(row.id))), pattern.toLocaleLowerCase(), pattern.toLocaleLowerCase()) as Array<{ id: unknown }>).map(row => String(row.id)));
      canonical = canonical.filter(row => matchingIds.has(String(row.id)));
    }
    const selected = (merge ? canonical : canonical.slice(offset, offset + limit)).map(summaryFromRow);
    const persisted = (() => {
      try { return assignmentsByPage(this.store, { projectId, environment }); } catch { return new Map(); }
    })();
    const missing = selected.filter(item => !persisted.has(item.id));
    const directoryPaths = new Map<string, string>();
    for (let start = 0; start < missing.length; start += 200) {
      const batch = missing.slice(start, start + 200);
      const paths = buildWikiDirectoryPaths(this.store, batch);
      batch.forEach((item, index) => directoryPaths.set(item.id, paths[index]));
    }
    return {
      items: selected.map(item => {
        const assignment = persisted.get(String(item.id));
        return {
          ...item,
          directoryPath: assignment?.displayPath.join("/") ?? directoryPaths.get(item.id),
          ...(assignment?.directoryContext ? { directoryContext: assignment.directoryContext } : {}),
        };
      }),
      total: canonical.length,
      limit: merge ? selected.length : limit,
      offset,
    };
  }

  /**
   * Return one level of the source-backed Wiki outline. The assignment table
   * is already canonical and scope-specific. Only fetch bodies for a bounded
   * window when a reader requests the assembled topic.
   */
  listNavigation(input: WikiNavigationQuery): WikiNavigationResult {
    const index = this.navigationIndex(input,false);
    return this.navigationWindow(input, index.get(directorySegments(input.path).join("/"))!);
  }

  navigationIndex(input: WikiNavigationQuery, reuse = true): WikiOutlineIndex {
    const projectId = optionalText(input.projectId, 200);
    const environment = optionalText(input.environment, 200);
    if (projectId) this.assertReader(input.actorId, projectId, "published", input.isAdmin, environment);
    const parentPath = directorySegments(input.path);
    const environmentSql = this.hasEnvironmentColumn() ? "p.environment" : "NULL";
    const where: string[] = [
      "p.id NOT LIKE 'engine-wiki:%'",
      "a.scope_project_id=@scopeProject",
      "a.scope_environment=@scopeEnvironment",
    ];
    const params: Record<string, unknown> = {
      actorId: input.actorId,
      isAdmin: input.isAdmin ? 1 : 0,
      projectId: projectId ?? null,
      environment: environment ?? null,
      scopeProject: projectId ?? "",
      scopeEnvironment: environment ?? "",
    };
    if (input.visiblePageIds) { where.push("p.id IN (SELECT value FROM json_each(@visiblePageIds))"); params.visiblePageIds = JSON.stringify(input.visiblePageIds); }
    if (projectId) {
      where.push(`(
        (p.project_id IS NULL AND ${environmentSql} IS NULL AND
          (p.status = 'published' OR @isAdmin = 1 OR EXISTS (
            SELECT 1 FROM knowledge_acl a2 WHERE a2.user_id = @actorId AND a2.can_read = 1
          )))
        OR
        (p.project_id = @projectId AND
          ((@environment IS NULL AND ${environmentSql} IS NULL) OR ${environmentSql} = @environment) AND
          EXISTS (
            SELECT 1 FROM knowledge_acl a2 WHERE a2.project_id = @projectId AND a2.user_id = @actorId AND a2.can_read = 1
          ))
      )`);
    } else {
      where.push(`(
        p.project_id IS NULL AND ${environmentSql} IS NULL AND
        (p.status = 'published' OR @isAdmin = 1 OR EXISTS (
          SELECT 1 FROM knowledge_acl a2 WHERE a2.user_id = @actorId AND a2.can_read = 1
        ))
      )`);
    }
    if (input.status) {
      where.push("p.status=@status");
      params.status = input.status;
    }
    if (input.productVersion) {
      where.push(`(
        p.product_version=@productVersion
        OR EXISTS (SELECT 1 FROM json_each(COALESCE(p.supported_versions_json,'[]')) WHERE value=@productVersion)
        OR EXISTS (SELECT 1 FROM knowledge_wiki_sections sv WHERE sv.page_id=p.id AND sv.product_version=@productVersion)
      )`);
      params.productVersion = input.productVersion;
    }
    if (input.topicId) {
      where.push("(p.topic_id=@topicId OR p.topic_group_id=@topicId)");
      params.topicId = input.topicId;
    }
    if (input.topicGroupId) {
      where.push("p.topic_group_id=@topicGroupId");
      params.topicGroupId = input.topicGroupId;
    }
    if (input.solution) {
      where.push("p.solution=@solution");
      params.solution = input.solution;
    }
    if (input.module) {
      where.push("p.module=@module");
      params.module = input.module;
    }
    const term = input.search?.trim();
    if (term) {
      const escaped = term.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
      where.push("(LOWER(p.title) LIKE @search ESCAPE '\\' OR LOWER(p.body) LIKE @search ESCAPE '\\')");
      params.search = `%${escaped.toLocaleLowerCase()}%`;
    }
    // Only retain ordering keys and IDs in the index. Bodies, source details
    // and full summaries are fetched for the requested window below.
    const rows = this.store.db.prepare(`SELECT p.id,p.title,p.product_version,p.supported_versions_json,
        p.project_id,a.display_path AS directory_path,a.classification_source,a.official_order
      FROM knowledge_wiki_directory_assignments a
      JOIN knowledge_wiki_pages p ON p.id=a.page_id
      WHERE ${where.join("\n AND ")}`).all(params) as Array<Record<string, unknown>>;
    const visible = withoutCoveredDrafts(this.store, rows);
    // A replacement article can live outside the requested branch. Narrow
    // only after the full visibility and coverage check, before sorting or
    // allocating the remaining levels of an uncached outline.
    let scoped = parentPath.length > 0 && (!reuse || !!term || visible.length > 100_000);
    if (!scoped && parentPath.length && visible.length > 5_000) {
      const paths = new Set<string>();
      for (const row of visible) {
        const path = String(row.directory_path ?? "");
        if (paths.has(path)) continue;
        for (let prefix=path; prefix && !paths.has(prefix); prefix=prefix.slice(0,Math.max(0,prefix.lastIndexOf("/"))))
          paths.add(prefix);
        if (paths.size >= 10_000) { scoped = true; break; }
      }
    }
    const selected = scoped ? visible.filter(row=>{
      const path = directorySegments(row.directory_path);
      return parentPath.every((part,i)=>path[i]===part);
    }) : visible;
    const entries = selected.map(row => ({row, path: directorySegments(row.directory_path),
      versions: [String(row.product_version ?? "").trim(), ...parseStrings(row.supported_versions_json)].filter(Boolean),
    }));
    const levels: WikiOutlineIndex = new Map();
    const titles = new Intl.Collator(undefined, { numeric: true });
    const work = [{path: scoped ? parentPath : [], items: entries}];
    while (work.length) {
      const {path, items} = work.pop()!;
      if (levels.has(path.join("/"))) continue;
      const firstPath = items[0]?.path ?? [];
      let depth = path.length;
      if (!term && !depth) {
        while (depth < firstPath.length && items.every(item => item.path[depth] === firstPath[depth])) depth++;
        const shared = items.filter(item => item.path.length === depth);
        if (shared.length > 1 && shared.every(item => isReadingTopic(item.row) &&
            (item.row.project_id || "") === (shared[0].row.project_id || ""))) depth = 0;
      }
      const branches = new Map<string, typeof entries>();
      const direct: typeof entries = [];
      const versions = new Set<string>();
      for (const item of items) {
        for (const version of item.versions) versions.add(version);
        if (term || item.path.length === depth) { direct.push(item); continue; }
        const key = item.path[depth];
        const group = branches.get(key) ?? [];
        group.push(item);
        branches.set(key,group);
      }
      const nodes: WikiNavigationNode[] = [];
      const positions=new Map<string,number>();
      // A child reduced to one page by a filter is still a separate topic
      // if flattening it would break the parent's assembled chapters.
      const keepChildren = path.length > 0 && direct.length > 1 && direct.every(({row}) =>
        isReadingTopic(row) && (row.project_id || "") === (direct[0].row.project_id || ""));
      const apiTitles = new Map<string,number>();
      const compacted = [...branches.values()].map(branch => {
        const head = branch[0].path;
        let end = depth + 1;
        while (end < head.length && branch.every(item => item.path[end] === head[end])) end++;
        // A singleton would display its page title, whereas a larger
        // branch displays the final segment of its compacted path.
        const label = branch.length === 1 ? String(branch[0].row.title) : head[end-1];
        if (branch.some(item=>item.row.classification_source === "api_topic"))
          apiTitles.set(label,(apiTitles.get(label) ?? 0)+1);
        return {branch,head,end,label};
      });
      for (const {branch,head,end,label} of compacted) {
        const ambiguous = (apiTitles.get(label) ?? 0) > 1;
        if (branch.length === 1 && !keepChildren && !ambiguous) { direct.push(branch[0]); continue; }
        const child = head.slice(0, end);
        const pageCount = branch.filter(item => item.path.length === end).length;
        for (const {row} of branch) if (row.official_order!=null) {
          const key=child.join("/");
          positions.set(key,Math.min(positions.get(key) ?? Infinity,Number(row.official_order)));
        }
        nodes.push({ key: child.join("/"), path: child, label: child[end-1], count: branch.length,
          pageCount, hasChildren: pageCount < branch.length, readingCount: branch.length });
        work.push({path: child, items: branch});
      }
      const topic = path.at(-1) ?? "";
      // Compaction can leave two distinct namespaces displaying just the
      // type name. Show enough of each path to distinguish sibling links.
      const siblings = new Map<string, WikiNavigationNode[]>();
      for (const node of nodes) {
        if (!siblings.has(node.label)) siblings.set(node.label,[]);
        siblings.get(node.label)!.push(node);
      }
      for (const group of siblings.values()) {
        if (group.length < 2) continue;
        let width = 2;
        const longest = Math.max(...group.map(node => node.path.length));
        while (width < longest && new Set(group.map(node=>node.path.slice(-width).join("/"))).size < group.length) width++;
        for (const node of group) node.label = node.path.slice(-width).join(" / ");
      }
      const order = direct.map(({row}) => ({id:String(row.id),title:String(row.title),rank:readingOrder(String(row.title),topic),
        position:Number(row.official_order ?? Infinity)}))
        .sort((a,b) => a.position-b.position || a.rank - b.rank || titles.compare(a.title,b.title) || a.id.localeCompare(b.id));
      levels.set(path.join("/"), {
        path, nodes: nodes.sort((a,b) => (positions.get(a.key)??Infinity)-(positions.get(b.key)??Infinity) ||
          titles.compare(a.label,b.label) || a.key.localeCompare(b.key)),
        ids: order.map(item => item.id), descendantTotal: items.length, readingCount: 0, versions: [...versions].sort(),
        search: Boolean(term), readable: Boolean(topic && !term && direct.length && (!nodes.length || direct.length > 1) &&
          direct.every(({row, path: parts}) => isReadingTopic(row) && parts.length === path.length &&
            (row.project_id || "") === (direct[0].row.project_id || ""))),
      });
      // A bookmark may point to a formerly visible level that has since
      // compacted, including paths narrowed to one result by a filter.
      if (!path.length && parentPath.length) {
        const matching = entries.filter(item => parentPath.every((part,i) => part === item.path[i]));
        work.unshift({path: parentPath, items: matching});
      }
    }
    // Count each assembled reading topic once, while retaining source page
    // totals for pagination, search results and the directory compatibility API.
    for (const level of [...levels.values()].sort((a,b) => b.path.length - a.path.length)) {
      level.readingCount = level.readable && level.ids.length ? 1 : level.ids.length;
      for (const node of level.nodes) {
        node.readingCount = levels.get(node.key)!.readingCount;
        level.readingCount += node.readingCount;
      }
    }
    return levels;
  }

  navigationWindow(input: WikiNavigationQuery, level: WikiOutlineLevel): WikiNavigationResult {
    const limit = Math.max(1, Math.min(input.readTopic ? 8 : 100, Math.trunc(input.limit ?? 50)));
    const offset = Math.max(0, Math.trunc(input.offset ?? 0));
    const ids = level.ids.slice(offset,offset+limit);
    const environmentSql = this.hasEnvironmentColumn() ? "p.environment" : "NULL";
    const rows = ids.length ? this.store.db.prepare(`SELECT p.id,p.page_key,p.title,p.status,p.project_id,${environmentSql} AS environment,
        p.product_version,p.topic_id,p.topic_group_id,p.solution,p.module,p.source_refs_json,p.supported_versions_json,
        p.generation_status,p.generation_fingerprint,p.current_revision,p.created_by,p.created_at,p.updated_at,
        p.published_at,p.deprecated_at,a.display_path AS directory_path,a.directory_context
      FROM json_each(?) j
      CROSS JOIN knowledge_wiki_pages p ON p.id=j.value
      CROSS JOIN knowledge_wiki_directory_assignments a ON a.page_id=p.id
        AND a.scope_project_id=? AND a.scope_environment=? ORDER BY j.key`)
      .all(JSON.stringify(ids),input.projectId?.trim() ?? "",input.environment?.trim() ?? "") as Record<string,unknown>[] : [];
    const pages = rows.map(row => {
      const page = summaryFromRow(row);
      if (row.directory_context) page.directoryContext = String(row.directory_context);
      return page;
    });
    const articles = input.readTopic && level.readable && pages.length ? pages.map(summary => {
      const { body } = this.store.db.prepare("SELECT body FROM knowledge_wiki_pages WHERE id=?").get(summary.id) as { body: string };
      return hydrateSections(this.store, { ...summary, body });
    }) : undefined;
    const { path, nodes, descendantTotal, readingCount, versions, search } = level;
    return { path, nodes, pages, readingCount, ...(articles ? { articles } : {}), total:level.ids.length,
      descendantTotal, versions, limit, offset, search };
  }

  get(input: { actorId: number; isAdmin?: boolean; id: string; projectId?: string; environment?: string }): WikiPage {
    const row = this.loadRow(input.id);
    this.assertRequestedScope(row, input.projectId, input.environment, input.isAdmin !== undefined);
    const projectId = row.project_id ? String(row.project_id) : undefined;
    const environment = row.environment ? String(row.environment) : undefined;
    this.assertReader(input.actorId, projectId, String(row.status) as WikiPageStatus, input.isAdmin, environment);
    return hydratePage(this.store, pageFromRow(row, this.duplicateOf(row)));
  }

  getByKey(input: { actorId: number; isAdmin?: boolean; pageKey: string; projectId?: string; environment?: string }): WikiPage {
    const row = this.store.db.prepare("SELECT * FROM knowledge_wiki_pages WHERE page_key = ?").get(input.pageKey) as Record<string, unknown> | undefined;
    if (!row) throw new Error("Wiki page not found");
    this.assertRequestedScope(row, input.projectId, input.environment, input.isAdmin !== undefined);
    const projectId = row.project_id ? String(row.project_id) : undefined;
    const environment = row.environment ? String(row.environment) : undefined;
    this.assertReader(input.actorId, projectId, String(row.status) as WikiPageStatus, input.isAdmin, environment);
    return hydratePage(this.store, pageFromRow(row, this.duplicateOf(row)));
  }

  /** Idempotent on page_key: a replay returns the existing page unchanged. */
  create(input: {
    actorId: number;
    isAdmin?: boolean;
    pageKey: string;
    title: string;
    body: string;
    projectId?: string;
    environment?: string;
    productVersion?: string;
    topicId?: string;
    topicGroupId?: string;
    supportedVersions?: string[];
    solution?: string;
    module?: string;
    sourceRefs?: string[];
    reason: string;
  }): WikiPage {
    const reason = requireReason(input.reason);
    const pageKey = String(input.pageKey ?? "").trim();
    if (!pageKey || pageKey.length > 300) throw new Error("A page_key of 1-300 characters is required");
    const title = String(input.title ?? "").trim();
    if (!title) throw new Error("A title is required");
    const body = String(input.body ?? "");
    if (!body.trim()) throw new Error("A body is required");
    this.assertNoSecrets({ title, body, sourceRefs: input.sourceRefs ?? [] });
    const projectId = optionalText(input.projectId, 200);
    const environment = optionalText(input.environment, 200);
    if (environment && !projectId) throw new Error("Knowledge access denied");
    const existing = this.store.db.prepare("SELECT * FROM knowledge_wiki_pages WHERE page_key = ?").get(pageKey) as Record<string, unknown> | undefined;
    if (existing) {
      this.assertRequestedScope(existing, projectId, environment, input.isAdmin !== undefined);
      this.assertReader(input.actorId, existing.project_id ? String(existing.project_id) : undefined, String(existing.status) as WikiPageStatus, input.isAdmin, existing.environment ? String(existing.environment) : undefined);
      return hydratePage(this.store, pageFromRow(existing, this.duplicateOf(existing)));
    }

    if (projectId) this.assertReader(input.actorId, projectId);
    else this.assertPageReviewer(input.actorId, undefined, input.isAdmin);
    if (environment && !this.hasEnvironmentColumn()) throw new Error("Wiki environment persistence is unavailable");
    const sourceRefs = [...new Set((input.sourceRefs ?? []).map((ref) => String(ref).trim()).filter(Boolean))].slice(0, 100);
    const candidate: Record<string, unknown> = {
      id: randomUUID(), page_key: pageKey, title, body, status: "draft", project_id: projectId ?? null,
      environment: environment ?? null, product_version: optionalText(input.productVersion, 120) ?? null,
      topic_id: optionalText(input.topicId, 200) ?? null, topic_group_id: optionalText(input.topicGroupId, 200) ?? optionalText(input.topicId, 200) ?? null, solution: optionalText(input.solution, 200) ?? null,
      module: optionalText(input.module, 200) ?? null, source_refs_json: JSON.stringify(sourceRefs),
      created_at: this.clock().toISOString(),
    };
    const existingTopics = this.localRows().filter(row => canonicalWikiRow([row, candidate], row).id === row.id);
    const canonical = existingTopics.length ? canonicalWikiRow(existingTopics, candidate) : candidate;
    if (String(canonical.id) !== String(candidate.id)) return pageFromRow(canonical, this.duplicateOf(canonical));
    const id = String(candidate.id), now = String(candidate.created_at);

    this.store.db.transaction(() => {
      const columns = this.hasEnvironmentColumn()
        ? "(id,page_key,title,body,status,project_id,environment,product_version,topic_id,solution,module,source_refs_json,current_revision,created_by,created_at,updated_at)"
        : "(id,page_key,title,body,status,project_id,product_version,topic_id,solution,module,source_refs_json,current_revision,created_by,created_at,updated_at)";
      const placeholders = this.hasEnvironmentColumn() ? "VALUES (?,?,?,?,'draft',?,?,?,?,?,?,?,?,?,?,?)" : "VALUES (?,?,?,?,'draft',?,?,?,?,?,?,?,?,?,?)";
      const values = this.hasEnvironmentColumn()
        ? [id, pageKey, title.slice(0, 500), body, projectId ?? null, environment ?? null, optionalText(input.productVersion, 120) ?? null, optionalText(input.topicId, 200) ?? null, optionalText(input.solution, 200) ?? null, optionalText(input.module, 200) ?? null, JSON.stringify(sourceRefs), 1, input.actorId, now, now]
        : [id, pageKey, title.slice(0, 500), body, projectId ?? null, optionalText(input.productVersion, 120) ?? null, optionalText(input.topicId, 200) ?? null, optionalText(input.solution, 200) ?? null, optionalText(input.module, 200) ?? null, JSON.stringify(sourceRefs), 1, input.actorId, now, now];
      this.store.db.prepare(`INSERT INTO knowledge_wiki_pages ${columns} ${placeholders}`).run(...values);
      this.store.db.prepare("UPDATE knowledge_wiki_pages SET topic_group_id=?,supported_versions_json=?,generation_status='manual' WHERE id=?").run(input.topicGroupId ?? input.topicId ?? null, JSON.stringify([...new Set((input.supportedVersions ?? (input.productVersion ? [input.productVersion] : [])).filter(Boolean))]), id);
      this.store.db.prepare("INSERT INTO knowledge_wiki_page_revisions(id,page_id,revision,title,body,change_reason,author_id,created_at) VALUES (?,?,?,?,?,?,?,?)")
        .run(randomUUID(), id, 1, title.slice(0, 500), body, reason, input.actorId, now);
      this.store.audit({ actorId: input.actorId, projectId, action: "wiki.create", entityType: "wiki_page", entityId: id, details: { pageKey, title: title.slice(0, 500), reason, revision: 1, sourceRefCount: sourceRefs.length } });
    })();
    const saved = this.loadRow(id);
    refreshWikiDirectoryAssignments(this.store, { projectId, environment, topicGroupIds: [String(input.topicGroupId ?? input.topicId ?? "")] });
    return hydratePage(this.store, pageFromRow(saved, this.duplicateOf(saved)));
  }

  /** Idempotent system write used by the background topic-level generator. */
  upsertGenerated(input: WikiGenerationInput): WikiPage {
    const pageKey = input.pageKey.trim(), title = input.title.trim(), body = input.body;
    if (!pageKey || pageKey.length > 300 || !title || !body.trim()) throw new Error("Generated Wiki identity and content are required");
    const topicGroupId = input.topicGroupId.trim();
    if (!topicGroupId) throw new Error("Generated Wiki topic group is required");
    const sourceRefs = [...new Set(input.sourceRefs.map(ref => ref.trim()).filter(Boolean))];
    if (!sourceRefs.length || sourceRefs.length > 500) throw new Error("Generated Wiki requires bounded source citations");
    this.assertNoSecrets({ title, body, sourceRefs });
    const sections = input.sections.map((section, index) => {
      const key = section.key.trim(), sectionTitle = section.title.trim(), sectionBody = section.body;
      if (!key || !sectionTitle || !sectionBody.trim()) throw new Error("Generated Wiki sections require a key, title and body");
      if (!WIKI_SECTION_KINDS.includes(section.kind)) throw new Error("Generated Wiki section kind is invalid");
      this.assertNoSecrets({ title: sectionTitle, body: sectionBody });
      const citations = [...new Map(section.citations.map(citation => [`${citation.documentId}\u0000${citation.chunkIds.join(",")}`, citation])).values()];
      if (!citations.length) throw new Error(`Generated Wiki section '${key}' has no citations`);
      for (const citation of citations) if (!sourceRefs.includes(citation.documentId)) throw new Error(`Generated Wiki citation '${citation.documentId}' is not in the page source set`);
      return { ...section, key, title: sectionTitle, body: sectionBody, sortOrder: Number.isFinite(section.sortOrder) ? section.sortOrder : index, citations };
    });
    if (!sections.length) throw new Error("Generated Wiki requires at least one section");
    const projectId = optionalText(input.projectId, 200) ?? null, environment = optionalText(input.environment, 200) ?? null;
    const target = articleTarget(this.store, input);
    const now = this.clock().toISOString();
    const savedId = this.store.db.transaction(() => {
      const existing = target(topicGroupId);
      if (existing?.protected || existing?.fingerprint === input.fingerprint) return existing.id;
      const savedId = existing?.id ?? randomUUID();
      if (!existing) {
        this.store.db.prepare(`INSERT INTO knowledge_wiki_pages(id,page_key,title,body,status,project_id,environment,product_version,topic_id,topic_group_id,solution,module,source_refs_json,supported_versions_json,generation_status,generation_fingerprint,directory_path,current_revision,created_by,created_at,updated_at)
          VALUES (?,?,?,?,'draft',?,?,?,?,?,?,?,?,?,'succeeded',?,?,1,0,?,?)`).run(
          savedId, pageKey, title, body, projectId, environment, null, topicGroupId, topicGroupId, input.solution ?? null, input.module ?? null,
          JSON.stringify(sourceRefs), JSON.stringify([...new Set(input.supportedVersions.filter(Boolean))]), input.fingerprint, input.directoryPath ?? null, now, now,
        );
      } else {
        const nextRevision = existing.revision + 1;
        this.store.db.prepare(`UPDATE knowledge_wiki_pages SET title=?,body=?,topic_id=?,topic_group_id=?,solution=?,module=?,source_refs_json=?,supported_versions_json=?,generation_status='succeeded',generation_fingerprint=?,directory_path=?,current_revision=?,updated_at=? WHERE id=?`)
          .run(title, body, topicGroupId, topicGroupId, input.solution ?? null, input.module ?? null, JSON.stringify(sourceRefs), JSON.stringify([...new Set(input.supportedVersions.filter(Boolean))]), input.fingerprint, input.directoryPath ?? null, nextRevision, now, savedId);
      }
      // The revision trigger snapshots both page and section citations.
      this.replaceSections(savedId, sections, now);
      this.store.db.prepare("INSERT INTO knowledge_wiki_page_revisions(id,page_id,revision,title,body,change_reason,author_id,created_at) VALUES (?,?,?,?,?,?,?,?)")
        .run(randomUUID(), savedId, (existing?.revision ?? 0) + 1, title, body, "Automatic topic-level Wiki generation", 0, now);
      if (input.article) {
        for (const figure of Object.values(input.article.layout).flat()) this.assertNoSecrets({ caption: figure.caption });
        this.store.db.prepare("INSERT INTO knowledge_wiki_article_revisions(page_id,revision,member_topics_json,layout_json,sections_json) VALUES(?,?,?,?,?)")
          .run(savedId, (existing?.revision ?? 0) + 1, JSON.stringify(input.article.memberTopics),
            JSON.stringify(input.article.layout), JSON.stringify({ sections, versions: input.supportedVersions }));
      }
      this.store.audit({ actorId: 0, projectId: projectId ?? undefined, action: "wiki.generate", entityType: "wiki_page", entityId: savedId, details: { topicGroupId, fingerprint: input.fingerprint, sectionCount: sections.length, sourceCount: sourceRefs.length } });
      return savedId;
    }).immediate();
    return hydratePage(this.store, pageFromRow(this.loadRow(savedId)));
  }

  private replaceSections(savedId: string, sections: WikiGenerationInput["sections"], now: string): void {
    const oldSections = this.store.db.prepare("SELECT id,section_key FROM knowledge_wiki_sections WHERE page_id=?").all(savedId) as Array<{ id: string; section_key: string }>;
    const nextKeys = new Set(sections.map(section => section.key));
    for (const old of oldSections.filter(row => !nextKeys.has(String(row.section_key)))) this.store.db.prepare("DELETE FROM knowledge_wiki_sections WHERE id=?").run(old.id);
    for (const section of sections) {
      const old = oldSections.find(row => row.section_key === section.key), sectionId = old?.id ?? randomUUID();
      this.store.db.prepare(`INSERT INTO knowledge_wiki_sections(id,page_id,section_key,section_kind,product_version,title,body,sort_order,current_revision,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(page_id,section_key) DO UPDATE SET section_kind=excluded.section_kind,product_version=excluded.product_version,title=excluded.title,body=excluded.body,sort_order=excluded.sort_order,current_revision=current_revision+CASE WHEN body<>excluded.body THEN 1 ELSE 0 END,updated_at=excluded.updated_at`)
        .run(sectionId, savedId, section.key, section.kind, section.productVersion ?? null, section.title, section.body, section.sortOrder, 1, now, now);
      this.store.db.prepare("DELETE FROM knowledge_wiki_section_citations WHERE section_id=?").run(sectionId);
      for (const citation of section.citations) for (const chunkId of citation.chunkIds.length ? citation.chunkIds : [null]) {
        this.store.db.prepare(`INSERT INTO knowledge_wiki_section_citations(id,section_id,document_id,external_document_id,chunk_id,product_version,quote_hash,created_at)
          VALUES (?,?,?,?,?,?,?,?)`).run(randomUUID(), sectionId, citation.documentId, citation.externalDocumentId ?? null, chunkId, citation.productVersion ?? section.productVersion ?? null, citation.sourceSha256 ?? null, now);
      }
    }
  }

  /** Edit appends a new revision and bumps current_revision. */
  edit(input: { actorId: number; isAdmin?: boolean; id: string; projectId?: string; environment?: string; title?: string; body?: string; reason: string }): WikiPage {
    const reason = requireReason(input.reason);
    const row = this.loadRow(input.id);
    this.assertRequestedScope(row, input.projectId, input.environment, input.isAdmin !== undefined);
    const page = pageFromRow(row);
    this.assertPageReviewer(input.actorId, page.projectId, input.isAdmin);
    if (page.status === "deprecated") throw new Error("A deprecated Wiki page cannot be edited");
    const title = input.title === undefined ? page.title : String(input.title).trim();
    if (!title) throw new Error("A title is required");
    const body = input.body === undefined ? page.body : String(input.body);
    if (!body.trim()) throw new Error("A body is required");
    if (title === page.title && body === page.body) return page;
    this.assertNoSecrets({ title, body });
    this.appendRevision({ page, actorId: input.actorId, title: title.slice(0, 500), body, reason, action: "edit", auditDetails: { pageKey: page.pageKey } });
    return pageFromRow(this.loadRow(input.id));
  }

  /** Publish a draft. Reviewer-only and idempotent on replay. */
  publish(input: { actorId: number; isAdmin?: boolean; id: string; projectId?: string; environment?: string; reason: string }): WikiPage {
    const reason = requireReason(input.reason);
    const row = this.loadRow(input.id);
    this.assertRequestedScope(row, input.projectId, input.environment, input.isAdmin !== undefined);
    const page = pageFromRow(row);
    this.assertPageReviewer(input.actorId, page.projectId, input.isAdmin);
    this.assertCanonical(row);
    if (page.status === "published") return page;
    if (page.status === "deprecated") throw new Error("A deprecated Wiki page cannot be published");
    const now = this.clock().toISOString();
    this.store.db.transaction(() => {
      this.store.db.prepare("UPDATE knowledge_wiki_pages SET status = 'published', published_at = ?, updated_at = ? WHERE id = ?").run(now, now, page.id);
      this.store.audit({ actorId: input.actorId, projectId: page.projectId, action: "wiki.publish", entityType: "wiki_page", entityId: page.id, details: { pageKey: page.pageKey, reason, revision: page.currentRevision } });
    })();
    return pageFromRow(this.loadRow(input.id));
  }
  /** Deprecate a page. Reviewer-only and idempotent on replay. */
  deprecate(input: { actorId: number; isAdmin?: boolean; id: string; projectId?: string; environment?: string; reason: string }): WikiPage {
    const reason = requireReason(input.reason);
    const row = this.loadRow(input.id);
    this.assertRequestedScope(row, input.projectId, input.environment, input.isAdmin !== undefined);
    const page = pageFromRow(row);
    this.assertPageReviewer(input.actorId, page.projectId, input.isAdmin);
    if (page.status === "deprecated") return page;
    const now = this.clock().toISOString();
    this.store.db.transaction(() => {
      this.store.db.prepare("UPDATE knowledge_wiki_pages SET status = 'deprecated', deprecated_at = ?, updated_at = ? WHERE id = ?").run(now, now, page.id);
      this.store.audit({ actorId: input.actorId, projectId: page.projectId, action: "wiki.deprecate", entityType: "wiki_page", entityId: page.id, details: { pageKey: page.pageKey, reason, previousStatus: page.status } });
    })();
    return pageFromRow(this.loadRow(input.id));
  }

  listRevisions(input: { actorId: number; isAdmin?: boolean; id: string; projectId?: string; environment?: string; limit?: number; offset?: number }): WikiPageRevision[] {
    const row = this.loadRow(input.id);
    this.assertRequestedScope(row, input.projectId, input.environment, input.isAdmin !== undefined);
    this.assertReader(input.actorId, row.project_id ? String(row.project_id) : undefined, String(row.status) as WikiPageStatus, input.isAdmin, row.environment ? String(row.environment) : undefined);
    const limit = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 100)));
    const offset = Math.max(0, Math.trunc(input.offset ?? 0));
    const rows = this.store.db.prepare("SELECT * FROM knowledge_wiki_page_revisions WHERE page_id = ? ORDER BY revision DESC LIMIT ? OFFSET ?").all(input.id, limit, offset) as Array<Record<string, unknown>>;
    return rows.map(revisionFromRow);
  }

  /** Unified diff between two revisions of the same page. */
  diffRevisions(input: { actorId: number; isAdmin?: boolean; id: string; projectId?: string; environment?: string; fromRevision: number; toRevision: number }): string {
    const row = this.loadRow(input.id);
    this.assertRequestedScope(row, input.projectId, input.environment, input.isAdmin !== undefined);
    const page = pageFromRow(row);
    this.assertReader(input.actorId, page.projectId, page.status, input.isAdmin, page.environment);
    const load = (revision: number): WikiPageRevision => {
      const revRow = this.store.db.prepare("SELECT * FROM knowledge_wiki_page_revisions WHERE page_id = ? AND revision = ?").get(page.id, revision) as Record<string, unknown> | undefined;
      if (!revRow) throw new Error(`Wiki revision ${revision} not found`);
      return revisionFromRow(revRow);
    };
    const from = load(Math.trunc(input.fromRevision));
    const to = load(Math.trunc(input.toRevision));
    return createTwoFilesPatch(
      `${page.pageKey}@r${from.revision}`, `${page.pageKey}@r${to.revision}`,
      from.body, to.body,
      `revision ${from.revision}`, `revision ${to.revision}`,
    );
  }

  /**
   * Roll back to an earlier revision by appending a new revision with that
   * content. Rollback never rewrites or deletes history.
   */
  rollback(input: { actorId: number; isAdmin?: boolean; id: string; projectId?: string; environment?: string; revision: number; reason: string }): WikiPage {
    const reason = requireReason(input.reason);
    const row = this.loadRow(input.id);
    this.assertRequestedScope(row, input.projectId, input.environment, input.isAdmin !== undefined);
    const page = pageFromRow(row);
    this.assertPageReviewer(input.actorId, page.projectId, input.isAdmin);
    if (page.status === "deprecated") throw new Error("A deprecated Wiki page cannot be rolled back");
    const target = this.store.db.prepare("SELECT * FROM knowledge_wiki_page_revisions WHERE page_id = ? AND revision = ?").get(page.id, Math.trunc(input.revision)) as Record<string, unknown> | undefined;
    if (!target) throw new Error(`Wiki revision ${input.revision} not found`);
    const targetRevision = revisionFromRow(target);
    if (targetRevision.revision === page.currentRevision) return page;
    const sourceRow = this.store.db.prepare("SELECT source_refs_json FROM knowledge_wiki_revision_sources WHERE page_id=? AND revision=?").get(page.id, targetRevision.revision) as {source_refs_json:string} | undefined;
    if (!sourceRow) throw new Error("Wiki revision source provenance is unavailable");
    this.appendRevision({
      page, actorId: input.actorId, title: targetRevision.title, body: targetRevision.body, reason, sourceRefsJson:sourceRow.source_refs_json,
      action: "rollback", auditDetails: { pageKey: page.pageKey, rolledBackTo: targetRevision.revision },
    });
    return pageFromRow(this.loadRow(input.id));
  }

  private appendRevision(input: { page: WikiPage; actorId: number; title: string; body: string; reason: string; sourceRefsJson?:string; action: "edit" | "rollback"; auditDetails: Record<string, unknown> }): void {
    const now = this.clock().toISOString();
    const nextRevision = input.page.currentRevision + 1;
    this.store.db.transaction(() => {
      if (input.sourceRefsJson !== undefined) this.store.db.prepare("UPDATE knowledge_wiki_pages SET source_refs_json=? WHERE id=?").run(input.sourceRefsJson,input.page.id);
      const previous = input.action === "rollback" ? Number(input.auditDetails.rolledBackTo) : input.page.currentRevision;
      const snapshot = this.store.db.prepare("SELECT * FROM knowledge_wiki_article_revisions WHERE page_id=? AND revision=?")
        .get(input.page.id, previous) as { member_topics_json: string; layout_json: string; sections_json: string } | undefined;
      let retained: { sections: WikiGenerationInput["sections"]; layout: string; versions: string[] } | undefined;
      if (snapshot) {
        const { sections, versions } = JSON.parse(snapshot.sections_json) as { sections: WikiGenerationInput["sections"]; versions: string[] };
        const keepLayout = input.action === "rollback" || input.body === input.page.body;
        const article = keepLayout ? { sections, layout: snapshot.layout_json }
          : editedArticle(input.body, sections, snapshot.layout_json) ?? { sections: [], layout: "{}" };
        this.replaceSections(input.page.id, article.sections, now);
        this.store.db.prepare("UPDATE knowledge_wiki_pages SET supported_versions_json=? WHERE id=?").run(JSON.stringify(versions), input.page.id);
        retained = { ...article, versions };
      } else if (input.body !== input.page.body || input.action === "rollback") {
        this.replaceSections(input.page.id, [], now);
      }
      this.store.db.prepare("INSERT INTO knowledge_wiki_page_revisions(id,page_id,revision,title,body,change_reason,author_id,created_at) VALUES (?,?,?,?,?,?,?,?)")
        .run(randomUUID(), input.page.id, nextRevision, input.title, input.body, input.reason, input.actorId, now);
      this.store.db.prepare("UPDATE knowledge_wiki_pages SET title = ?, body = ?, current_revision = ?, updated_at = ?, generation_status='manual' WHERE id = ?")
        .run(input.title, input.body, nextRevision, now, input.page.id);
      if (snapshot && retained) {
        this.store.db.prepare("INSERT INTO knowledge_wiki_article_revisions(page_id,revision,member_topics_json,layout_json,sections_json) VALUES(?,?,?,?,?)")
          .run(input.page.id, nextRevision, snapshot.member_topics_json, retained.layout,
            JSON.stringify({ sections: retained.sections, versions: retained.versions }));
      }
      // Audit details carry metadata only; page bodies never enter the audit log.
      this.store.audit({ actorId: input.actorId, projectId: input.page.projectId, action: `wiki.${input.action}`, entityType: "wiki_page", entityId: input.page.id, details: { ...input.auditDetails, reason: input.reason, revision: nextRevision } });
    })();
  }
}
