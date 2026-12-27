/** Keep the remote catalog, the administrator's library and the purpose-specific
 * runtime IDs separate. Import a managed credential one-to-one, never by URL.
 * This migration does no network I/O and leaves binding IDs and indexes intact. */
export const PROVIDER_MODELS_MIGRATION = {
  version: "061-provider-models",
  sql: `
CREATE TABLE knowledge_provider_models (
  connection_id TEXT NOT NULL REFERENCES knowledge_provider_connections(id),
  model_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (connection_id,model_id)
);
ALTER TABLE knowledge_provider_configs ADD COLUMN inherited_binding INTEGER NOT NULL DEFAULT 0;

-- Secrets managed externally or shared ambiguously remain untouched. An
-- imported connection starts with just its known model until a manual refresh.
CREATE TEMP TABLE relay_imported_connections AS
WITH eligible AS (
  SELECT p.*, CASE WHEN p.provider='openai-compatible' THEN p.id ELSE p.provider END AS label
  FROM knowledge_provider_configs p
  JOIN knowledge_provider_secrets s ON s.ref=p.secret_ref
  WHERE p.connection_id IS NULL AND p.secret_ref LIKE 'managed://%' AND p.token_configured=1
    AND (p.base_url LIKE 'https://%/%' OR p.base_url LIKE 'http://%/%')
    AND p.base_url NOT GLOB '*[?#@]*' AND p.base_url NOT LIKE '%/'
    AND NOT EXISTS (SELECT 1 FROM knowledge_provider_configs b WHERE b.secret_ref=p.secret_ref AND b.id<>p.id)
    AND NOT EXISTS (SELECT 1 FROM knowledge_provider_connections c WHERE c.secret_ref=p.secret_ref)
)
SELECT lower(hex(randomblob(16))) AS id,
  CASE WHEN EXISTS (SELECT 1 FROM knowledge_provider_connections c WHERE c.name=e.label)
         OR (SELECT count(*) FROM eligible b WHERE b.label=e.label COLLATE NOCASE)>1
         OR length(e.label)>100
       THEN substr(e.label,1,86)||' · '||lower(hex(randomblob(5))) ELSE e.label END AS name,
  e.base_url,e.secret_ref,json_array(e.model_id) AS models_json,e.updated_at
FROM eligible e;
INSERT INTO knowledge_provider_connections(id,name,base_url,secret_ref,models_json,updated_at)
SELECT id,name,base_url,secret_ref,models_json,updated_at FROM relay_imported_connections;

UPDATE knowledge_provider_configs AS p SET
  connection_id=(SELECT c.id FROM relay_imported_connections c WHERE c.secret_ref=p.secret_ref),
  inherited_binding=1
WHERE p.connection_id IS NULL AND EXISTS (
  SELECT 1 FROM relay_imported_connections c WHERE c.secret_ref=p.secret_ref
);
DROP TABLE relay_imported_connections;
INSERT INTO knowledge_provider_models(connection_id,model_id,created_at)
SELECT connection_id,model_id,min(created_at) FROM knowledge_provider_configs
WHERE connection_id IS NOT NULL GROUP BY connection_id,model_id;
`,
};
