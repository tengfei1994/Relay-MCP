/** One copy of the original per digest. Visibility belongs to an occurrence, never to the blob. */
export const PRODUCT_IMAGES_MIGRATION = {
  version: "057-product-images",
  sql: `
CREATE TABLE knowledge_image_blobs (
  sha256 TEXT PRIMARY KEY,
  mime_type TEXT NOT NULL CHECK(mime_type IN ('image/png','image/jpeg')),
  width INTEGER NOT NULL, height INTEGER NOT NULL,
  bytes INTEGER NOT NULL, content BLOB NOT NULL CHECK(length(content) = bytes)
);
CREATE TABLE knowledge_product_images (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES knowledge_product_documents(id) ON DELETE CASCADE,
  body_sha256 TEXT NOT NULL, source_sha256 TEXT NOT NULL,
  sha256 TEXT NOT NULL REFERENCES knowledge_image_blobs(sha256),
  start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL,
  section_start INTEGER NOT NULL, section_end INTEGER NOT NULL,
  section_path TEXT NOT NULL, caption TEXT NOT NULL, variant TEXT NOT NULL,
  UNIQUE(document_id,start_offset,variant)
);
CREATE INDEX idx_knowledge_product_images_blob ON knowledge_product_images(sha256);
CREATE TABLE knowledge_image_downloads (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
  user_id INTEGER NOT NULL, mcp_token_id INTEGER NOT NULL,
  image_id TEXT NOT NULL REFERENCES knowledge_product_images(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL, chunk_id TEXT, binding TEXT NOT NULL
);
CREATE INDEX idx_knowledge_image_download_expiry ON knowledge_image_downloads(expires_at);
CREATE INDEX idx_knowledge_image_download_image ON knowledge_image_downloads(image_id);
`,
};
