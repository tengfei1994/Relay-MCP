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
-- The planner uses passage counts and reserves the original members of
-- reviewed articles. Ordinary automatic draft updates keep the cache hot.
${["INSERT","DELETE"].map(event=>`
CREATE TRIGGER wiki_outline_chunks_${event} AFTER ${event} ON knowledge_chunks
WHEN EXISTS (SELECT 1 FROM knowledge_wiki_source_outline WHERE document_id=${event==="DELETE"?"OLD":"NEW"}.document_id)
BEGIN UPDATE knowledge_wiki_catalog SET epoch=epoch+1; END;`).join("\n")}
CREATE TRIGGER wiki_outline_review AFTER INSERT ON knowledge_wiki_page_revisions
WHEN NEW.author_id<>0 AND EXISTS(SELECT 1 FROM knowledge_wiki_pages p WHERE p.id=NEW.page_id AND p.topic_group_id GLOB 'outline:*')
BEGIN UPDATE knowledge_wiki_catalog SET epoch=epoch+1; END;
CREATE TRIGGER wiki_outline_protect AFTER UPDATE OF status,created_by,generation_status,topic_group_id ON knowledge_wiki_pages
WHEN (NEW.topic_group_id GLOB 'outline:*' OR OLD.topic_group_id GLOB 'outline:*') AND
  (NEW.status IS NOT OLD.status OR NEW.created_by IS NOT OLD.created_by OR
   NEW.generation_status IS NOT OLD.generation_status OR NEW.topic_group_id IS NOT OLD.topic_group_id)
BEGIN UPDATE knowledge_wiki_catalog SET epoch=epoch+1; END;
CREATE TRIGGER wiki_outline_remove AFTER DELETE ON knowledge_wiki_pages
WHEN OLD.topic_group_id GLOB 'outline:*'
BEGIN UPDATE knowledge_wiki_catalog SET epoch=epoch+1; END;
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
  -- A cited family may rely on an uncited edition for its TOC position.
  -- Use the indexed topic and family keys without adding synthetic citations.
  WHERE page_id IN (SELECT page_id FROM knowledge_wiki_read_refs WHERE document_id IN (
    SELECT ${event === "DELETE" ? "OLD" : "NEW"}.document_id
    UNION SELECT peer.id FROM knowledge_product_documents src
      CROSS JOIN knowledge_product_documents peer INDEXED BY idx_product_docs_topic_group ON peer.topic_group_id=src.topic_group_id
      WHERE src.id=${event === "DELETE" ? "OLD" : "NEW"}.document_id AND src.topic_group_id<>''
    UNION SELECT peer.document_id FROM knowledge_product_documents src
      CROSS JOIN knowledge_product_document_bindings peer INDEXED BY idx_product_bindings_topic ON peer.topic_id=src.topic_group_id AND peer.status='active'
      WHERE src.id=${event === "DELETE" ? "OLD" : "NEW"}.document_id AND src.topic_group_id<>''
    UNION SELECT peer.id FROM knowledge_product_documents src
      CROSS JOIN knowledge_product_document_bindings b ON b.document_id=src.id AND b.status='active'
      CROSS JOIN knowledge_product_documents peer INDEXED BY idx_product_docs_topic_group ON peer.topic_group_id=b.topic_id
      WHERE src.id=${event === "DELETE" ? "OLD" : "NEW"}.document_id AND NULLIF(src.topic_group_id,'') IS NULL
    UNION SELECT peer.id FROM knowledge_product_documents src
      CROSS JOIN knowledge_product_documents peer INDEXED BY idx_product_docs_family ON peer.document_family_id=src.document_family_id
      WHERE src.id=${event === "DELETE" ? "OLD" : "NEW"}.document_id AND NULLIF(src.topic_group_id,'') IS NULL
    UNION SELECT peer.document_id FROM knowledge_product_documents src
      CROSS JOIN knowledge_product_document_bindings b ON b.document_id=src.id AND b.status='active'
      CROSS JOIN knowledge_product_document_bindings peer INDEXED BY idx_product_bindings_topic ON peer.topic_id=b.topic_id AND peer.status='active'
      WHERE src.id=${event === "DELETE" ? "OLD" : "NEW"}.document_id AND NULLIF(src.topic_group_id,'') IS NULL
  ));
END;`).join("\n")}
`,
};
