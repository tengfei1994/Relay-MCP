import type { KnowledgeStore } from "./store.js";
import type { ProductDocumentImportOptions } from "./knowledge-products.js";

type Row = Record<string, unknown>;

export const legacyRunAccessSql = `SELECT EXISTS(SELECT 1 FROM knowledge_product_document_items WHERE run_id=?) AS has_items,
  NOT EXISTS(SELECT 1 FROM knowledge_product_document_items i
    LEFT JOIN knowledge_documents d ON d.id=i.document_id LEFT JOIN knowledge_product_classifications c ON c.document_id=d.id
    WHERE i.run_id=? AND (d.id IS NULL OR d.lifecycle IS NULL OR d.lifecycle NOT IN ('approved','verified') OR c.classification IS NULL OR c.classification<>'product')) AS all_public`;

export function listImportRuns(store: KnowledgeStore) {
  return store.db.prepare(`SELECT id,status,imported,skipped,failed,started_at,finished_at,source_commit,source_sha256,
    batch_metadata_json,source_root IS NOT NULL AS has_source
    FROM knowledge_ingest_runs ORDER BY started_at DESC,id`).all() as Row[];
}

export function importRunMetadata(store: KnowledgeStore, id: unknown) {
  return store.db.prepare("SELECT batch_metadata_json FROM knowledge_ingest_runs WHERE id=?").get(id) as Row | undefined;
}

export function importRunDetail(store: KnowledgeStore, id: string) {
  return store.db.prepare(`SELECT id,status,imported,skipped,failed,started_at,finished_at,source_commit,source_sha256,
    batch_metadata_json FROM knowledge_ingest_runs WHERE id=?`).get(id) as Row | undefined;
}

export function importRunItems(store: KnowledgeStore, id: string) {
  return store.db.prepare(`SELECT id,relative_path,document_id,status,source_sha256,warning,error,created_at,updated_at
    FROM knowledge_product_document_items WHERE run_id=? ORDER BY relative_path`).all(id);
}

export function importRunDiffs(store: KnowledgeStore, id: string) {
  return store.db.prepare(`SELECT id,document_id,against_document_id,review_status,reviewed_by,reviewed_at,created_at,updated_at
    FROM knowledge_product_document_revisions
    WHERE document_id IN (SELECT document_id FROM knowledge_product_document_items WHERE run_id=?)
       OR against_document_id IN (SELECT document_id FROM knowledge_product_document_items WHERE run_id=?)`).all(id,id);
}

export function importRunExists(store: KnowledgeStore, id: string) {
  return !!store.db.prepare("SELECT 1 FROM knowledge_ingest_runs WHERE id=?").get(id);
}

export function ingestJobDetail(store: KnowledgeStore, id: string) {
  return store.db.prepare(`SELECT id,kind,status,attempts,available_at,started_at,finished_at,result_json,payload_json,error,created_at,updated_at
    FROM knowledge_ingest_jobs WHERE id=?`).get(id) as Row | undefined;
}

export function importRetrySource(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT id,source_root,batch_metadata_json FROM knowledge_ingest_runs WHERE id=?").get(id) as Row | undefined;
}

export function retryOptions(run: Row, idempotencyKey: string): ProductDocumentImportOptions {
  let metadata: Row;
  try { metadata = JSON.parse(String(run.batch_metadata_json ?? "{}")); }
  catch { metadata = {}; }
  const field = (key: string) => metadata[key] ? String(metadata[key]) : undefined;
  const { classification } = metadata;
  return {
    root: String(run.source_root),
    sampleManagerVersion: String(metadata.sampleManagerVersion ?? ""),
    product: field("product"),
    solution: field("solution"),
    module: field("module"),
    language: field("language"),
    authority: field("authority"),
    documentFamilyId: field("documentFamilyId"),
    manifestPath: field("manifestPath"),
    classification: classification === "product" || classification === "project" ? classification : undefined,
    sourceProjectId: field("sourceProjectId"),
    idempotencyKey,
  };
}
