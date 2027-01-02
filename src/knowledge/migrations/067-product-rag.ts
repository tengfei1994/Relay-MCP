// Originals, parser revisions, citations and FTS remain per edition. Only a
// reviewed, current product source can participate in a shared vector index.
export const PRODUCT_RAG_MIGRATION = {
  version: "067-product-rag",
  sql: `
CREATE TABLE knowledge_product_rag_sources (
  document_id TEXT PRIMARY KEY REFERENCES knowledge_product_documents(id) ON DELETE CASCADE,
  source_sha256 TEXT NOT NULL, body_sha256 TEXT NOT NULL, content_key TEXT NOT NULL,
  CHECK(length(source_sha256)=64 AND length(body_sha256)=64 AND length(content_key)=64)
);
CREATE INDEX idx_rag_sources_key ON knowledge_product_rag_sources(content_key,document_id);
CREATE TRIGGER rag_invalidate_source AFTER UPDATE OF body,title,source_sha256,samplemanager_version ON knowledge_documents
  WHEN OLD.kind='product_document' AND (OLD.body IS NOT NEW.body OR OLD.title IS NOT NEW.title OR
    OLD.source_sha256 IS NOT NEW.source_sha256 OR OLD.samplemanager_version IS NOT NEW.samplemanager_version)
  BEGIN DELETE FROM knowledge_product_rag_sources WHERE document_id=OLD.id; END;

CREATE TRIGGER rag_invalidate_path AFTER UPDATE OF source_path,parser_version,source_sha256 ON knowledge_product_documents
  WHEN OLD.source_path IS NOT NEW.source_path OR OLD.parser_version IS NOT NEW.parser_version OR OLD.source_sha256 IS NOT NEW.source_sha256
  BEGIN DELETE FROM knowledge_product_rag_sources WHERE document_id=OLD.id; END;

-- An alias has a normal migration checkpoint, but no direct engine document.
-- Legacy joins (including Wiki and withdrawal) can never misattribute chunks.
CREATE TABLE knowledge_product_rag_reuse (
  migration_id TEXT NOT NULL, local_document_id TEXT NOT NULL, topic_id TEXT,
  owner_local_id TEXT NOT NULL, owner_engine_id TEXT NOT NULL REFERENCES knowledge_weknora_documents(id),
  content_key TEXT NOT NULL, model_json TEXT NOT NULL, index_sha256 TEXT NOT NULL, external_id TEXT NOT NULL,
  PRIMARY KEY(migration_id,local_document_id),
  FOREIGN KEY(migration_id,local_document_id) REFERENCES knowledge_migration_documents(migration_id,local_document_id) ON DELETE CASCADE,
  CHECK(owner_local_id<>local_document_id)
);
CREATE INDEX idx_rag_reuse_owner ON knowledge_product_rag_reuse(owner_engine_id,owner_local_id);
CREATE INDEX idx_rag_reuse_local ON knowledge_product_rag_reuse(local_document_id);
CREATE TRIGGER rag_withdraw_aliases AFTER UPDATE OF status ON knowledge_weknora_documents WHEN NEW.status='deprecated' BEGIN
  UPDATE knowledge_migration_documents SET status='withdrawn',withdrawal_reason='shared_source_deprecated',
    withdrawn_at=NEW.updated_at,updated_at=NEW.updated_at
    WHERE status IN ('staged','published') AND (migration_id,local_document_id) IN
      (SELECT migration_id,local_document_id FROM knowledge_product_rag_reuse WHERE owner_engine_id=NEW.id);
END;
`,
};
