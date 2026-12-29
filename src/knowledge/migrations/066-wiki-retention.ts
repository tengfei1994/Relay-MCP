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
-- The empty target stores a checkpoint. An empty resume token means complete.
-- Content changes invalidate all links on that page in the same transaction.
CREATE TABLE knowledge_wiki_retention_links (
  page_id TEXT NOT NULL, target TEXT NOT NULL, resume TEXT NOT NULL DEFAULT '',
  pruning INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(page_id,target)
) WITHOUT ROWID;
CREATE INDEX idx_wiki_retention_target ON knowledge_wiki_retention_links(target) WHERE target<>'';
CREATE INDEX idx_wiki_retention_pruning ON knowledge_wiki_retention_links(page_id) WHERE pruning=1;
${[
  ["pages","id"],
  ["sections","page_id"],
  ["page_revisions","page_id"],
  ["article_revisions","page_id"],
].flatMap(([table,id])=>["INSERT","UPDATE","DELETE"].map(event=>`
CREATE TRIGGER wiki_retention_${table}_${event} AFTER ${event} ON knowledge_wiki_${table}
${event==="DELETE" && table.endsWith("_revisions") ? `WHEN NOT EXISTS (SELECT 1 FROM knowledge_wiki_retention_links
  WHERE page_id=OLD.page_id AND target='' AND resume='' AND pruning=1)` : ""}
BEGIN
  DELETE FROM knowledge_wiki_retention_links WHERE page_id IN (${event==="UPDATE"?"OLD."+id+",NEW."+id:(event==="INSERT"?"NEW.":"OLD.")+id});
END;`)).join("\n")}
`,
};
