/** Plans belong to a particular generated revision. Old links and original
 * articles stay valid even when a later synthesis covers the same sources. */
export const WIKI_ARTICLES_MIGRATION = {
  version: "063-wiki-articles",
  sql: `
CREATE TABLE knowledge_wiki_article_revisions (
  page_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  member_topics_json TEXT NOT NULL,
  layout_json TEXT NOT NULL,
  sections_json TEXT NOT NULL,
  PRIMARY KEY(page_id, revision),
  FOREIGN KEY(page_id,revision) REFERENCES knowledge_wiki_page_revisions(page_id,revision) ON DELETE CASCADE
);
CREATE INDEX idx_wiki_article_topic ON knowledge_wiki_pages(topic_group_id,project_id,environment);
-- Read the compact catalogs in ID order without visiting large document
-- bodies or parser metadata on each preview and generation worker startup.
CREATE INDEX idx_wiki_source_documents ON knowledge_documents
  (kind,lifecycle,id,title,solution,module,project_name_snapshot,source_sha256,project_id,environment)
  WHERE kind='product_document' AND lifecycle IN ('approved','verified');
CREATE INDEX idx_wiki_source_products ON knowledge_product_documents
  (id,topic_group_id,document_family_id,version,language,source_path,source_sha256,normalized_content_sha256,parser_version);
CREATE INDEX idx_wiki_source_class ON knowledge_product_classifications(document_id,classification);
-- Invalidate the in-memory subject index even when another worker changes
-- a binding. Picture and chunk metadata are read live for each article.
CREATE TABLE knowledge_wiki_catalog (epoch INTEGER NOT NULL);
INSERT INTO knowledge_wiki_catalog VALUES(0);
${Object.entries({
  documents: "id,kind,title,lifecycle,project_id,project_name_snapshot,environment,solution,module,source_sha256",
  product_documents: "id,topic_group_id,document_family_id,version,language,source_path,source_sha256,normalized_content_sha256,parser_version",
  product_document_bindings: "document_id,topic_id,status",
  product_classifications: "document_id,classification",
  scope_bindings: "document_id,source_project_id,updated_at",
}).flatMap(([table, columns]) => ["INSERT", "DELETE", "UPDATE OF " + columns].map(event =>
  `CREATE TRIGGER wiki_catalog_${table}_${event.split(" ")[0]} AFTER ${event} ON knowledge_${table}
    BEGIN UPDATE knowledge_wiki_catalog SET epoch=epoch+1; END;`
)).join("\n")}
`,
};
