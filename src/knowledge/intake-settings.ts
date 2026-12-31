import { createHash, randomUUID } from "node:crypto";
import type { KnowledgeStore } from "./store.js";

export type IntakePurpose = "candidate_llm" | "vision_llm";
export type IntakeSource = "observations" | "legacy" | "images";
export interface BatchSelection {
  source: IntakeSource;
  projectId?: string;
  version?: string;
  limit: number;
  retryFailed?: boolean;
}
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function intakeBinding(store: KnowledgeStore, purpose: IntakePurpose) {
  const row = store.db.prepare(`SELECT s.*,p.model_id,p.status,p.kind,p.last_test_at,p.last_error_code,c.name AS connection_name
    FROM knowledge_intake_settings s LEFT JOIN knowledge_provider_configs p ON p.id=s.provider_id
    LEFT JOIN knowledge_provider_connections c ON c.id=p.connection_id
    WHERE s.purpose=?`).get(purpose) as Record<string, unknown> | undefined;
  const providerId = row?.provider_id ? String(row.provider_id) : undefined;
  const ready = providerId ? row?.kind === purpose && row.status === "ready" && !!row.last_test_at && !row.last_error_code
    : purpose === "candidate_llm";
  return { purpose, providerId, modelId: row?.model_id ? String(row.model_id) : undefined, ready,
    ...(row?.connection_name ? { connectionName: String(row.connection_name) } : {}),
    generation: String(row?.generation ?? "local"), enabledAt: row?.enabled_at ? String(row.enabled_at) : undefined,
    actorId: Number(row?.actor_id ?? 0) };
}

export function configureIntake(store: KnowledgeStore, actorId: number, input: {
  purpose: IntakePurpose; providerId: string | null; automatic: boolean;
}, now = new Date()) {
  if (input.automatic && input.purpose !== "candidate_llm") throw new Error("Automatic intake is only available for Memory");
  return store.db.transaction(() => {
    const previous = intakeBinding(store, input.purpose);
    if (input.providerId && !store.db.prepare(`SELECT 1 FROM knowledge_provider_configs
        WHERE id=? AND kind=? AND status='ready' AND last_test_at IS NOT NULL AND last_error_code IS NULL`).get(input.providerId, input.purpose))
      throw new Error("Test this provider successfully for the selected purpose before binding it");
    if ((previous.providerId ?? null) === input.providerId && !!previous.enabledAt === input.automatic) return previous;
    const enabledAt = input.automatic ? now.toISOString() : null;
    store.db.prepare(`INSERT OR REPLACE INTO knowledge_intake_settings(purpose,provider_id,generation,enabled_at,actor_id)
      VALUES(?,?,?,?,?)`).run(input.purpose, input.providerId, randomUUID(), enabledAt, actorId);
    store.audit({ actorId, action: "knowledge.intake.configure", entityType: "intake", entityId: input.purpose,
      details: { providerId: input.providerId, automatic: input.automatic } });
    return intakeBinding(store, input.purpose);
  }).immediate();
}

export interface IntakeAccess {
  isAdmin: (actorId: number) => boolean;
  canRead: (actorId: number, projectId: string) => boolean;
}

// A historical mirror can outlive project ownership. Use live authority without
// persisting an administrator grant or changing other callers' visibility.
export function intakeStore(store: KnowledgeStore, access: IntakeAccess) {
  return new Proxy(store, {
    get(target, key, receiver) {
      if (key === "canRead") return (actor: number, project?: string) => !!project && access.canRead(actor, project);
      return Reflect.get(target, key, receiver);
    },
  });
}

export function intakeOverview(store: KnowledgeStore) {
  const counts = (table: string, field: string, where = "") => Object.fromEntries(
    (store.db.prepare(`SELECT ${field} AS k,count(*) AS n FROM ${table} ${where} GROUP BY k`).all() as {k:string;n:number}[])
      .map(row => [row.k, row.n]));
  const count = (from: string) => (store.db.prepare("SELECT COUNT(*) AS n FROM " + from).get() as {n:number}).n;
  return {
    memory: intakeBinding(store, "candidate_llm"), vision: intakeBinding(store, "vision_llm"),
    observations: count("knowledge_observations"), evidence: count("knowledge_evidence WHERE deleted_at IS NULL"),
    sessions: count("knowledge_work_sessions"), processed: count("knowledge_memory_intake"),
    jobs: counts("knowledge_candidate_insight_jobs","CASE WHEN status='queued' AND claim_token IS NOT NULL THEN 'running' ELSE status END"),
    insights: counts("knowledge_candidate_insights","status"), fallback: count("knowledge_candidate_insights WHERE fallback_reason IS NOT NULL"),
    submissions: counts("knowledge_memory_submissions","status"),
    legacy: count(`knowledge_candidates c JOIN knowledge_documents d ON d.id=c.id WHERE c.status='draft' AND d.lifecycle='draft'
      AND NOT EXISTS(SELECT 1 FROM knowledge_legacy_candidate_reviews r WHERE r.candidate_id=c.id AND r.action IN ('approve','reject'))
      AND NOT EXISTS(SELECT 1 FROM knowledge_memory_intake m JOIN knowledge_candidate_insight_jobs j ON j.id=m.job_id
        WHERE m.source_key='legacy:'||c.id AND j.status<>'failed')`),
    confirmed: counts("knowledge_confirmed_memories","memory_scope","WHERE status='confirmed'"),
    usage: counts("knowledge_audit","action","WHERE action IN ('memory.search','memory.search_hit','memory.reused')"),
    images: counts("knowledge_vision_queue","status"), described: count("knowledge_image_descriptions"),
  };
}

export function configureIntakeBatch(store: KnowledgeStore, actorId: number,
  changes: Array<Parameters<typeof configureIntake>[2] & {generation: string}>) {
  // Both settings have to match the assignments the administrator reviewed.
  return store.db.transaction(() => {
    if (changes.some(c => c.generation !== intakeBinding(store,c.purpose).generation)) return undefined;
    return changes.map(c => configureIntake(store,actorId,c));
  }).immediate();
}
