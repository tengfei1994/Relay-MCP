import { createHash } from "node:crypto";
import type { KnowledgeStore } from "./store.js";
import type { SourceOutline } from "./wiki-source-outline.js";
import { groupOutlinePlans, reviewedChapter } from "./wiki-outline-plans.js";
import { IMAGE_DESCRIPTION_VERSION } from "./product-images.js";
import { readingOrder, titleSubject, topicKey, wikiSourceContext } from "./wiki-topics.js";
import { apiTopic, type ApiTopic } from "./wiki-api-topic.js";

export interface WikiScope { projectId?: string; environment?: string; includePublic?: boolean }
export interface ArticleSource {
  id: string; member: string; title: string; version: string; language: string;
  product: string | null; solution: string | null; module: string | null;
  sourcePath: string; sourceSha256: string | null; publicSource: number;
  apiKind?: ApiTopic["kind"]; apiSignature?: string;
}
export interface ArticlePlan {
  topicGroupId: string; title: string; memberTopics: string[]; sources: ArticleSource[];
  outlinePath?: string[];
  officialReference?: boolean;
  previousTopics?: string[];
  apiType?: string;
  apiParent?: string;
  guideKey?: string;
  guideMembers?: string[];
}
interface Catalog {
  key: string; plans: ArticlePlan[]; byId: Map<string, ArticlePlan>;
  guideOwners: Map<string,string>;
  legacySources: Map<string,Set<string>>;
  chapterVersion: (plan: ArticlePlan) => string;
  resolveIds: (id: string) => string[];
}
const catalogs = new WeakMap<KnowledgeStore, Catalog>();
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const guideMemberKey = (row: ArticleSource) => digest([row.member,row.publicSource,
  row.language,row.product,row.solution,row.module]).slice(0,32);

function subjectContext(row: ArticleSource, api?: ApiTopic) {
  const {product,labels,apiArea} = wikiSourceContext(row.sourcePath,row.solution ?? undefined);
  const owner = labels.at(-1);
  const title = titleSubject(row.title);
  // "Adding attachments to a Batch" belongs with "Batch overview" when
  // the enclosing folder independently names that same object.
  const target = title.match(/\s(?:to|from|in|for|on)\s+(?:(?:a|an|the)\s+)?(.+)$/i)?.[1];
  const subject = owner && target && topicKey(owner) === topicKey(target) ? owner : title;
  const area = labels.map(topicKey).filter(key => key !== topicKey(subject));
  const context = [row.publicSource, row.language, row.product, product, row.solution, row.module]
    .map(value => String(value ?? "").normalize("NFKC").trim().toLowerCase());
  // Avoid synthesising unrelated pages with headings like "Overview".
  const specific = subject.length >= 2 && !/^(overview|properties|settings|configuration|introduction|guide|reference|examples?|概述|设置|属性|示例)$/i.test(subject);
  const namespace = row.title.match(/^(\S+)\.[^\s.]+\.[^\s.]+\s+(?:method|property|event)\b/i)?.[1];
  const legacyKey = digest([context, area, namespace, specific ? topicKey(subject) : [row.member]]);
  if (api) return { subject: api.name, legacyKey, key: digest([context, apiArea, "api", api.assembly, api.type]) };
  return { subject, key: legacyKey, legacyKey };
}

interface Family { sources: ArticleSource[]; api?: ApiTopic; previousKey: string; divided?: boolean }
const chapterLimit = 40;
const chapterId = /^(synthesis:[0-9a-f]{32}):([A-Za-z]+):\d+$/;

// Keep editions together where possible. A member larger than an entire
// chapter is partitioned in source order, with a distinct ID for each part.
function chapters(families: Family[], key: string) {
  const api = families[0].api;
  const size = (items: Family[]) => items.reduce((n, item) => n + item.sources.length, 0);
  if (!api || size(families) <= chapterLimit) return [{ key, families, chapter: "", suffix:"" }];
  const kinds = new Map<string, Family[]>();
  for (const family of families) {
    const kind = family.api!.kind;
    if (!kinds.has(kind)) kinds.set(kind, []);
    if (family.sources.length <= chapterLimit) kinds.get(kind)!.push(family);
    else for (let i = 0; i < family.sources.length; i += chapterLimit) {
      kinds.get(kind)!.push({ ...family, divided:true, sources:family.sources.slice(i,i+chapterLimit) });
    }
  }
  return [...kinds].flatMap(([kind, items]) => {
    const batches: Family[][] = [[]];
    const signatures = new Map<string,Family[]>();
    for (const family of items.sort((a, b) => a.sources[0].member.localeCompare(b.sources[0].member))) {
      // Different editions may have acquired different topic aliases. Pack
      // the signature together but keep the per-alias provenance intact.
      const signature = family.sources[0].apiSignature!;
      if (!signatures.has(signature)) signatures.set(signature,[]);
      signatures.get(signature)!.push(family);
    }
    for (const group of signatures.values()) {
      const count = size(group);
      if (count <= chapterLimit && size(batches.at(-1)!) + count > chapterLimit) batches.push([]);
      for (const family of group) {
        if (size(batches.at(-1)!) + family.sources.length > chapterLimit) batches.push([]);
        batches.at(-1)!.push(family);
      }
    }
    return batches.map((batch, i) => ({
      key, families: batch, chapter: kind + (batches.length > 1 ? " " + (i + 1) : ""),
      suffix: ":" + kind + ":" + (i + 1),
    }));
  });
}

// Both the planner and the reader alias knowledge_product_documents as p.
export const WIKI_SOURCE_MEMBER_SQL = `COALESCE(NULLIF(p.topic_group_id,''),(SELECT b.topic_id FROM knowledge_product_document_bindings b
        WHERE b.document_id=p.id AND b.status='active'),'family:' || p.document_family_id)`;

/** Keep editions of a source family together. Merge families only on an
 * exact subject within the same area, language, product and access boundary. */
export function wikiCatalog(store: KnowledgeStore, scope: WikiScope): Catalog {
  const epoch = store.db.prepare("SELECT epoch FROM knowledge_wiki_catalog").pluck().get();
  const key = JSON.stringify([epoch, scope.projectId, scope.environment, scope.includePublic !== false]);
  const cached = catalogs.get(store);
  if (cached?.key === key) return cached;
  const rows = store.db.prepare(`
    SELECT d.id,d.title,d.solution,d.module,d.project_name_snapshot AS product,p.document_family_id AS familyId,
      ${WIKI_SOURCE_MEMBER_SQL} AS member,
      p.version,p.language,p.source_path AS sourcePath,p.source_sha256 AS sourceSha256,
      d.source_sha256 AS documentSha,p.normalized_content_sha256 AS normalizedSha,p.parser_version AS parser,
      CASE WHEN c.classification='product' THEN 1 ELSE 0 END AS publicSource
    FROM knowledge_documents d INDEXED BY idx_wiki_source_documents
    JOIN knowledge_product_documents p INDEXED BY idx_wiki_source_products ON p.id=d.id
    LEFT JOIN knowledge_product_classifications c INDEXED BY idx_wiki_source_class ON c.document_id=p.id
    WHERE d.kind='product_document' AND d.lifecycle IN ('approved','verified')
    AND ((c.classification='product' AND ?=1) OR
      (COALESCE(c.classification,'pending')<>'product' AND COALESCE(d.project_id,
        (SELECT s.source_project_id FROM knowledge_scope_bindings s WHERE s.document_id=d.id
        AND s.source_project_id IS NOT NULL ORDER BY s.updated_at DESC LIMIT 1))=? AND d.environment IS ?))
    ORDER BY p.version,d.title,d.id
  `).all(scope.includePublic === false ? 0 : 1, scope.projectId ?? null, scope.environment ?? null) as (ArticleSource & {familyId:string})[];
  const families = new Map<string, Family>();
  const contexts = new Map<string, Set<string>>();
  const legacyContexts = new Map<string, string | null>();
  const legacyKeys = new Map<string, string>();
  const moved = new Set<string>();
  const subjects = new Map<string, Family[]>();
  for (const {familyId, ...row} of rows) {
    const api = apiTopic(familyId, row.title);
    const boundary = JSON.stringify([row.publicSource, row.language, row.product, row.solution, row.module]);
    const owner = api && subjectContext(row,api);
    const context = JSON.stringify([boundary,owner?.key]);
    if (!legacyContexts.has(row.member)) legacyContexts.set(row.member, boundary);
    else if (legacyContexts.get(row.member) !== boundary) legacyContexts.set(row.member, null);
    // An assigned topic group can include multiple Help signatures. Keep
    // editions of each signature together when partitioning a large type.
    const id = JSON.stringify([row.member, context, api && familyId, api?.kind]);
    if (!families.has(id)) {
      // The old grouping chose the first edition in a member's boundary,
      // even when its other editions now have different declaring types.
      const oldFamily = JSON.stringify([row.member, boundary]);
      const { key, legacyKey } = owner ?? subjectContext(row);
      const previousKey = legacyKeys.get(oldFamily) ?? legacyKey;
      legacyKeys.set(oldFamily, previousKey);
      if (key !== previousKey) moved.add(previousKey);
      const family: Family = { sources: [], api, previousKey };
      families.set(id, family);
      if (!subjects.has(key)) subjects.set(key, []);
      subjects.get(key)!.push(family);
    }
    families.get(id)!.sources.push(api ? {...row,apiKind:api.kind,apiSignature:familyId} : row);
    if (!contexts.has(row.member)) contexts.set(row.member, new Set());
    contexts.get(row.member)!.add(id);
  }
  const links=new Map<string,SourceOutline>();
  if (store.db.prepare("SELECT 1 FROM knowledge_wiki_source_outline LIMIT 1").get()) {
    const lookup=store.db.prepare("SELECT document_id,entry_json FROM knowledge_wiki_source_outline WHERE document_id IN (SELECT value FROM json_each(?))");
    const ids=rows.map(s=>s.id);
    for(const {document_id,entry_json} of lookup.iterate(JSON.stringify(ids)) as Iterable<{document_id:string;entry_json:string}>)
      links.set(document_id,JSON.parse(entry_json));
  }
  const chunkCounts=new Map<string,number>(), protectedChapters=new Map<string,Set<string>>();
  if (links.size) {
    // Count indexed passages without reading their content or the page bodies.
    const counts=store.db.prepare("SELECT j.value AS id,(SELECT count(*) FROM knowledge_chunks WHERE document_id=j.value) AS n FROM json_each(?) j");
    for (const row of counts.iterate(JSON.stringify([...links.keys()])) as Iterable<{id:string;n:number}>)
      chunkCounts.set(row.id,row.n);
    const protectedPages=store.db.prepare(`SELECT p.topic_group_id AS id,
        (SELECT member_topics_json FROM knowledge_wiki_article_revisions r WHERE r.page_id=p.id ORDER BY r.revision DESC LIMIT 1) AS members
      FROM knowledge_wiki_pages p INDEXED BY idx_wiki_article_topic
      WHERE p.topic_group_id GLOB 'outline:*' AND p.project_id IS ? AND p.environment IS ?
        AND p.id NOT LIKE 'engine-wiki:%'
        AND (p.status<>'draft' OR p.generation_status<>'succeeded' OR p.created_by<>0 OR
          EXISTS(SELECT 1 FROM knowledge_wiki_page_revisions h WHERE h.page_id=p.id AND h.author_id<>0))
      ORDER BY (p.status='published') DESC,p.created_at,p.rowid`);
    for (const row of protectedPages.iterate(scope.projectId ?? null,scope.environment ?? null) as Iterable<{id:string;members:string|null}>)
      if (!protectedChapters.has(row.id)) protectedChapters.set(row.id,new Set(JSON.parse(row.members ?? "[]")));
  }
  // A title-based subject can gain a new family between editions. Keep
  // review ownership at the family level before forming subject plans.
  if (protectedChapters.size) {
    const reservations=new Map<string,string[]>();
    for (const [id,members] of protectedChapters) for (const member of members) {
      if (!reservations.has(member)) reservations.set(member,[]);
      reservations.get(member)!.push(id);
    }
    for (const [key,group] of [...subjects]) {
      if (group.length<2 || group[0].api) continue;
      const partitions=new Map<string,Family[]>();
      for (const family of group) {
        const owner=reviewedChapter(family.sources,links,reservations) ?? "";
        if (!partitions.has(owner)) partitions.set(owner,[]);
        partitions.get(owner)!.push(family);
      }
      if (partitions.size<2) continue;
      moved.add(key);
      subjects.delete(key);
      for (const [owner,parts] of partitions) subjects.set(digest(["reviewed",key,owner]),parts);
    }
  }
  const subjectsOnly: ArticlePlan[] = [], byId = new Map<string, ArticlePlan>();
  const guideOwners = new Map<string,string>();
  const legacySources = new Map<string,Set<string>>();
  const split = new Map<string, Set<string>>();
  const alias = (from: string, to: string) => {
    if (!split.has(from)) split.set(from,new Set());
    split.get(from)!.add(to);
  };
  for (const [subjectKey, group] of subjects) for (const section of chapters(group, subjectKey)) {
    const { key, families: parts, chapter } = section;
    const sources = parts.flatMap(part => part.sources);
    const api = parts[0].api;
    const memberTopics = [...new Set(sources.map(row => row.member))].sort();
    const single = !chapter && memberTopics.length === 1 && contexts.get(memberTopics[0])!.size === 1;
    // Reserve a split digest for old jobs. An explicit new request for the
    // remaining guides must not implicitly schedule every separated API.
    const planKey = moved.has(key) ? digest(["guides", key]) : key;
    const parent = "synthesis:" + planKey.slice(0,32);
    const topicGroupId = single ? memberTopics[0] : parent + section.suffix;
    const lead = sources.reduce((a, b) => readingOrder(b.title, titleSubject(b.title)) < readingOrder(a.title, titleSubject(a.title)) ? b : a);
    const title = api && (!single || chapter) ? api.name + (chapter ? " — " + chapter : "")
      : single ? lead.title : subjectContext(lead).subject || lead.title;
    const plan: ArticlePlan = { topicGroupId, title, memberTopics, sources, ...(api ? { apiType: api.type, apiParent:parent } : {}) };
    subjectsOnly.push(plan);
    byId.set(topicGroupId, plan);
    // Include the scoped parent ID in every chapter ID, so queued work can
    // follow a type both growing into chapters and collapsing back to one.
    if (api && parent !== topicGroupId) alias(parent,topicGroupId);
    if (!api) {
      // A previously separated guide may outlive all API siblings that
      // originally occupied its pre-upgrade synthesis ID.
      const separated = "synthesis:" + digest(["guides",key]).slice(0,32);
      plan.guideKey = separated;
      // The subject may change on edit. A member is stable only inside its
      // own language, product, module and public/project access boundary.
      plan.guideMembers = parts.map(part => guideMemberKey(part.sources[0]));
      for (const member of plan.guideMembers) guideOwners.set(member,topicGroupId);
      if (separated !== topicGroupId) alias(separated,topicGroupId);
      if (single && !moved.has(key)) alias(parent,topicGroupId);
    }
    for (const part of parts) {
      const member = part.sources[0].member;
      // Pre-upgrade queues may already have coalesced several raw IDs into
      // the previous subject digest. Each old digest can span several types.
      if (moved.has(part.previousKey)) {
        const previous = "synthesis:" + part.previousKey.slice(0,32);
        alias(previous,topicGroupId);
        if (!legacySources.has(previous)) legacySources.set(previous,new Set());
        for (const source of part.sources) legacySources.get(previous)!.add(source.id);
      }
      if (contexts.get(member)!.size === 1 && !part.divided) byId.set(member, plan);
      // A queued pre-upgrade family can contain different declaring types.
      // Expand it only within its original, unambiguous access boundary.
      else if (legacyContexts.get(member)) alias(member,topicGroupId);
    }
  }
  for (const [id,targets] of split) {
    if (targets.size === 1 && legacyContexts.get(id) && !byId.has(id)) byId.set(id, byId.get([...targets][0])!);
  }
  if (links.size) {
    for (const plan of subjectsOnly) {
      const book=links.get(plan.sources[0].id);
      if (plan.apiType && book?.library==="Form Designer" && plan.sources.every(s=>{
        const linked=links.get(s.id);
        return linked?.book===book.book && linked.archive===book.archive && linked.library===book.library;
      })) {
        plan.officialReference=true;
        plan.outlinePath=["API reference",plan.apiType];
      }
    }
  }
  const plans=links.size ? groupOutlinePlans(subjectsOnly,links,byId,split,guideOwners,legacySources,chunkCounts,protectedChapters) : subjectsOnly;
  plans.sort((a,b) => a.title.localeCompare(b.title) || a.topicGroupId.localeCompare(b.topicGroupId));
  const resolveIds = (id: string) => {
    const plan = byId.get(id);
    if (plan) return [plan.topicGroupId];
    const targets = split.get(id);
    if (targets) return [...targets];
    const previous = chapterId.exec(id);
    if (previous) {
      const [,parent,kind] = previous;
      if (byId.has(parent)) return [parent];
      const remaining = [...(split.get(parent) ?? [])].filter(next =>
        !next.startsWith(parent + ":") || next.startsWith(parent + ":" + kind + ":"));
      if (remaining.length || split.has(parent)) return remaining;
    }
    return [id];
  };
  // Image analysis and chunk changes do not advance the subject catalog.
  // Read their live fingerprint only when revisiting completed chapters.
  let manifest: ReturnType<typeof articleManifest> | undefined;
  const chapterVersion = (plan:ArticlePlan) => (manifest ??= articleManifest(store))(plan).fingerprint;
  const catalog = { key, plans, byId, resolveIds, guideOwners, chapterVersion, legacySources };
  // A transaction can roll back the epoch along with its source changes.
  if (!store.db.inTransaction) catalogs.set(store, catalog);
  return catalog;
}

// Raw topic IDs are document metadata and may be names like "constructor"
// or "__proto__". Only own, persisted entries count as completed work.
export function recordWikiAttempt(covered: Record<string,string[]>, id: string, sources: string[]) {
  const previous = Object.hasOwn(covered,id) ? covered[id] : [];
  Object.defineProperty(covered,id,{value:[...new Set([...previous,...sources])],
    writable:true,enumerable:true,configurable:true});
}

export interface FailedWikiRequest { parent:string; refs?:string[]; guide?:boolean }
export interface CompletedWikiPins { parent:string; refs:string[]; guide?:boolean }

export function recordChapterResult(payload: {
  chapterVersions?:Record<string,string>; chapterParents?:Record<string,string>; chapterSources?:Record<string,string[]>;
  failedRequests?:Record<string,FailedWikiRequest>; completedPins?:Record<string,CompletedWikiPins>;
  guideMembers?:Record<string,string[]>;
}, id:string, version:string, failed:boolean) {
  const supersedesFailure = Object.hasOwn(payload.failedRequests ?? {},id);
  const entry = {value:version,writable:true,enumerable:true,configurable:true};
  Object.defineProperty(payload.chapterVersions ??= {},id,entry);
  if (Object.hasOwn(payload.guideMembers ?? {},id)) {
    const refs=payload.guideMembers![id];
    const pin={...entry,value:{parent:id,refs,guide:true}};
    if (failed) {
      delete payload.completedPins?.[id];
      Object.defineProperty(payload.failedRequests ??= {},id,pin);
    } else {
      delete payload.failedRequests?.[id];
      Object.defineProperty(payload.completedPins ??= {},id,pin);
    }
    return supersedesFailure;
  }
  const parent = chapterId.exec(id)?.[1] ?? payload.chapterParents?.[id];
  const refs = Object.hasOwn(payload.chapterSources ?? {},id) ? payload.chapterSources![id] : undefined;
  if (!failed && parent && refs)
    Object.defineProperty(payload.completedPins ??= {},id,{...entry,value:{parent,refs}});
  else delete payload.completedPins?.[id];
  if (failed && parent) {
    Object.defineProperty(payload.failedRequests ??= {},id,{...entry,value:{parent,refs}});
  } else delete payload.failedRequests?.[id];
  return supersedesFailure;
}

/** The plan is persisted at batch boundaries and on catalog changes. The
 * small result checkpoint advances between calls without rewriting the plan.
 * Operates only on the caller's freshly decoded job payload. */
export function restoreWikiProgress(payload: Record<string,unknown>, value: unknown) {
  if (typeof value === "string") {
    if (!value.includes("inBatchCursor")) return;
    try { value = JSON.parse(value); } catch { return; }
  }
  if (!value || typeof value !== "object") return;
  const result = value as Record<string,unknown>;
  const end = Number(result.inBatchCursor);
  const start = Number(payload.cursor ?? 0);
  if (!Array.isArray(payload.topicGroupIds) || !Number.isInteger(end) || end <= start || end > payload.topicGroupIds.length) return;
  const saved = payload.chapterSources as Record<string,string[]> | undefined;
  const guides = payload.guideMembers as Record<string,string[]> | undefined;
  const failed = new Set((Array.isArray(result.failures) ? result.failures : []).map(f=>f?.topicGroupId));
  const versions = result.inBatchVersions as Record<string,string> | undefined;
  const covered = (payload.completedChapters ??= {}) as Record<string,string[]>;
  for (const id of payload.topicGroupIds.slice(start,end)) {
    if (versions && Object.hasOwn(versions,id)) recordChapterResult(payload,id,versions[id],failed.has(id));
    const attempted = saved && Object.hasOwn(saved,id) ? saved[id] : guides?.[id];
    if (!Array.isArray(attempted)) continue;
    recordWikiAttempt(covered,id,failed.has(id) ? [] : attempted);
  }
  payload.cursor = end;
}

/** Resolve only unfinished work. Chapter numbers can shift after an import.
 * Retain the requested sources while queued and remap them only within the
 * same scoped declaring type. A withdrawn source cannot select a new owner. */
export function pendingWikiWork(catalog: Catalog, payload: {
  topicGroupIds?: unknown; cursor?: unknown; chapterSources?: unknown; completedChapters?: unknown; chapterParents?: unknown;
  guideKeys?: unknown; guideMembers?: unknown; chapterVersions?: unknown; failedRequests?: unknown;
  completedPins?:unknown; catalogKey?: unknown;
}, requestedIds?: ReadonlySet<string>) {
  const ids = Array.isArray(payload.topicGroupIds) ? payload.topicGroupIds.map(String) : [];
  const cursor = Math.max(0,Number(payload.cursor) || 0);
  const completed = new Set(ids.slice(0,cursor));
  const pending = new Set<string>();
  const unrestricted = new Set<string>();
  const resolvedParents = new Set<string>();
  const chapters = new Map<string, Set<string>>();
  const owners = new Map<string, Map<string,string>>();
  const parents = payload.chapterParents as Record<string,string> | undefined;
  const collapsed = new Map<string,string>();
  const guides = payload.guideKeys as Record<string,string> | undefined;
  const guideKeys = new Map<string,string>();
  const originalMembers = payload.guideMembers as Record<string,string[]> | undefined;
  const guideMembers = new Map<string,Set<string>>();
  const saved = payload.chapterSources as Record<string,unknown> | undefined;
  const covered = payload.completedChapters as Record<string,unknown> | undefined;
  const versions = payload.chapterVersions as Record<string,string> | undefined;
  const superseded: string[] = [];
  const stalePins = new Set<string>();
  function add(id: string, source?: string, parent?: string) {
    // Enqueue checks run under the jobs write lock. Never read the chunks
    // and images of an unrelated completed chapter merely to test overlap.
    if (!id || (requestedIds && !requestedIds.has(id))) return;
    if (completed.has(id)) {
      // Ordinals alone are insufficient after repartitioning. An outstanding
      // source may now belong to a chapter already visited in this job.
      const processed = covered?.[id];
      if (!source && parent) {
        // A whole-type request follows the current edition of each chapter.
        // Preserve historical cursors for old jobs with no chapter snapshot.
        if (!versions || !Object.hasOwn(versions,id) || versions[id] === catalog.chapterVersion(catalog.byId.get(id)!)) return;
      } else if (!source || (!stalePins.has(id) && Array.isArray(processed) && processed.includes(source))) return;
    }
    pending.add(id);
    if (!source && parent) {
      unrestricted.add(id);
      chapters.delete(id);
      collapsed.set(id,parent);
    } else if (source && !unrestricted.has(id) && (parent || chapterId.test(id))) {
      // Keep the scoped type even if a chapter temporarily becomes a
      // singleton or an unchaptered article between worker batches.
      if (parent && !chapterId.test(id)) collapsed.set(id,parent);
      if (!chapters.has(id)) chapters.set(id,new Set());
      chapters.get(id)!.add(source);
    }
  }
  function addGuide(plan: ArticlePlan, members: string[]) {
    const target = plan.topicGroupId;
    for (const member of members) {
      add(target,member);
      if (!pending.has(target)) continue;
      guideKeys.set(target,plan.guideKey!);
      if (!guideMembers.has(target)) guideMembers.set(target,new Set());
      guideMembers.get(target)!.add(member);
    }
  }
  function followGuides(members:string[]) {
    for (const member of members) {
      const current=catalog.guideOwners.get(member);
      if (current) addGuide(catalog.byId.get(current)!,[member]);
    }
  }
  function followPins(parent:string, refs:string[]) {
    if (!owners.has(parent)) {
      const bySource = new Map<string,string>();
      for (const target of catalog.resolveIds(parent)) {
        for (const source of catalog.byId.get(target)?.sources ?? []) bySource.set(source.id,target);
      }
      owners.set(parent,bySource);
    }
    for (const ref of refs) {
      const target = owners.get(parent)!.get(ref);
      if (target) add(target,ref,parent);
    }
  }
  // A new edition can push a previously completed member across a chapter
  // boundary. Keep the original selection, never the entire sibling type.
  const pins = payload.completedPins as Record<string,CompletedWikiPins> | undefined;
  if (pins && payload.catalogKey !== catalog.key) {
    for (const [id,{parent,guide}] of Object.entries(pins)) {
      const live = catalog.byId.get(id);
      if (live?.topicGroupId === id && (guide ? live.guideKey : live.apiParent === parent) &&
          (!requestedIds || requestedIds.has(id)) && versions?.[id] === catalog.chapterVersion(live)) continue;
      stalePins.add(id);
    }
    for (const id of stalePins) {
      const pin=pins[id];
      if (pin.guide) followGuides(pin.refs);
      else followPins(pin.parent,pin.refs);
    }
  }
  // If an import removes an attempted chapter, resolve its replacement
  // before retiring the old error. A pin may follow only its own sources.
  const failed = payload.failedRequests as Record<string,FailedWikiRequest> | undefined;
  for (const [id,{parent,refs,guide}] of Object.entries(failed ?? {})) {
    const live = catalog.byId.get(id);
    if (guide) {
      // Repartitioning changes the catalog epoch. A provider failure alone
      // must not rescan all earlier guides at every five-call checkpoint.
      if (payload.catalogKey===catalog.key) continue;
      if (live?.topicGroupId===id && live.guideKey && refs?.every(ref=>live.guideMembers?.includes(ref))) {
        if (requestedIds && !requestedIds.has(id)) continue;
        if (versions?.[id]===catalog.chapterVersion(live)) continue;
      }
      followGuides(refs ?? []);
      superseded.push(id);
      continue;
    }
    if (live?.topicGroupId === id && live.apiParent === parent &&
        (!refs || refs.every(ref => live.sources.some(source=>source.id === ref)))) {
      if (requestedIds && !requestedIds.has(id)) continue;
      if (versions?.[id] === catalog.chapterVersion(live)) continue;
    }
    for (const target of catalog.resolveIds(parent)) {
      const plan = catalog.byId.get(target);
      if (plan?.apiParent !== parent) continue;
      if (!refs) add(target,undefined,parent);
      else for (const source of plan.sources) if (refs.includes(source.id)) add(target,source.id,parent);
    }
    superseded.push(id);
  }
  for (const id of ids.slice(cursor)) {
    const retained = parents && Object.hasOwn(parents,id) ? parents[id] : undefined;
    const parent = chapterId.exec(id)?.[1] ?? retained;
    const refs = saved?.[id];
    const guide = guides && Object.hasOwn(guides,id) ? guides[id] : undefined;
    const requested = guide ?? retained ?? id;
    if (parent && Array.isArray(refs)) {
      followPins(parent,refs);
      continue;
    }
    if (guide && originalMembers && Object.hasOwn(originalMembers,id)) {
      // A temporary merge must not make this job claim unrelated members.
      // Follow the original scoped members even through repeated title edits.
      followGuides(originalMembers[id]);
      continue;
    }
    // Several outstanding chapters can carry the same whole-type request.
    // Expand it once per catalog pass, including newly introduced kinds.
    if (retained && resolvedParents.has(retained)) continue;
    if (retained) resolvedParents.add(retained);
    const legacy = catalog.legacySources.get(requested);
    for (const target of catalog.resolveIds(requested)) {
      const plan = catalog.byId.get(target);
      // The absence of an explicitly scoped owner means its last source was
      // withdrawn. Unknown legacy job IDs still use normal failure handling.
      if ((!plan && (guide || retained)) || (guide && !plan?.guideKey)) continue;
      if (legacy && plan) {
        // The previous subject can span multiple types. Follow only its
        // contributing families, never every sibling of their new owners.
        const contributing = plan.sources.filter(source=>legacy.has(source.id));
        if (plan.apiType) {
          for (const source of contributing) add(target,source.id,plan.apiParent);
        } else addGuide(plan,contributing.map(guideMemberKey));
        continue;
      }
      if (!plan?.apiType) {
        // A guide-only job must never expand into API siblings if its
        // canonical ID temporarily reverts to the old shared digest.
        if (plan?.guideKey && plan.guideMembers) {
          // A raw member resolves to this article today, but after a split
          // only an explicit article request should follow all its members.
          const member = plan.sources.find(source => source.member === requested);
          addGuide(plan,member ? [guideMemberKey(member)] : plan.guideMembers);
        } else add(target);
        continue;
      }
      const member = plan.memberTopics.includes(requested);
      const requestedKind = chapterId.exec(requested)?.[2];
      // A raw ID may be the canonical ID while the type has just one
      // member. Only an explicit parent may follow future replacements.
      if (requested === plan.apiParent || (!requestedKind && !chapterId.test(target) && !member)) {
        add(target,undefined,plan.apiParent);
        continue;
      }
      for (const source of plan.sources) {
        if (requestedKind && source.apiKind !== requestedKind) continue;
        if (!member || source.member === id) add(target,source.id,plan.apiParent);
      }
    }
  }
  const chapterSources = Object.fromEntries([...chapters].map(([id,refs])=>[id,[...refs]]));
  return { topicGroupIds:[...pending], chapterSources, chapterParents:Object.fromEntries(collapsed), superseded, stalePins:[...stalePins],
    guideKeys:Object.fromEntries(guideKeys),
    guideMembers:Object.fromEntries([...guideMembers].map(([id,members])=>[id,[...members]])) };
}

export function articleLabel(plan: ArticlePlan): string {
  return plan.title.trim() || plan.sources.find(source => source.title.trim())?.title.trim()
    || plan.sources[0]?.sourcePath.split(/[\\/]/).pop()?.replace(/\.[a-z0-9]+$/i, "").replace(/[_-]+/g, " ").trim()
    || plan.topicGroupId;
}

export function describePlan(plan: ArticlePlan) {
  const { topicGroupId, title, sources, memberTopics } = plan;
  return { topicGroupId, title, solution: sources[0].solution ?? undefined, module: sources[0].module ?? undefined,
    supportedVersions: [...new Set(sources.map(source => source.version))].sort(),
    ...(plan.outlinePath ? {outlinePath:plan.outlinePath} : {}),
    sourceCount: sources.length, memberCount: memberTopics.length };
}

// Hash the same vision cache selection used by productImageLookup. No blob
// reads or document text scans on the status/queue path.
export function articleManifest(store: KnowledgeStore) {
  const chunks = store.db.prepare("SELECT id,ordinal,content_sha256 FROM knowledge_chunks WHERE document_id=? ORDER BY ordinal");
  const pictures = store.db.prepare(`
    SELECT i.id,i.sha256,i.body_sha256,i.source_sha256,i.start_offset,i.end_offset,i.section_path,i.caption,i.variant,
      (SELECT a.analysis_json FROM knowledge_image_descriptions a JOIN knowledge_provider_configs v ON v.id=a.provider_id
       WHERE a.sha256=i.sha256 AND a.input_version=? AND v.kind='vision_llm' AND v.status='ready' AND v.model_id=a.model_id
       ORDER BY a.created_at DESC,a.provider_id LIMIT 1) AS analysis
    FROM knowledge_product_images i WHERE i.document_id=? ORDER BY i.start_offset,i.id
  `);
  return (plan: ArticlePlan) => {
    let imageCount = 0;
    const sources = plan.sources.map(source => {
      const images = source.publicSource ? pictures.all(IMAGE_DESCRIPTION_VERSION, source.id) : [];
      imageCount += images.length;
      return [source, chunks.all(source.id), images];
    });
    const format = plan.apiType ? [plan.officialReference ? "api-reference-v2" : "api-reference-v1",plan.apiParent,plan.apiType,plan.title]
      : plan.previousTopics ? ["outline-v1",plan.outlinePath,plan.title] : "illustrated-article-v1";
    return { fingerprint: digest([format, plan.topicGroupId, sources]), imageCount };
  };
}

interface Target {
  topic: string; id: string; title: string; revision: number; fingerprint: string | null;
  status: string; protected: number; planned: number;
}

export function articleTarget(store: KnowledgeStore, scope: WikiScope, snapshot = false) {
  const select = `
    SELECT p.topic_group_id AS topic,p.id,p.title,p.status,p.current_revision AS revision,p.generation_fingerprint AS fingerprint,
      EXISTS(SELECT 1 FROM knowledge_wiki_article_revisions r WHERE r.page_id=p.id AND r.revision=p.current_revision) AS planned,
      (p.status<>'draft' OR p.generation_status<>'succeeded' OR p.created_by<>0 OR
        EXISTS(SELECT 1 FROM knowledge_wiki_page_revisions r WHERE r.page_id=p.id AND r.author_id<>0)) AS protected
    FROM knowledge_wiki_pages p WHERE p.project_id IS ? AND p.environment IS ?
      AND p.id NOT LIKE 'engine-wiki:%'
  `;
  const order = " ORDER BY (p.status='published') DESC,p.created_at,p.rowid";
  const params = [scope.projectId ?? null, scope.environment ?? null];
  if (snapshot) {
    const pages = new Map<string, Target>();
    for (const page of store.db.prepare(select + order).iterate(...params) as Iterable<Target>) {
      if (!pages.has(page.topic)) pages.set(page.topic, page);
    }
    return (topic: string) => pages.get(topic);
  }
  const find = store.db.prepare(select + " AND p.topic_group_id=?" + order + " LIMIT 1");
  return (topic: string) => find.get(...params, topic) as Target | undefined;
}
