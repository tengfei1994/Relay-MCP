import { createHash } from "node:crypto";
import type { KnowledgeStore } from "./store.js";
import { IMAGE_DESCRIPTION_VERSION } from "./product-images.js";
import { sourceHierarchyPrefix } from "./wiki-directory.js";
import { readingOrder, sourceArea, titleSubject, topicKey } from "./wiki-topics.js";

export interface WikiScope { projectId?: string; environment?: string; includePublic?: boolean }
export interface ArticleSource {
  id: string; member: string; title: string; version: string; language: string;
  product: string | null; solution: string | null; module: string | null;
  sourcePath: string; sourceSha256: string | null; publicSource: number;
}
export interface ArticlePlan {
  topicGroupId: string; title: string; memberTopics: string[]; sources: ArticleSource[];
}
interface Catalog {
  key: string; plans: ArticlePlan[]; byId: Map<string, ArticlePlan>;
}
const catalogs = new WeakMap<KnowledgeStore, Catalog>();
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function subjectContext(row: ArticleSource) {
  const [product, ...areas] = sourceHierarchyPrefix(row.sourcePath, row.solution ?? undefined) ??
    ["", ...row.sourcePath.split(/[\\/]+/).slice(0,-1).filter(area => !/^v?\d+(?:\.\d+)+(?:[-_ ]+docs?)?$/i.test(area))];
  const labels = sourceArea(areas);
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
  return { subject, key: digest([context, area, namespace, specific ? topicKey(subject) : [row.member]]) };
}

/** Keep editions of a source family together. Merge families only on an
 * exact subject within the same area, language, product and access boundary. */
export function wikiCatalog(store: KnowledgeStore, scope: WikiScope): Catalog {
  const epoch = store.db.prepare("SELECT epoch FROM knowledge_wiki_catalog").pluck().get();
  const key = JSON.stringify([epoch, scope.projectId, scope.environment, scope.includePublic !== false]);
  const cached = catalogs.get(store);
  if (cached?.key === key) return cached;
  const rows = store.db.prepare(`
    SELECT d.id,d.title,d.solution,d.module,d.project_name_snapshot AS product,
      COALESCE(NULLIF(p.topic_group_id,''),(SELECT b.topic_id FROM knowledge_product_document_bindings b
        WHERE b.document_id=p.id AND b.status='active'),'family:' || p.document_family_id) AS member,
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
  `).all(scope.includePublic === false ? 0 : 1, scope.projectId ?? null, scope.environment ?? null) as ArticleSource[];
  const families = new Map<string, ArticleSource[]>();
  const contexts = new Map<string, Set<string>>();
  for (const row of rows) {
    const context = JSON.stringify([row.publicSource, row.language, row.product, row.solution, row.module]);
    const id = JSON.stringify([row.member, context]);
    if (!families.has(id)) families.set(id, []);
    families.get(id)!.push(row);
    if (!contexts.has(row.member)) contexts.set(row.member, new Set());
    contexts.get(row.member)!.add(context);
  }
  const subjects = new Map<string, ArticleSource[]>();
  for (const family of families.values()) {
    const { key } = subjectContext(family[0]);
    if (!subjects.has(key)) subjects.set(key, []);
    subjects.get(key)!.push(...family);
  }
  const plans: ArticlePlan[] = [], byId = new Map<string, ArticlePlan>();
  for (const [key, sources] of subjects) {
    const memberTopics = [...new Set(sources.map(row => row.member))].sort();
    const single = memberTopics.length === 1 && contexts.get(memberTopics[0])!.size === 1;
    const topicGroupId = single ? memberTopics[0] : "synthesis:" + key.slice(0, 32);
    const lead = sources.reduce((a, b) => readingOrder(b.title, titleSubject(b.title)) < readingOrder(a.title, titleSubject(a.title)) ? b : a);
    const title = single ? lead.title : subjectContext(lead).subject || lead.title;
    const plan = { topicGroupId, title, memberTopics, sources };
    plans.push(plan);
    byId.set(topicGroupId, plan);
    for (const member of memberTopics) if (contexts.get(member)!.size === 1) byId.set(member, plan);
  }
  plans.sort((a,b) => a.title.localeCompare(b.title) || a.topicGroupId.localeCompare(b.topicGroupId));
  const catalog = { key, plans, byId };
  // A transaction can roll back the epoch along with its source changes.
  if (!store.db.inTransaction) catalogs.set(store, catalog);
  return catalog;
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
    return { fingerprint: digest(["illustrated-article-v1", plan.topicGroupId, sources]), imageCount };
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
