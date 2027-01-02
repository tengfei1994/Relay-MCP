import type { KnowledgeStore } from "../../src/knowledge/store.ts";

/** 067 depends on the publication tables rebuilt in legacy fixtures. */
function removeProductRagMigration(store: KnowledgeStore) {
  store.db.exec(`
    DROP TRIGGER IF EXISTS rag_withdraw_aliases;
    DROP TRIGGER IF EXISTS rag_audit_withdrawal;
    DROP TRIGGER IF EXISTS rag_invalidate_source;
    DROP TRIGGER IF EXISTS rag_invalidate_path;
    DROP TABLE IF EXISTS knowledge_product_rag_reuse;
    DROP TABLE IF EXISTS knowledge_product_rag_sources;
    DELETE FROM schema_migrations WHERE version='067-product-rag';
  `);
}

/** Rewind a temporary test database before simulating an older schema.
 * Migration 064 installs cross-table triggers that reference the mapping
 * table rebuilt by 043. Reopen through KnowledgeStore to replay both. */
export function removeWikiReadMigration(store: KnowledgeStore) {
  removeProductRagMigration(store);
  const triggers = store.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND (name GLOB 'wiki_read_*' OR name GLOB 'wiki_outline_*')").pluck().all();
  for (const trigger of triggers) store.db.exec(`DROP TRIGGER "${trigger}"`);
  store.db.exec(`
    ALTER TABLE knowledge_wiki_directory_assignments DROP COLUMN official_order;
    DROP TABLE IF EXISTS knowledge_wiki_source_outline;
    DROP INDEX IF EXISTS idx_wiki_outline_page;
    DELETE FROM schema_migrations WHERE version='065-wiki-source-outline';
    DROP TABLE knowledge_wiki_read_epochs;
    DROP TABLE knowledge_wiki_engine_source_epochs;
    DROP TABLE knowledge_wiki_read_refs;
    DROP INDEX idx_wiki_read_mapped_document;
    DROP INDEX idx_wiki_engine_slug;
    DROP INDEX idx_wiki_reader_acl;
    DELETE FROM schema_migrations WHERE version='064-wiki-read-visibility';
  `);
}
