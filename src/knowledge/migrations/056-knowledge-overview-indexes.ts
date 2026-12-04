/** Cover the large catalog counts and legacy import visibility checks. */
export const KNOWLEDGE_OVERVIEW_INDEXES_MIGRATION = {
  version: "056-knowledge-overview-indexes",
  sql: `
CREATE INDEX IF NOT EXISTS idx_knowledge_documents_kind_lifecycle_id
  ON knowledge_documents(kind, lifecycle, id);
CREATE INDEX IF NOT EXISTS idx_product_document_items_run_document
  ON knowledge_product_document_items(run_id, document_id);
`,
};
