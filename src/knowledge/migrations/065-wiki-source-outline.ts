function invalidateFamily(documentId:string) {
  return `
  UPDATE knowledge_wiki_directory_assignments SET taxonomy_version=min(0,taxonomy_version-1)
  -- A cited family may rely on an uncited edition for its TOC position.
  -- Use the indexed topic and family keys without adding synthetic citations.
  WHERE page_id IN (SELECT page_id FROM knowledge_wiki_read_refs WHERE document_id IN (
    WITH member(id) AS (
      SELECT COALESCE(NULLIF(src.topic_group_id,''),(SELECT b.topic_id FROM knowledge_product_document_bindings b
        WHERE b.document_id=src.id AND b.status='active'),'family:' || src.document_family_id)
      FROM knowledge_product_documents src WHERE src.id=${documentId}
    )
    SELECT ${documentId}
    UNION SELECT peer.id FROM member
      CROSS JOIN knowledge_product_documents peer INDEXED BY idx_product_docs_topic_group ON peer.topic_group_id=member.id
    UNION SELECT peer.document_id FROM member
      CROSS JOIN knowledge_product_document_bindings peer INDEXED BY idx_product_bindings_topic ON peer.topic_id=member.id AND peer.status='active'
    UNION SELECT peer.id FROM member
      CROSS JOIN knowledge_product_documents peer INDEXED BY idx_product_docs_family ON peer.document_family_id=substr(member.id,8)
      WHERE substr(member.id,1,7)='family:'
  ));`;
}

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
${invalidateFamily((event === "DELETE" ? "OLD" : "NEW")+".document_id")}
END;`).join("\n")}
-- An unlisted edition, reclassification or binding change can also
-- change the latest family position. Resolve the old owner before a
-- mutation and the new owner afterwards, via the same indexed lookup.
${Object.entries({
  product_documents: ["id","topic_group_id","document_family_id","version","source_path","language"],
  product_document_bindings: ["document_id","topic_id","status"],
  product_classifications: ["document_id","classification"],
  documents: ["id","kind","lifecycle","project_id","environment","solution","module","project_name_snapshot"],
  scope_bindings: ["document_id","source_project_id","updated_at"],
}).flatMap(([table,columns])=>["AFTER INSERT","BEFORE DELETE","BEFORE UPDATE","AFTER UPDATE"].map(event=>{
  const row=event.startsWith("BEFORE") ? "OLD" : "NEW";
  const update=event.endsWith("UPDATE");
  return `
CREATE TRIGGER wiki_outline_${table}_${event.replace(" ","_")} ${event}${update ? " OF "+columns.join(",") : ""} ON knowledge_${table}
WHEN ${update ? "("+columns.map(c=>"OLD."+c+" IS NOT NEW."+c).join(" OR ")+") AND " : ""}
  ${table==="documents" ? row+".kind='product_document' AND " : ""}EXISTS(SELECT 1 FROM knowledge_wiki_source_outline)
BEGIN
${invalidateFamily(row+"."+columns[0])}
END;`;
})).join("\n")}
`,
};
