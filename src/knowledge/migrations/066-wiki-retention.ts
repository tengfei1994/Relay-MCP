// A missing policy is disabled, including after upgrades.
export const WIKI_RETENTION_MIGRATION = {
  version: "066-wiki-retention",
  sql: `
CREATE TABLE knowledge_wiki_retention (
  project_id TEXT NOT NULL, environment TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  draft_days INTEGER NOT NULL CHECK(draft_days BETWEEN 1 AND 3650),
  keep_revisions INTEGER NOT NULL CHECK(keep_revisions BETWEEN 1 AND 100),
  job_days INTEGER NOT NULL CHECK(job_days BETWEEN 1 AND 3650),
  version INTEGER NOT NULL, updated_at TEXT NOT NULL, updated_by INTEGER NOT NULL,
  next_run_at TEXT, last_run_at TEXT, last_result_json TEXT,
  PRIMARY KEY(project_id,environment),
  CHECK(project_id<>'' OR environment='')
) WITHOUT ROWID;
CREATE INDEX idx_wiki_retention_due ON knowledge_wiki_retention(next_run_at) WHERE enabled=1;
CREATE INDEX idx_wiki_generated_page ON knowledge_wiki_generation_state(generated_page_id);
-- One empty target denotes a scanned page, including pages without links.
-- Content changes invalidate all links on that page in the same transaction.
CREATE TABLE knowledge_wiki_retention_links (
  page_id TEXT NOT NULL, target TEXT NOT NULL, PRIMARY KEY(page_id,target)
) WITHOUT ROWID;
CREATE INDEX idx_wiki_retention_target ON knowledge_wiki_retention_links(target) WHERE target<>'';
${[
  ["pages","id","body"],
  ["sections","page_id","body"],
  ["page_revisions","page_id","body"],
  ["article_revisions","page_id","sections_json"],
].flatMap(([table,id,content])=>["INSERT","UPDATE","DELETE"].map(event=>`
CREATE TRIGGER wiki_retention_${table}_${event} AFTER ${event}${event==="UPDATE"?" OF "+id+","+content:""} ON knowledge_wiki_${table}
BEGIN
  DELETE FROM knowledge_wiki_retention_links WHERE page_id IN (${event==="UPDATE"?"OLD."+id+",NEW."+id:(event==="INSERT"?"NEW.":"OLD.")+id});
END;`)).join("\n")}
`,
};
