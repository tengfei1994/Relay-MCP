/** SQLite CHECK constraints cannot be widened in place. Keep 034's policy and job bindings. */
export const VISION_PROVIDER_MIGRATION = {
  version: "058-vision-provider",
  requiresForeignKeysOff: true,
  sql: `
CREATE TABLE knowledge_provider_configs_058 (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, provider TEXT NOT NULL, base_url TEXT,
  model_id TEXT NOT NULL, dimensions INTEGER, batch_size INTEGER,
  timeout_ms INTEGER NOT NULL DEFAULT 30000, concurrency INTEGER NOT NULL DEFAULT 4,
  max_retries INTEGER NOT NULL DEFAULT 2, data_residency TEXT, status TEXT NOT NULL DEFAULT 'ready',
  secret_ref TEXT, token_configured INTEGER NOT NULL DEFAULT 0, reindex_required INTEGER NOT NULL DEFAULT 0,
  last_test_at TEXT, last_error_code TEXT, created_by INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  disabled_at TEXT, quota_max_calls INTEGER, quota_window_ms INTEGER, index_version INTEGER NOT NULL DEFAULT 1,
  CHECK(kind IN ('embedding','rerank','wiki_llm','candidate_llm','vision_llm')),
  CHECK(status IN ('ready','pending_reindex','degraded','disabled'))
);
INSERT INTO knowledge_provider_configs_058
  SELECT id,kind,provider,base_url,model_id,dimensions,batch_size,timeout_ms,concurrency,max_retries,
         data_residency,status,secret_ref,token_configured,reindex_required,last_test_at,last_error_code,
         created_by,created_at,updated_at,disabled_at,quota_max_calls,quota_window_ms,index_version
  FROM knowledge_provider_configs;
DROP TABLE knowledge_provider_configs;
ALTER TABLE knowledge_provider_configs_058 RENAME TO knowledge_provider_configs;
CREATE UNIQUE INDEX idx_provider_config_kind_provider ON knowledge_provider_configs(kind,provider);
CREATE INDEX idx_provider_config_status ON knowledge_provider_configs(status,kind);

CREATE TABLE knowledge_image_descriptions (
  sha256 TEXT NOT NULL REFERENCES knowledge_image_blobs(sha256) ON DELETE CASCADE,
  provider_id TEXT NOT NULL REFERENCES knowledge_provider_configs(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL, input_version TEXT NOT NULL, analysis_json TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(sha256,provider_id)
);
CREATE TRIGGER invalidate_image_description_provider
AFTER UPDATE OF kind,provider,base_url,model_id ON knowledge_provider_configs
WHEN OLD.kind='vision_llm' AND (NEW.kind<>OLD.kind OR NEW.provider<>OLD.provider OR NEW.base_url IS NOT OLD.base_url OR NEW.model_id<>OLD.model_id)
BEGIN
  DELETE FROM knowledge_image_descriptions WHERE provider_id=OLD.id;
END;
`,
};
