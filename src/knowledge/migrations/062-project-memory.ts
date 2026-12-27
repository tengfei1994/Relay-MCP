// Project consent is independent of the legacy cross-project event scanner.
// Neither historical candidates nor existing submissions are backfilled.
export const PROJECT_MEMORY_MIGRATION = {
  version: "062-project-memory",
  sql: `
CREATE TABLE knowledge_memory_projects (
  project_id TEXT PRIMARY KEY, actor_id INTEGER NOT NULL,
  generation TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  updated_at TEXT NOT NULL
);
CREATE TABLE knowledge_memory_topics (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL,
  module TEXT NOT NULL, module_key TEXT NOT NULL, aliases_json TEXT NOT NULL DEFAULT '[]',
  revision INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
  UNIQUE(project_id,module_key,name_key)
);
CREATE INDEX idx_memory_topic_list ON knowledge_memory_topics(project_id,updated_at);
CREATE TABLE knowledge_memory_topic_sources (
  submission_id TEXT PRIMARY KEY REFERENCES knowledge_memory_submissions(id),
  topic_id TEXT NOT NULL REFERENCES knowledge_memory_topics(id),
  content_hash TEXT NOT NULL, duplicate_of TEXT REFERENCES knowledge_memory_submissions(id)
);
CREATE INDEX idx_memory_topic_source ON knowledge_memory_topic_sources(topic_id,content_hash);
-- One durable, coalescing job per subject. Changes to its inputs invalidate in-flight results.
CREATE TABLE knowledge_memory_consolidation_jobs (
  topic_id TEXT PRIMARY KEY REFERENCES knowledge_memory_topics(id),
  input_version INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('queued','running','proposed','failed','idle')),
  lease TEXT, lease_until TEXT, available_at TEXT NOT NULL, error TEXT
);
CREATE INDEX idx_memory_consolidation_ready ON knowledge_memory_consolidation_jobs(state,available_at);
CREATE TABLE knowledge_memory_changes (
  topic_id TEXT PRIMARY KEY REFERENCES knowledge_memory_topics(id), base_revision INTEGER NOT NULL,
  input_version INTEGER NOT NULL, change_id TEXT NOT NULL UNIQUE, proposal_json TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE knowledge_memory_revisions (
  topic_id TEXT NOT NULL REFERENCES knowledge_memory_topics(id), revision INTEGER NOT NULL,
  summary TEXT NOT NULL, snapshot_json TEXT NOT NULL, reviewer_id INTEGER NOT NULL,
  reason TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(topic_id,revision)
);
CREATE TABLE knowledge_memory_topic_items (
  memory_id TEXT PRIMARY KEY REFERENCES knowledge_confirmed_memories(id),
  topic_id TEXT NOT NULL REFERENCES knowledge_memory_topics(id), version TEXT, stage TEXT,
  objective TEXT, rationale TEXT, applicability TEXT, recommendation TEXT,
  unknowns_json TEXT NOT NULL, source_ids_json TEXT NOT NULL
);
CREATE INDEX idx_memory_topic_items ON knowledge_memory_topic_items(topic_id);
`,
};
