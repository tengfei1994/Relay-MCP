import { db } from "../../db/index.js";
import { users } from "../../db/schema.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { canReadProject, knowledgeUserEnabled } from "./access.js";
import { type KnowledgeRow, safeRows } from "./http.js";
import { knowledgeRead } from "./reads.js";
import { eq } from "drizzle-orm";
import { type FastifyReply } from "fastify";

/** Administrators can review all histories; other users remain scope limited. */
function importRunMetadataAccess(userId:number, row:KnowledgeRow):boolean | "legacy" {
  const actor = db.select({ isAdmin: users.isAdmin, status: users.accountStatus }).from(users).where(eq(users.id, userId)).get();
  if (actor?.status === "active" && actor.isAdmin) return true;
  const metadata=safeRows(()=>JSON.parse(String(row.batch_metadata_json ?? "{}")) as Record<string,unknown>,{});
  const sourceProjectId=metadata.sourceProjectId ? String(metadata.sourceProjectId) : undefined;
  if (sourceProjectId) return canReadProject(userId,sourceProjectId);
  if (metadata.classification === "project") return false;
  if (!knowledgeUserEnabled(userId)) return false;
  if (metadata.classification === "product") return true;
  // Older runs had no batch classification. Open them only once every
  // recorded source has an independently reviewed public classification.
  return "legacy";
}

const legacyRunAccessSql = `SELECT EXISTS(SELECT 1 FROM knowledge_product_document_items WHERE run_id=?) AS has_items,
  NOT EXISTS(SELECT 1 FROM knowledge_product_document_items i
    LEFT JOIN knowledge_documents d ON d.id=i.document_id LEFT JOIN knowledge_product_classifications c ON c.document_id=d.id
    WHERE i.run_id=? AND (d.id IS NULL OR d.lifecycle IS NULL OR d.lifecycle NOT IN ('approved','verified') OR c.classification IS NULL OR c.classification<>'product')) AS all_public`;

async function visibleImportRuns(reply: FastifyReply, store:ReturnType<typeof getKnowledgeStore>,userId:number,rows:KnowledgeRow[]):Promise<KnowledgeRow[]> {
  const legacy = rows.filter(row => importRunMetadataAccess(userId, row) === "legacy");
  const checks = legacy.length ? await knowledgeRead(reply, store, legacy.map(row => ({ sql: legacyRunAccessSql, params: [row.id, row.id], mode: "get" }))) as Array<{has_items:number;all_public:number}> : [];
  const allowed = new Set(legacy.filter((_, index) => checks[index]?.has_items && checks[index]?.all_public).map(row => String(row.id)));
  return rows.filter(row => {
    // Ownership, user access, and run metadata may have changed while the
    // worker was reading. Recheck them before exposing the run.
    const current = store.db.prepare("SELECT batch_metadata_json FROM knowledge_ingest_runs WHERE id=?").get(row.id) as KnowledgeRow | undefined;
    if (!current || current.batch_metadata_json !== row.batch_metadata_json) return false;
    const access = importRunMetadataAccess(userId, row);
    return access === true || (access === "legacy" && allowed.has(String(row.id)));
  });
}

export async function canReadImportRun(reply:FastifyReply, store:ReturnType<typeof getKnowledgeStore>,userId:number,row:KnowledgeRow):Promise<boolean> {
  return (await visibleImportRuns(reply,store,userId,[row])).length > 0;
}

export async function listVisibleImportRuns(reply:FastifyReply,store:ReturnType<typeof getKnowledgeStore>,userId:number,limit:number,offset:number,withImageActions = false) {
  const rows=store.db.prepare("SELECT id,status,imported,skipped,failed,started_at,finished_at,source_commit,source_sha256,batch_metadata_json,source_root IS NOT NULL AS has_source FROM knowledge_ingest_runs ORDER BY started_at DESC,id").all() as KnowledgeRow[];
  const visible=await visibleImportRuns(reply,store,userId,rows);
  const runs = visible.slice(offset,offset+limit).map(({batch_metadata_json,has_source,...row}) => {
    if (!withImageActions) return row;
    const kind = safeRows(() => JSON.parse(String(batch_metadata_json ?? "{}")).classification, "unknown");
    const imageUsage = safeRows(() => JSON.parse(String(batch_metadata_json)).imageUsage, undefined);
    return { ...row, imageUsage, canBackfillImages: !!has_source && (!kind || kind === "product") && ["succeeded", "partial"].includes(String(row.status)) };
  });
  return {runs,page:{limit,offset,total:visible.length}};
}
