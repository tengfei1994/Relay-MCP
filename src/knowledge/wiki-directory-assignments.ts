import type { KnowledgeStore } from "./store.js";
import { canonicalWikiRows } from "./wiki-identity.js";
import { buildWikiDirectoryPaths } from "./wiki-directory.js";
import { apiTopic, apiTopicPath, guidePath, referencePath } from "./wiki-api-topic.js";
import { readingPaths, wikiSourceContext } from "./wiki-topics.js";
import { WikiReadConflict, wikiReadEpoch } from "./wiki-access.js";
import { latestEdition, outlineVolume, readingSection, sharedSection } from "./wiki-outline-sections.js";
import { wikiCatalog, WIKI_SOURCE_MEMBER_SQL, type ArticleSource } from "./wiki-plans.js";
import type { SourceOutline } from "./wiki-source-outline.js";

export const WIKI_DIRECTORY_TAXONOMY_VERSION = 4;

export interface WikiDirectoryScope {
  projectId?: string;
  environment?: string;
}

export interface WikiDirectoryCandidate {
  identityKey: string;
  pageId: string;
  topicGroupId?: string;
  title: string;
  rawPath?: string;
  solution?: string;
  module?: string;
  apiPath?: string[];
  officialPath?: string[];
  officialBoundary?: string;
  officialLibrary?: string;
  officialParent?: string;
  officialAncestors?: string[];
  officialOrder?: number;
}

export interface WikiDirectoryAssignment {
  scopeProjectId: string;
  scopeEnvironment: string;
  identityKey: string;
  pageId: string;
  topicGroupId?: string;
  displayPath: string[];
  directoryContext?: string;
  rawPath?: string;
  classificationSource: string;
  officialOrder?: number;
  taxonomyVersion: number;
  updatedAt?: string;
}

export interface WikiDirectoryRefreshResult {
  total: number;
  written: number;
  taxonomyVersion: number;
}

type Row = Record<string, unknown>;

function text(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const result = String(value).trim();
  return result || undefined;
}

function normalized(value: string): string {
  return value.normalize("NFKC").trim().toLocaleLowerCase();
}

function scopeValue(value: unknown): string {
  return text(value) ?? "";
}

function parseStrings(value: unknown): string[] {
  try {
    const parsed = JSON.parse(String(value ?? "[]"));
    return Array.isArray(parsed) ? [...new Set(parsed.map(text).filter((item): item is string => Boolean(item)))] : [];
  } catch {
    return [];
  }
}

function splitPath(value: unknown): string[] {
  return String(value ?? "").split(/[\\/]+/).map((part) => part.trim()).filter(Boolean);
}

function cleanLabel(value: unknown): string | undefined {
  const result = text(value)?.replace(/[\\/]+/g, " — ");
  if (!result || normalized(result) === "unassigned") return undefined;
  return result;
}

function identityFor(row: Row): string {
  const topic = text(row.topic_group_id);
  if (!topic) return `page:${row.id}`;
  // A project directory contains both global and project pages. The
  // directory's primary key already includes the selected environment.
  return scopeValue(row.project_id) ? `project-topic:${topic}` : `topic:${topic}`;
}

function withoutTitle(path: string[], title: string): string[] {
  if (!path.length) return [];
  return normalized(path[path.length - 1]) === normalized(title) ? path.slice(0, -1) : path;
}

function scopeWhere(scope: WikiDirectoryScope): { sql: string; params: Array<string | null> } {
  const projectId = text(scope.projectId), environment = text(scope.environment);
  if (!projectId) return { sql: "p.project_id IS NULL AND p.environment IS NULL", params: [] };
  return {
    sql: "((p.project_id IS NULL AND p.environment IS NULL) OR (p.project_id=? AND p.environment IS ?))",
    params: [projectId, environment ?? null],
  };
}

function loadCanonicalRows(store: KnowledgeStore, scope: WikiDirectoryScope): Row[] {
  const where = scopeWhere(scope);
  const rows = store.db.prepare(`SELECT p.rowid AS __wiki_rowid,p.id,p.page_key,p.external_slug,p.status,p.created_at,p.product_version,p.topic_id,p.title,p.topic_group_id,p.source_refs_json,p.supported_versions_json,p.solution,p.module,p.directory_path,p.project_id,p.environment
    FROM knowledge_wiki_pages p
    WHERE p.id NOT LIKE 'engine-wiki:%' AND ${where.sql}
    ORDER BY p.updated_at DESC,p.id`).all(...where.params) as Row[];
  return canonicalWikiRows(rows);
}

function candidatesFromRows(store: KnowledgeStore, rows: Row[], rebuildSourcePaths = false): WikiDirectoryCandidate[] {
  const base = rows.map((row) => ({
    identityKey: identityFor(row),
    pageId: String(row.id),
    topicGroupId: text(row.topic_group_id),
    title: String(row.title ?? row.id),
    sourceRefs: parseStrings(row.source_refs_json),
    versions: parseStrings(row.supported_versions_json),
    solution: cleanLabel(row.solution),
    module: cleanLabel(row.module),
    rawPath: text(row.directory_path),
  }));
  const missing = base.map((item, index) => item.rawPath ? undefined : index).filter((index): index is number => index !== undefined);
  const rebuild = rebuildSourcePaths
    ? base.map((item, index) => item.sourceRefs.length || !item.rawPath ? index : undefined).filter((index): index is number => index !== undefined)
    : missing;
  if (rebuild.length) {
    const paths = buildWikiDirectoryPaths(store, rebuild.map((index) => ({
      title: base[index].title,
      sourceRefs: base[index].sourceRefs,
      solution: base[index].solution,
      module: base[index].module,
    })));
    rebuild.forEach((index, pathIndex) => { base[index].rawPath = paths[pathIndex]; });
  }
  // Resolve legacy drafts through their cited sources, even if a model
  // translated the title. Use covering indexes, never the document bodies.
  const refs = new Set(base.flatMap(item => item.sourceRefs));
  const apiPaths = new Map<string, string[]>();
  const official = new Map<string,{version:string;member:string;entry?:SourceOutline;product:string;language:string;boundary:string}>();
  const withOutline=store.db.prepare("SELECT 1 FROM knowledge_wiki_source_outline LIMIT 1").get();
  if (refs.size) {
    if (withOutline) {
      const sourceRows=store.db.prepare(`SELECT p.id,p.version,p.language,p.source_path AS path,d.solution,d.module,d.project_name_snapshot AS product,o.entry_json,c.classification,
        ${WIKI_SOURCE_MEMBER_SQL} AS member
        FROM json_each(?) j
        CROSS JOIN knowledge_product_documents p INDEXED BY idx_wiki_source_products ON p.id=j.value
        CROSS JOIN knowledge_documents d INDEXED BY idx_wiki_source_documents ON d.id=p.id
        LEFT JOIN knowledge_wiki_source_outline o ON o.document_id=p.id
        LEFT JOIN knowledge_product_classifications c ON c.document_id=p.id
        WHERE d.kind='product_document' AND d.lifecycle IN ('approved','verified')`)
        .iterate(JSON.stringify([...refs])) as Iterable<Record<string,string>>;
      for(const doc of sourceRows) {
        const product=wikiSourceContext(doc.path,doc.solution).product || doc.product || doc.solution;
        const boundary=JSON.stringify([product,doc.product,doc.solution,doc.module,doc.language,doc.classification==="product"]);
        official.set(doc.id,{version:doc.version,member:doc.member,entry:doc.entry_json ? JSON.parse(doc.entry_json) : undefined,product,language:doc.language,boundary});
      }
    }
    const documents = store.db.prepare(`SELECT p.id,p.document_family_id AS family,p.language,p.source_path AS path,
        d.title,d.solution,d.module,d.project_name_snapshot AS product
      FROM json_each(?) j
      CROSS JOIN knowledge_product_documents p INDEXED BY idx_wiki_source_products ON p.id=j.value
      CROSS JOIN knowledge_documents d INDEXED BY idx_wiki_source_documents ON d.id=p.id
      WHERE d.kind='product_document' AND d.lifecycle IN ('approved','verified') AND p.document_family_id LIKE 'help:%~%'`)
      .iterate(JSON.stringify([...refs])) as Iterable<Record<string, string>>;
    // An assembly may be documented by two modules. Qualify only colliding
    // owners so the normal outline stays short, even for a single module.
    const owners = new Map<string, Map<string, { labels:string[]; paths:string[][] }>>();
    for (const doc of documents) {
      const owner = apiTopic(doc.family, doc.title);
      if (!owner) continue;
      const area = wikiSourceContext(doc.path,doc.solution);
      const product = area.product || doc.product || doc.solution || "";
      const path = apiTopicPath(owner, doc.language, product);
      if (path.some(label => /[\\/]/.test(label))) continue;
      const key = path.join("/");
      const labels = [doc.product,doc.solution,doc.module].map(value => normalized(value ?? ""));
      const boundary = JSON.stringify([...labels,area.apiArea]);
      labels.push(area.areaLabel);
      if (!owners.has(key)) owners.set(key,new Map());
      const variants = owners.get(key)!;
      if (!variants.has(boundary)) variants.set(boundary,{labels,paths:[]});
      variants.get(boundary)!.paths.push(path);
      apiPaths.set(doc.id,path);
    }
    for (const variants of owners.values()) {
      if (variants.size < 2) continue;
      const groups = [...variants.keys()].sort().map(key => variants.get(key)!);
      const differing = [0,1,2,3].filter(i => groups.some(group => group.labels[i] !== groups[0].labels[i]));
      if (!differing.length) differing.push(3);
      const names = groups.map(group => differing.map(i => cleanLabel(group.labels[i]) ?? "–").join(" · "));
      const ambiguous = new Set(names).size !== groups.length;
      groups.forEach((group,i) => {
        const label = names[i] + (ambiguous ? " " + (i+1) : "");
        for (const path of group.paths) path[path.length-1] += " (" + label + ")";
      });
    }
  }
  function sharedApiPath(refs: string[]) {
    const path = apiPaths.get(refs[0]);
    return path && refs.every(ref => apiPaths.get(ref)?.join("/") === path.join("/")) ? path : undefined;
  }
  const physicalBooks=new Map<string,Set<string>>();
  const bookKey=(boundary:string,version:string,entry:SourceOutline)=>
    JSON.stringify([boundary,version,entry.archive,outlineVolume(entry.book,version),entry.library]);
  // Index by cited document. Both the old topic ID and chapter ID can
  // disappear when a book is republished. Restrict peers to the same
  // live, scoped subject and never borrow a neighbouring chapter's order.
  const scopedFamilies=new Map<string,Map<string,ArticleSource[]>>();
  const lookup=store.db.prepare("SELECT entry_json FROM knowledge_wiki_source_outline WHERE document_id=?").pluck();
  function currentEditions(item:typeof base[number],row:Row) {
    const ids=item.sourceRefs;
    if (!withOutline || !ids.length) return;
    const docs=ids.map(id=>official.get(id)!);
    if (docs.some(d=>!d || d.boundary!==docs[0].boundary)) return;
    // A chapter can cite the earlier edition of a family that later moved.
    // A newer edition can arrive after generation. Consult the current
    // scoped plan even if every version saved on the old page is cited.
    if (!sharedApiPath(ids)) {
      const scope={projectId:text(row.project_id),environment:text(row.environment)};
      const key=JSON.stringify(scope);
      if (!scopedFamilies.has(key)) {
        const bySource=new Map<string,ArticleSource[]>();
        for (const plan of wikiCatalog(store,scope).plans) {
          if (!plan.guideKey) continue;
          const families=new Map<string,ArticleSource[]>();
          for (const s of plan.sources) {
            if (!families.has(s.member)) families.set(s.member,[]);
            const peers=families.get(s.member)!;
            peers.push(s);
            bySource.set(s.id,peers);
          }
        }
        scopedFamilies.set(key,bySource);
      }
      const families=scopedFamilies.get(key)!;
      if (ids.every(id=>families.has(id))) {
        const sources=[...new Set(ids.map(id=>families.get(id)!))].flat();
        for (const s of sources) {
          const product=wikiSourceContext(s.sourcePath,s.solution ?? undefined).product || s.product || s.solution;
          const boundary=JSON.stringify([product,s.product,s.solution,s.module,s.language,!!s.publicSource]);
          if (boundary!==docs[0].boundary) return;
        }
        return sources.map(s=>{
          const existing=official.get(s.id);
          if (existing) return existing;
          const raw=lookup.get(s.id);
          return {...docs[0],version:s.version,member:s.member,
            entry:typeof raw==="string" ? JSON.parse(raw) as SourceOutline : undefined};
        });
      }
    }
    return docs;
  }
  const editions=base.map((item,i)=>currentEditions(item,rows[i]));
  for (const docs of editions) for (const doc of docs ?? []) {
    if (!doc.entry) continue;
    const key=bookKey(doc.boundary,doc.version,doc.entry);
    if (!physicalBooks.has(key)) physicalBooks.set(key,new Set());
    physicalBooks.get(key)!.add(doc.entry.book);
  }
  function officialPath(i:number) {
    const docs=editions[i],project=!!scopeValue(rows[i].project_id);
    if (!docs?.length) return;
    const section=sharedSection(docs,d=>d.entry);
    if (!section) return;
    const ambiguous=docs.some(d=>d.entry && (physicalBooks.get(bookKey(d.boundary,d.version,d.entry))?.size ?? 0)>1);
    const path=readingSection(section);
    const {language,product}=docs[0];
    if (language && language!=="en") path[0]+=" ("+language+")";
    return {officialPath:[cleanLabel(product),...path].filter((value):value is string=>!!value),officialOrder:section.order,
      officialParent:section.parent,officialLibrary:section.library,officialAncestors:section.ancestors,
      officialBoundary:JSON.stringify([project,docs[0].boundary,section.archive,ambiguous ? section.book : outlineVolume(section.book,latestEdition(docs)),section.library,ambiguous])};
  }
  const candidates = base.map((item,i) => ({
    identityKey: item.identityKey,
    pageId: item.pageId,
    topicGroupId: item.topicGroupId,
    title: item.title,
    rawPath: item.rawPath,
    solution: item.solution,
    module: item.module,
    apiPath: sharedApiPath(item.sourceRefs),
    ...officialPath(i),
  }));
  // A project outline may contain both public and project pages, even
  // pages citing exactly the same document. Qualify at page scope.
  if (rows.some(row=>scopeValue(row.project_id))) {
    const visibility = (i:number) => scopeValue(rows[i].project_id) ? "Project" : "Public";
    const scopes = new Map<string,Set<string>>();
    candidates.forEach(({apiPath},i)=>{
      if (!apiPath) return;
      const key = apiPath.join("/");
      if (!scopes.has(key)) scopes.set(key,new Set());
      scopes.get(key)!.add(visibility(i));
    });
    candidates.forEach((item,i)=>{
      const path = item.apiPath;
      if (!path || scopes.get(path.join("/"))!.size < 2) return;
      const label = visibility(i);
      item.apiPath = [...path.slice(0,-1),path.at(-1) + " (" + label + ")"];
    });
  }
  return candidates;
}

function scopeKey(scope: WikiDirectoryScope): { projectId: string; environment: string } {
  return { projectId: scopeValue(scope.projectId), environment: scopeValue(scope.environment) };
}

// Combine the old and new names for the same manual areas. These are
// presentation aliases only. Source identities and prompts retain the TOC.
function manualPath(path:string[], official:boolean) {
  const [product,area,...rest]=path;
  if (!/^samplemanager$/i.test(product)) return path;
  if (!official) {
    if (area==="Development") return [product,"Developer reference",...rest];
    return [product,"Getting Started","Other guides",...path.slice(1).filter(x=>x!=="Product guides")];
  }
  if (area==="Connecting SampleManager to Other Applications") return [product,"Connectivity",...rest];
  if (area==="Expressions, Statistical Scripts, and Calculations") return [product,"Expressions and calculations",...rest];
  if (/^SampleManager (SQC|Stability|IDI|PIMS)$/.test(area))
    return [product,"Specialized applications",area,...(rest.length?[rest.join(" › ")]:[])];
  return path;
}

/** Preserve source provenance separately from the short, shared reading path. */
export function classifyWikiDirectory(candidates: WikiDirectoryCandidate[], taxonomyVersion = WIKI_DIRECTORY_TAXONOMY_VERSION): Map<string, WikiDirectoryAssignment> {
  const prepared = candidates.map(candidate => {
    const raw = splitPath(candidate.rawPath);
    const base = raw.length ? withoutTitle(raw, cleanLabel(candidate.title) ?? candidate.title)
      : [candidate.solution, candidate.module].map(cleanLabel).filter((item): item is string => Boolean(item));
    return { raw, base, title: candidate.title };
  });
  const paths = readingPaths(prepared.map((item,i) => candidates[i].apiPath || candidates[i].officialPath ? {base:[], title:""} : item));
  const manual=candidates.some(item=>item.officialPath?.[0]?.toLowerCase()==="samplemanager" && !item.apiPath);
  const categories = new Map<string, Set<string>>();
  const guides = paths.map(path => {
    const guide = guidePath(path);
    if (guide !== path) {
      const areas = categories.get(guide[1]) ?? new Set<string>();
      areas.add(path[1]);
      categories.set(guide[1], areas);
    }
    return guide;
  });
  // Small subsections are chapters of the parent in the reading view.
  // Keep their exact official locations in the generation plan and context.
  const sizes=new Map<string,number>();
  const parents=new Map<string,Set<string>>();
  const originalSection=(item:WikiDirectoryCandidate)=>JSON.stringify([item.officialBoundary,item.officialPath]);
  for (const item of candidates) {
    if (item.apiPath || !item.officialPath) continue;
    const path=manualPath(item.officialPath,true);
    if (item.officialParent) {
      const original=originalSection(item);
      if (!parents.has(original)) parents.set(original,new Set());
      parents.get(original)!.add(item.officialParent);
    }
    const key=path.slice(0,3).join("/");
    sizes.set(key,(sizes.get(key) ?? 0)+1);
  }
  const volumes=new Map<string,Map<string,WikiDirectoryAssignment[]>>();
  const assignments=new Map<string,WikiDirectoryAssignment>();
  candidates.forEach((candidate, index) => {
    const { raw, base } = prepared[index];
    const guide = guides[index];
    const productPage = paths[index].length === 1 && base.length > 0;
    const selected = (categories.get(guide[1])?.size ?? 0) > 1 ? guide : paths[index];
    const classified = candidate.apiPath ?? candidate.officialPath ?? (productPage && /^samplemanager$/i.test(selected[0]) && categories.size >= 3
      ? [...selected, "Product guides"] : referencePath(selected, candidate.title));
    const fullPath = manual && !candidate.apiPath ? manualPath(classified,!!candidate.officialPath) : classified;
    const compact=!!candidate.officialPath && !candidate.apiPath && fullPath.length===4 &&
      /^samplemanager$/i.test(fullPath[0]) && !candidate.officialLibrary &&
      (sizes.get(fullPath.slice(0,3).join("/")) ?? Infinity)<=12;
    const displayPath=compact ? fullPath.slice(0,3) : fullPath;
    const context = (compact ? fullPath : base).filter(part => !displayPath.some(label => normalized(label) === normalized(part)));
    const assignment:WikiDirectoryAssignment = {
      scopeProjectId: "",
      scopeEnvironment: "",
      identityKey: candidate.identityKey,
      pageId: candidate.pageId,
      topicGroupId: candidate.topicGroupId,
      displayPath,
      officialOrder: candidate.apiPath ? undefined : candidate.officialOrder,
      directoryContext: context.join(" / ") || undefined,
      rawPath: raw.join("/"),
      classificationSource: candidate.apiPath ? "api_topic" : candidate.officialPath ? "official_topic"
        : !displayPath.length ? "article" : productPage ? "product" : "reading_topic",
      taxonomyVersion,
    };
    assignments.set(candidate.identityKey,assignment);
    if (candidate.officialBoundary && !candidate.apiPath) {
      const key=displayPath.join("/");
      const group=volumes.get(key) ?? new Map<string,WikiDirectoryAssignment[]>();
      // Preserve genuinely different parents with identical breadcrumbs.
      // Different small subsections still fold under their common heading.
      const original=originalSection(candidate);
      // A short subsection is folded into its actual ancestor. Repeated
      // labels in another branch of the same book do not imply ancestry.
      const depth=displayPath[1]==="Specialized applications" ? 0 : 1;
      const ancestor=displayPath.length===3 && !candidate.officialLibrary ? candidate.officialAncestors?.[depth] : undefined;
      const owner=ancestor ?? ((parents.get(original)?.size ?? 0)>1 ? candidate.officialParent : undefined);
      const boundary=JSON.stringify([candidate.officialBoundary,owner]);
      const members=group.get(boundary) ?? [];
      members.push(assignment);
      group.set(boundary,members);
      volumes.set(key,group);
    }
  });
  // Never stitch same-named chapters from different volumes or modules.
  // Raw archive paths can contain private filesystem names.
  for (const group of volumes.values()) {
    if (group.size<2) continue;
    [...group.keys()].sort().forEach((boundary,index)=>{
      for (const item of group.get(boundary)!) {
        const path=item.displayPath;
        item.displayPath=[...path.slice(0,-1),path.at(-1)+" (Volume "+(index+1)+")"];
      }
    });
  }
  return assignments;
}

function persistAssignments(store: KnowledgeStore, scope: WikiDirectoryScope, assignments: WikiDirectoryAssignment[], check?: () => void): number {
  const persist = store.db.transaction(() => {
    // Free unique page slots before inserting either half of legacy shared topics.
    const key = scopeKey(scope);
    const release = store.db.prepare(`DELETE FROM knowledge_wiki_directory_assignments
      WHERE scope_project_id=? AND scope_environment=? AND page_id=? AND identity_key<>?`);
    for (const row of assignments) {
      check?.();
      release.run(key.projectId, key.environment, row.pageId, row.identityKey);
    }
    const write = store.db.prepare(`INSERT INTO knowledge_wiki_directory_assignments
    (scope_project_id,scope_environment,identity_key,page_id,topic_group_id,display_path,directory_context,raw_path,classification_source,taxonomy_version,created_at,updated_at,official_order)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(scope_project_id,scope_environment,identity_key) DO UPDATE SET
      page_id=excluded.page_id,topic_group_id=excluded.topic_group_id,display_path=excluded.display_path,
      directory_context=excluded.directory_context,raw_path=excluded.raw_path,classification_source=excluded.classification_source,
      taxonomy_version=excluded.taxonomy_version,updated_at=excluded.updated_at,official_order=excluded.official_order`);
    const now = new Date().toISOString();
    for (const row of assignments) {
      check?.();
      write.run(key.projectId, key.environment, row.identityKey, row.pageId, row.topicGroupId ?? null,
        row.displayPath.join("/"), row.directoryContext ?? null, row.rawPath ?? null, row.classificationSource,
        row.taxonomyVersion, now, now, row.officialOrder ?? null);
    }
  });
  persist.immediate();
  return assignments.length;
}

export function listWikiDirectoryAssignments(store: KnowledgeStore, scope: WikiDirectoryScope = {}): WikiDirectoryAssignment[] {
  const key = scopeKey(scope);
  const rows = store.db.prepare(`SELECT scope_project_id,scope_environment,identity_key,page_id,topic_group_id,display_path,directory_context,raw_path,classification_source,taxonomy_version,updated_at,official_order
    FROM knowledge_wiki_directory_assignments WHERE scope_project_id=? AND scope_environment=? ORDER BY display_path, page_id`).all(key.projectId, key.environment) as Row[];
  return rows.map((row) => ({
    scopeProjectId: String(row.scope_project_id ?? ""),
    scopeEnvironment: String(row.scope_environment ?? ""),
    identityKey: String(row.identity_key),
    pageId: String(row.page_id),
    topicGroupId: text(row.topic_group_id),
    displayPath: splitPath(row.display_path),
    directoryContext: text(row.directory_context),
    rawPath: text(row.raw_path),
    classificationSource: String(row.classification_source ?? "derived"),
    officialOrder: row.official_order==null ? undefined : Number(row.official_order),
    taxonomyVersion: Number(row.taxonomy_version ?? WIKI_DIRECTORY_TAXONOMY_VERSION),
    updatedAt: text(row.updated_at),
  }));
}

export function backfillWikiDirectoryAssignments(store: KnowledgeStore, scope: WikiDirectoryScope = {}): WikiDirectoryRefreshResult {
  return reconcileDirectory(store, scope, () => {
    const rows = loadCanonicalRows(store, scope);
    const assignments = classifyWikiDirectory(candidatesFromRows(store, rows, true));
    const remove = listWikiDirectoryAssignments(store, scope)
      .map(row => row.identityKey).filter(identity => !assignments.has(identity));
    return { plan: { total: assignments.size, affected: [...assignments.values()], remove } };
  });
}

function directoryState(store: KnowledgeStore, scope: WikiDirectoryScope): WikiDirectoryRefreshResult | {
  rows: Row[]; current: WikiDirectoryAssignment[];
} {
  // A normal outline request should not materialize the entire catalog
  // twice. Fall through to canonicalization for duplicates or stale rows.
  const key = scopeKey(scope);
  const where = scopeWhere(scope);
  const { total, ready, stored } = store.db.prepare(`SELECT COUNT(*) AS total, COUNT(a.page_id) AS ready,
      (SELECT COUNT(*) FROM knowledge_wiki_directory_assignments WHERE scope_project_id=? AND scope_environment=?) AS stored
    FROM knowledge_wiki_pages p
    LEFT JOIN knowledge_wiki_directory_assignments a
      ON a.scope_project_id=? AND a.scope_environment=? AND a.page_id=p.id AND a.taxonomy_version=?
      AND a.identity_key=CASE WHEN NULLIF(TRIM(p.topic_group_id),'') IS NULL THEN 'page:'||p.id
        WHEN p.project_id IS NULL THEN 'topic:'||TRIM(p.topic_group_id) ELSE 'project-topic:'||TRIM(p.topic_group_id) END
    WHERE p.id NOT LIKE 'engine-wiki:%' AND ${where.sql}`).get(
    key.projectId, key.environment, key.projectId, key.environment, WIKI_DIRECTORY_TAXONOMY_VERSION, ...where.params,
  ) as { total: number; ready: number; stored: number };
  if (total === ready && total === stored) return { total, written: 0, taxonomyVersion: WIKI_DIRECTORY_TAXONOMY_VERSION };
  const current = listWikiDirectoryAssignments(store, scope);
  const byIdentity = new Map(current.map(item => [item.identityKey, item]));
  const rows = loadCanonicalRows(store, scope);
  const complete = rows.length === current.length && rows.every(row => {
    const assignment = byIdentity.get(identityFor(row));
    return assignment?.pageId === row.id && assignment?.taxonomyVersion === WIKI_DIRECTORY_TAXONOMY_VERSION;
  });
  if (complete) return { total: rows.length, written: 0, taxonomyVersion: WIKI_DIRECTORY_TAXONOMY_VERSION };
  return { rows, current };
}

export function wikiDirectoryNeedsRepair(store: KnowledgeStore, scope: WikiDirectoryScope): boolean {
  return "rows" in directoryState(store, scope);
}

export function planWikiDirectoryAssignments(store: KnowledgeStore, scope: WikiDirectoryScope = {}) {
  const state = directoryState(store, scope);
  return "rows" in state ? { plan: planChanges(store, state.rows, state.current) } : state;
}

export function ensureWikiDirectoryAssignments(store: KnowledgeStore, scope: WikiDirectoryScope = {}): WikiDirectoryRefreshResult {
  return reconcileDirectory(store, scope, () => planWikiDirectoryAssignments(store, scope));
}

export interface WikiDirectoryPlan {
  total: number;
  remove: string[];
  affected: WikiDirectoryAssignment[];
}

function planChanges(store: KnowledgeStore, rows: Row[], current: WikiDirectoryAssignment[], requested: string[] = []): WikiDirectoryPlan {
  const previous = new Map(current.map(item => [item.identityKey, item]));
  const changed = new Set(requested);
  // v2 already recorded normalized source paths. Re-use them on upgrade so
  // the first reader doesn't have to traverse the full product graph again.
  const inputs = rows.map(row => {
    const identity = identityFor(row);
    // Older project directories used the global topic key for both scopes.
    // Only the matching page can inherit the normalized path below.
    const saved = previous.get(identity) ?? (identity.startsWith("project-topic:")
      ? previous.get(identity.slice("project-".length)) : undefined);
    if (!saved?.rawPath || saved.taxonomyVersion === 1 || saved.pageId !== row.id || changed.has(String(row.topic_group_id))) return row;
    return { ...row, directory_path: saved.rawPath };
  });
  const assignments = classifyWikiDirectory(candidatesFromRows(store, inputs));
  const affected = [...assignments.values()].filter(item => {
    const old = previous.get(item.identityKey);
    return !old || old.taxonomyVersion !== item.taxonomyVersion || old.pageId !== item.pageId ||
      old.displayPath.join("/") !== item.displayPath.join("/") || old.directoryContext !== item.directoryContext ||
      old.classificationSource !== item.classificationSource || old.officialOrder !== item.officialOrder || old.rawPath !== item.rawPath;
  });
  const remove = current.map(row => row.identityKey).filter(key => !assignments.has(key));
  return { total: assignments.size, affected, remove };
}

function reconcileDirectory(store: KnowledgeStore, scope: WikiDirectoryScope,
    prepare: () => WikiDirectoryRefreshResult | { plan: WikiDirectoryPlan }): WikiDirectoryRefreshResult {
  // Read the catalog and the existing assignments from a single snapshot.
  const { state, epoch } = store.db.transaction(() => ({ epoch: wikiReadEpoch(store, scope, true), state: prepare() }))();
  if (!("plan" in state)) return state;
  const result = applyWikiDirectoryPlan(store, scope, state.plan, epoch);
  if (!result) throw new WikiReadConflict("Wiki directory changed during reconciliation. Retry the update.");
  return result;
}

export function applyWikiDirectoryPlan(store: KnowledgeStore, scope: WikiDirectoryScope, plan: WikiDirectoryPlan,
    expectedEpoch: number, check?: () => void): WikiDirectoryRefreshResult | undefined {
  const key = scopeKey(scope);
  return store.db.transaction(() => {
    check?.();
    if (expectedEpoch !== wikiReadEpoch(store, scope, true)) return undefined;
    const remove = store.db.prepare("DELETE FROM knowledge_wiki_directory_assignments WHERE scope_project_id=? AND scope_environment=? AND identity_key=?");
    for (const id of plan.remove) {
      check?.();
      remove.run(key.projectId, key.environment, id);
    }
    const written = persistAssignments(store, scope, plan.affected, check);
    check?.();
    return { total: plan.total, written, taxonomyVersion: WIKI_DIRECTORY_TAXONOMY_VERSION };
  }).immediate();
}

export function refreshWikiDirectoryAssignments(store: KnowledgeStore, input: WikiDirectoryScope & { topicGroupIds?: string[] } = {}): WikiDirectoryRefreshResult {
  const refresh = () => reconcileDirectory(store, input, () => ({
    plan: planChanges(store, loadCanonicalRows(store, input), listWikiDirectoryAssignments(store, input), input.topicGroupIds),
  }));
  // Creation/generation has already committed the page. If a concurrent
  // repair won, recompute once under the lock instead of reporting failure.
  try { return refresh(); }
  catch (error) {
    if (!(error instanceof WikiReadConflict)) throw error;
    return store.db.transaction(refresh).immediate();
  }
}

export function assignmentsByPage(store: KnowledgeStore, scope: WikiDirectoryScope = {}): Map<string, WikiDirectoryAssignment> {
  return new Map(listWikiDirectoryAssignments(store, scope).map((assignment) => [assignment.pageId, assignment]));
}
