import { randomUUID } from "node:crypto";
import type { KnowledgeStore } from "./store.js";
import { digest, intakeBinding, type BatchSelection, type IntakeAccess } from "./intake-settings.js";
import { IMAGE_DESCRIPTION_VERSION, parseImageDescription } from "./product-images.js";
import { describeProductImage } from "./product-image-vision.js";
import { createManagedProviderRegistry } from "./provider-setup.js";

interface ImageRow {
  sha256: string; imageId: string; documentId: string; status?: string; title: string;
  version: string; caption: string; analysis?: string; width: number; height: number;
}

function plan(store: KnowledgeStore, actorId: number, selection: BatchSelection) {
  const binding = intakeBinding(store,"vision_llm");
  if (!binding.ready || !binding.providerId) throw new Error("Bind a tested Vision provider first");
  const rows = store.db.prepare(`SELECT i.sha256,i.id imageId,i.document_id documentId,d.title,d.samplemanager_version version,
      i.caption,b.width,b.height,a.analysis_json analysis,q.status
    FROM knowledge_product_images i
    JOIN knowledge_image_blobs b ON b.sha256=i.sha256
    JOIN knowledge_documents d ON d.id=i.document_id AND d.source_sha256=i.source_sha256
    JOIN knowledge_product_documents p ON p.id=d.id AND p.source_sha256=d.source_sha256
    JOIN knowledge_product_classifications c ON c.document_id=d.id AND c.classification='product'
    LEFT JOIN knowledge_image_descriptions a ON a.sha256=i.sha256 AND a.provider_id=? AND a.model_id=? AND a.input_version=?
    LEFT JOIN knowledge_vision_queue q ON q.sha256=i.sha256 AND q.generation=?
    WHERE d.kind='product_document' AND d.lifecycle IN ('approved','verified') AND b.width>=400 AND b.height>=180
      AND (? IS NULL OR d.samplemanager_version=?)
    ORDER BY i.sha256,d.id,i.id`).iterate(binding.providerId,binding.modelId,IMAGE_DESCRIPTION_VERSION,
      binding.generation,selection.version ?? null,selection.version ?? null) as IterableIterator<ImageRow>;
  const counts = { scanned:0,duplicate:0,cached:0,waiting:0,failed:0 };
  const preview: Omit<ImageRow,"analysis"|"status">[] = [];
  let previous = "";
  for (const row of rows) {
    counts.scanned++;
    if (previous === row.sha256) { counts.duplicate++; continue; }
    previous = row.sha256;
    if (row.analysis && parseImageDescription(row.analysis)) { counts.cached++; continue; }
    if (row.status === "queued" || row.status === "running") { counts.waiting++; continue; }
    if (row.status === "failed") counts.failed++;
    if ((row.status === "failed") !== !!selection.retryFailed || preview.length >= selection.limit) continue;
    const {analysis,status,...info} = row;
    preview.push(info);
  }
  const token = digest([selection,actorId,binding.generation,preview]);
  return { ...counts,token,preview,count:preview.length,providerId:binding.providerId,modelId:binding.modelId,connectionName:binding.connectionName };
}

export const scanVision = plan;

export function queueVision(store: KnowledgeStore, actorId: number, selection: BatchSelection, token: string) {
  return store.db.transaction(() => {
    const batch = plan(store,actorId,selection);
    if (token!==batch.token) throw new Error("Image selection changed. Preview again.");
    const binding = intakeBinding(store,"vision_llm"), now = new Date().toISOString();
    const insert = store.db.prepare(`INSERT OR REPLACE INTO knowledge_vision_queue
      (sha256,generation,provider_id,document_id,image_id,actor_id,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,'queued',?,?)`);
    for (const row of batch.preview) insert.run(row.sha256,binding.generation,binding.providerId,row.documentId,row.imageId,actorId,now,now);
    store.audit({actorId,action:"knowledge.vision.queued",entityType:"vision",entityId:batch.token,
      details:{count:batch.count,providerId:binding.providerId,retry:!!selection.retryFailed}});
    return {queued:batch.count};
  }).immediate();
}

// One image per worker tick. An interrupted external request must be retried
// explicitly because its billing outcome is unknown.
export async function processVision(store: KnowledgeStore, access: IntakeAccess, describe = describeProductImage) {
  if (!store.db.prepare("SELECT 1 FROM knowledge_vision_queue WHERE status IN ('queued','running') LIMIT 1").get()) return false;
  const claim = randomUUID();
  const row = store.db.transaction(() => {
    const now = new Date().toISOString();
    store.db.prepare("UPDATE knowledge_vision_queue SET status='failed',updated_at=?,claim_id=NULL WHERE status='running' AND updated_at<?")
      .run(now,new Date(Date.now()-15*60_000).toISOString());
    const job = store.db.prepare("SELECT * FROM knowledge_vision_queue WHERE status='queued' ORDER BY created_at,sha256 LIMIT 1")
      .get() as {sha256:string;generation:string;provider_id:string;document_id:string;image_id:string;actor_id:number} | undefined;
    if (job) store.db.prepare("UPDATE knowledge_vision_queue SET claim_id=?,status='running',updated_at=? WHERE sha256=? AND generation=?")
      .run(claim,now,job.sha256,job.generation);
    return job;
  }).immediate();
  if (!row) return false;
  const assertAdmin = () => {
    const binding = intakeBinding(store,"vision_llm");
    if (!access.isAdmin(row.actor_id) || !binding.ready || binding.generation!==row.generation || binding.providerId!==row.provider_id ||
        !store.db.prepare(`SELECT 1 FROM knowledge_vision_queue q JOIN knowledge_product_images i
          ON q.image_id=i.id AND q.document_id=i.document_id AND q.sha256=i.sha256 WHERE q.claim_id=? AND q.status='running'`).get(claim))
      throw new Error("Vision authorization changed");
  };
  let status = "failed";
  try {
    assertAdmin();
    await describe(store,createManagedProviderRegistry(store),{ actorId:row.actor_id,documentId:row.document_id,
      imageId:row.image_id,providerId:row.provider_id,assertAdmin });
    status = "done";
  } catch {
    store.audit({ actorId:row.actor_id,action:"knowledge.vision.failed",entityType:"product_image",entityId:row.image_id });
  } finally {
    store.db.prepare("UPDATE knowledge_vision_queue SET status=?,updated_at=?,claim_id=NULL WHERE claim_id=?")
      .run(status,new Date().toISOString(),claim);
  }
  return true;
}
