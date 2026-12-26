import type { KnowledgeStore } from "./store.js";
import { WorkSessionService } from "./work-session.js";
import { enqueueCandidateInsight, type CandidateInsightJob } from "./candidate-worker.js";
import { redactCandidateInput, scanCandidateContent } from "./candidate-insight.js";
import { digest, intakeBinding, type BatchSelection, type IntakeAccess } from "./intake-settings.js";

interface Source {
  id: string; project: string; event: string; type: string; actor: number | null; time: string;
  refs: string; statement: string | null; environment?: string; version?: string; solution?: string; module?: string;
  session?: string; operation?: string; retry?: string; ticket?: string; instance?: string; sourceHash: string;
}
interface Item {
  key: string; scope: string; signature: string; actorId: number; projectId: string; sessionId?: string;
  environment?: string; sampleManagerVersion?: string; solution?: string; module?: string; instanceId?: string;
  statement: string; evidence: string[]; eventId: string; type: string; hash: string; at: number; group: string;
}

function clean(value: unknown, limit = 300) {
  if (typeof value !== "string" || !value.trim() || scanCandidateContent(value)) return undefined;
  return value.trim().replace(/\s+/g, " ").slice(0, limit);
}
function signature(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/g, " ")
    .replace(/\b\d{4}-\d\d-\d\dt[\d:.]+z?\b/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
// Be conservative with short statements, identifiers and error codes.
export function similarExperience(a: string, b: string) {
  if (a === b) return true;
  if (Math.min(a.length,b.length) < 40 || Math.min(a.length,b.length) / Math.max(a.length,b.length) < 0.9 ||
      String(a.match(/\d+/g)) !== String(b.match(/\d+/g))) return false;
  const grams = (v: string) => new Set(Array.from({ length: v.length - 2 }, (_,i) => v.slice(i,i+3)));
  const x = grams(a), y = grams(b);
  let common = 0;
  for (const word of x) if (y.has(word)) common++;
  return common / (x.size + y.size - common) >= 0.92;
}

function sources(store: KnowledgeStore, selection: BatchSelection, since?: string) {
  const legacy = selection.source === "legacy";
  const pending = selection.retryFailed ? "EXISTS" : "NOT EXISTS";
  const failed = selection.retryFailed ? "AND j.status='failed'" : "";
  const sql = legacy ? `SELECT c.id,d.project_id project,c.event_id event,'legacy.draft' type,e.actor_id actor,
      c.created_at time,c.source_sha256 sourceHash,c.evidence_refs_json refs,
      coalesce(nullif(card.problem_statement,''),nullif(card.summary,''),d.title) statement,
      coalesce(c.environment,d.environment) environment,c.samplemanager_version version,c.solution,c.module
    FROM knowledge_candidates c JOIN knowledge_documents d ON d.id=c.id
    LEFT JOIN knowledge_candidate_cards card ON card.candidate_id=c.id
    LEFT JOIN relay_domain_events e ON e.id=c.event_id
    WHERE d.kind='candidate' AND d.lifecycle='draft' AND c.status='draft'
      AND NOT EXISTS(SELECT 1 FROM knowledge_legacy_candidate_reviews r WHERE r.candidate_id=c.id)
      AND ${pending}(SELECT 1 FROM knowledge_memory_intake m JOIN knowledge_candidate_insight_jobs j ON j.id=m.job_id
        WHERE m.source_key='legacy:'||c.id ${failed})` :
    `SELECT o.id,o.project_id project,o.event_id event,coalesce(e.type,o.event_class) type,e.actor_id actor,
      coalesce(e.occurred_at,o.created_at) time,o.source_sha256 sourceHash,o.evidence_refs_json refs,
      coalesce(nullif(json_extract(e.payload_json,'$.error'),''),nullif(o.problem_statement,''),
        substr(json_extract(e.payload_json,'$.summary'),1,800),o.display_summary) statement,
      coalesce(json_extract(e.payload_json,'$.environment'),json_extract(e.payload_json,'$.env'),
        (SELECT json_extract(f.value,'$.value') FROM json_each(o.facts_json) f WHERE json_extract(f.value,'$.field')='environment' LIMIT 1)) environment,
      coalesce(json_extract(e.payload_json,'$.sampleManagerVersion'),json_extract(e.payload_json,'$.version')) version,
      json_extract(e.payload_json,'$.solution') solution,json_extract(e.payload_json,'$.module') module,
      json_extract(e.payload_json,'$.instance') instance,json_extract(e.payload_json,'$.kind') operation,
      json_extract(e.payload_json,'$.workSessionId') session,json_extract(e.payload_json,'$.retryOf') retry,
      coalesce(e.job_id,e.deployment_id) ticket
    FROM knowledge_observations o LEFT JOIN relay_domain_events e ON e.id=o.event_id
    WHERE (o.event_class IN ('execution_failure','deployment_failure') OR e.type IN ('job.failed','deployment.failed','deployment.rolled_back')
        OR (e.type IN ('job.finished','deployment.finished') AND (json_extract(e.payload_json,'$.retryOf') IS NOT NULL
          OR json_extract(e.payload_json,'$.workSessionId') IS NOT NULL OR json_extract(e.payload_json,'$.verification') IS NOT NULL)))
      AND (e.project_id IS NULL OR CAST(e.project_id AS TEXT)=o.project_id)
      AND NOT EXISTS(SELECT 1 FROM knowledge_candidates c WHERE c.source_observation_id=o.id OR c.event_id=o.event_id)
      AND NOT EXISTS(SELECT 1 FROM knowledge_observation_reviews r WHERE r.observation_id=o.id AND r.outcome='promoted')
      AND ${pending}(SELECT 1 FROM knowledge_memory_intake m JOIN knowledge_candidate_insight_jobs j ON j.id=m.job_id
        WHERE m.source_key='observations:'||o.id ${failed})
      ${since ? "AND o.created_at>=@since AND e.occurred_at>=@since AND e.actor_id IS NOT NULL" : ""}`;
  return store.db.prepare(sql + (selection.projectId ? " AND " + (legacy ? "d" : "o") + ".project_id=@project" : "")
    + " ORDER BY time,1").iterate({ ...(since ? {since} : {}), ...(selection.projectId ? {project:selection.projectId} : {}) }) as IterableIterator<Source>;
}

function plan(store: KnowledgeStore, requestedBy: number, selection: BatchSelection, now: Date, automatic: boolean) {
  const binding = intakeBinding(store,"candidate_llm");
  if (!binding.ready || (automatic && !binding.enabledAt)) throw new Error("Memory extraction is disabled or unavailable");
  const counts = { scanned: 0, ineligible: 0, noEvidence: 0, duplicate: 0, waiting: 0 };
  const groups = new Map<string,Item[]>(), seen = new Map<string,Set<string>>();
  const retryRoot = new Map<string,string>();
  const sessions = new WorkSessionService(store);
  const evidence = store.db.prepare(`SELECT DISTINCT e.id,e.sha256 FROM knowledge_evidence e
    JOIN (SELECT value id FROM json_each(?) UNION SELECT evidence_id FROM knowledge_entity_evidence WHERE entity_type=? AND entity_id=?) r ON e.id=r.id
    WHERE e.deleted_at IS NULL AND e.size_bytes>0 AND (e.project_id=? OR EXISTS
      (SELECT 1 FROM knowledge_evidence_acl a WHERE a.evidence_id=e.id AND a.project_id=?))
    ORDER BY CASE WHEN e.source_kind='log' THEN 1 ELSE 0 END,e.size_bytes DESC,e.id LIMIT 8`);
  const previous = store.db.prepare(`SELECT DISTINCT m.signature FROM knowledge_memory_intake m
    JOIN knowledge_candidate_insight_jobs j ON j.id=m.job_id WHERE scope_hash=? AND j.status<>'failed'`);
  const legacy = selection.source === "legacy";
  const permissions = new Map<string,boolean>();
  for (const row of sources(store, selection, automatic ? binding.enabledAt : undefined)) {
    counts.scanned++;
    const actorId = Number(row.actor || requestedBy), projectId = row.project;
    const pair = JSON.stringify([actorId, projectId]);
    if (!permissions.has(pair)) permissions.set(pair, !!projectId && actorId > 0 && store.canRead(actorId, projectId));
    if (!permissions.get(pair) || (automatic && !row.actor)) { counts.ineligible++; continue; }
    const at = Date.parse(row.time);
    const sessionId = clean(row.session,200);
    let environment = clean(row.environment,200), sampleManagerVersion = clean(row.version,100);
    let solution = clean(row.solution), module = clean(row.module), instanceId = clean(row.instance,200);
    if (!Number.isFinite(at) || (row.session && !sessionId)) { counts.ineligible++; continue; }
    let summary: string | undefined;
    if (sessionId) {
      try {
        const session = sessions.get({ actorId,sessionId });
        const intent = session.intent;
        if (session.projectId !== projectId || intent.knowledgeMode === "retrieve" ||
          [[environment,session.environment],[sampleManagerVersion,intent.sampleManagerVersion],[solution,intent.solution],
            [module,intent.module],[instanceId,intent.instanceId]].some(([a,b]) => a && a !== b)) {
          counts.ineligible++; continue;
        }
        if (session.status !== "completed") { counts.waiting++; continue; }
        environment = session.environment; sampleManagerVersion = intent.sampleManagerVersion;
        solution = intent.solution; module = intent.module; instanceId = intent.instanceId;
        summary = clean(session.summary,600);
      } catch { counts.ineligible++; continue; }
    }
    const refs = evidence.all(row.refs, legacy ? "candidate" : "observation",row.id,projectId,projectId) as {id:string;sha256:string}[];
    if (!refs.length) { counts.noEvidence++; continue; }
    const statement = clean(row.statement,600) ?? summary ?? (row.type + " · Review attached evidence");
    const scope = digest([actorId,projectId,environment,sampleManagerVersion,solution,module,instanceId,
      sessionId ? null : row.operation,sessionId,row.actor ? null : row.id]);
    const sig = signature(statement) + (statement.endsWith("Review attached evidence") ? digest(refs) : "");
    if (!seen.has(scope)) seen.set(scope,new Set((previous.all(scope) as {signature:string}[]).map(v=>v.signature)));
    const history = seen.get(scope)!;
    const key = selection.source + ":" + row.id;
    const root = row.retry ? retryRoot.get(digest([scope,row.retry])) ?? row.retry : row.ticket || key;
    if (row.ticket) retryRoot.set(digest([scope,row.ticket]),root);
    const group = digest([scope,sessionId || root]);
    if (history.has(sig) || (sig.length>=40 && Array.from(history).some(v => similarExperience(v,sig)))) { counts.duplicate++; continue; }
    history.add(sig);
    const item: Item = { key, scope, actorId, projectId, sessionId, environment, sampleManagerVersion, solution, module, instanceId,
      signature:sig, statement, evidence:refs.map(r=>r.id), eventId:row.event || key, type:row.type, at, group,
      hash:digest([key,row.sourceHash,scope,statement,refs,sessionId,summary]) };
    const list = groups.get(group) ?? [];
    list.push(item); groups.set(group,list);
  }
  const selected: Item[][] = [];
  for (const group of groups.values()) {
    const last = group.at(-1)!;
    if (automatic && !last.sessionId && last.at > now.getTime()-15*60_000 && !last.type.endsWith(".finished")) {
      counts.waiting += group.length; continue;
    }
    if (selected.length < selection.limit) selected.push(group);
  }
  const preview = selected.map(items => ({ projectId: items[0].projectId, environment: items[0].environment,
    version: items[0].sampleManagerVersion, statement: items[0].statement, sources: items.length, evidence: selectedRefs(items).length }));
  const token = digest([selection,requestedBy,binding.generation,selected.map(items=>items.map(i=>i.hash))]);
  return { binding, selected, retry:selection.retryFailed, public: { ...counts, token, preview, count: selected.length, providerId: binding.providerId, modelId: binding.modelId, connectionName:binding.connectionName } };
}

function selectedRefs(items: Item[]) {
  const order = [items.at(-1)!, ...items];
  return [...new Set(order.flatMap(item=>item.evidence.slice(0,4)))].slice(0,10);
}

export function scanMemory(store: KnowledgeStore, actorId: number, selection: BatchSelection) {
  return plan(store, actorId, selection, new Date(), false).public;
}

function applyPlan(store: KnowledgeStore, requestedBy: number, batch: ReturnType<typeof plan>, automatic: boolean, now: Date) {
  const clock = () => now;
  const sessions = new WorkSessionService(store,clock);
  const record = store.db.prepare(`INSERT OR REPLACE INTO knowledge_memory_intake
    (source_key,job_id,source_hash,scope_hash,signature,generation,requested_by,automatic,created_at) VALUES(?,?,?,?,?,?,?,?,?)`);
  for (const items of batch.selected) {
    const { actorId,projectId,environment,sampleManagerVersion,solution,module,instanceId,statement } = items[0];
    const sessionId = items[0].sessionId ?? sessions.open({ actorId,idempotencyKey:"intake:"+digest(items.map(i=>i.key)),
      intent:{ actions:["diagnose","capture"],phase:"closure",objective:statement,projectId,actorId,environment,
        sampleManagerVersion,solution,module,instanceId,constraints:[],acceptanceCriteria:[],risk:"read_only",knowledgeMode:"capture" } }).id;
    for (const item of items) sessions.correlateEvent({ actorId,sessionId,eventId:item.eventId,eventType:item.type });
    const summary = items.slice(-5).map(i=>i.type+" · "+i.statement).join("\n").slice(0,1600);
    if (!items[0].sessionId) sessions.close({ actorId,sessionId,result:{summary} });
    const context = { statement: items.length > 1 ? summary : statement, environment,sampleManagerVersion,solution,module,
      outcome: clean(sessions.get({actorId,sessionId}).summary,600), events: items.slice(-5).map(i=>i.type) };
    const { job } = enqueueCandidateInsight(store, { actorId,sessionId,evidenceRefs:selectedRefs(items),
      context:redactCandidateInput(context) as Record<string,unknown>,providerId:batch.binding.providerId,retry:batch.retry },clock);
    for (const item of items) record.run(item.key,job.id,item.hash,item.scope,item.signature,batch.binding.generation,requestedBy,+automatic,now.toISOString());
  }
  if (batch.selected.length) store.audit({actorId:requestedBy,action:"knowledge.intake.queued",entityType:"intake",
    entityId:batch.public.token,details:{automatic,count:batch.selected.length,providerId:batch.binding.providerId}});
  return { queued: batch.selected.length };
}

export function queueMemory(store: KnowledgeStore, actorId: number, selection: BatchSelection, token: string) {
  return store.db.transaction(() => {
    const batch = plan(store,actorId,selection,new Date(),false);
    if (token !== batch.public.token) throw new Error("Sources or settings changed. Preview again.");
    return applyPlan(store,actorId,batch,false,new Date());
  }).immediate();
}

export function scheduleMemory(store: KnowledgeStore, access: IntakeAccess, now = new Date()) {
  const binding = intakeBinding(store,"candidate_llm");
  if (!binding.enabledAt || !binding.ready || !access.isAdmin(binding.actorId)) return 0;
  const selection: BatchSelection = { source:"observations",limit:5 };
  const scan = plan(store,binding.actorId,selection,now,true);
  if (!scan.selected.length) return 0;
  return store.db.transaction(() => {
    const batch = plan(store,binding.actorId,selection,now,true);
    if (batch.public.token !== scan.public.token) return 0;
    return applyPlan(store,binding.actorId,batch,true,now).queued;
  }).immediate();
}

export function assertIntakeJob(store: KnowledgeStore, job: CandidateInsightJob, access: IntakeAccess) {
  const row = store.db.prepare("SELECT generation,requested_by,automatic FROM knowledge_memory_intake WHERE job_id=? LIMIT 1")
    .get(job.id) as {generation:string;requested_by:number;automatic:number} | undefined;
  if (!row) return;
  const binding = intakeBinding(store,"candidate_llm");
  const session = new WorkSessionService(store).get({actorId:job.actorId,sessionId:job.workSessionId});
  if (!access.isAdmin(row.requested_by) || !access.canRead(job.actorId,session.projectId) || session.status!=="completed" ||
    row.generation !== binding.generation || !binding.ready || (row.automatic && !binding.enabledAt) || job.providerId !== binding.providerId)
    throw new Error("Intake authorization changed");
  const evidence = store.db.prepare(`SELECT 1 FROM knowledge_evidence e WHERE e.id=? AND e.deleted_at IS NULL
    AND (e.project_id=? OR EXISTS(SELECT 1 FROM knowledge_evidence_acl a WHERE a.evidence_id=e.id AND a.project_id=?))`);
  if (job.evidenceRefs.some(id=>!evidence.get(id,session.projectId,session.projectId))) throw new Error("Evidence access changed");
}
