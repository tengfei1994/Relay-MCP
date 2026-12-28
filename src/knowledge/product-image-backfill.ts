import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { relative, resolve } from "node:path";
import Database from "better-sqlite3";
import { resolveWorkspacePath } from "../shared/workspace-path.js";
import { scheduleIngestJobs } from "./ingest-dispatch.js";
import { backfillProductImages } from "./knowledge-products.js";
import type { KnowledgeStore } from "./store.js";

export const IMAGE_BACKFILL_KIND = "product_image_backfill";
export type ImageBackfillAction = { action: "scan" } | { action: "apply"; scanId: string };
type Payload = ImageBackfillAction & {
  importId: string; actorId: number; sourceKey: string; sourceProjectId?: string;
  // The private scan manifest contains only document IDs and digests of new image IDs.
  plan?: Record<string, string>;
};
type JobRow = { id: string; payload_json: string; result_json: string | null; status: string; error: string | null; updated_at: string };
export class BackfillUnavailable extends Error {}

function sourceForRun(store: KnowledgeStore, importId: string) {
  const run = store.db.prepare("SELECT source_root,source_sha256,status,batch_metadata_json FROM knowledge_ingest_runs WHERE id=?")
    .get(importId) as { source_root?: string; source_sha256?: string; status: string; batch_metadata_json?: string } | undefined;
  if (!run || !["succeeded","partial"].includes(run.status)) throw new BackfillUnavailable("Select a completed product import.");
  const metadata = JSON.parse(run.batch_metadata_json || "{}");
  if (metadata.classification && metadata.classification !== "product") throw new BackfillUnavailable("Project-only imports cannot supply product images.");
  if (!run.source_root) throw new BackfillUnavailable("This import has no saved source location. Import the original package again.");
  const root = resolve(run.source_root);
  const sourceKey = createHash("sha256").update(JSON.stringify([root, run.source_sha256, run.batch_metadata_json])).digest("hex");
  return { root, sourceKey, sourceProjectId: metadata.sourceProjectId ? String(metadata.sourceProjectId) : undefined };
}

function latestJob(store: KnowledgeStore, importId: string) {
  return store.db.prepare(
    "SELECT id,payload_json,result_json,status,error,updated_at FROM knowledge_ingest_jobs " +
    "WHERE kind=? AND json_extract(payload_json,'$.importId')=? ORDER BY rowid DESC LIMIT 1"
  ).get(IMAGE_BACKFILL_KIND, importId) as JobRow | undefined;
}

// Only the latest scan can authorize writes. Release its private, potentially
// large per-document manifest when superseded or consumed.
function discardPlan(store: KnowledgeStore, id: string) {
  store.db.prepare("UPDATE knowledge_ingest_jobs SET payload_json=json_remove(payload_json,'$.plan') WHERE kind=? AND id=?")
    .run(IMAGE_BACKFILL_KIND, id);
}

function publicJob(row: JobRow, actorId: number) {
  const payload = JSON.parse(row.payload_json) as Payload;
  const result = row.result_json ? JSON.parse(row.result_json) : undefined;
  return {
    id: row.id, action: payload.action, status: row.status, updatedAt: row.updated_at, result,
    error: row.error ?? undefined,
    canApply: row.status === "succeeded" && payload.actorId === actorId && payload.action === "scan" && result?.linked > 0,
  };
}

export function latestImageBackfill(store: KnowledgeStore, importId: string, actorId: number) {
  const latest = latestJob(store, importId);
  return latest ? publicJob(latest, actorId) : null;
}

export function enqueueImageBackfill(store: KnowledgeStore, importId: string, actorId: number, input: ImageBackfillAction) {
  const job = store.db.transaction(() => {
    const source = sourceForRun(store, importId);
    const previous = latestJob(store, importId);
    if (previous && ["queued", "running"].includes(previous.status)) return publicJob(previous, actorId);
    if (input.action === "apply" && (!previous || previous.id !== input.scanId || !publicJob(previous, actorId).canApply ||
        JSON.parse(previous.payload_json).sourceKey !== source.sourceKey)) {
      throw new BackfillUnavailable("Run a new scan of this import before adding images.");
    }
    if (input.action === "scan" && previous) {
      const last = JSON.parse(previous.payload_json) as Payload;
      discardPlan(store, last.action === "apply" ? last.scanId : previous.id);
    }
    const id = randomUUID(), now = new Date().toISOString();
    const payload: Payload = { ...input, importId, actorId, sourceKey: source.sourceKey, sourceProjectId: source.sourceProjectId };
    store.db.prepare("INSERT INTO knowledge_ingest_jobs(id,kind,payload_json,status,available_at,created_at,updated_at) VALUES(?,?,?,'queued',?,?,?)")
      .run(id, IMAGE_BACKFILL_KIND, JSON.stringify(payload), now, now, now);
    store.audit({ actorId, action: "knowledge.images." + input.action + ".queued", entityType: "product_document_batch", entityId: importId, details: { jobId: id } });
    return { id, action: input.action, status: "queued", updatedAt: now, canApply: false };
  }).immediate();
  scheduleIngestJobs(store);
  return job;
}

function scanPlan(store: KnowledgeStore, payload: Payload) {
  if (payload.action === "scan") return new Map<string, string>();
  const row = store.db.prepare("SELECT payload_json FROM knowledge_ingest_jobs WHERE id=? AND kind=? AND status='succeeded'")
    .get(payload.scanId, IMAGE_BACKFILL_KIND) as { payload_json: string } | undefined;
  const scan = row && JSON.parse(row.payload_json) as Payload;
  if (!scan?.plan || scan.action !== "scan" || scan.importId !== payload.importId || scan.actorId !== payload.actorId || scan.sourceKey !== payload.sourceKey)
    throw new BackfillUnavailable("The previous scan is unavailable. Scan the import again.");
  return new Map(Object.entries(scan.plan));
}

/** Runs in the existing ingest child. Neither HTTP requests nor job payloads can provide a source path. */
export async function executeImageBackfill(store: KnowledgeStore, jobId: string, raw: string, assertOwner: () => void) {
  const payload = JSON.parse(raw) as Payload;
  const { importId, actorId, action } = payload;
  const control = new Database(process.env.DB_PATH ?? "./data/app.db", { readonly: true, fileMustExist: true });
  try {
    const admin = control.prepare("SELECT 1 FROM users WHERE id=? AND account_status='active' AND is_admin=1");
    const project = control.prepare("SELECT workspace_path FROM projects WHERE id=?");
    function assertCurrent() {
      assertOwner();
      const source = sourceForRun(store, importId);
      if (!admin.get(actorId) || source.sourceKey !== payload.sourceKey) throw new BackfillUnavailable("Import or administrator access changed. Scan again.");
      if (source.sourceProjectId) {
        const row = project.get(source.sourceProjectId) as { workspace_path: string } | undefined;
        if (!row) throw new BackfillUnavailable("The source project is no longer available.");
        resolveWorkspacePath(row.workspace_path, relative(row.workspace_path, source.root));
      }
      return source.root;
    }
    const root = assertCurrent();
    const info = lstatSync(root, { throwIfNoEntry: false });
    if (!info) throw new BackfillUnavailable("Original source not found. Restore the original ZIP or folder at its previous location and scan again.");
    if (!(info.isDirectory() || (info.isFile() && /\.(zip|chm)$/i.test(root))))
      throw new BackfillUnavailable("Use a folder, ZIP or CHM that contains the original documents and images.");
    const eligible =
      "SELECT 1 FROM knowledge_product_document_items i JOIN knowledge_product_documents p ON p.id=i.document_id " +
      "JOIN knowledge_documents d ON d.id=p.id JOIN knowledge_product_classifications c ON c.document_id=p.id " +
      "WHERE i.run_id=? AND i.source_sha256=p.source_sha256 AND i.relative_path=p.source_path AND d.source_sha256=p.source_sha256 " +
      "AND d.kind='product_document' AND d.lifecycle IN ('approved','verified') AND c.classification='product'";
    if (!store.db.prepare(eligible + " LIMIT 1").get(importId))
      throw new BackfillUnavailable("No approved product documents are linked to this import. Check the original batch and classification.");
    const member = store.db.prepare(eligible + " AND i.document_id=? LIMIT 1");
    const plan = scanPlan(store, payload);
    const applied = new Set<string>();
    const progress = store.db.prepare("UPDATE knowledge_ingest_jobs SET result_json=?,updated_at=? WHERE id=? AND status='running'");
    let total = 0;
    const result = await backfillProductImages(store, {
      runId: importId, root, apply: action === "apply",
      progress(processed, count) {
        assertCurrent();
        total = count;
        progress.run(JSON.stringify({ processed, total }), new Date().toISOString(), jobId);
      },
      checkPlan(documentId, fingerprint) {
        if (action === "scan") { plan.set(documentId, fingerprint); return; }
        // This callback runs inside the same transaction as the occurrence inserts.
        assertCurrent();
        if (!member.get(importId, documentId) || plan.get(documentId) !== fingerprint)
          throw new BackfillUnavailable("Source images changed. Scan again.");
        plan.delete(documentId);
        applied.add(documentId);
      },
    });
    if (action === "scan") payload.plan = Object.fromEntries(plan);
    const changed = action === "apply" && plan.size > 0;
    const error = changed ? "Some scanned images changed or disappeared. Unchanged images were kept. Scan again."
      : action === "apply" && result.failed ? "Some pages could not be updated. Scan again to retry." : null;
    const summary = { ...result, processed: total, total };
    store.db.transaction(() => {
      assertCurrent();
      if (payload.action === "apply") discardPlan(store, payload.scanId);
      const now = new Date().toISOString();
      store.db.prepare("UPDATE knowledge_ingest_jobs SET status=?,payload_json=?,result_json=?,error=?,updated_at=?,finished_at=? WHERE id=? AND status='running'")
        .run(error ? "failed" : "succeeded", JSON.stringify(payload), JSON.stringify(summary), error, now, now, jobId);
      store.audit({ actorId, action: "knowledge.images." + action + ".finished", entityType: "product_document_batch",
        entityId: importId, details: { jobId, ...summary } });
    }).immediate();
    return applied;
  } finally { control.close(); }
}
