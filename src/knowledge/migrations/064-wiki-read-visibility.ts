// Invalidate a reader's entire outline (including folders and counts), but
// only if a page in its scope, or a source used by such a page, changes.
// Source writes must use indexed lookups, never scan all Wiki pages.
const bump = (selection: string) => `
  INSERT INTO knowledge_wiki_read_epochs(project_id,environment,epoch,engine_epoch)
    ${selection}
    ON CONFLICT(project_id,environment) DO UPDATE SET
      epoch=epoch+excluded.epoch,engine_epoch=engine_epoch+excluded.engine_epoch;`;
// SQLite's default TRIM only removes spaces. Match JS String.trim() for
// legacy scope strings and serialized source IDs.
const whitespace = "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";
const scope = (row: string) => `COALESCE(trim(${row}.project_id,${whitespace}),''),COALESCE(trim(${row}.environment,${whitespace}),'')`;
// Navigation excludes engine rows. Only a merged listing depends on both
// catalogs, even when an engine and local page cite the same document.
const pageEpochs = (row: string) => `${scope(row)},${row}.id NOT LIKE 'engine-wiki:%',${row}.id LIKE 'engine-wiki:%'`;
const bumpPages = (ids: string) => bump(`SELECT DISTINCT ${pageEpochs("p")} FROM knowledge_wiki_pages p WHERE p.id IN (${ids})`);

function bumpSource(refs: string) {
  // A page may name the local document, the engine record, or its external ID.
  return bumpPages(`
    WITH changed(ref) AS (${refs}),
    records(ref) AS (
      SELECT ref FROM changed UNION
      SELECT document_id FROM knowledge_migration_documents WHERE local_document_id IN changed
    ),
    aliases(ref) AS (
      SELECT ref FROM records UNION
      SELECT external_document_id FROM knowledge_weknora_documents WHERE id IN records
    )
    SELECT page_id FROM knowledge_wiki_read_refs WHERE document_id IN aliases
    UNION
    SELECT page_id FROM knowledge_wiki_sections WHERE id IN (
      SELECT section_id FROM knowledge_wiki_section_citations WHERE document_id IN aliases
    )`);
}

// A remote citation need not be present on any local Wiki page. Track the
// engine record separately so unrelated document writes cannot invalidate it.
function bumpEngineSources(table: string, refs: string) {
  if (!["weknora_documents","migration_documents","documents","scope_bindings","product_classifications","product_documents"].includes(table)) return "";
  const ids = table === "weknora_documents" || table === "migration_documents"
    ? "SELECT ref FROM changed"
    : table === "product_documents"
    ? "SELECT id AS ref FROM knowledge_weknora_documents WHERE id IN changed OR external_document_id IN changed"
    : `SELECT id AS ref FROM knowledge_weknora_documents WHERE id IN changed UNION
       SELECT document_id FROM knowledge_migration_documents WHERE local_document_id IN changed`;
  return `
    INSERT INTO knowledge_wiki_engine_source_epochs(document_id,epoch)
      WITH changed(ref) AS (${refs})
      SELECT DISTINCT ref,1 FROM (${ids}) WHERE ref IS NOT NULL
      ON CONFLICT(document_id) DO UPDATE SET epoch=epoch+1;`;
}

function watch(table: string, columns: string[], invalidate: (rows: string[]) => string) {
  const changed = columns.map(col => `OLD.${col} IS NOT NEW.${col}`).join(" OR ");
  const events: [string, string[]][] = [
    ["INSERT", ["NEW"]],
    ["DELETE", ["OLD"]],
    [`UPDATE OF ${columns.join(",")}`, ["OLD", "NEW"]],
  ];
  return events.map(([event, rows]) => `
    CREATE TRIGGER wiki_read_${table}_${event.split(" ")[0]} AFTER ${event} ON knowledge_${table}
    ${rows.length === 2 ? "WHEN " + changed : ""}
    BEGIN ${invalidate(rows)} END;`).join("\n");
}

// Track both the stored and serialized ID.
const sourceRefs = (row: "p" | "NEW") => `
  WITH refs(page_id,ref) AS (
    SELECT ${row}.id,j.value FROM ${row === "p" ? "knowledge_wiki_pages p," : ""} json_each(
      CASE WHEN json_valid(${row}.source_refs_json) THEN ${row}.source_refs_json ELSE '[]' END
    ) j WHERE j.type='text'
  )
  SELECT page_id,ref FROM refs
  UNION SELECT page_id,trim(ref,${whitespace}) FROM refs WHERE trim(ref,${whitespace})<>''`;

export const WIKI_READ_VISIBILITY_MIGRATION = {
  version: "064-wiki-read-visibility",
  sql: `
CREATE TABLE knowledge_wiki_read_epochs (
  project_id TEXT NOT NULL, environment TEXT NOT NULL, epoch INTEGER NOT NULL,
  engine_epoch INTEGER NOT NULL DEFAULT 0,
  directory_epoch INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(project_id,environment)
) WITHOUT ROWID;
CREATE TABLE knowledge_wiki_read_refs (
  page_id TEXT NOT NULL, document_id TEXT NOT NULL, PRIMARY KEY(page_id,document_id)
) WITHOUT ROWID;
CREATE TABLE knowledge_wiki_engine_source_epochs (
  document_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX idx_wiki_read_refs_document ON knowledge_wiki_read_refs(document_id);
CREATE INDEX idx_wiki_read_mapped_document ON knowledge_migration_documents(local_document_id,document_id);
CREATE INDEX idx_wiki_engine_slug ON knowledge_wiki_pages(external_slug) WHERE external_slug IS NOT NULL;
CREATE INDEX idx_wiki_reader_acl ON knowledge_acl(user_id,can_review) WHERE can_read=1;
INSERT INTO knowledge_wiki_read_refs(page_id,document_id) ${sourceRefs("p")};
CREATE TRIGGER wiki_read_refs_insert AFTER INSERT ON knowledge_wiki_pages BEGIN
  DELETE FROM knowledge_wiki_read_refs WHERE page_id=NEW.id;
  INSERT INTO knowledge_wiki_read_refs ${sourceRefs("NEW")};
END;
CREATE TRIGGER wiki_read_refs_update AFTER UPDATE OF id,source_refs_json ON knowledge_wiki_pages BEGIN
  DELETE FROM knowledge_wiki_read_refs WHERE page_id IN (OLD.id,NEW.id);
  INSERT INTO knowledge_wiki_read_refs ${sourceRefs("NEW")};
END;
CREATE TRIGGER wiki_read_refs_delete AFTER DELETE ON knowledge_wiki_pages BEGIN
  DELETE FROM knowledge_wiki_read_refs WHERE page_id=OLD.id;
END;
${watch("wiki_pages", ["id","page_key","project_id","environment","status","current_revision","source_refs_json","topic_group_id",
    "title","body","topic_id","product_version","supported_versions_json","directory_path","solution","module","generation_status",
    "generation_fingerprint","created_by","created_at","updated_at","published_at","deprecated_at","external_slug"],
  rows => rows.map(row => bump(`VALUES(${pageEpochs(row)})`)).join("\n"))}
${watch("wiki_article_revisions", ["page_id","revision","member_topics_json","layout_json","sections_json"],
  rows => bumpPages(rows.map(row => `SELECT ${row}.page_id`).join(" UNION ")))}
${watch("wiki_page_revisions", ["page_id","revision","author_id"],
  rows => bumpPages(rows.map(row => `SELECT ${row}.page_id`).join(" UNION ")))}
-- Project directories include global pages but use their own assignments.
${watch("wiki_directory_assignments", ["scope_project_id","scope_environment","identity_key","page_id","topic_group_id",
    "display_path","directory_context","raw_path","classification_source","taxonomy_version"],
  rows => rows.map(row => `
    INSERT INTO knowledge_wiki_read_epochs(project_id,environment,epoch,directory_epoch)
      VALUES(${row}.scope_project_id,${row}.scope_environment,0,1)
      ON CONFLICT(project_id,environment) DO UPDATE SET directory_epoch=directory_epoch+1;`).join("\n"))}
${watch("wiki_sections", ["id","page_id","product_version","section_key","section_kind","title","body","sort_order","current_revision"],
  rows => bumpPages(rows.map(row => `SELECT ${row}.page_id`).join(" UNION ")))}
${watch("wiki_section_citations", ["id","section_id","document_id","external_document_id","chunk_id","product_version","quote_hash","created_at"],
  rows => bumpPages(`SELECT page_id FROM knowledge_wiki_sections WHERE id IN (${rows.map(row => row + ".section_id").join(",")})`))}
-- Scope the source catalog generation to pages that actually use the
-- changed metadata, including inputs to graph-derived directory plans.
${Object.entries({
  product_graph_entities: ["document_id","id","name","kind","confidence"],
  product_graph_relations: ["document_id","id","from_entity_id","to_entity_id","relation_type","confidence"],
}).map(([table,columns]) => watch(table, columns, rows =>
  bumpPages(`SELECT page_id FROM knowledge_wiki_read_refs WHERE document_id IN (${rows.map(row => row + ".document_id").join(",")})`))).join("\n")}
${Object.entries({
  documents: ["id","kind","lifecycle","project_id","environment","solution","module","title","project_name_snapshot","source_sha256","source_locator"],
  product_documents: ["id","topic_group_id","document_family_id","version","language","source_path","source_sha256","normalized_content_sha256","parser_version","engine_external_document_id"],
  product_document_bindings: ["document_id","topic_id","status"],
  product_classifications: ["document_id","classification"],
  scope_bindings: ["document_id","source_project_id","updated_at"],
  migration_documents: ["document_id","local_document_id","status"],
  weknora_documents: ["id","external_document_id","project_id","environment","external_knowledge_base_id","external_chunk_ids_json","status","upstream_verified_at",
    "product_version","topic_id","solution","module","title","source_path","raw_sha256","normalized_content_sha256"],
}).map(([table, columns]) => watch(table, columns, rows => {
  const ids = table === "weknora_documents" ? ["id","external_document_id"] : [columns[0]];
  // Record both sides of engine rebindings, including a previously unknown
  // external reference that becomes resolvable during pagination.
  const engineIds = table === "product_documents" ? ["id","engine_external_document_id"] : ids;
  return bumpSource(rows.flatMap(row => ids.map(id => `SELECT ${row}.${id}`)).join(" UNION ")) +
    bumpEngineSources(table, rows.flatMap(row => engineIds.map(id => `SELECT ${row}.${id}`)).join(" UNION "));
})).join("\n")}
`,
};
