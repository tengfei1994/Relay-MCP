import type { KnowledgeStore } from "./store.js";
type KnowledgeRow = Record<string, unknown>;
type Visibility = {provider: "relay_local" | "weknora"; documents: unknown};

function topicVisibility(visibility: Visibility) {
  const documentKindWhere = "d.kind = 'product_document' AND d.lifecycle IN ('approved','verified')";
  const visibilityWhere = visibility.provider === "relay_local"
    ? `${documentKindWhere} AND EXISTS (SELECT 1 FROM knowledge_product_classifications pc WHERE pc.document_id=d.id AND pc.classification='product')`
    : `${documentKindWhere} AND EXISTS (SELECT 1 FROM json_each(?) visible WHERE json_extract(visible.value,'$.documentId')=d.id AND json_extract(visible.value,'$.productVersion') IS b.product_version)`;
  const visibilityParams: unknown[] = visibility.provider === "relay_local"
    ? []
    : [JSON.stringify(visibility.documents)];
  return { visibilityWhere, visibilityParams };
}

export function topicPage(store: KnowledgeStore, visibility: Visibility, includeReview: boolean, limit: number, offset: number, version?: string, search?: string) {
  // The local provider has an explicit scope predicate, avoiding a JSON scan
  // over every binding. Engine visibility still carries product-version
  // mappings and therefore uses the authorized JSON projection.
  const { visibilityWhere, visibilityParams } = topicVisibility(visibility);
  const where = [visibilityWhere];
  const params: unknown[] = [...visibilityParams];
  const aggregateWhere = [visibilityWhere];
  const aggregateParams: unknown[] = [...visibilityParams];
  if (!includeReview) {
    where.push("b.status = 'active'");
    aggregateWhere.push("b.status = 'active'");
  }
  if (version) {
    where.push("b.product_version = ?");
    params.push(version);
    aggregateWhere.push("b.product_version = ?");
    aggregateParams.push(version);
  }
  if (search) { where.push("(lower(t.canonical_title) LIKE ? OR lower(t.canonical_key) LIKE ?)"); params.push(`%${search.toLowerCase()}%`, `%${search.toLowerCase()}%`); }
  let rows: KnowledgeRow[];
  let total = 0;
  if (visibility.provider === "relay_local") {
    // Walk the title index to find the requested page, then aggregate only
    // the bindings for those topic ids. The old grouped query had to join
    // and distinct all visible bindings before LIMIT could be applied.
    const matchingBinding = `EXISTS (
      SELECT 1
      FROM knowledge_product_document_bindings b INDEXED BY idx_product_bindings_topic_version_document
      JOIN knowledge_product_documents p ON p.id=b.document_id
      JOIN knowledge_documents d ON d.id=b.document_id
      WHERE b.topic_id=t.id AND ${where.join(" AND ")}
    )`;
    rows = store.db.prepare(`SELECT t.id,t.canonical_key,t.canonical_title,t.kind,t.domain,t.metadata_json
      FROM knowledge_topics t
      WHERE ${matchingBinding}
      ORDER BY t.canonical_title,t.id LIMIT ? OFFSET ?`).all(...params, limit, offset) as KnowledgeRow[];
    const count = store.db.prepare(`SELECT COUNT(*) AS count
      FROM knowledge_topics t
      WHERE ${matchingBinding}`).get(...params) as { count?: number };
    total = Number(count.count ?? 0);
    const topicIds = rows.map((row) => String(row.id));
    if (topicIds.length) {
      const placeholders = topicIds.map(() => "?").join(",");
      const aggregateRows = store.db.prepare(`SELECT b.topic_id,
        COUNT(DISTINCT b.product_version) AS version_count,
        COUNT(DISTINCT COALESCE(json_extract(p.metadata_json, '$.normalizedContentSha256'), b.document_id)) AS revision_count,
        MAX(b.updated_at) AS updated_at
        FROM knowledge_product_document_bindings b
        JOIN knowledge_product_documents p ON p.id=b.document_id
        JOIN knowledge_documents d ON d.id=b.document_id
        WHERE b.topic_id IN (${placeholders}) AND ${aggregateWhere.join(" AND ")}
        GROUP BY b.topic_id`).all(...topicIds, ...aggregateParams) as Array<{ topic_id: string; version_count?: number; revision_count?: number; updated_at?: string }>;
      const aggregatesByTopic = new Map(aggregateRows.map((row) => [row.topic_id, row]));
      rows = rows.map((row) => {
        const aggregate = aggregatesByTopic.get(String(row.id));
        return { ...row, version_count: aggregate?.version_count ?? 0, revision_count: aggregate?.revision_count ?? 0, updated_at: aggregate?.updated_at };
      });
    }
  } else {
    rows = store.db.prepare(`SELECT t.id,t.canonical_key,t.canonical_title,t.kind,t.domain,t.metadata_json,
      COUNT(DISTINCT b.product_version) AS version_count, COUNT(DISTINCT COALESCE(json_extract(p.metadata_json, '$.normalizedContentSha256'), b.document_id)) AS revision_count,
      MAX(b.updated_at) AS updated_at, COUNT(*) OVER() AS total_count
      FROM knowledge_topics t JOIN knowledge_product_document_bindings b ON b.topic_id=t.id JOIN knowledge_product_documents p ON p.id=b.document_id JOIN knowledge_documents d ON d.id=b.document_id
      WHERE ${where.join(" AND ")} GROUP BY t.id ORDER BY t.canonical_title,t.id LIMIT ? OFFSET ?`).all(...params, limit, offset) as KnowledgeRow[];
    total = Number(rows[0]?.total_count ?? 0);
    if (!rows.length && offset > 0) {
      const count = store.db.prepare(`SELECT COUNT(DISTINCT t.id) AS count FROM knowledge_topics t JOIN knowledge_product_document_bindings b ON b.topic_id=t.id JOIN knowledge_product_documents p ON p.id=b.document_id JOIN knowledge_documents d ON d.id=b.document_id WHERE ${where.join(" AND ")}`).get(...params) as { count?: number };
      total = Number(count.count ?? 0);
    }
  }
  const topicIds = rows.map((row) => String(row.id));
  const versionsByTopic = new Map<string, string[]>();
  if (topicIds.length) {
    const placeholders = topicIds.map(() => "?").join(",");
    const versionRows = store.db.prepare(`SELECT topic_id,product_version FROM (
      SELECT b.topic_id,b.product_version,ROW_NUMBER() OVER (PARTITION BY b.topic_id ORDER BY b.product_version) AS version_rank
      FROM knowledge_product_document_bindings b JOIN knowledge_documents d ON d.id=b.document_id JOIN knowledge_product_documents p ON p.id=b.document_id
      WHERE b.topic_id IN (${placeholders}) AND ${visibilityWhere}${version ? " AND b.product_version=?" : ""}${includeReview ? "" : " AND b.status='active'"}
    ) WHERE version_rank<=? ORDER BY topic_id,product_version`).all(...topicIds, ...visibilityParams, ...(version ? [version] : []), 100) as Array<{ topic_id: string; product_version: string }>;
    for (const row of versionRows) (versionsByTopic.get(row.topic_id) ?? (versionsByTopic.set(row.topic_id, []), versionsByTopic.get(row.topic_id)!)).push(row.product_version);
  }
  return {rows, total, versionsByTopic};
}

export function topicBindings(store: KnowledgeStore, visibility: Visibility, includeReview: boolean, id: string, limit: number, offset: number) {
  const { visibilityWhere, visibilityParams } = topicVisibility(visibility);
  const statusWhere = includeReview ? "" : " AND b.status='active'";
  const rows = store.db.prepare(`SELECT b.*,d.title,d.body,d.lifecycle,d.source_locator,d.source_sha256,d.project_id AS document_project_id,d.updated_at AS document_updated_at,
    p.document_family_id,p.document_type,p.language,p.authority,p.sections_json,p.metadata_json,COUNT(*) OVER() AS total_count
    FROM knowledge_product_document_bindings b JOIN knowledge_documents d ON d.id=b.document_id
    JOIN knowledge_product_documents p ON p.id=d.id WHERE b.topic_id=? AND ${visibilityWhere}${statusWhere} ORDER BY b.product_version LIMIT ? OFFSET ?`).all(id, ...visibilityParams, limit, offset) as KnowledgeRow[];
  let total = Number(rows[0]?.total_count ?? 0);
  if (!rows.length && offset > 0) {
    const count = store.db.prepare(`SELECT COUNT(*) AS count FROM knowledge_product_document_bindings b JOIN knowledge_documents d ON d.id=b.document_id JOIN knowledge_product_documents p ON p.id=b.document_id WHERE b.topic_id=? AND ${visibilityWhere}${statusWhere}`).get(id, ...visibilityParams) as { count?: number };
    total = Number(count.count ?? 0);
  }
  return {rows, total};
}

export function topicById(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT * FROM knowledge_topics WHERE id=?").get(id) as KnowledgeRow | undefined;
}

export function topicBinding(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT id,topic_id,document_id,product_version,status FROM knowledge_product_document_bindings WHERE id=?").get(id) as KnowledgeRow | undefined;
}

export function updateBinding(store: KnowledgeStore, status: string, now: string, id: string) {
  return store.db.prepare("UPDATE knowledge_product_document_bindings SET status=?,updated_at=? WHERE id=?").run(status, now, id);
}
