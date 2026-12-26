import { LazyKnowledgeMarkup as KnowledgeMarkup } from "../components/LazyKnowledgeMarkup";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, NavLink, useLocation, useSearchParams } from "react-router-dom";
import { CheckCircle2, Plus, Library, ChevronLeft, ChevronRight, FileText, GitCompare, History, KeyRound, Network, Pencil, RefreshCw, ServerCog, ShieldAlert, Workflow, BookOpen } from "lucide-react";
import { api, type ProviderConnection } from "../api/client";
import { useAuth } from "../App";
import { Badge, cardClass, formatDate, inputClass, StatePanel, StatusBadge } from "../components/KnowledgePrimitives";
import { Button, Combobox, ConfirmDialog, Dialog, Drawer, Field, Input, Textarea, useToast } from "../components/ui";
import { ProviderSetupForm, type ProviderSetupDefaults } from "../components/ProviderSetupForm";
import { ProviderConnections } from "../components/knowledge/ProviderConnections";
import { modelChoices, modelLabel, resolveModel, selectedModel } from "../knowledge/provider-models";
import { IntakeDefaults } from "../components/knowledge/Intake";
import { StandardPage } from "../components/knowledge/KnowledgeFrame";
import { knowledgeItemScope, legacyKnowledgeRedirect, withKnowledgeScope, type KnowledgeScope } from "../knowledge/integrated-search";
import { type WikiDirectoryPage } from "../knowledge/wiki-directory";
import { mergeWikiPageSources, type WikiPageSource } from "../knowledge/wiki-citations";
import { DirectorySearch } from "../components/DirectorySearch";
import "./wiki.css";
import "./knowledge-integrated.css";
const btn = "ui-button ui-button-primary ui-button-sm";
const btnGhost = "ui-button ui-button-ghost ui-button-sm";
const btnDanger = "ui-button ui-button-danger ui-button-sm";
type JsonRecord = {
  [key: string]: unknown;
  version: string; latencyMs: number; httpStatus: number;
  id: string; projectId: string | number; environment: string; status: string; kind: "embedding" | "rerank" | "wiki_llm" | "candidate_llm" | "vision_llm" | string;
  intent: { objective: string; risk: string; sampleManagerVersion: string; solution: string; module: string };
  updatedAt: string; createdAt: string; summary: string; event_id: string; event_type: string; created_at: string; intent_step: string;
  provider: string; connectionId?: string; connectionName?: string; modelId: string; baseUrl: string; embeddingProviderId: string; wikiProviderId: string; rerankProviderId: string;
  phase: string; wikiReady: boolean; tokenConfigured: boolean; dimensions: number; indexVersion: number; lastTestAt: string; lastErrorCode: string; reindexRequired: boolean;
  job: JsonRecord; fromModelId: string; toModelId: string; errorCode: string;
  statement: string; confidence: number; workSessionId: string; sourceScope: { environment: string }; whyProposed: string; generatedBy: string; fallbackReason: string;
  evidenceRefs: string[]; promotion: { target: string; targetId: string }; scopeReviewRequired: boolean; sessionUpdatedAt: string;
  currentSessionScope: { projectId: string | number; environment: string; sampleManagerVersion: string; solution: string; module: string };
  reviewerId: string; action: string; reason: string;
  pageKey: string; title: string; body: string; productVersion: string; currentRevision: number; publishedAt: string; deprecatedAt: string;
  citations: JsonRecord[]; documentId: string; chunkIds: string[]; sourceLocator: string; sourceSha256: string;
  revision: number; authorId: string; changeReason: string;
  documents: JsonRecord[]; parseStatus: string; attempt_count: number; failure_code: string; updated_at: string; product_version: string; solution: string; module: string; failure_message: string;
  retrievalRunId: string; degraded: boolean | JsonRecord; references: JsonRecord[]; score: number; snippet: string;
  total: number; limit: number; offset: number; report: JsonRecord; generatedAt: string; totals: JsonRecord; note: string;
  providerId: string; verifiedAt: string; canPublish: boolean; chunkCount: number; verified: boolean;
  checks: Record<string, JsonRecord>; ready: boolean; checkedAt: string; failures: string[]; ok: boolean; findings: string[];
};

const text = (value: unknown, fallback = ""): string => typeof value === "string" ? value : value == null ? fallback : String(value);
const asRecord = (value: unknown): JsonRecord => typeof value === "object" && value !== null && !Array.isArray(value) ? value as JsonRecord : ({} as JsonRecord);
const records = (value: unknown): JsonRecord[] => Array.isArray(value) ? value.filter((entry): entry is JsonRecord => typeof entry === "object" && entry !== null && !Array.isArray(entry)) : [];
const strings = (value: unknown): string[] => Array.isArray(value) ? value.map((entry) => text(entry)).filter(Boolean) : [];

function errText(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

function Err({ message }: { message: string }) {
  if (!message) return null;
  return <p className="mt-3 rounded-field border border-coral/40 bg-coral/10 p-3 text-sm text-coral">{message}</p>;
}

function Pager({ offset, limit, total, count, onPage }: { offset: number; limit: number; total?: number; count: number; onPage: (offset: number) => void }) {
  const hasPrev = offset > 0;
  const hasNext = total !== undefined ? offset + count < total : count >= limit;
  return <div className="mt-3 flex items-center justify-between text-xs text-muted">
    <span>{total !== undefined ? `${total} total — ` : ""}showing {count} from offset {offset}</span>
    <div className="flex gap-2">
      <button disabled={!hasPrev} onClick={() => onPage(Math.max(0, offset - limit))} className={btnGhost}><ChevronLeft size={13} /> Prev</button>
      <button disabled={!hasNext} onClick={() => onPage(offset + limit)} className={btnGhost}>Next <ChevronRight size={13} /></button>
    </div>
  </div>;
}

/** Reviewed mutations always carry a mandatory, audited reason. */
function ReasonAction({ label, onRun, tone = "primary", placeholder = "Reason (required, audited)" }: { label: string; onRun: (reason: string) => Promise<void>; tone?: "primary" | "danger"; placeholder?: string }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <span className="inline-flex flex-wrap items-center gap-1.5">
    <input className={`${inputClass} w-52`} value={reason} placeholder={placeholder} onChange={(event) => setReason(event.target.value)} />
    <button disabled={busy || !reason.trim()} className={tone === "danger" ? btnDanger : btn} onClick={async () => { setBusy(true); setError(""); try { await onRun(reason.trim()); setReason(""); } catch (err) { setError(errText(err, "Action failed")); } finally { setBusy(false); } }}>{busy ? <RefreshCw size={12} className="animate-spin" /> : null}{label}</button>
    {error && <span className="text-xs text-coral">{error}</span>}
  </span>;
}

function SessionsPane() {
  const [sessions, setSessions] = useState<JsonRecord[]>();
  const [error, setError] = useState("");
  const [openId, setOpenId] = useState("");
  const [events, setEvents] = useState<JsonRecord[]>([]);
  const [eventsError, setEventsError] = useState("");
  const load = () => { setError(""); api.knowledgeSessions(100).then((result) => setSessions(records(result.sessions))).catch((err) => setError(errText(err, "Unable to load Work Sessions"))); };
  useEffect(() => { load(); }, []);
  const openSession = async (id: string) => {
    if (openId === id) { setOpenId(""); return; }
    setOpenId(id); setEvents([]); setEventsError("");
    try { setEvents(records((await api.knowledgeSessionEvents(id)).events)); } catch (err) { setEventsError(errText(err, "Unable to load session events")); }
  };
  if (error && !sessions) return <StatePanel state="error" message={error} onRetry={load} />;
  if (!sessions) return <StatePanel state="loading" message="Loading Work Sessions…" />;
  return <section className={cardClass}>
    <div className="flex items-center justify-between"><h3 className="font-medium text-fg">Work Sessions</h3><button onClick={load} className={btnGhost}><RefreshCw size={13} /> Refresh</button></div>
    <p className="mt-1 text-xs text-muted">Your ACL-visible sessions; expand one to see correlated events.</p>
    <div className="mt-3 divide-y divide-white/10">
      {sessions.length === 0 && <p className="py-3 text-sm text-muted">No Work Sessions yet.</p>}
      {sessions.map((session) => <div key={session.id} className="py-2.5">
        <button onClick={() => openSession(session.id)} className="flex w-full flex-wrap items-center justify-between gap-3 text-left">
          <div className="min-w-0">
            <p className="truncate text-sm text-fg">{session.intent?.objective || session.id}</p>
            <p className="text-xs text-muted">{session.id} — project {session.projectId}{session.environment ? ` — ${session.environment}` : ""} — {formatDate(session.updatedAt)}</p>
          </div>
          <span className="flex items-center gap-2"><Badge tone="purple">{session.intent?.risk ?? "risk n/a"}</Badge><StatusBadge value={session.status} /></span>
        </button>
        {openId === session.id && <div className="mt-2 rounded-field border border-white/10 bg-black/20 p-3">
          {eventsError ? <p className="text-xs text-coral">{eventsError}</p> : <>
            <p className="text-xs text-muted">{events.length} correlated event(s)</p>
            {session.summary && <p className="mt-1 text-xs text-subtle">{session.summary}</p>}
            <ul className="mt-2 space-y-1">{events.slice(-10).reverse().map((event) => <li key={event.event_id || event.id} className="flex flex-wrap items-center gap-2 text-xs text-subtle"><Badge tone="purple">{text(event.event_type)}</Badge><span className="text-muted">{formatDate(event.created_at)}</span>{event.intent_step && <span>{text(event.intent_step)}</span>}</li>)}</ul>
          </>}
        </div>}
      </div>)}
    </div>
  </section>;
}

const engineFields = [
  ["embedding","embeddingProviderId","Embedding"],
  ["wiki_llm","wikiProviderId","Wiki generation"],
  ["rerank","rerankProviderId","Rerank"],
] as const;

function ProvidersPane({ isAdmin }: { isAdmin: boolean }) {
  const toast = useToast();
  const [providers, setProviders] = useState<JsonRecord[]>();
  const [connections, setConnections] = useState<ProviderConnection[]>([]);
  const [jobs, setJobs] = useState<JsonRecord[]>([]);
  const [error, setError] = useState("");
  const [engine, setEngine] = useState<JsonRecord>();
  const [engineError, setEngineError] = useState("");
  const [engineBusy, setEngineBusy] = useState(false);
  const [engineDialogOpen, setEngineDialogOpen] = useState(false);
  const [engineSelection, setEngineSelection] = useState<Record<string,string>>({});
  const assignments = useMemo(() => engineDialogOpen ? engineFields.map(([kind, key, label]) => ({
    kind, key, label, choices: modelChoices(kind, providers ?? [], connections),
  })) : [], [engineDialogOpen, providers, connections]);
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState<ProviderSetupDefaults>();
  const [providerDialogOpen, setProviderDialogOpen] = useState(false);
  const [formVersion, setFormVersion] = useState(0);
  const [rotating, setRotating] = useState(false);
  const [probe, setProbe] = useState<Record<string, JsonRecord>>({});
  const [rotateId, setRotateId] = useState("");
  const [rotateRef, setRotateRef] = useState("");
  const [rotateError, setRotateError] = useState("");
  const [confirmAction, setConfirmAction] = useState<{ id: string; kind: "clear" | "disable" | "delete" }>();
  const load = () => {
    setError("");
    if (isAdmin) api.knowledgeEngine().then((value) => { setEngine(asRecord(value)); setEngineError(""); }).catch((err) => setEngineError(errText(err, "Unable to load engine status")));
    Promise.all([api.knowledgeManagedProviders(), api.knowledgeManagedProvidersReindex(), isAdmin ? api.knowledgeConnections() : undefined])
      .then(([p, r, c]) => { setProviders(records(p.providers)); setJobs(records(r.jobs)); setConnections(c?.connections ?? []); })
      .catch((err) => setError(errText(err, "Unable to load managed providers")));
  };
  useEffect(() => { load(); }, []);
  const run = async <T,>(task: () => Promise<T>, ok: string) => { setError(""); setNotice(""); try { await task(); setProbe({}); setNotice(ok); load(); } catch (err) { setError(errText(err, "Provider operation failed")); } };
  const test = async (id: string) => { setError(""); try { const { report } = await api.knowledgeManagedProviderTest(id); setProbe((current) => ({ ...current, [id]: asRecord(report) })); load(); } catch (err) { setError(errText(err, "Provider probe failed")); } };
  if (error && !providers) return <StatePanel state="error" message={error} onRetry={load} />;
  if (!providers) return <StatePanel state="loading" message="Loading managed providers…" />;
  const modelName = (id: string) => {
    const provider = providers.find(p => p.id === id);
    return provider ? modelLabel(provider) : id || "not selected";
  };
  const deletingSharedModel = !!providers.find(p => p.id === confirmAction?.id)?.connectionId;
  return <div className="knowledge-integrated-surface space-y-4">
    {isAdmin && <ProviderConnections connections={connections} providers={providers} reload={load}/>}
    {isAdmin && <section className={cardClass} aria-label="Knowledge engine">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-medium text-fg">Knowledge engine</h3>
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" disabled={!engine || engine.phase === "not_installed"} onClick={() => { setEngineSelection({}); setEngineError(""); setEngineDialogOpen(true); }}>Model connections</Button>
          <StatusBadge value={engine?.phase ?? "loading"} />
        </div>
      </div>
      {engine && <p className="mt-2 break-words text-xs text-subtle">Version {engine.version ?? "not installed"} · Embedding {modelName(engine.embeddingProviderId)} · Wiki {modelName(engine.wikiProviderId)} · Rerank {modelName(engine.rerankProviderId)}</p>}
      {engine?.phase==="not_installed" && <p className="mt-3 text-sm text-sun">The Relay deployment has not installed the knowledge engine yet.</p>}
      {!engineDialogOpen && <Err message={engineError} />}
    </section>}
    {isAdmin && <section className={cardClass + " model-defaults"}><IntakeDefaults providers={providers} connections={connections} reload={load}/></section>}
    <section className={cardClass}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2"><ServerCog size={16} className="text-iris" /><h3 className="font-medium text-fg">Configured models</h3></div>
        {isAdmin && <Button variant="ghost" size="sm" onClick={() => { setEditing(undefined); setFormVersion((n) => n + 1); setProviderDialogOpen(true); }}>Configure standalone model</Button>}
      </div>
      <p className="mt-1 text-xs text-muted">Each model is tested separately for its purpose.</p>
      <div className="mt-3 divide-y divide-white/10">
        {providers.length === 0 && <p className="py-3 text-sm text-muted">Model assignments will appear here after testing.</p>}
        {providers.map((provider) => <div key={provider.id} className="py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="break-all text-sm text-fg" title={provider.id}>{modelLabel(provider)}</p>
              <p className="text-xs text-muted">{provider.kind === "candidate_llm" ? "Memory extraction" : provider.kind === "vision_llm" ? "Image descriptions (Vision)" : provider.kind} — index v{provider.indexVersion} — {provider.tokenConfigured ? "token configured" : "no token configured"}{provider.dimensions ? ` — ${provider.dimensions}d` : ""}{provider.lastTestAt ? ` — tested ${formatDate(provider.lastTestAt)}` : ""}{provider.lastErrorCode ? ` — last error ${provider.lastErrorCode}` : ""}</p>
            </div>
            <div className="flex items-center gap-2">
              {provider.reindexRequired && <Badge tone="amber">reindex pending</Badge>}
              <StatusBadge value={provider.status} />
            </div>
          </div>
          {isAdmin && <div className="mt-2 flex flex-wrap items-center gap-2">
            {provider.connectionId && provider.status === "disabled"
              ? <button className={btnGhost} onClick={() => run(() => api.knowledgePrepareModel(provider.connectionId!, provider.kind, provider.modelId, provider.id), "Model tested and enabled.")}>Test and enable</button>
              : <button className={btnGhost} onClick={() => test(provider.id)}>Test</button>}
            {!provider.connectionId && <>
            <button className={btnGhost} onClick={() => { setEditing({ id: provider.id, kind: provider.kind as "embedding" | "rerank" | "wiki_llm" | "candidate_llm" | "vision_llm", provider: provider.provider, baseUrl: provider.baseUrl, modelId: "" }); setFormVersion((n) => n + 1); setProviderDialogOpen(true); }}>Edit configuration</button>
            <button className={btnGhost} onClick={() => { setRotateId(provider.id); setRotateRef(""); setRotateError(""); }}><KeyRound size={12} /> Replace token</button>
            <button className={btnDanger} disabled={!provider.tokenConfigured || rotating} onClick={() => setConfirmAction({ id: provider.id, kind: "clear" })}>Clear token</button>
            </>}
            <button className={btnDanger} disabled={provider.status === "disabled"} onClick={() => setConfirmAction({ id: provider.id, kind: "disable" })}>Disable</button>
            <button className={btnDanger} onClick={() => setConfirmAction({ id: provider.id, kind: "delete" })}>{provider.connectionId ? "Remove model" : "Delete provider"}</button>
          </div>}
          {probe[provider.id] && <p className={`mt-2 text-xs ${probe[provider.id].ok ? "text-mint" : "text-coral"}`}>Probe {probe[provider.id].ok ? `ok — ${probe[provider.id].latencyMs ?? "?"}ms — HTTP ${probe[provider.id].httpStatus ?? "?"}` : `failed — ${probe[provider.id].errorCode ?? "unknown"}`}</p>}
        </div>)}
      </div>
    </section>
    {isAdmin && <ProviderSetupForm key={formVersion} open={providerDialogOpen} initial={editing} onClose={() => { setProviderDialogOpen(false); setEditing(undefined); }} onSaved={(dimensions: number | undefined) => { setProviderDialogOpen(false); setEditing(undefined); setFormVersion((n) => n + 1); toast.success("Provider tested and saved." + (dimensions ? " Detected " + dimensions + " dimensions." : "")); load(); }} />}
    {isAdmin && <Dialog
      open={engineDialogOpen}
      busy={engineBusy}
      onClose={() => { setEngineDialogOpen(false); setEngineError(""); }}
      title="Knowledge engine model connections"
      description="Search by provider or model. New selections are tested with synthetic data before applying. API charges may apply."
      className="model-assignments"
      footer={<>
        <Button type="button" variant="ghost" disabled={engineBusy} onClick={() => { setEngineDialogOpen(false); setEngineError(""); }}>Cancel</Button>
        <Button type="submit" form="engine-connections-form" variant="primary" loading={engineBusy} disabled={engine?.phase === "not_installed"}>Apply model connections</Button>
      </>}
    >
      <form
        id="engine-connections-form"
        className="space-y-4"
        onSubmit={async (event) => {
          event.preventDefault();
          if (engineBusy) return;
          setEngineBusy(true); setEngineError("");
          try {
            const ids: Record<string, string> = {};
            for (const {kind, key, choices} of assignments) {
              const choice = engineSelection[key] ?? selectedModel(choices, engine?.[key]);
              if (choice) ids[key] = await resolveModel(choices, choice, kind, api.knowledgePrepareModel);
            }
            setEngine(asRecord(await api.knowledgeEngineInitialize(ids)));
            setEngineDialogOpen(false);
            load();
            toast.success("Model connections applied.");
          } catch (err) { setEngineError(errText(err, "Engine connection failed")); }
          finally { setEngineBusy(false); }
        }}
      >
        {assignments.map(({key, label, choices}) => (
          <Combobox key={key} label={label} disabled={engineBusy}
            value={engineSelection[key] ?? selectedModel(choices, engine?.[key])}
            onChange={choice => setEngineSelection(value => ({ ...value, [key]: choice }))}
            options={[{value:"", label:choices.some(c => c.connectionId) ? "Keep current assignment" : "Use current or sole configured model"}, ...choices]}/>
        ))}
        {engine?.embeddingProviderId && engineSelection.embeddingProviderId &&
          engineSelection.embeddingProviderId !== selectedModel(assignments[0]?.choices ?? [], engine.embeddingProviderId) &&
          <p className="text-sm text-sun">Changing the embedding provider or model uses a separate index. Documents may need reindexing.</p>}
        <Err message={engineError} />
      </form>
    </Dialog>}
    {isAdmin && <Dialog
      open={Boolean(rotateId)}
      busy={rotating}
      dirty={Boolean(rotateRef)}
      onClose={() => { setRotateId(""); setRotateRef(""); setRotateError(""); }}
      title={`Replace token · ${rotateId}`}
      description="The replacement token is verified against the provider before saving."
      footer={<>
        <Button type="button" variant="ghost" disabled={rotating} onClick={() => { setRotateId(""); setRotateRef(""); setRotateError(""); }}>Cancel</Button>
        <Button type="submit" form="replace-provider-token-form" variant="primary" loading={rotating} disabled={!rotateRef.trim()}>Test and replace</Button>
      </>}
    >
      <form
        id="replace-provider-token-form"
        className="space-y-4"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!rotateId || !rotateRef.trim() || rotating) return;
          setRotating(true); setRotateError("");
          try {
            await api.knowledgeProviderToken(rotateId, rotateRef.trim());
            setRotateId(""); setRotateRef(""); setProbe({});
            toast.success("Token tested and replaced.");
            load();
          } catch (err) { setRotateError(errText(err, "Provider token replacement failed")); }
          finally { setRotating(false); }
        }}
      >
        <Field label="Replacement token" required>
          <Input type="password" autoFocus autoComplete="new-password" disabled={rotating} value={rotateRef} onChange={(event) => setRotateRef(event.target.value)} placeholder="Enter new gateway token" />
        </Field>
        {rotateError && <p role="alert" className="text-sm text-coral">{rotateError}</p>}
      </form>
    </Dialog>}
    <section className={cardClass}>
      <h3 className="font-medium text-fg">Pending reindex</h3>
      <div className="mt-3 divide-y divide-white/10">
        {jobs.length === 0 && <p className="py-2 text-sm text-muted">No pending reindex jobs.</p>}
        {jobs.map((entry) => <div key={entry.job.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
          <div>
            <p className="text-sm text-fg">{text(entry.provider)}: {entry.job.fromModelId ?? "?"} → {entry.job.toModelId} (index v{entry.job.indexVersion})</p>
            <p className="text-xs text-muted">{entry.job.id} — {formatDate(entry.job.createdAt)}{entry.job.errorCode ? ` — ${entry.job.errorCode}` : ""}</p>
          </div>
          <div className="flex items-center gap-2">
            <StatusBadge value={entry.job.status} />
            {isAdmin && entry.job.status !== "completed" && <button className={btnGhost} onClick={() => run(() => api.knowledgeManagedProviderReindexComplete(entry.job.id), "Reindex job completed.")}>Mark complete</button>}
          </div>
        </div>)}
      </div>
    </section>
    {notice && <p className="rounded-md border border-mint/40 bg-mint/10 p-3 text-sm text-mint">{notice}</p>}
    <Err message={providers ? error : ""} />
    <ConfirmDialog
      open={Boolean(confirmAction)}
      onClose={() => setConfirmAction(undefined)}
      title={confirmAction?.kind === "clear" ? "Clear provider token" : confirmAction?.kind === "delete" ? (deletingSharedModel ? "Remove model" : "Delete provider") : "Disable model"}
      description={confirmAction?.kind === "delete" ? (deletingSharedModel ? "Removes this model for this purpose. The provider connection and shared token are kept." : "This removes the provider configuration and encrypted token. Active bindings cannot be deleted.") : "This action is recorded in the audit log."}
      confirmLabel={confirmAction?.kind === "clear" ? "Clear token" : confirmAction?.kind === "delete" ? "Remove" : "Disable"}
      tone="danger"
      requireReason
      onConfirm={async () => {
        if (!confirmAction) return;
        const action = confirmAction;
        setConfirmAction(undefined);
        const task = action.kind === "clear"
          ? () => api.knowledgeProviderToken(action.id, null)
          : action.kind === "delete"
            ? () => api.knowledgeManagedProviderDelete(action.id)
            : () => api.knowledgeManagedProviderDisable(action.id);
        const message = action.kind === "clear" ? "Token cleared; provider disabled." : action.kind === "delete" ? "Model configuration removed." : "Model disabled.";
        await run(async () => { await task(); }, message);
      }}
    />
  </div>;
}

const INSIGHT_STATUSES = ["draft", "accepted", "edited", "rejected"] as const;
const INSIGHT_KINDS = ["fact", "decision", "case", "pattern"] as const;
const PAGE_LIMIT = 20;

function CandidatesPane({ isAdmin }: { isAdmin: boolean }) {
  const [status, setStatus] = useState("");
  const [offset, setOffset] = useState(0);
  const [insights, setInsights] = useState<JsonRecord[]>();
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<JsonRecord>();
  const [history, setHistory] = useState<JsonRecord[]>([]);
  const [edit, setEdit] = useState<{ statement: string; kind: string }>({ statement: "", kind: "" });
  const [promoteTarget, setPromoteTarget] = useState<"fact" | "decision" | "case" | "pattern">("fact");
  const [promoteTitle, setPromoteTitle] = useState("");
  const load = (nextOffset = offset) => {
    setError("");
    api.knowledgeCandidateInsights(undefined, { status: status || undefined, limit: PAGE_LIMIT, offset: nextOffset })
      .then((result) => setInsights(records(result.insights)))
      .catch((err) => { setInsights([]); setError(errText(err, "Unable to load Candidate Insights")); });
  };
  useEffect(() => { setOffset(0); setSelected(undefined); load(0); }, [status]);
  const openDetail = async (id: string) => {
    setError("");
    try {
      const [insightResult, detail] = await Promise.all([api.knowledgeCandidateInsight(id), api.knowledgeCandidateInsightHistory(id)]);
      const insight = asRecord(insightResult.insight);
      const session = insightResult.sourceSession ? asRecord(insightResult.sourceSession) : asRecord((await api.knowledgeSession(insight.workSessionId)).session);
      setSelected({ ...insight, sourceEnvironment: insight.sourceScope?.environment ?? session.environment, sessionUpdatedAt: session.updatedAt, currentSessionScope: { projectId: session.projectId, environment: session.environment, sampleManagerVersion: session.intent?.sampleManagerVersion, solution: session.intent?.solution, module: session.intent?.module } }); setHistory(records(detail.history));
      setEdit({ statement: insight.statement ?? "", kind: insight.kind ?? INSIGHT_KINDS[0] });
    } catch (err) { setError(errText(err, "Unable to load Candidate Insight")); }
  };
  const refresh = async (insight: JsonRecord) => { setSelected({ ...insight, sourceEnvironment: text(insight.sourceScope?.environment ?? selected?.sourceEnvironment), sessionUpdatedAt: text(selected?.sessionUpdatedAt), currentSessionScope: selected?.currentSessionScope ?? { projectId: insight.projectId, environment: text(insight.environment), sampleManagerVersion: "", solution: "", module: "" } }); const detail = await api.knowledgeCandidateInsightHistory(insight.id); setHistory(records(detail.history)); load(); };
  return <div className="knowledge-integrated-surface space-y-4">
    <section className={cardClass}>
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="font-medium text-fg">Candidate drafts</h3>
        <select className={inputClass} value={status} onChange={(event) => setStatus(event.target.value)}>
          <option value="">All statuses</option>
          {INSIGHT_STATUSES.map((value) => <option key={value} value={value}>{value}</option>)}
        </select>
        <button className={btnGhost} onClick={() => load()}><RefreshCw size={13} /> Refresh</button>
      </div>
      <Err message={error} />
      {!insights ? <StatePanel state="loading" message="Loading Candidate Insights…" /> : <>
        <div className="mt-3 divide-y divide-white/10">
          {insights.length === 0 && <p className="py-3 text-sm text-muted">No Candidate Insights in this scope.</p>}
          {insights.map((insight) => <button key={insight.id} onClick={() => openDetail(insight.id)} className="flex w-full flex-wrap items-center justify-between gap-3 py-2.5 text-left">
            <div className="min-w-0">
              <p className="truncate text-sm text-fg">{insight.statement}</p>
              <p className="text-xs text-muted">{insight.id} — session {insight.workSessionId} — {formatDate(insight.updatedAt)}{insight.confidence != null ? ` — confidence ${Number(insight.confidence).toFixed(2)}` : ""}</p>
            </div>
            <span className="flex items-center gap-2"><Badge tone="blue">{insight.kind}</Badge><StatusBadge value={insight.status} /></span>
          </button>)}
        </div>
        <Pager offset={offset} limit={PAGE_LIMIT} count={insights.length} onPage={(next) => { setOffset(next); load(next); }} />
      </>}
    </section>
    {selected && <section className={cardClass}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-medium text-fg">{selected.id}</h3>
          <p className="mt-1 text-sm leading-6 text-fg">{selected.statement}</p>
          {selected.whyProposed && <p className="mt-1 text-xs text-muted">Why proposed: {selected.whyProposed}</p>}
          <p className="mt-2 text-xs text-muted">generated by {selected.generatedBy}{selected.fallbackReason ? ` — fallback: ${selected.fallbackReason}` : ""} — evidence refs: {(selected.evidenceRefs ?? []).length}</p>
          <div className="mt-3 flex flex-wrap gap-2">{(selected.evidenceRefs ?? []).map((id: string, index: number) => <Link key={id} className={btnGhost} to={withKnowledgeScope(`/knowledge/evidence?document=${encodeURIComponent(id)}`, { projectId: String(selected.projectId), environment: text(selected.sourceEnvironment) })}>View evidence {index + 1}</Link>)}</div>
          {selected.promotion && <p className="mt-3 text-sm text-mint">Promoted to {selected.promotion.target}{selected.promotion.targetId && <> — <Link className="underline" to={withKnowledgeScope(`/knowledge/confirmed-memory?memory=${encodeURIComponent(selected.promotion.targetId)}`, { projectId: String(selected.projectId), environment: text(selected.sourceEnvironment) })}>Open Memory</Link></>}</p>}
        </div>
        <StatusBadge value={selected.status} />
      </div>
      {selected.scopeReviewRequired && <div className="mt-4 rounded-md border border-sun/40 bg-sun/10 p-3 text-sm text-sun">
        <p>This record needs a source scope review before it can be promoted or reused by default.</p>
        <p className="mt-2 text-xs">Current Session: Project {selected.currentSessionScope?.projectId} — Environment {selected.currentSessionScope?.environment ?? "unspecified"} — Version {selected.currentSessionScope?.sampleManagerVersion ?? "unspecified"} — Solution {selected.currentSessionScope?.solution ?? "unspecified"} — Module {selected.currentSessionScope?.module ?? "unspecified"}</p>
        {isAdmin && selected.status !== "rejected" && <div className="mt-3 flex flex-wrap gap-2"><ReasonAction label="Review current Session scope" onRun={async (reason) => { await refresh(asRecord((await api.knowledgeCandidateInsightReviewScope(selected.id, reason, selected.sessionUpdatedAt)).insight)); }} /><button className={btnGhost} onClick={() => openDetail(selected.id)}>Reload scope</button></div>}
        <p className="mt-2 text-xs">{selected.status === "rejected" ? "This Candidate was rejected. Compile and review a new Candidate to reuse the evidence." : "Reviewing restores any existing Case to this scope for retrieval. Its content, evidence and lifecycle remain unchanged."}</p>
      </div>}
      {isAdmin && <div className="mt-4 space-y-3 border-t border-white/10 pt-3">
        {(selected.status === "draft" || selected.status === "edited") && <>
          <div className="grid gap-2 sm:grid-cols-[1fr_180px]">
            <textarea className="min-h-16 rounded-md border border-white/10 bg-[var(--field)] px-3 py-2 text-sm text-fg outline-none focus:border-mint" value={edit.statement} onChange={(event) => setEdit({ ...edit, statement: event.target.value })} placeholder="Edited statement" />
            <select className={inputClass} value={edit.kind} onChange={(event) => setEdit({ ...edit, kind: event.target.value })}>{INSIGHT_KINDS.map((kind) => <option key={kind} value={kind}>{kind}</option>)}</select>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <ReasonAction label="Save edit" onRun={async (reason) => refresh(asRecord((await api.knowledgeCandidateInsightEdit(selected.id, { statement: edit.statement, kind: edit.kind }, reason)).insight))} />
            <ReasonAction label="Confirm" onRun={async (reason) => refresh(asRecord((await api.knowledgeCandidateInsightConfirm(selected.id, reason)).insight))} />
            <ReasonAction label="Reject" tone="danger" onRun={async (reason) => refresh(asRecord((await api.knowledgeCandidateInsightReject(selected.id, reason)).insight))} />
          </div>
        </>}
        {selected.status === "accepted" && !selected.promotion && !selected.scopeReviewRequired && <div className="flex flex-wrap items-center gap-2">
          <select className={inputClass} value={promoteTarget} onChange={(event) => setPromoteTarget(event.target.value as "fact" | "decision" | "case" | "pattern")}><option value="fact">fact</option><option value="decision">decision</option><option value="case">case</option><option value="pattern">pattern</option></select>
          <input className={`${inputClass} w-56`} placeholder="Promotion title (optional)" value={promoteTitle} onChange={(event) => setPromoteTitle(event.target.value)} />
          <ReasonAction label="Promote" onRun={async (reason) => { const result = await api.knowledgeCandidateInsightPromote(selected.id, { target: promoteTarget, reason, title: promoteTitle.trim() || undefined }); const promotion = asRecord(result.promotion); await refresh({ ...selected, promotion: { target: text(promotion.target), targetId: text(promotion.targetId) } }); }} />
        </div>}
      </div>}
      <div className="mt-4 border-t border-white/10 pt-3">
        <p className="text-xs  text-muted">Review history</p>
        <ul className="mt-2 space-y-1.5">
          {history.length === 0 && <li className="text-xs text-muted">No review actions yet.</li>}
          {history.map((record) => <li key={record.id} className="text-xs text-subtle"><Badge tone={record.action === "reject" ? "rose" : record.action === "confirm" || record.action === "promote" ? "green" : "gray"}>{record.action}</Badge> <span className="ml-1 text-muted">{formatDate(record.createdAt)} — reviewer {record.reviewerId}</span> — {record.reason}</li>)}
        </ul>
      </div>
    </section>}
  </div>;
}

const WIKI_STATUSES = ["draft", "published", "deprecated"] as const;

function useKnowledgeScope(): KnowledgeScope {
  return {};
}

function slugHeading(value: string) {
  return value.replace(/[`*_~]/g, "").trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s+/g, "-");
}

function markdownHeadings(source: string) {
  return source.split(/\r?\n/).flatMap((line) => {
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    return match ? [{ level: match[1].length, title: match[2].replace(/#+\s*$/, "").trim(), id: slugHeading(match[2]) }] : [];
  });
}

function wikiSections(page: JsonRecord) {
  const sections = [...records(page.sections), ...records(page.differences).map((difference) => ({ ...difference, kind: "difference" }))];
  return sections.map((section) => ({
    ...section,
    title: text(section.title, text(asRecord(section).key, "Section")),
    kind: text(section.kind, "common") as "common" | "version" | "difference",
    productVersion: text(section.productVersion),
    citations: records(section.citations),
  }));
}

function WikiPageSources({ sources, scope }: { sources: WikiPageSource[]; scope: KnowledgeScope }) {
  if (!sources.length) return <p className="mt-2 text-xs text-sun">No source citation is attached to this page.</p>;
  return <ul className="mt-3 grid gap-2 sm:grid-cols-2">
    {sources.map(({ citation, sectionTitles }, index) => {
      const id = text(citation.documentId);
      return <li key={`${id}-${text(citation.externalDocumentId)}-${index}`} className="border-l-2 border-iris/60 pl-3 text-xs text-subtle">
        {id ? <Link className="font-medium text-iris underline underline-offset-2" to={withKnowledgeScope(`/knowledge/product-docs?document=${encodeURIComponent(id)}`, scope)}>{text(citation.title, "Open source document")}</Link> : <span className="font-medium text-fg">{text(citation.title, "Source document")}</span>}
        <p className="mt-1">{citation.productVersion ? `Version ${text(citation.productVersion)}` : "Version unspecified"}{citation.sourceLocator ? ` · ${text(citation.sourceLocator)}` : ""}</p>
        {Array.isArray(citation.chunkIds) && citation.chunkIds.length > 0 && <p className="mt-1 text-muted">{citation.chunkIds.length} source chunk{citation.chunkIds.length === 1 ? "" : "s"}</p>}
        {sectionTitles.length > 0 && <p className="mt-1 text-muted">Used in: {sectionTitles.join(" · ")}</p>}
      </li>;
    })}
  </ul>;
}

function wikiPageLabel(page: WikiDirectoryPage): string {
  return text(page.title, text(page.pageKey, text(page.id, "Untitled topic")));
}
type WikiNavigationNode = {
  key: string;
  path: string[];
  label: string;
  count: number;
  pageCount: number;
  hasChildren: boolean;
};

type WikiNavigationLevel = {
  path: string[];
  nodes: WikiNavigationNode[];
  pages: JsonRecord[];
  total: number;
  descendantTotal: number;
  versions: string[];
  limit: number;
  offset: number;
  search?: boolean;
  loading?: boolean;
  error?: string;
};

function TopicBook({ path }: { path: string }) {
  const tint = Array.from(path).reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) >>> 0, 0) % 7;
  return <span className="topic-book" data-tint={tint} aria-hidden="true"><span /></span>;
}

function WikiOutlinePage({ page, selectedId, onOpen, showContext }: {
  page: WikiDirectoryPage; selectedId?: string; onOpen: (page: WikiDirectoryPage) => void; showContext?: boolean;
}) {
  const selected = isWikiPageSelected(page, selectedId);
  const context = text(page.directoryContext, text(page.directoryPath));
  const status = text(page.status, "draft");
  const label = wikiPageLabel(page);
  return <button type="button" aria-current={selected ? "page" : undefined} onClick={() => onOpen(page)}
    className="wiki-tree-page" title={[label, context, status].filter(Boolean).join(" · ")}>
    <FileText size={16} aria-hidden="true" />
    <span className="wiki-tree-page-copy">
      <span className="wiki-tree-label">{label}</span>
      {showContext && context && <span className="wiki-tree-context">{context}</span>}
    </span>
    <span className="wiki-tree-status" data-status={status}>{status}</span>
  </button>;
}

type OutlineActions = {
  onOpenPage: (page: WikiDirectoryPage) => void;
  onOpenTopic: (path: string) => void;
  onMore: (path: string) => void;
};

function MoreArticles({ level, onMore }: { level: WikiNavigationLevel; onMore: (path: string) => void }) {
  if (level.pages.length >= level.total) return null;
  return <button type="button" className="wiki-more" disabled={level.loading} onClick={() => onMore(level.path.join("/"))}>
    {level.loading ? "Loading…" : "Show more articles"}
  </button>;
}

function WikiOutline({ level, depth = 0, ...actions }: OutlineActions & {
  depth?: number; level?: WikiNavigationLevel; levels: Map<string, WikiNavigationLevel>; expanded: Set<string>;
  selectedId?: string; selectedTopic: string; onToggle: (path: string) => void;
}) {
  const { selectedId, selectedTopic, levels, expanded, onToggle, onOpenPage, onOpenTopic, onMore } = actions;
  if (!level || (level.loading && !level.pages.length && !level.nodes.length)) return <p role="status" className="wiki-directory-empty">Loading topics…</p>;
  if (level.error) return <p role="alert" className="wiki-directory-empty text-coral">{level.error}</p>;
  return <div className="wiki-directory-tree" data-nested={depth > 0 && depth <= 4}>
    {level.nodes.map(node => {
      const open = expanded.has(node.key);
      const active = selectedTopic === node.key;
      return <div key={node.key}>
        <div className="wiki-outline-topic-row">
          {node.hasChildren || node.pageCount > 0
            ? <button type="button" className="wiki-outline-toggle" aria-label={(open ? "Collapse " : "Expand ") + node.label}
                aria-expanded={open} onClick={() => onToggle(node.key)}><ChevronRight size={15} aria-hidden="true" /></button>
            : <span className="wiki-outline-spacer" />}
          <button type="button" onClick={() => onOpenTopic(node.key)} className="wiki-outline-topic-link"
            aria-current={active ? "page" : undefined} title={node.path.join(" / ")}>
            <TopicBook path={node.key} />
            <span className="wiki-tree-label">{node.label}</span>
            <span className="wiki-tree-count">{node.count}</span>
          </button>
        </div>
        {open && <WikiOutline {...actions} level={levels.get(node.key)} depth={depth + 1} />}
      </div>;
    })}
    {level.pages.map(page => <WikiOutlinePage key={wikiPageId(page)} page={page} selectedId={selectedId} onOpen={onOpenPage} showContext={level.search} />)}
    <MoreArticles level={level} onMore={onMore} />
    {!level.nodes.length && !level.pages.length && <p className="wiki-directory-empty">No matching articles.</p>}
  </div>;
}

function WikiTopicLanding({ path, level, onOpenPage, onOpenTopic, onMore }: OutlineActions & { path: string; level?: WikiNavigationLevel }) {
  const label = path.split("/").filter(Boolean).at(-1);
  const articles = level?.descendantTotal ?? 0;
  return <section className="wiki-topic-landing" aria-labelledby="wiki-topic-landing-title">
    <h2 id="wiki-topic-landing-title">{label || (level?.search ? "Search results" : "Topic library")}</h2>
    {!level || (level.loading && !articles) ? <p role="status">Loading topics…</p>
      : level.error ? <p role="alert">{level.error}</p>
      : articles ? <p>{articles.toLocaleString()} {articles === 1 ? "article" : "articles"}{level.nodes.length ? " across " + level.nodes.length + (level.nodes.length === 1 ? " topic" : " topics") : ""}</p>
      : <div className="wiki-reader-empty"><BookOpen size={36} aria-hidden="true" /><p>No articles here yet. Try another topic or adjust the filters.</p></div>}
    {level?.nodes.length ? <div className="wiki-topic-landing-grid">{level.nodes.map(node =>
      <button key={node.key} type="button" onClick={() => onOpenTopic(node.key)} className="wiki-topic-landing-item">
        <TopicBook path={node.key} />
        <span><strong>{node.label}</strong><small>{node.count} {node.count === 1 ? "article" : "articles"}</small></span>
        <ChevronRight size={16} aria-hidden="true" />
      </button>)}</div> : null}
    {level?.pages.length ? <div className="wiki-topic-landing-pages">
      <h3>Articles</h3>
      {level.pages.map(page => <WikiOutlinePage key={wikiPageId(page)} page={page} onOpen={onOpenPage} showContext />)}
      <MoreArticles level={level} onMore={onMore} />
    </div> : null}
  </section>;
}

function wikiDirectoryLabels(page: WikiDirectoryPage): string[] {
  const raw = text(page.directoryPath);
  const labels = raw.split(/[\\/]+/).map((part) => part.trim()).filter(Boolean);
  if (labels.length > 0) {
    return labels[labels.length - 1].toLocaleLowerCase() === wikiPageLabel(page).toLocaleLowerCase() ? labels.slice(0, -1) : labels;
  }
  return [text(page.solution), text(page.module)].filter((label) => label && label.toLocaleLowerCase() !== "unassigned");
}


function wikiPageId(page: WikiDirectoryPage): string {
  return text(page.id, text(page.pageKey, wikiPageLabel(page)));
}

function isWikiPageSelected(page: WikiDirectoryPage, selectedId?: string): boolean {
  return Boolean(selectedId) && (wikiPageId(page) === selectedId || text(page.pageKey) === selectedId);
}



function WikiDetail({ page, scope, isAdmin, onRefresh }: { page: JsonRecord; scope: KnowledgeScope; isAdmin: boolean; onRefresh: (updated: JsonRecord) => Promise<void> }) {
  const toast = useToast();
  const sections = wikiSections(page);
  const pageCitations = records(page.citations);
  const pageSources = mergeWikiPageSources(sections, pageCitations);
  const directoryLabels = wikiDirectoryLabels(page);
  const versions = [...new Set([...strings(page.supportedVersions), ...sections.filter((section) => section.kind === "version" && section.productVersion).map((section) => section.productVersion)])];
  const [version, setVersion] = useState("");
  const [view, setView] = useState<"all" | "common" | "differences">("all");
  const [editBody, setEditBody] = useState({ title: text(page.title), body: text(page.body) });
  const [editReason, setEditReason] = useState("");
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState("");
  const [editOpen, setEditOpen] = useState(false);
  const [wikiActionConfirm, setWikiActionConfirm] = useState<"publish" | "deprecate" | null>(null);
  const [revisions, setRevisions] = useState<JsonRecord[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [selectedRevision, setSelectedRevision] = useState<number | null>(null);
  const [revisionDiffMode, setRevisionDiffMode] = useState<"incremental" | "cumulative" | "snapshot">("incremental");
  const [diff, setDiff] = useState("");
  const [diffLoading, setDiffLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const selectedVersion = version;
  const pageRevision = Number(page.currentRevision);
  const currentRevision = Number.isFinite(pageRevision) && pageRevision > 0 ? pageRevision : Math.max(0, ...revisions.map((revision) => Number(revision.revision) || 0));
  useEffect(() => {
    let active = true;
    setVersion("");
    setEditBody({ title: text(page.title), body: text(page.body) });
    setEditReason("");
    setEditError("");
    setEditOpen(false);
    setWikiActionConfirm(null);
    setDiff("");
    setError("");
    setSelectedRevision(currentRevision || null);
    api.knowledgeWikiRevisions(text(page.id), scope).then((result) => {
      if (active) setRevisions(records(result.revisions));
    }).catch((err) => { if (active) setError(errText(err, "Unable to load revision history")); });
    return () => { active = false; };
  }, [page.id, page.currentRevision, scope.projectId, scope.environment]);
  useEffect(() => {
    let active = true;
    const selected = selectedRevision ?? currentRevision;
    if (!historyOpen || revisionDiffMode === "snapshot" || selected < 1 || currentRevision < 1) {
      setDiff("");
      setDiffLoading(false);
      return () => { active = false; };
    }
    const fromRevision = revisionDiffMode === "cumulative" ? selected : selected - 1;
    const toRevision = revisionDiffMode === "cumulative" ? currentRevision : selected;
    if (fromRevision < 1 || toRevision <= fromRevision) {
      setDiff("");
      setDiffLoading(false);
      return () => { active = false; };
    }
    setDiffLoading(true);
    api.knowledgeWikiDiff(text(page.id), fromRevision, toRevision, scope).then((result) => {
      if (active) setDiff(text(result.diff));
    }).catch((err) => {
      if (active) setError(errText(err, "Unable to compute revision diff"));
    }).finally(() => {
      if (active) setDiffLoading(false);
    });
    return () => { active = false; };
  }, [historyOpen, selectedRevision, revisionDiffMode, currentRevision, page.id, scope.projectId, scope.environment]);
  const run = async (task: () => Promise<JsonRecord>, ok: string): Promise<boolean> => {
    setError(""); setNotice("");
    try { await onRefresh(await task()); setNotice(ok); return true; } catch (err) { setError(errText(err, "Wiki operation failed")); return false; }
  };
  const visible = sections.filter((section) => {
    if (view === "common") return section.kind === "common";
    if (view === "differences") return section.kind === "difference";
    return section.kind === "common" || section.kind === "difference" || section.kind === "version" && (!selectedVersion || section.productVersion === selectedVersion);
  });
  const headings = visible.length > 0 ? visible.flatMap((section) => markdownHeadings(section.body)) : markdownHeadings(text(page.body));
  const revisionRows = [...revisions];
  if (currentRevision > 0 && !revisionRows.some((revision) => Number(revision.revision) === currentRevision)) {
    revisionRows.push(asRecord({ id: `current-${text(page.id)}`, revision: currentRevision, title: page.title, body: page.body, changeReason: "Current page", createdAt: page.updatedAt }));
  }
  revisionRows.sort((left, right) => Number(right.revision) - Number(left.revision));
  const selectedRevisionRow = revisionRows.find((revision) => Number(revision.revision) === selectedRevision);
  const selectedRevisionBody = selectedRevision === currentRevision ? text(page.body) : text(selectedRevisionRow?.body);
  const openHistory = () => {
    setSelectedRevision(currentRevision || Number(revisionRows[0]?.revision) || null);
    setRevisionDiffMode("incremental");
    setHistoryOpen(true);
  };
  return <section className="wiki-detail-card overflow-hidden" aria-labelledby="wiki-detail-title">
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <p className="wiki-reader-path">{text(page.solution, "Knowledge")} / {text(page.module, "General")}</p>
        <h2 id="wiki-detail-title" className="mt-1 text-xl font-semibold text-fg">{text(page.title, text(page.pageKey, "Wiki page"))}</h2>
        <p className="mt-1 text-xs text-muted">{text(page.pageKey)} · page revision r{currentRevision || "—"} · {text(page.generationStatus, text(page.status, "unknown"))}</p>
        {directoryLabels.length > 0 && <div className="wiki-detail-path" aria-label="Knowledge graph path">
          <Network size={13} aria-hidden="true" />
          {directoryLabels.map((label, index) => <span key={`${label}-${index}`} className="contents"><span className="wiki-detail-path-segment">{label}</span>{index < directoryLabels.length - 1 && <span className="wiki-detail-path-separator" aria-hidden="true">/</span>}</span>)}
        </div>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {isAdmin && page.status !== "deprecated" && <button className={btnGhost} onClick={() => { setEditBody({ title: text(page.title), body: text(page.body) }); setEditReason(""); setEditError(""); setEditOpen(true); }}><Pencil size={13} /> Edit</button>}
        {isAdmin && page.status !== "deprecated" && page.status !== "published" && <button className={btn} onClick={() => setWikiActionConfirm("publish")}>Publish</button>}
        {isAdmin && page.status === "published" && <button className={btnDanger} onClick={() => setWikiActionConfirm("deprecate")}>Deprecate</button>}
        <button className={btnGhost} onClick={openHistory}><History size={13} /> Page history</button>
        <StatusBadge value={text(page.status, "draft")} />
      </div>
    </div>
    <div className="wiki-reader-filters">
      <button className={view === "all" ? btn : btnGhost} onClick={() => setView("all")}>All sections</button>
      <button className={view === "common" ? btn : btnGhost} onClick={() => setView("common")}>Common</button>
      <button className={view === "differences" ? btn : btnGhost} onClick={() => setView("differences")}>Differences</button>
      {versions.length > 0 && <label className="ml-auto flex items-center gap-2 text-xs text-muted"><span>Product version</span><select className={inputClass} value={selectedVersion} onChange={(event) => setVersion(event.target.value)}><option value="">All versions</option>{versions.map((item) => <option key={item} value={item}>{item}</option>)}</select></label>}
    </div>
    <div className="wiki-reader-body">
      <div className="wiki-article-column min-w-0">
        {visible.length > 0 ? <div className="space-y-8">{visible.map((section, index) => {
          const sectionHeadings = markdownHeadings(section.body);
          return <article key={text(section.id, `${section.kind}-${index}`)} id={`wiki-section-${text(section.id, `${section.kind}-${index}`)}`} className="scroll-mt-6">
            <div className="flex flex-wrap items-center gap-2"><h3 className="text-base font-semibold text-fg">{section.title}</h3>{section.kind === "version" && <Badge tone="blue">{section.productVersion}</Badge>}{section.kind === "difference" && <Badge tone="amber">Difference</Badge>}</div>
            <div className="mt-2"><KnowledgeMarkup source={section.body} wikiScope={scope} wikiPageKey={text(page.pageKey)} /></div>
            {sectionHeadings.length > 0 && <div className="sr-only">{sectionHeadings.length} headings</div>}
          </article>;
        })}</div> : <div className="rounded-md border border-white/10 p-4 text-sm text-muted">No sections are available for this view. Showing the rendered page body instead.</div>}
        {visible.length === 0 && <div className="mt-4 rounded-md border border-white/10 bg-black/20 p-4"><KnowledgeMarkup source={text(page.body)} wikiScope={scope} wikiPageKey={text(page.pageKey)} /></div>}
      </div>
      <aside className="wiki-reader-aside lg:sticky lg:top-5 lg:self-start" aria-label="On this page">
        <p className="text-xs font-medium text-muted">On this page</p>
        {headings.length > 0 ? <nav className="mt-2 space-y-1 border-l border-white/10 pl-3">{headings.map((heading, index) => <a key={`${heading.id}-${index}`} href={`#knowledge-content-${heading.id}`} className="block text-xs text-subtle hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-mint" style={{ paddingLeft: `${Math.max(0, heading.level - 1) * 8}px` }}>{heading.title}</a>)}</nav> : <p className="mt-2 text-xs text-muted">No headings in this view.</p>}
      </aside>
    </div>
    {pageSources.length > 0 && <div className="mt-6 border-t border-white/10 pt-4">
      <h3 className="text-sm font-medium text-fg">Page sources</h3>
      <WikiPageSources sources={pageSources} scope={knowledgeItemScope(page, scope)} />
    </div>}
    {notice && <p className="mt-4 rounded-md border border-mint/40 bg-mint/10 p-3 text-sm text-mint">{notice}</p>}
    <Err message={error} />
    <Dialog
      wide
      open={editOpen && isAdmin && page.status !== "deprecated"}
      busy={editBusy}
      dirty={editBody.title !== text(page.title) || editBody.body !== text(page.body) || Boolean(editReason.trim())}
      onClose={() => setEditOpen(false)}
      title="Edit Wiki page"
      description="Changes require an audited reason. The reader remains unchanged until you save."
      footer={<>
        <Button type="button" variant="ghost" disabled={editBusy} onClick={() => setEditOpen(false)}>Cancel</Button>
        <Button type="submit" form="edit-wiki-page-form" variant="primary" loading={editBusy} disabled={!editBody.title.trim() || !editBody.body.trim() || !editReason.trim()}>Save edit</Button>
      </>}
    >
      <form
        id="edit-wiki-page-form"
        className="space-y-4"
        onSubmit={async (event) => {
          event.preventDefault();
          if (editBusy || !editReason.trim()) return;
          setEditBusy(true); setEditError("");
          try {
            const updated = asRecord((await api.knowledgeWikiEdit(text(page.id), { title: editBody.title, body: editBody.body, reason: editReason.trim() }, knowledgeItemScope(page, scope))).page);
            await onRefresh(updated);
            setEditReason("");
            setEditOpen(false);
            toast.success("Wiki page saved.");
          } catch (err) { setEditError(errText(err, "Unable to save Wiki page")); }
          finally { setEditBusy(false); }
        }}
      >
        <Field label="Title" required><Input value={editBody.title} onChange={(event) => setEditBody({ ...editBody, title: event.target.value })} placeholder="Title" required /></Field>
        <Field label="Body" required><Textarea rows={10} value={editBody.body} onChange={(event) => setEditBody({ ...editBody, body: event.target.value })} placeholder="Body" required /></Field>
        <Field label="Audit reason" required><Input value={editReason} onChange={(event) => setEditReason(event.target.value)} placeholder="Describe why this page is being updated" required /></Field>
        {editError && <p role="alert" className="text-sm text-coral">{editError}</p>}
      </form>
    </Dialog>
    <ConfirmDialog
      open={Boolean(wikiActionConfirm)}
      onClose={() => setWikiActionConfirm(null)}
      title={wikiActionConfirm === "deprecate" ? "Deprecate Wiki page" : "Publish Wiki page"}
      description={wikiActionConfirm === "deprecate"
        ? `Deprecate "${text(page.title, text(page.pageKey))}"? It will be marked inactive and remain in revision history.`
        : `Publish "${text(page.title, text(page.pageKey))}"? This makes the current revision visible as published.`}
      confirmLabel={wikiActionConfirm === "deprecate" ? "Deprecate" : "Publish"}
      tone={wikiActionConfirm === "deprecate" ? "danger" : "primary"}
      requireReason
      onConfirm={async (reason) => {
        if (!reason) return;
        const action = wikiActionConfirm;
        if (action === "publish") {
          const updated = asRecord((await api.knowledgeWikiPublish(text(page.id), reason, knowledgeItemScope(page, scope))).page);
          await onRefresh(updated);
          toast.success("Wiki page published.");
        } else if (action === "deprecate") {
          const updated = asRecord((await api.knowledgeWikiDeprecate(text(page.id), reason, knowledgeItemScope(page, scope))).page);
          await onRefresh(updated);
          toast.success("Wiki page deprecated.");
        }
      }}
    />
    <Drawer open={historyOpen} onClose={() => setHistoryOpen(false)} title={`Page history · ${text(page.title, text(page.pageKey, "Wiki page"))}`} description="Each edit appends a revision. Rollback creates a new revision; it never rewrites history.">
      <div className="grid gap-5 lg:grid-cols-[14rem_minmax(0,1fr)]">
        <aside className="min-w-0">
          <p className="text-xs font-medium text-muted">Revisions</p>
          <div className="mt-2 space-y-1">
            {revisionRows.map((revision) => {
              const number = Number(revision.revision);
              const current = number === currentRevision;
              return <button type="button" key={text(revision.id, `revision-${number}`)} onClick={() => { setSelectedRevision(number); setRevisionDiffMode("incremental"); }} className={`w-full rounded-md border p-2.5 text-left ${selectedRevision === number ? "border-mint/60 bg-mint/10" : "border-white/10 hover:border-white/20"}`}>
                <div className="flex items-center justify-between gap-2"><span className="font-mono text-xs text-fg">r{number}</span>{current && <Badge tone="mint">Current</Badge>}</div>
                <p className="mt-1 truncate text-[11px] text-muted">{text(revision.changeReason, current ? "Current page" : "Revision")}</p>
                <p className="mt-1 text-[11px] text-subtle">{formatDate(revision.createdAt)}</p>
              </button>;
            })}
            {revisionRows.length === 0 && <p className="text-xs text-muted">No revision records are available.</p>}
          </div>
        </aside>
        <section className="min-w-0">
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/10 pb-3">
            <div><p className="font-mono text-xs text-iris">r{selectedRevision ?? "—"}{selectedRevision === currentRevision ? " · current" : ""}</p><p className="mt-1 text-xs text-muted">{text(selectedRevisionRow?.changeReason, "Select a revision to inspect")}</p></div>
            <div className="flex flex-wrap gap-1.5">
              <button className={revisionDiffMode === "incremental" ? btn : btnGhost} onClick={() => setRevisionDiffMode("incremental")}><GitCompare size={12} /> Change</button>
              <button className={revisionDiffMode === "cumulative" ? btn : btnGhost} onClick={() => setRevisionDiffMode("cumulative")}>Compare to current</button>
              <button className={revisionDiffMode === "snapshot" ? btn : btnGhost} onClick={() => setRevisionDiffMode("snapshot")}>Snapshot</button>
            </div>
          </div>
          <div className="mt-4">
            {revisionDiffMode === "snapshot" ? <div className="rounded-md border border-white/10 p-3"><KnowledgeMarkup source={selectedRevisionBody} wikiScope={scope} wikiPageKey={text(page.pageKey)} /></div>
              : diffLoading ? <p className="text-sm text-muted">Loading revision diff…</p>
                : selectedRevision === 1 ? <p className="rounded-md border border-white/10 bg-black/10 p-3 text-sm text-muted">This is the initial revision; there is no earlier snapshot to compare.</p>
                  : diff ? <pre className="max-h-[32rem] overflow-auto whitespace-pre-wrap rounded-md border border-white/10 bg-black/20 p-3 font-mono text-xs leading-5 text-fg">{diff}</pre>
                    : <p className="rounded-md border border-white/10 bg-black/10 p-3 text-sm text-muted">No content changes are available for this comparison.</p>}
          </div>
          {isAdmin && selectedRevision !== null && selectedRevision < currentRevision && page.status !== "deprecated" && <div className="mt-5 border-t border-white/10 pt-4"><ReasonAction label={`Rollback to r${selectedRevision}`} tone="danger" onRun={async (reason) => { await run(async () => { const updated = asRecord((await api.knowledgeWikiRollback(text(page.id), selectedRevision, reason, knowledgeItemScope(page, scope))).page); setHistoryOpen(false); return updated; }, `Wiki page rolled back to r${selectedRevision}.`); }} /></div>}
        </section>
      </div>
    </Drawer>
  </section>;
}


export function WikiPane({ isAdmin }: { isAdmin: boolean }) {
  const scope = useKnowledgeScope();
  const [params, setParams] = useSearchParams();
  const selectedPage = params.get("wikiPage");
  const selectedKey = params.get("wikiKey");
  const selectedTopic = params.get("wikiTopic") ?? "";
  const [searchInput, setSearchInput] = useState("");
  const [filters, setFilters] = useState({ search: "", status: "", version: "" });
  const [levels, setLevels] = useState<Map<string, WikiNavigationLevel>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [page, setPage] = useState<JsonRecord>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const toast = useToast();
  const [showCreate, setShowCreate] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState("");
  const [sources, setSources] = useState<JsonRecord[]>([]);
  const [sourceRefs, setSourceRefs] = useState<string[]>([]);
  const [create, setCreate] = useState({ pageKey: "", title: "", body: "", productVersion: "", reason: "" });
  // Expanding one branch must not discard a sibling's pending response.
  const requests = useRef(new Map<string, symbol>());

  const loadLevel = async (path = "", reset = false, previous?: WikiNavigationLevel) => {
    if (reset) requests.current.clear();
    const id = Symbol();
    requests.current.set(path, id);
    const loadingLevel: WikiNavigationLevel = {
      path: path.split("/").filter(Boolean), nodes: [], pages: [], total: 0, descendantTotal: 0, versions: [], limit: 50, offset: 0,
      search: Boolean(filters.search.trim()), loading: true,
    };
    if (reset) {
      setLevels(new Map([[path, loadingLevel]]));
      setExpanded(new Set());
    } else {
      setLevels((current) => new Map(current).set(path, { ...(current.get(path) ?? loadingLevel), loading: true, error: undefined }));
    }
    try {
      const response = asRecord(await api.knowledgeWikiNavigation({
        ...scope, path: path || undefined, search: filters.search.trim() || undefined, status: filters.status || undefined,
        productVersion: filters.version || undefined, limit: 50, offset: previous?.pages.length ?? 0,
      }));
      const value: WikiNavigationLevel = {
        path: Array.isArray(response.path) ? response.path.map((item) => text(item)).filter(Boolean) : path.split("/").filter(Boolean),
        nodes: records(response.nodes).map((node) => ({
          key: text(node.key), path: Array.isArray(node.path) ? node.path.map((item) => text(item)).filter(Boolean) : text(node.key).split("/").filter(Boolean),
          label: text(node.label, "Topic"), count: Number(node.count ?? 0), pageCount: Number(node.pageCount ?? 0), hasChildren: Boolean(node.hasChildren),
        })).filter((node) => node.key),
        pages: [...(previous?.pages ?? []), ...records(response.pages)],
        total: Number(response.total ?? 0),
        descendantTotal: Number(response.descendantTotal ?? response.total ?? 0),
        versions: strings(response.versions),
        limit: Number(response.limit ?? 50),
        offset: Number(response.offset ?? 0),
        search: Boolean(response.search),
      };
      if (id === requests.current.get(path)) setLevels((current) => new Map(current).set(path, value));
    } catch (err) {
      if (id === requests.current.get(path)) setLevels((current) => new Map(current).set(path, { ...loadingLevel, loading: false, error: errText(err, "Unable to load Wiki outline") }));
    }
  };

  useEffect(() => {
    const timer = window.setTimeout(() => setFilters((current) => current.search === searchInput ? current : { ...current, search: searchInput }), 260);
    return () => window.clearTimeout(timer);
  }, [searchInput]);
  useEffect(() => { void loadLevel("", true); }, [scope.projectId, scope.environment, filters.search, filters.status, filters.version]);
  useEffect(() => {
    if (!selectedTopic) return;
    const parts = selectedTopic.split("/").filter(Boolean);
    const paths = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
    setExpanded(current => new Set([...current, ...paths]));
    for (const path of paths) if (!requests.current.has(path)) void loadLevel(path);
  }, [selectedTopic, scope.projectId, scope.environment, filters.search, filters.status, filters.version]);
  useEffect(() => {
    let cancelled = false;
    setError("");
    if (!selectedPage && !selectedKey) { setPage(undefined); return; }
    setPage(undefined);
    (async () => {
      try {
        const data = selectedKey ? await api.knowledgeWikiResolve(selectedKey, scope) : await api.knowledgeWikiPage(selectedPage!, scope);
        const detail = asRecord(data.page);
        if (!cancelled) setPage(detail);
      } catch (err) {
        if (!cancelled) setError(errText(err, "Unable to load Wiki page"));
      }
    })();
    return () => { cancelled = true; };
  }, [selectedPage, selectedKey, scope.projectId, scope.environment]);
  useEffect(() => {
    if (!showCreate) return;
    api.productDocumentsList({ ...scope, status: "published", limit: 100, offset: 0 }).then((data) => setSources(records(data.documents))).catch((err) => setError(errText(err, "Unable to load published sources")));
  }, [showCreate, scope.projectId, scope.environment]);

  const openPage = (item: WikiDirectoryPage) => setParams((current) => {
    const next = new URLSearchParams(current);
    const id = text(item.id), key = text(item.pageKey);
    if (id) { next.set("wikiPage", id); next.delete("wikiKey"); }
    else if (key) { next.set("wikiKey", key); next.delete("wikiPage"); }
    next.delete("wikiTopic");
    return next;
  });
  const closePage = () => setParams((current) => {
    const next = new URLSearchParams(current);
    next.delete("wikiPage"); next.delete("wikiKey"); next.delete("wikiTopic");
    return next;
  });
  const openTopic = (path: string) => {
    setExpanded((current) => new Set(current).add(path));
    if (!levels.has(path) || levels.get(path)?.error) void loadLevel(path);
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set("wikiTopic", path); next.delete("wikiPage"); next.delete("wikiKey");
      return next;
    });
  };
  const toggleTopic = (path: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
    if (!expanded.has(path) && (!levels.has(path) || levels.get(path)?.error)) void loadLevel(path);
  };
  const root = levels.get("");
  const topicLevel = selectedTopic ? levels.get(selectedTopic) : undefined;
  const selectedId = selectedPage ?? selectedKey ?? (page ? wikiPageId(page) : undefined);
  const reading = Boolean(selectedPage || selectedKey || selectedTopic);
  const reader = useRef<HTMLElement>(null);
  useEffect(() => {
    if (reading && reader.current && reader.current.getBoundingClientRect().top < 60) {
      reader.current.scrollIntoView({ block: "start" });
    }
  }, [selectedPage, selectedKey, selectedTopic]);
  const onMore = (path: string) => {
    const level = levels.get(path);
    if (level && !level.loading) void loadLevel(path, false, level);
  };
  const refreshOutline = () => {
    void loadLevel("", true);
    setExpanded(expanded);
    for (const path of expanded) void loadLevel(path);
    if (selectedTopic && !expanded.has(selectedTopic)) void loadLevel(selectedTopic);
  };

  return <div className="wiki-workspace directory-surface" data-reading={reading}>
    <section className="wiki-directory-panel" aria-label="Wiki topic outline">
      <header className="wiki-directory-header">
        <h2><Library size={20} aria-hidden="true" />Wiki</h2>
        <div className="wiki-directory-actions">
          <button aria-label="Refresh Wiki outline" title="Refresh Wiki outline" className="directory-action" disabled={Boolean(root?.loading)} onClick={refreshOutline}>
            <RefreshCw size={16} className={root?.loading ? "animate-spin" : ""} />
          </button>
          {isAdmin && <Link aria-label="Open Wiki generation operations" title="Open Wiki generation operations" className="directory-action" to={withKnowledgeScope("/knowledge/operations/wiki-generation", scope)}><Workflow size={16} /></Link>}
          {isAdmin && <button className={btn} onClick={() => { setCreateError(""); setShowCreate(true); }}><Plus size={15} />New page</button>}
        </div>
      </header>
      <div className="wiki-directory-controls">
        <DirectorySearch label="Search Wiki" busy={Boolean(root?.loading)} placeholder="Search Wiki pages" value={searchInput} onChange={setSearchInput} />
        <div className="wiki-directory-filter-row">
          <select aria-label="Filter by status" className={inputClass} value={filters.status} onChange={(event) => setFilters({ ...filters, status: event.target.value })}><option value="">All statuses</option>{WIKI_STATUSES.map((status) => <option key={status} value={status}>{status}</option>)}</select>
          <select aria-label="Filter by version" className={inputClass} value={filters.version} onChange={(event) => setFilters({ ...filters, version: event.target.value })}><option value="">All versions</option>{(root?.versions ?? []).map((version) => <option key={version} value={version}>{version}</option>)}</select>
        </div>
        <div className="wiki-directory-status">
          <h2>Documentation outline</h2>
          {filters.search || filters.status || filters.version || searchInput
            ? <button type="button" onClick={() => { setSearchInput(""); setFilters({ search: "", status: "", version: "" }); }}>Clear filters</button>
            : expanded.size > 0 && <button type="button" onClick={() => setExpanded(new Set())}>Collapse all</button>}
        </div>
      </div>
      {error && <Err message={error} />}
      {notice && <p className="mx-3 mb-2 rounded-md border border-mint/40 bg-mint/10 p-3 text-sm text-mint">{notice}</p>}
      <div className="wiki-directory-scroll">
        <WikiOutline selectedTopic={selectedTopic} onMore={onMore} level={root} levels={levels} expanded={expanded} selectedId={selectedId} onToggle={toggleTopic} onOpenPage={openPage} onOpenTopic={openTopic} />
      </div>
    </section>
    <Dialog
      wide
      open={showCreate && isAdmin}
      busy={createBusy}
      dirty={Boolean(create.pageKey || create.title || create.body || create.productVersion || create.reason || sourceRefs.length)}
      onClose={() => { setShowCreate(false); setCreateError(""); }}
      title="Create Wiki page"
      description="Link one or more published product sources and provide an audited creation reason."
      footer={<>
        <Button type="button" variant="ghost" disabled={createBusy} onClick={() => { setShowCreate(false); setCreateError(""); }}>Cancel</Button>
        <Button type="submit" form="create-wiki-page-form" variant="primary" loading={createBusy} disabled={!sourceRefs.length || !create.pageKey.trim() || !create.title.trim() || !create.body.trim() || !create.reason.trim()}>Create page</Button>
      </>}
    >
      <form
        id="create-wiki-page-form"
        className="space-y-4"
        onSubmit={async (event) => {
          event.preventDefault();
          if (createBusy || !sourceRefs.length || !create.pageKey.trim() || !create.title.trim() || !create.body.trim() || !create.reason.trim()) return;
          setCreateBusy(true); setCreateError("");
          try {
            const data = await api.knowledgeWikiCreate({ ...scope, sourceRefs, pageKey: create.pageKey.trim(), title: create.title.trim(), body: create.body, productVersion: create.productVersion.trim() || undefined, reason: create.reason.trim() });
            toast.success("Wiki page created.");
            setShowCreate(false);
            setCreate({ pageKey: "", title: "", body: "", productVersion: "", reason: "" });
            setSourceRefs([]);
            await loadLevel("", true);
            if (data.page) openPage(asRecord(data.page));
          } catch (err) { setCreateError(errText(err, "Unable to create Wiki page")); }
          finally { setCreateBusy(false); }
        }}
      >
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Page key" required><Input placeholder="stable-page-key" value={create.pageKey} onChange={(event) => setCreate({ ...create, pageKey: event.target.value })} required /></Field>
          <Field label="Title" required><Input placeholder="Page title" value={create.title} onChange={(event) => setCreate({ ...create, title: event.target.value })} required /></Field>
          <Field label="Product version"><Input placeholder="Optional" value={create.productVersion} onChange={(event) => setCreate({ ...create, productVersion: event.target.value })} /></Field>
        </div>
        <Field label="Published source documents" required>
          <select multiple size={5} className="ui-control h-auto w-full" value={sourceRefs} onChange={(event) => setSourceRefs(Array.from(event.target.selectedOptions, (option) => option.value))}>
            {sources.map((source) => <option key={source.id} value={text(source.id)}>{text(source.title)}{source.productVersion ? ` — v${source.productVersion}` : ""}</option>)}
          </select>
        </Field>
        <Field label="Page body" required><Textarea rows={6} placeholder="Markdown body" value={create.body} onChange={(event) => setCreate({ ...create, body: event.target.value })} required /></Field>
        <Field label="Audit reason" required><Input placeholder="Reason for creating this page" value={create.reason} onChange={(event) => setCreate({ ...create, reason: event.target.value })} required /></Field>
        {createError && <p role="alert" className="text-sm text-coral">{createError}</p>}
      </form>
    </Dialog>
    <section className="wiki-reading-panel" ref={reader} aria-label="Wiki article">
      {reading && <button type="button" className="wiki-back" onClick={closePage}><ChevronLeft size={15} />Back to outline</button>}
      {selectedPage || selectedKey
        ? page ? <WikiDetail key={wikiPageId(page)} page={page} scope={scope} isAdmin={isAdmin} onRefresh={async (updated) => {
            setPage(updated);
            for (const [path, level] of levels) {
              if (level.pages.some(item => isWikiPageSelected(item, selectedId))) void loadLevel(path);
            }
          }} />
          : <div className="wiki-directory-empty" role="status">{error || "Loading article…"}</div>
        : <WikiTopicLanding path={selectedTopic} level={selectedTopic ? topicLevel : root} onMore={onMore} onOpenPage={openPage} onOpenTopic={openTopic} />}
    </section>
  </div>;
}
function GatesPane() {
  const [gates, setGates] = useState<JsonRecord>();
  const [error, setError] = useState("");
  const load = () => { setError(""); api.knowledgeReleaseGates().then((value) => setGates(asRecord(value))).catch((err) => setError(errText(err, "Unable to load release gates"))); };
  useEffect(() => { load(); }, []);
  if (error && !gates) return <StatePanel state="error" message={error} onRetry={load} />;
  if (!gates) return <StatePanel state="loading" message="Running release gates…" />;
  const checks = Object.entries(gates.checks ?? {}) as Array<[string, JsonRecord]>;
  return <div className="knowledge-integrated-surface space-y-4">
    <section className={cardClass}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2"><CheckCircle2 size={16} className={gates.ready ? "text-mint" : "text-coral"} /><h3 className="font-medium text-fg">Release gates</h3></div>
        <div className="flex items-center gap-2"><StatusBadge value={gates.ready ? "ready" : "blocked"} /><button className={btnGhost} onClick={load}><RefreshCw size={13} /> Re-run</button></div>
      </div>
      <p className="mt-1 text-xs text-muted">Checked at {formatDate(gates.checkedAt)}</p>
      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {checks.map(([name, check]) => <div key={name} className="rounded-md border border-white/10 p-3">
          <div className="flex items-center justify-between gap-2"><span className="text-xs text-fg">{name}</span><StatusBadge value={check?.ok ? "ok" : "failed"} /></div>
          <p className="mt-1 text-[11px] text-muted">{Object.entries(check ?? {}).filter(([key]) => key !== "ok" && key !== "findings").map(([key, value]) => `${key}: ${String(value)}`).join(" — ") || "no details"}</p>
          {Array.isArray(check?.findings) && check.findings.length > 0 && <ul className="mt-1 list-disc pl-4 text-[11px] text-coral">{check.findings.map((finding: string) => <li key={finding}>{finding}</li>)}</ul>}
        </div>)}
      </div>
    </section>
    {!gates.ready && <section className="rounded-lg border border-coral/40 bg-coral/10 p-4 text-sm text-coral">
      <div className="flex items-center gap-2"><ShieldAlert size={15} /><p className="font-medium">Findings</p></div>
      <ul className="mt-2 list-disc pl-5">{(gates.failures ?? []).map((failure: string) => <li key={failure}>{failure}</li>)}</ul>
    </section>}
  </div>;
}

const TABS = [
  ["providers", "Providers", ServerCog],
  ["gates", "Release gates", CheckCircle2],
] as const;
const legacyTabRedirects: Record<string, string> = {
  sessions: "/knowledge/sessions",
  candidates: "/knowledge/candidate-insights",
  wiki: "/knowledge/wiki",
};

export default function KnowledgeIntegrated() {
  const { user } = useAuth();
  const isAdmin = Boolean(user?.isAdmin);
  const location = useLocation();
  const [params] = useSearchParams();
  const pathTab = location.pathname.endsWith("/gates") ? "gates" : location.pathname.endsWith("/providers") ? "providers" : undefined;
  const requestedTab = pathTab ?? params.get("tab");
  const legacyRoute = requestedTab ? legacyTabRedirects[requestedTab] : undefined;
  if (legacyRoute) return <Navigate to={legacyKnowledgeRedirect(legacyRoute, params)} replace />;
  const tab = TABS.some(([key]) => key === requestedTab) ? requestedTab! : "providers";
  return <StandardPage>
    <nav className="shell-page-tabs mb-8" aria-label="Control plane sections">
      {TABS.map(([key, label, Icon]) => <NavLink key={key} to={`/knowledge/integrated/${key}`} className={`shell-page-tab${tab === key ? " active" : ""}`} aria-current={tab === key ? "page" : undefined}><Icon size={14} /> {label}</NavLink>)}
    </nav>
    {tab === "providers" && <ProvidersPane isAdmin={isAdmin} />}
    {tab === "gates" && <GatesPane />}
  </StandardPage>;
}
