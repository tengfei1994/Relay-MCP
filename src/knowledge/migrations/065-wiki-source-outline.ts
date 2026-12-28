// A book can be replaced without changing any of its HTML documents. Keep
// the outline separate from the evidence and invalidate only affected pages.
export const WIKI_SOURCE_OUTLINE_MIGRATION = {
  version: "065-wiki-source-outline",
  sql: `
ALTER TABLE knowledge_wiki_directory_assignments ADD COLUMN official_order INTEGER;
CREATE INDEX idx_wiki_outline_page ON knowledge_wiki_directory_assignments(page_id);
CREATE TRIGGER wiki_outline_order AFTER UPDATE OF official_order ON knowledge_wiki_directory_assignments
WHEN OLD.official_order IS NOT NEW.official_order
BEGIN
  INSERT INTO knowledge_wiki_read_epochs(project_id,environment,epoch,directory_epoch)
    VALUES(NEW.scope_project_id,NEW.scope_environment,0,1)
    ON CONFLICT(project_id,environment) DO UPDATE SET directory_epoch=directory_epoch+1;
END;
CREATE TABLE knowledge_wiki_source_outline (
  document_id TEXT PRIMARY KEY REFERENCES knowledge_product_documents(id) ON DELETE CASCADE,
  entry_json TEXT NOT NULL CHECK(json_valid(entry_json))
) WITHOUT ROWID;
CREATE TRIGGER wiki_outline_identity AFTER UPDATE OF source_path,source_sha256,version ON knowledge_product_documents
WHEN OLD.source_path IS NOT NEW.source_path OR OLD.source_sha256 IS NOT NEW.source_sha256 OR OLD.version IS NOT NEW.version
BEGIN
  DELETE FROM knowledge_wiki_source_outline WHERE document_id=OLD.id;
END;
${["INSERT","UPDATE","DELETE"].map(event => `
CREATE TRIGGER wiki_outline_${event} AFTER ${event} ON knowledge_wiki_source_outline
BEGIN
  UPDATE knowledge_wiki_catalog SET epoch=epoch+1;
  UPDATE knowledge_wiki_directory_assignments SET taxonomy_version=min(0,taxonomy_version-1)
  WHERE page_id IN (SELECT page_id FROM knowledge_wiki_read_refs
    WHERE document_id=${event === "DELETE" ? "OLD" : "NEW"}.document_id);
END;`).join("\n")}
`,
};
