import type { KnowledgeStore } from "./store.js";

type Row = Record<string, unknown>;

// Reuse statements only during one read. Page and document access must be
// evaluated again on the next request, even for the same user and project.
function sourceLookup(store: KnowledgeStore) {
  const local = store.db.prepare(`SELECT d.id,COALESCE(d.project_id,(SELECT s.source_project_id FROM knowledge_scope_bindings s WHERE s.document_id=d.id AND s.source_project_id IS NOT NULL ORDER BY s.updated_at DESC LIMIT 1)) AS project_id,d.lifecycle,c.classification FROM knowledge_documents d
    LEFT JOIN knowledge_product_classifications c ON c.document_id=d.id WHERE d.id=? AND d.kind='product_document'`);
  const cache = new Map<string, Row | undefined>();
  const lookup = (ref: string) => {
    const source = local.get(ref) as Row | undefined;
    if (source) return source;
    const engine = store.db.prepare("SELECT * FROM knowledge_weknora_documents WHERE id=? OR external_document_id=? LIMIT 1").get(ref, ref) as Row | undefined;
    if (!engine || engine.status !== "published" || !engine.upstream_verified_at) return undefined;
    const mapped = store.db.prepare(`SELECT d.id,COALESCE(d.project_id,(SELECT s.source_project_id FROM knowledge_scope_bindings s WHERE s.document_id=d.id AND s.source_project_id IS NOT NULL ORDER BY s.updated_at DESC LIMIT 1)) AS project_id,d.lifecycle,c.classification FROM knowledge_migration_documents m
      JOIN knowledge_documents d ON d.id=m.local_document_id LEFT JOIN knowledge_product_classifications c ON c.document_id=d.id
      WHERE m.document_id=? ORDER BY (m.status='published') DESC LIMIT 1`).get(engine.id) as Row | undefined;
    if (mapped) return mapped;
    const classification = store.db.prepare("SELECT classification FROM knowledge_product_classifications WHERE document_id=?").get(engine.id) as Row | undefined;
    return { project_id: engine.project_id, lifecycle: "approved", classification: classification?.classification };
  };
  return (ref: string) => {
    if (!cache.has(ref)) cache.set(ref, lookup(ref));
    return cache.get(ref);
  };
}

/** Validate each source independently; a page cannot widen its sources' visibility. */
function sourcesVisible(lookup: ReturnType<typeof sourceLookup>, refs: string[], pageProjectId: string | undefined, canReadProduct: boolean): boolean {
  for (const ref of new Set(refs)) {
    const source = lookup(ref);
    if (!source) return false;
    if (canReadProduct && source.classification === "product" && ["approved", "verified"].includes(String(source.lifecycle))) continue;
    if (pageProjectId && String(source.project_id ?? "") === pageProjectId && source.classification !== "product") continue;
    return false;
  }
  return true;
}

export function wikiSourcesVisible(store: KnowledgeStore, refs: string[], pageProjectId: string | undefined, canReadProduct: boolean): boolean {
  return sourcesVisible(sourceLookup(store), refs, pageProjectId, canReadProduct);
}

function pageVisibility(store: KnowledgeStore, canReadProduct: boolean, projectId?: string) {
  const lookup = sourceLookup(store);
  const citations = store.db.prepare(`SELECT DISTINCT c.document_id FROM knowledge_wiki_section_citations c
    JOIN knowledge_wiki_sections s ON s.id=c.section_id WHERE s.page_id=?`);
  return (row: Row) => {
    const sourceProject = row.project_id ? String(row.project_id) : undefined;
    if (sourceProject ? sourceProject !== projectId : !canReadProduct) return false;
    let refs: unknown;
    try { refs = JSON.parse(String(row.source_refs_json ?? "[]")); } catch { return false; }
    if (!Array.isArray(refs) || refs.some(ref => typeof ref !== "string")) return false;
    const cited = citations.all(row.id) as Array<{document_id:string}>;
    return sourcesVisible(lookup, [...refs, ...cited.map(item => item.document_id)], sourceProject, canReadProduct);
  };
}

export function wikiPageVisible(store: KnowledgeStore, row: Row, canReadProduct: boolean, projectId?: string): boolean {
  return pageVisibility(store, canReadProduct, projectId)(row);
}

export function visibleWikiPageIds(store: KnowledgeStore, canReadProduct: boolean, projectId?: string): string[] {
  const rows = store.db.prepare("SELECT id,project_id,source_refs_json FROM knowledge_wiki_pages WHERE project_id IS NULL OR project_id=?").all(projectId ?? null) as Row[];
  return rows.filter(pageVisibility(store, canReadProduct, projectId)).map(row => String(row.id));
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
