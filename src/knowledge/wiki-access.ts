import type { KnowledgeStore } from "./store.js";
import type { Statement } from "better-sqlite3";
import type { WikiPageListQuery, WikiPageSummary } from "./wiki.js";

type Row = Record<string, unknown>;

// Reuse statements only during one read. Page and document access must be
// evaluated again on the next request, even for the same user and project.
function sourceLookup(store: KnowledgeStore, publicIds?: Set<string>) {
  const local = store.db.prepare(`SELECT d.id,COALESCE(d.project_id,(SELECT s.source_project_id FROM knowledge_scope_bindings s WHERE s.document_id=d.id AND s.source_project_id IS NOT NULL ORDER BY s.updated_at DESC LIMIT 1)) AS project_id,d.lifecycle,c.classification FROM knowledge_documents d
    LEFT JOIN knowledge_product_classifications c ON c.document_id=d.id WHERE d.id=? AND d.kind='product_document'`);
  const cache = new Map<string, Row | undefined>();
  let engineById: Statement | undefined, mapping: Statement | undefined, classificationById: Statement | undefined;
  const lookup = (ref: string) => {
    const source = local.get(ref) as Row | undefined;
    if (source) return source;
    engineById ??= store.db.prepare("SELECT id,status,upstream_verified_at,project_id FROM knowledge_weknora_documents WHERE id=? OR external_document_id=? LIMIT 1");
    const engine = engineById.get(ref, ref) as Row | undefined;
    if (!engine || engine.status !== "published" || !engine.upstream_verified_at) return undefined;
    mapping ??= store.db.prepare(`SELECT d.id,COALESCE(d.project_id,(SELECT s.source_project_id FROM knowledge_scope_bindings s WHERE s.document_id=d.id AND s.source_project_id IS NOT NULL ORDER BY s.updated_at DESC LIMIT 1)) AS project_id,d.lifecycle,c.classification FROM knowledge_migration_documents m
      JOIN knowledge_documents d ON d.id=m.local_document_id LEFT JOIN knowledge_product_classifications c ON c.document_id=d.id
      WHERE m.document_id=? ORDER BY (m.status='published') DESC LIMIT 1`);
    const mapped = mapping.get(engine.id) as Row | undefined;
    if (mapped) return mapped;
    classificationById ??= store.db.prepare("SELECT classification FROM knowledge_product_classifications WHERE document_id=?");
    const classification = classificationById.get(engine.id) as Row | undefined;
    return { project_id: engine.project_id, lifecycle: "approved", classification: classification?.classification };
  };
  const approvedProduct = { classification:"product", lifecycle:"approved" };
  return (ref: string) => {
    if (publicIds?.has(ref)) return approvedProduct;
    if (!cache.has(ref)) cache.set(ref, lookup(ref));
    return cache.get(ref);
  };
}

export function wikiSourceVisible(source: Row, pageProjectId: string | undefined, canReadProduct: boolean): boolean {
  if (canReadProduct && source.classification === "product" && ["approved", "verified"].includes(String(source.lifecycle))) return true;
  return Boolean(pageProjectId && String(source.project_id ?? "") === pageProjectId && source.classification !== "product");
}

/** Validate each source independently; a page cannot widen its sources' visibility. */
function sourcesVisible(lookup: ReturnType<typeof sourceLookup>, refs: string[], pageProjectId: string | undefined, canReadProduct: boolean): boolean {
  for (const ref of new Set(refs)) {
    const source = lookup(ref);
    if (!source || !wikiSourceVisible(source, pageProjectId, canReadProduct)) return false;
  }
  return true;
}

export function wikiSourcesVisible(store: KnowledgeStore, refs: string[], pageProjectId: string | undefined, canReadProduct: boolean): boolean {
  return sourcesVisible(sourceLookup(store), refs, pageProjectId, canReadProduct);
}

function pageVisibility(store: KnowledgeStore, canReadProduct: boolean, projectId?: string, lookup = sourceLookup(store)) {
  const citations = store.db.prepare(`SELECT DISTINCT c.document_id FROM knowledge_wiki_section_citations c
    JOIN knowledge_wiki_sections s ON s.id=c.section_id WHERE s.page_id=?`);
  return (row: Row) => {
    const sourceProject = row.project_id ? String(row.project_id) : undefined;
    if (sourceProject ? sourceProject !== projectId : !canReadProduct) return false;
    let refs: unknown;
    try { refs = JSON.parse(String(row.source_refs_json ?? "[]")); } catch { return false; }
    if (!Array.isArray(refs) || refs.some(ref => typeof ref !== "string")) return false;
    // Legacy pages may store padded IDs. Authorize both the exact mapping
    // and the trimmed ID returned by pageFromRow before computing totals.
    const normalized: string[] = [];
    for (const ref of refs) {
      const id = ref.trim();
      if (id && id !== ref) normalized.push(id);
    }
    const cited = citations.all(row.id) as Array<{document_id:string}>;
    return sourcesVisible(lookup, [...refs, ...normalized, ...cited.map(item => item.document_id)], sourceProject, canReadProduct);
  };
}

export function wikiPageVisible(store: KnowledgeStore, row: Row, canReadProduct: boolean, projectId?: string): boolean {
  return pageVisibility(store, canReadProduct, projectId)(row);
}

export function visibleWikiPageIds(store: KnowledgeStore, canReadProduct: boolean, projectId?: string): string[] {
  const rows = store.db.prepare("SELECT id,project_id,source_refs_json FROM knowledge_wiki_pages WHERE project_id IS NULL OR project_id='' OR project_id=?").all(projectId ?? null) as Row[];
  // Resolve approved public IDs from covering indexes in one pass instead
  // of fetching thousands of large document rows and scope bindings.
  // Everything else still goes through the exact project/engine checks.
  const refs = new Set<string>();
  if (canReadProduct && rows.length >= 256) for (const row of rows) {
    let ids:unknown;
    try { ids = JSON.parse(String(row.source_refs_json ?? "[]")); } catch { continue; }
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") refs.add(id);
  }
  const publicIds = refs.size >= 256 ? new Set(store.db.prepare(`
    SELECT d.id FROM json_each(?) j
    CROSS JOIN knowledge_documents d INDEXED BY idx_wiki_source_documents ON d.id=j.value
    CROSS JOIN knowledge_product_classifications c INDEXED BY idx_wiki_source_class ON c.document_id=d.id
    WHERE d.kind='product_document' AND d.lifecycle IN ('approved','verified') AND c.classification='product'`)
    .pluck().all(JSON.stringify([...refs])) as string[]) : undefined;
  return rows.filter(pageVisibility(store, canReadProduct, projectId, sourceLookup(store, publicIds))).map(row => String(row.id));
}

export class WikiReadConflict extends Error {}

export function wikiReadEpoch(store: KnowledgeStore, input: Pick<WikiPageListQuery,"projectId" | "environment">, canProduct: boolean, includeEngine = false): number {
  // Include global page changes when visible, but only the selected
  // directory's assignment changes. Each directory is repaired separately.
  return Number(store.db.prepare(`SELECT COALESCE(SUM(epoch + @engine * engine_epoch +
      CASE WHEN project_id=@project AND environment=@environment THEN directory_epoch ELSE 0 END),0)
    FROM knowledge_wiki_read_epochs
    WHERE (project_id='' AND environment='' AND @product=1)
       OR (project_id=@project AND environment=@environment AND @project<>'')`)
    .pluck().get({ product: canProduct ? 1 : 0, engine: includeEngine ? 1 : 0,
      project: input.projectId?.trim() ?? "", environment: input.environment?.trim() ?? "" }));
}

export function wikiAccessSnapshot(store: KnowledgeStore, input: WikiPageListQuery, canProduct: boolean, includeEngine = false) {
  const grants = store.db.prepare(`SELECT
    EXISTS(SELECT 1 FROM knowledge_acl WHERE user_id=@actor AND can_read=1) AS drafts,
    EXISTS(SELECT 1 FROM knowledge_acl WHERE user_id=@actor AND can_read=1 AND can_review=1) AS globalReview,
    (SELECT can_review FROM knowledge_acl WHERE user_id=@actor AND project_id=@project AND can_read=1) AS projectReview`)
    .get({ actor: input.actorId, project: input.projectId ?? null }) as { drafts: number; globalReview: number; projectReview: number | null };
  if (input.projectId && grants.projectReview === null) throw new Error("Project access denied");
  return {
    includeEngine,
    epoch: wikiReadEpoch(store, input, canProduct, includeEngine),
    drafts: Boolean(input.isAdmin || grants.drafts),
    globalReview: Boolean(input.isAdmin || grants.globalReview),
    projectReview: Boolean(grants.projectReview),
  };
}
export type WikiAccessSnapshot = ReturnType<typeof wikiAccessSnapshot>;

export type WikiEngineSnapshot = { ids: string; epoch: number; globalDrafts?: boolean; projectDrafts?: boolean };

export function wikiEngineSourceEpoch(store: KnowledgeStore, ids: string): number {
  return Number(store.db.prepare(`SELECT COALESCE(SUM(epoch),0) FROM knowledge_wiki_engine_source_epochs
    WHERE document_id IN (SELECT value FROM json_each(?))`).pluck().get(ids));
}

/** Validate the outline epoch and all retained remote dependencies, then
 * check the returned window against current page and source permissions. */
export function assertWikiWindowAccess(store: KnowledgeStore, input: WikiPageListQuery, canProduct: boolean, items: WikiPageSummary[], snapshot: WikiAccessSnapshot, engine?: WikiEngineSnapshot) {
  const { projectId, environment } = input;
  store.db.transaction(() => {
    const current = wikiAccessSnapshot(store, input, canProduct, snapshot.includeEngine);
    if ((canProduct && snapshot.drafts && !current.drafts) || (engine?.globalDrafts && !current.globalReview) ||
        (engine?.projectDrafts && !current.projectReview)) throw new Error("Wiki draft access changed");
    if (snapshot.epoch !== current.epoch)
      throw new WikiReadConflict("Wiki visibility changed. Refresh the page.");
    if (engine && engine.epoch !== wikiEngineSourceEpoch(store, engine.ids))
      throw new WikiReadConflict("Wiki citations changed. Refresh the page.");
    if (!items.length) return;
    // The local worker checked every page and section source. The engine
    // worker checked all retained upstream citations. The two version checks
    // above keep those authorizations valid without per-page queries here.
    const rows = store.db.prepare(`SELECT id,project_id,environment,status,current_revision
      FROM knowledge_wiki_pages WHERE id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(items.map(item => item.id))) as Row[];
    const byId = new Map(rows.map(row => [row.id, row]));
    for (const item of items) {
      const row = byId.get(item.id);
      // Engine summaries normalize blank legacy environments to undefined.
      if (!row || (String(row.project_id ?? "").trim() || undefined) !== item.projectId ||
          (String(row.environment ?? "").trim() || undefined) !== item.environment ||
          item.environment !== (item.projectId ? environment?.trim() || undefined : undefined) ||
          (item.projectId ? item.projectId !== projectId : !canProduct)) {
        throw new Error("Wiki page is unavailable in this scope");
      }
      if (item.id.startsWith("engine-wiki:")) {
        if (!engine) throw new Error("Missing Wiki source validation");
        const reviewer = item.projectId ? current.projectReview : current.globalReview;
        if (!reviewer && (row.status !== "published" || item.status !== "published" || row.current_revision !== item.currentRevision))
          throw new Error("Wiki page is not published");
      } else if ((!item.projectId && !current.drafts && row.status !== "published") ||
          row.status !== item.status || row.current_revision !== item.currentRevision) {
        throw new WikiReadConflict("Wiki publication changed during the request");
      }
    }
  })();
}

/** A page's current sources are not proof of what an older revision contained. */
export function wikiRevisionVisible(store: KnowledgeStore, pageId:string, revision:number, canReadProduct:boolean, projectId?:string):boolean {
  const page=store.db.prepare("SELECT id,project_id,source_refs_json FROM knowledge_wiki_pages WHERE id=?").get(pageId) as Row|undefined;
  if (!page || !wikiPageVisible(store,page,canReadProduct,projectId)) return false;
  const snapshot=store.db.prepare("SELECT source_refs_json FROM knowledge_wiki_revision_sources WHERE page_id=? AND revision=?").get(pageId,revision) as Row|undefined;
  if (!snapshot) return false;
  try {
    const refs=JSON.parse(String(snapshot.source_refs_json));
    return Array.isArray(refs) && refs.every(ref=>typeof ref === "string") && wikiSourcesVisible(store,refs,page.project_id?String(page.project_id):undefined,canReadProduct);
  } catch { return false; }
}
