import type { KnowledgeReadStatement } from "./read-statement.js";

export function classificationReport(limit: number, offset: number, summaryOnly?: boolean) {
  const sources = `SELECT d.id,d.title,d.project_id,'relay_local' AS provider,d.lifecycle AS publication_status
    FROM knowledge_documents d WHERE d.kind='product_document'
    UNION ALL SELECT w.id,w.title,w.project_id,'weknora',w.status FROM knowledge_weknora_documents w
    WHERE NOT EXISTS (SELECT 1 FROM knowledge_migration_documents m JOIN knowledge_documents d ON d.id=m.local_document_id WHERE m.document_id=w.id)`;
  const from = `FROM (${sources}) source LEFT JOIN knowledge_product_classifications c ON c.document_id=source.id`;
  const statements: KnowledgeReadStatement[] = [
    { sql: `SELECT COUNT(*) AS total,
      SUM(CASE WHEN c.classification IS NULL OR c.classification='pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN c.classification='product' THEN 1 ELSE 0 END) AS product,
      SUM(CASE WHEN c.classification='project' THEN 1 ELSE 0 END) AS project ${from}`, mode: "get" },
  ];
  if (!summaryOnly) statements.push({ sql: `WITH page AS MATERIALIZED (SELECT source.id,source.title,source.project_id,source.provider,source.publication_status,
      COALESCE(c.classification,'pending') AS classification,c.reviewed_by,c.reason,c.updated_at AS classified_at ${from}
      ORDER BY CASE WHEN c.classification IS NULL OR c.classification='pending' THEN 0 ELSE 1 END,source.title,source.id LIMIT ? OFFSET ?)
      SELECT page.id,page.title,CASE WHEN page.provider='relay_local' THEN COALESCE(page.project_id,(SELECT s.source_project_id FROM knowledge_scope_bindings s WHERE s.document_id=page.id AND s.source_project_id IS NOT NULL ORDER BY s.updated_at DESC LIMIT 1)) ELSE page.project_id END AS project_id,
        page.provider,page.publication_status,page.classification,page.reviewed_by,page.reason,page.classified_at FROM page
      ORDER BY CASE WHEN page.classification='pending' THEN 0 ELSE 1 END,page.title,page.id`, params: [limit, offset], mode: "all" });
  return statements;
}

export function catalogQueries(values: Record<string, string | undefined>, limit: number, offset: number, countOnly?: boolean) {
  const bindings: unknown[] = []; const predicates = ["d.kind='product_document'", "d.lifecycle IN ('approved','verified')"];
  const filters: Array<[string, string]> = [["d.project_name_snapshot", "product"], ["d.samplemanager_version", "sampleManagerVersion"], ["d.solution", "solution"], ["d.module", "module"], ["p.document_type", "documentType"], ["p.language", "language"], ["p.authority", "authority"], ["p.document_family_id", "documentFamilyId"]];
  for (const [column, key] of filters) { const value = values[key]; if (value) { predicates.push(`${column} = ?`); bindings.push(value); } }
  const status = values.status; if (status) { predicates.push("d.lifecycle = ?"); bindings.push(status); }
  predicates.push("EXISTS (SELECT 1 FROM knowledge_product_classifications pc WHERE pc.document_id=d.id AND pc.classification='product')");
  const sortColumn = ({ updatedAt: "d.updated_at", title: "d.title", version: "p.version", sourcePath: "p.source_path" } as Record<string, string>)[values.sort ?? "updatedAt"] ?? "d.updated_at";
  const order = String(values.order ?? "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
  const catalog: KnowledgeReadStatement = {
    sql: `SELECT d.id, d.title, p.source_path, d.source_locator FROM knowledge_documents d
          JOIN knowledge_product_documents p ON p.id=d.id WHERE ${predicates.join(" AND ")}`,
    params: bindings, mode: "all",
  };
  function page(ids?: unknown[]) {
    const where = [...predicates];
    const params = [...bindings];
    if (ids) {
      where.push("d.id IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(ids));
    }
    const statements: KnowledgeReadStatement[] = [
      { sql: `SELECT COUNT(*) AS count FROM knowledge_documents d JOIN knowledge_product_documents p ON p.id=d.id WHERE ${where.join(" AND ")}`, params, mode: "get" },
    ];
    if (!countOnly) statements.push({ sql: `SELECT d.id,d.title,d.body,d.lifecycle,d.project_id,d.project_name_snapshot,d.samplemanager_version,d.solution,d.module,d.environment,d.source_locator,d.source_commit,d.source_sha256,d.created_at,d.updated_at,p.document_family_id,p.document_type,p.language,p.authority,p.source_path,p.version,p.metadata_json,p.diff_review_status,p.diff_reviewed_at,p.topic_group_id,p.engine_external_document_id,p.engine_knowledge_base_id,p.engine_chunk_ids_json,p.engine_status,p.engine_parse_status,p.engine_verified_at,p.engine_model_provenance_json,p.engine_failure_code,p.engine_failure_message,p.engine_attempt_count,p.engine_published_at,p.engine_deprecated_at,p.engine_updated_at,(SELECT COUNT(*) FROM knowledge_chunks c WHERE c.document_id=d.id) AS chunk_count FROM knowledge_documents d JOIN knowledge_product_documents p ON p.id=d.id WHERE ${where.join(" AND ")} ORDER BY ${sortColumn} ${order} LIMIT ? OFFSET ?`, params: [...params, limit, offset], mode: "all" });
    return statements;
  }
  return {catalog,page};
}
