/** Explicit opt-in for the two independent model purposes. A changed endpoint,
 * model, credential or disabled provider requires a fresh test and consent. */
export const MEMORY_INTAKE_MIGRATION = {
  version: "059-memory-intake",
  sql: `
CREATE TABLE knowledge_intake_settings (
  purpose TEXT PRIMARY KEY CHECK(purpose IN ('candidate_llm','vision_llm')),
  provider_id TEXT REFERENCES knowledge_provider_configs(id) ON DELETE CASCADE,
  generation TEXT NOT NULL, enabled_at TEXT, actor_id INTEGER NOT NULL
);
CREATE TRIGGER invalidate_intake_binding
AFTER UPDATE ON knowledge_provider_configs
WHEN OLD.kind IN ('candidate_llm','vision_llm') AND (
  NEW.kind<>OLD.kind OR NEW.provider<>OLD.provider OR NEW.base_url IS NOT OLD.base_url
  OR NEW.model_id<>OLD.model_id OR NEW.secret_ref IS NOT OLD.secret_ref OR (NEW.status='disabled' AND OLD.status<>'disabled'))
BEGIN
  DELETE FROM knowledge_intake_settings WHERE provider_id=OLD.id;
  UPDATE knowledge_provider_configs SET last_test_at=NULL WHERE id=OLD.id;
END;

CREATE TABLE knowledge_memory_intake (
  source_key TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES knowledge_candidate_insight_jobs(id) ON DELETE CASCADE,
  source_hash TEXT NOT NULL, scope_hash TEXT NOT NULL, signature TEXT NOT NULL,
  generation TEXT NOT NULL, requested_by INTEGER NOT NULL, automatic INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_intake_job ON knowledge_memory_intake(job_id);
CREATE INDEX idx_intake_scope ON knowledge_memory_intake(scope_hash,created_at);
CREATE INDEX idx_observation_time ON knowledge_observations(created_at,id);
CREATE INDEX idx_memory_usage ON knowledge_audit(action) WHERE action IN ('memory.search','memory.search_hit','memory.reused');

CREATE TABLE knowledge_vision_queue (
  sha256 TEXT NOT NULL, generation TEXT NOT NULL, provider_id TEXT NOT NULL,
  document_id TEXT NOT NULL, image_id TEXT NOT NULL, actor_id INTEGER NOT NULL, claim_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('queued','running','failed','done')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY(sha256,generation)
);
CREATE INDEX idx_vision_queue_status ON knowledge_vision_queue(status,created_at);
CREATE TABLE knowledge_memory_generalizations (
  source_id TEXT PRIMARY KEY REFERENCES knowledge_confirmed_memories(id),
  submission_id TEXT NOT NULL UNIQUE REFERENCES knowledge_memory_submissions(id)
);
CREATE TABLE knowledge_memory_reuse (
  actor_id INTEGER NOT NULL, key_hash TEXT NOT NULL, memory_id TEXT NOT NULL,
  PRIMARY KEY(actor_id,key_hash)
);
`,
};
