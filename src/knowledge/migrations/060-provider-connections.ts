/** A connection owns one credential and its last explicitly fetched catalog.
 * Existing purpose-specific IDs stay intact, including engine/index and intake
 * references. Only an administrator can link one to a shared connection. */
export const PROVIDER_CONNECTIONS_MIGRATION = {
  version: "060-provider-connections",
  sql: `
CREATE TABLE knowledge_provider_connections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  base_url TEXT NOT NULL,
  secret_ref TEXT NOT NULL UNIQUE REFERENCES knowledge_provider_secrets(ref),
  models_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
ALTER TABLE knowledge_provider_configs ADD COLUMN connection_id TEXT REFERENCES knowledge_provider_connections(id);
DROP INDEX idx_provider_config_kind_provider;
CREATE UNIQUE INDEX idx_provider_config_kind_provider ON knowledge_provider_configs(kind,provider) WHERE connection_id IS NULL;
CREATE UNIQUE INDEX idx_provider_connected_model ON knowledge_provider_configs(connection_id,model_id,kind) WHERE connection_id IS NOT NULL;
`,
};
