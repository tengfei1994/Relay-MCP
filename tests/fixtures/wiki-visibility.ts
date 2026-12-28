import type { KnowledgeStore } from "../../src/knowledge/store.ts";

/** Rewind a temporary test database before simulating an older schema.
 * Migration 064 installs cross-table triggers that reference the mapping
 * table rebuilt by 043. Reopen through KnowledgeStore to replay both. */
export function removeWikiReadMigration(store: KnowledgeStore) {
  const triggers = store.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'wiki_read_*'").pluck().all();
  for (const trigger of triggers) store.db.exec(`DROP TRIGGER "${trigger}"`);
  store.db.exec(`
    DROP TRIGGER IF EXISTS wiki_outline_identity;
    DROP TRIGGER IF EXISTS wiki_outline_order;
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
