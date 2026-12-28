import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Play, RefreshCw, RotateCcw, ServerCog, ShieldCheck, Trash2 } from "lucide-react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { api } from "../api/client";
import CaptureHistory from "../components/CaptureHistory";
import { Button, ConfirmDialog, DataTable, Dialog, Drawer, Input, StatusPill } from "../components/ui";
import { PageTabs as ShellPageTabs } from "../components/shell/PageTabs";
import { StandardPage } from "../components/knowledge/KnowledgeFrame";
import { formatDate, StatePanel } from "../components/KnowledgePrimitives";

import "./knowledge-operations.css";

type Section = "capture" | "ingest" | "index";
type Tone = "primary" | "danger";
type UnknownRecord = Record<string, unknown>;

interface CaptureHealth { status?: string; checkedAt?: string; capture?: { lastSuccessAt?: string; lastError?: string; lastErrorAt?: string; consecutiveFailures?: number }; backlog?: { count?: number; oldestAvailableAt?: string }; spool?: { eventLossRisk?: boolean; oldestPendingAgeMs?: number; drainFailures?: number; pending?: number; drainingPath?: string; spoolPath?: string; deadLetterPaths?: string[] }; deadLetterCount?: number; diagnostics?: string[] }
interface QueueEntry { eventId: string; type?: string; attempts?: number; availableAt?: string; lastError?: string }
interface CaptureQueue { pending?: number; oldestAvailableAt?: string; entries?: QueueEntry[] }
interface ReplayResult extends UnknownRecord { ok?: boolean; dryRun?: boolean; queuedFor?: string; note?: string }
interface SmokeResult extends UnknownRecord { ok?: boolean; readOnly?: boolean; event?: { id?: string; type?: string; occurredAt?: string }; checks?: UnknownRecord }
interface IngestRun { id: string; source_locator?: string; status?: string; imported?: number; skipped?: number; failed?: number; started_at?: string; finished_at?: string; error?: string; operation_idempotency_key?: string; source_root?: string; source_commit?: string; source_sha256?: string }
interface IngestItem { id?: string; relative_path?: string; status?: string; warning?: string; error?: string }
interface IngestDetail { run?: IngestRun; items?: IngestItem[]; diffs?: UnknownRecord[] }
interface Provider { name: string; provider?: string; model?: string; type?: string; status?: string; configured?: boolean; lastCallAt?: string; errorRate?: number | null; secretConfigured?: boolean; kind?: string; id?: string; baseUrl?: string }
interface IndexData { index?: { documents?: number; indexedDocuments?: number; facts?: number; indexedFacts?: number; embeddings?: number; stale?: boolean; lastRebuild?: { occurred_at?: string } }; providers?: Provider[]; health?: UnknownRecord }
interface Confirmation { title: string; description: string; confirmLabel: string; tone: Tone; requireReason?: boolean; run: (reason?: string) => Promise<void> }

const sectionFor = (path: string): Section => path.includes("/ingest") ? "ingest" : path.includes("/index") ? "index" : "capture";
const errorText = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;
const asCapture = (value: unknown) => value as CaptureHealth;
const asQueue = (value: unknown) => value as CaptureQueue;
const asReplay = (value: unknown) => value as ReplayResult;
const asSmoke = (value: unknown) => value as SmokeResult;
const asRuns = (value: unknown) => value as { runs?: IngestRun[]; page?: { total?: number } };
const asDetail = (value: unknown) => value as IngestDetail;
const asIndex = (value: unknown) => value as IndexData;

function ActionButton({ children, onClick, tone = "primary", disabled = false }: { children: ReactNode; onClick: () => void; tone?: Tone; disabled?: boolean }) {
  return <button type="button" disabled={disabled} onClick={onClick} className={`ui-button ui-button-${tone === "danger" ? "danger" : "primary"} ui-button-sm`}>{children}</button>;
}
function GhostButton({ children, onClick, disabled = false, className = "" }: { children: ReactNode; onClick: () => void; disabled?: boolean; className?: string }) {
  return <button type="button" disabled={disabled} onClick={onClick} className={`ui-button ui-button-ghost ui-button-sm ${className}`.trim()}>{children}</button>;
}
function Field({ label, children }: { label: string; children: ReactNode }) { return <label className="grid gap-1.5 text-sm text-fg"><span className="text-[13px] font-medium">{label}</span>{children}</label>; }
const inputClass = "h-9 rounded-field border border-line bg-[var(--field)] px-3 text-sm text-fg placeholder:text-muted/70 hover:border-line-strong focus:border-mint focus:outline-none focus:ring-2 focus:ring-mint/20";
function PageHeader({ title: _title, description: _description }: { section: Section; title: string; description: string }) { return <ShellPageTabs section="operations" className="knowledge-local-tabs mb-6" />; }
function HealthStrip({ cells }: { cells: Array<{ label: string; value: ReactNode; status?: string }> }) { return <section className="ops-health-strip grid grid-cols-2 divide-x divide-y divide-white/10 md:grid-cols-3 xl:grid-cols-6 xl:divide-y-0" aria-label="Operations health">{cells.map((cell) => <div key={cell.label} className="min-w-0 px-4 py-4 xl:px-5"><p className="text-[13px] text-muted">{cell.label}</p><div className="mt-2 font-display text-2xl font-semibold text-fg">{cell.status ? <StatusPill status={cell.status} /> : cell.value}</div></div>)}</section>; }
function Meta({ label, value, flat = false }: { label: string; value: unknown; flat?: boolean }) { return <div className={`min-w-0 ${flat ? "ops-meta-flat" : "rounded-field border border-line bg-[var(--field)] p-3"}`}><p className="text-xs text-muted">{label}</p><p className="mt-1 break-words text-sm text-fg">{String(value ?? "—")}</p></div>; }
function SectionPanel({ title, description, children, actions }: { title: string; description?: string; children: ReactNode; actions?: ReactNode }) { return <section className="section-panel"><div className="flex flex-wrap items-start justify-between gap-4"><div><h2 className="font-display text-[22px] font-semibold text-fg">{title}</h2>{description && <p className="mt-1 max-w-[68ch] text-sm text-muted">{description}</p>}</div>{actions}</div>{children}</section>; }
function Confirmation({ confirmation, close }: { confirmation: Confirmation | null; close: () => void }) { return <ConfirmDialog open={Boolean(confirmation)} onClose={close} title={confirmation?.title ?? "Confirm action"} description={confirmation?.description ?? "This action is recorded in the audit log."} confirmLabel={confirmation?.confirmLabel ?? "Confirm"} tone={confirmation?.tone ?? "primary"} requireReason={confirmation?.requireReason} onConfirm={async (reason?: string) => { if (confirmation) { await confirmation.run(reason); close(); } }} />; }

function CaptureOps() {
  const [capture, setCapture] = useState<CaptureHealth>();
  const [queue, setQueue] = useState<CaptureQueue>();
  const [historyRefresh, setHistoryRefresh] = useState(0);
  const [error, setError] = useState("");
  const [smoke, setSmoke] = useState<SmokeResult>();
  const [replay, setReplay] = useState<ReplayResult>();
  const [replayBusy, setReplayBusy] = useState(false);
  const [replayOpen, setReplayOpen] = useState(false);
  const [replayError, setReplayError] = useState("");
  const [replayFilters, setReplayFilters] = useState({ eventId: "", type: "", from: "", to: "", limit: "100" });
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const load = async () => { setError(""); try { const [health, pending] = await Promise.all([api.knowledgeOperationsCapture(), api.knowledgeOperationsCaptureQueue(20)]); setCapture(asCapture(health)); setQueue(asQueue(pending)); setHistoryRefresh((value) => value + 1); } catch (err) { setError(errorText(err, "Unable to load capture health")); } };
  useEffect(() => { void load(); }, []);
  const requestReplay = (dryRun: boolean) => {
    const body: UnknownRecord = { dryRun, limit: Math.max(1, Math.min(5000, Number(replayFilters.limit) || 100)) };
    if (replayFilters.eventId.trim()) body.eventIds = [replayFilters.eventId.trim()];
    if (replayFilters.type.trim()) body.type = replayFilters.type.trim();
    if (replayFilters.from) body.from = new Date(replayFilters.from).toISOString();
    if (replayFilters.to) body.to = new Date(replayFilters.to).toISOString();
    if (!body.eventIds && !body.type && !body.from && !body.to) { setReplayError("Specify an event ID, type, or time range before replaying."); return; }
    const run = async () => {
      setReplayBusy(true); setReplayError(""); setError("");
      try {
        setReplay(asReplay(await api.knowledgeOperationsReplayCapture(body, `capture-replay:${dryRun ? "preview" : "run"}:${Date.now()}`)));
        if (!dryRun) { setReplayOpen(false); await load(); }
      } catch (err) {
        const message = errorText(err, "Capture replay failed");
        setReplayError(message);
        throw err;
      } finally { setReplayBusy(false); }
    };
    if (dryRun) void run().catch(() => undefined);
    else setConfirmation({ title: "Replay capture events", description: "This action is recorded in the audit log.", confirmLabel: "Replay events", tone: "danger", run });
  };
  if (error && !capture) return <StatePanel state="error" message={error} onRetry={() => void load()} />;
  if (!capture) return <StatePanel state="loading" message="Loading capture health, event stream, and dead-letter state…" />;
  return <div className="knowledge-operations-surface space-y-6"><HealthStrip cells={[{ label: "Capture availability", value: capture.status ?? "—", status: capture.status }, { label: "Last success", value: formatDate(capture.capture?.lastSuccessAt) }, { label: "Backlog", value: capture.backlog?.count ?? 0 }, { label: "Consecutive failures", value: capture.capture?.consecutiveFailures ?? 0 }, { label: "Event loss risk", value: capture.spool?.eventLossRisk ? "At risk" : "Low", status: capture.spool?.eventLossRisk ? "warning" : "healthy" }, { label: "Dead-letter", value: capture.deadLetterCount ?? 0 }]} />
    {error && <p role="alert" className="rounded-field border border-coral/40 bg-coral/10 p-3 text-sm text-coral">{error}</p>}
    <SectionPanel title="Smoke check" description="Run a read-only diagnostic against the latest captured event." actions={<ActionButton onClick={() => setConfirmation({ title: "Run smoke check", description: "This action is recorded in the audit log.", confirmLabel: "Run smoke check", tone: "primary", run: async () => { try { setSmoke(asSmoke(await api.knowledgeOperationsSmokeTest({}, `capture-smoke:${Date.now()}`))); } catch (err) { setError(errorText(err, "Smoke check failed")); throw err; } } })}><Play size={15} /> Smoke check</ActionButton>}>
      {smoke && <pre className="mt-5 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-field border border-line bg-black/20 p-4 font-mono text-xs text-muted">{JSON.stringify(smoke, null, 2)}</pre>}
      {!smoke && <p className="mt-5 text-sm text-muted">No smoke result yet.</p>}
    </SectionPanel>
    <CaptureHistory kind="events" refresh={historyRefresh} />
    <SectionPanel title="Replay events" description="Preview matching historical events before queueing them for the Capture Worker." actions={<ActionButton onClick={() => { setReplayError(""); setReplayOpen(true); }}><RotateCcw size={15} /> Replay events</ActionButton>}>
      {replay ? <pre className="mt-4 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-field border border-line bg-[var(--field)] p-4 font-mono text-xs text-muted">{JSON.stringify(replay, null, 2)}</pre> : <p className="mt-4 text-sm text-muted">No replay executed yet.</p>}
    </SectionPanel>
    <SectionPanel title="Capture queue" description="Events currently waiting for the Capture Worker." actions={<StatusPill status={queue?.pending ? "queued" : "ready"} />}><div className="mt-4 grid gap-3 sm:grid-cols-3"><Meta label="Pending" value={queue?.pending ?? 0} /><Meta label="Oldest available" value={formatDate(queue?.oldestAvailableAt)} /><Meta label="Shown" value={queue?.entries?.length ?? 0} /></div>{(queue?.entries?.length ?? 0) > 0 && <div className="mt-4 divide-y divide-white/10">{queue?.entries?.map((entry) => <div key={entry.eventId} className="py-3 text-sm"><div className="flex flex-wrap justify-between gap-2"><span className="text-fg">{entry.type ?? "Unknown event"}</span><span className="font-mono text-sun">Attempt {entry.attempts ?? 0}</span></div><p className="mt-1 font-mono text-xs text-muted">{entry.eventId}, available {formatDate(entry.availableAt)}</p>{entry.lastError && <p className="mt-1 text-xs text-coral">{entry.lastError}</p>}</div>)}</div>}</SectionPanel>
    <SectionPanel title="Capture processing"><div className="grid gap-3 sm:grid-cols-2"><Meta label="Pending" value={capture.spool?.pending} /><Meta label="Drain failures" value={capture.spool?.drainFailures} /><Meta label="Diagnostics" value={capture.diagnostics?.join(", ")} /></div></SectionPanel>
    <CaptureHistory kind="dead-letter" refresh={historyRefresh} />
    <Dialog
      wide
      open={replayOpen}
      busy={replayBusy}
      onClose={() => setReplayOpen(false)}
      title="Replay capture events"
      description="Preview matching historical events before queueing them for the Capture Worker."
      footer={<>
        <Button type="button" variant="ghost" disabled={replayBusy} onClick={() => setReplayOpen(false)}>Cancel</Button>
        <Button type="button" variant="ghost" loading={replayBusy} disabled={replayBusy} onClick={() => requestReplay(true)}><Play size={14} aria-hidden="true" /> Preview replay</Button>
        <Button type="button" variant="danger" disabled={replayBusy} onClick={() => requestReplay(false)}><RotateCcw size={14} aria-hidden="true" /> Replay events</Button>
      </>}
    >
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="Event ID"><Input placeholder="Event ID" value={replayFilters.eventId} onChange={(event) => setReplayFilters({ ...replayFilters, eventId: event.target.value })} /></Field>
          <Field label="Type"><Input placeholder="job.finished" value={replayFilters.type} onChange={(event) => setReplayFilters({ ...replayFilters, type: event.target.value })} /></Field>
          <Field label="Limit"><Input type="number" min="1" max="5000" value={replayFilters.limit} onChange={(event) => setReplayFilters({ ...replayFilters, limit: event.target.value })} /></Field>
          <Field label="From"><Input type="datetime-local" value={replayFilters.from} onChange={(event) => setReplayFilters({ ...replayFilters, from: event.target.value })} /></Field>
          <Field label="To"><Input type="datetime-local" value={replayFilters.to} onChange={(event) => setReplayFilters({ ...replayFilters, to: event.target.value })} /></Field>
        </div>
        {replayError && <p role="alert" className="rounded-field border border-coral/40 bg-coral/10 p-3 text-sm text-coral">{replayError}</p>}
        {replay && <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-field border border-line bg-[var(--field)] p-4 font-mono text-xs text-muted">{JSON.stringify(replay, null, 2)}</pre>}
      </div>
    </Dialog>
    <Confirmation confirmation={confirmation} close={() => setConfirmation(null)} />
  </div>;
}

function IngestOps() {
  const [runs, setRuns] = useState<IngestRun[]>([]); const [selected, setSelected] = useState<IngestDetail>(); const [error, setError] = useState(""); const [params, setParams] = useSearchParams();
  const load = async () => { setError(""); try { const result = asRuns(await api.knowledgeOperationsIngestRuns(100)); setRuns(result.runs ?? []); } catch (err) { setError(errorText(err, "Unable to load ingest runs")); } };
  const openRun = async (id: string, updateUrl = true) => { try { const detail = asDetail(await api.knowledgeOperationsIngestRun(id)); setSelected(detail); if (updateUrl) setParams({ run: id }); } catch (err) { setError(errorText(err, "Unable to load ingest run")); } };
  useEffect(() => { void load(); }, []);
  useEffect(() => { const id = params.get("run"); if (id) void openRun(id, false); else setSelected(undefined); }, [params]);
  const closeRun = () => { const next = new URLSearchParams(params); next.delete("run"); setParams(next, { replace: true }); setSelected(undefined); };
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const retryRun = (run: IngestRun) => setConfirmation({ title: "Retry ingest run", description: "This action is recorded in the audit log.", confirmLabel: "Retry run", tone: "danger", run: async () => { try { await api.knowledgeOperationsRetryIngest(run.id, `ingest-retry:${run.id}:${Date.now()}`); await load(); } catch (err) { setError(errorText(err, "Unable to retry ingest run")); throw err; } } });
  if (error && runs.length === 0) return <StatePanel state="error" message={error} onRetry={() => void load()} />;
  return <div className="knowledge-operations-surface space-y-6"><SectionPanel title="Ingest runs" description="Product batches, Casebook, and Context imports share one status timeline and idempotency record." actions={<GhostButton onClick={() => void load()}><RefreshCw size={14} /> Refresh</GhostButton>}>
    {error && <p role="alert" className="mb-4 rounded-field border border-coral/40 bg-coral/10 p-3 text-sm text-coral">{error}</p>}
    {runs.length === 0 ? <p className="py-8 text-center text-sm text-muted">No ingest runs yet. Import product documents to start one.</p> : <div className="overflow-x-auto"><table className="w-full min-w-[680px] text-left"><thead className="text-xs text-muted"><tr><th className="px-3 py-3 font-normal">Source</th><th className="px-3 py-3 font-normal">Results</th><th className="px-3 py-3 font-normal">Status</th><th className="px-3 py-3 font-normal">Action</th></tr></thead><tbody className="divide-y divide-white/10">{runs.map((run) => <tr key={run.id} className={params.get("run") === run.id ? "bg-mint/5" : "hover:bg-white/5"}><td className="max-w-[34ch] px-3 py-4"><button type="button" className="max-w-full text-left" onClick={() => void openRun(run.id)}><span className="block truncate font-mono text-sm text-fg">{run.source_locator ?? run.id}</span><span className="mt-1 block text-xs text-muted">{formatDate(run.started_at)}</span></button></td><td className="px-3 py-4 text-xs text-muted">{run.imported ?? 0} imported, {run.skipped ?? 0} skipped, {run.failed ?? 0} failed</td><td className="px-3 py-4"><StatusPill status={run.status ?? "unknown"} /></td><td className="px-3 py-4"><div className="flex items-center gap-2"><button type="button" aria-label={`Open ingest run ${run.id}`} onClick={() => void openRun(run.id)} className="rounded-ctl p-2 text-muted hover:bg-white/10 hover:text-fg"><ChevronRight size={16} /></button>{run.status === "failed" && <GhostButton onClick={() => retryRun(run)}><RotateCcw size={14} /> Retry</GhostButton>}</div></td></tr>)}</tbody></table></div>}
  </SectionPanel>
  <Drawer open={Boolean(selected)} onClose={closeRun} title={selected?.run?.source_locator ?? selected?.run?.id ?? "Ingest run"} footer={<div className="flex justify-end"><GhostButton onClick={closeRun}>Close</GhostButton></div>}>
    {selected?.run && <div className="space-y-6"><div className="flex flex-wrap items-center gap-3"><StatusPill status={selected.run.status ?? "unknown"} /><span className="font-mono text-xs text-muted">{selected.run.operation_idempotency_key ?? "No idempotency record"}</span></div><div className="grid gap-3 sm:grid-cols-2"><Meta label="Run" value={selected.run.id} /><Meta label="Source" value={selected.run.source_locator} /><Meta label="Commit or hash" value={[selected.run.source_commit, selected.run.source_sha256].filter(Boolean).join(", ")} /><Meta label="Started" value={formatDate(selected.run.started_at)} /><Meta label="Finished" value={formatDate(selected.run.finished_at)} /></div><div><h2 className="font-display text-[17px] font-semibold text-fg">Stage timeline</h2><div className="mt-4">{["extraction", "metadata", "chunking", "fts", "embedding", "validation"].map((stage, index, stages) => { const status = String(selected.run?.status ?? "queued"); const failed = status === "failed"; const complete = status === "succeeded" || status === "partial" && index < stages.length - 1; const current = !complete && !failed && (status === "running" || status === "queued") && index === 0; return <div key={stage} className="relative flex min-h-12 items-start gap-3"><span className={`relative z-10 mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${failed ? "bg-coral" : complete ? "bg-mint" : current ? "bg-sun" : "bg-white/20"}`} />{index < stages.length - 1 && <span className="absolute left-[5px] top-4 h-full w-px bg-white/15" />}<span className={`text-sm ${failed ? "text-coral" : complete ? "text-mint" : current ? "text-sun" : "text-muted"}`}>{stage}</span><span className="ml-auto text-xs text-muted">{complete ? "Complete" : current ? "Running" : failed ? "Failed" : "Waiting"}</span></div>; })}</div></div><div><h2 className="font-display text-[17px] font-semibold text-fg">Items and failure output</h2><div className="mt-3 max-h-80 space-y-2 overflow-auto">{(selected.items ?? []).map((item, index) => <div key={item.id ?? `${item.relative_path}-${index}`} className="rounded-field border border-line p-3 text-sm"><div className="flex items-center justify-between gap-2"><span className="break-all text-fg">{item.relative_path ?? "Unknown item"}</span><StatusPill status={item.status ?? "unknown"} /></div>{(item.warning || item.error) && <p className="mt-1 text-xs text-sun">{item.warning ?? item.error}</p>}</div>)}</div></div></div>}
  </Drawer><Confirmation confirmation={confirmation} close={() => setConfirmation(null)} /></div>;
}

function IndexOps() {
  const [data, setData] = useState<IndexData>(); const [error, setError] = useState(""); const [providerTest, setProviderTest] = useState<UnknownRecord>(); const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const request = useRef<AbortController | null>(null);
  const load = async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setError("");
    try {
      const [index, providers] = await Promise.all([api.knowledgeOperationsIndex({ signal }), api.knowledgeOperationsProviders({ signal })]);
      if (signal.aborted) return;
      const base = asIndex(index), providerData = asIndex(providers);
      setData({ ...base, providers: providerData.providers ?? base.providers ?? [] });
    } catch (err) {
      if (!signal.aborted) setError(errorText(err, "Unable to load index and provider state"));
    }
  };
  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, []);
  const providers = data?.providers ?? [];
  const modelProviders = providers.filter((provider) => Boolean(provider.id && provider.kind));
  const engines = providers.filter((provider) => !Boolean(provider.id && provider.kind));
  const engineRole: Record<string, string> = { lexical: "Keyword search", vector: "Vector index", rerank: "Result reranking", inference: "Optional inference", redaction: "Sensitive-data redaction" };
  const providerPurpose: Record<string, string> = { embedding: "Embedding", rerank: "Rerank", wiki_llm: "Wiki generation", candidate_llm: "Memory consolidation", vision_llm: "Image descriptions (Vision)" };
  const runConfirmed = (title: string, confirmLabel: string, tone: Tone, run: () => Promise<void>) => setConfirmation({ title, description: "This action is recorded in the audit log.", confirmLabel, tone, run: async () => { try { await run(); } catch (err) { setError(errorText(err, `${title} failed`)); throw err; } } });
  if (error && !data) return <StatePanel state="error" message={error} onRetry={() => void load()} />;
  if (!data) return <StatePanel state="loading" message="Loading FTS, vector, rerank, inference, and redaction state…" />;
  return <div className="knowledge-operations-surface knowledge-index-surface">{error && <p role="alert" className="rounded-field border border-coral/40 bg-coral/10 p-3 text-sm text-coral">{error}</p>}<SectionPanel title="Index controls" description="Rebuild the index, test providers, or clear embeddings." actions={<div className="flex flex-wrap gap-2"><ActionButton onClick={() => runConfirmed("Test providers", "Test providers", "primary", async () => { setProviderTest(asSmoke(await api.knowledgeOperationsTestProvider(undefined, `provider-test:${Date.now()}`))); })}><ServerCog size={14} /> Test providers</ActionButton><ActionButton onClick={() => runConfirmed("Rebuild index", "Rebuild index", "primary", async () => { await api.knowledgeOperationsRebuildIndex(undefined, `index-rebuild:${Date.now()}`); await load(); })}><RefreshCw size={14} /> Rebuild index</ActionButton><ActionButton tone="danger" onClick={() => runConfirmed("Invalidate embeddings", "Invalidate embeddings", "danger", async () => { await api.knowledgeOperationsInvalidateEmbeddings(undefined, `embedding-invalidate:${Date.now()}`); await load(); })}><Trash2 size={14} /> Invalidate embeddings</ActionButton></div>}><div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-5"><Meta flat label="Documents" value={data.index?.documents} /><Meta flat label="Indexed documents" value={data.index?.indexedDocuments} /><Meta flat label="Facts" value={data.index?.facts} /><Meta flat label="Indexed facts" value={data.index?.indexedFacts} /><Meta flat label="Embeddings" value={data.health && typeof data.health.vectors === "object" && data.health.vectors !== null ? (data.health.vectors as UnknownRecord).indexedRows : data.index?.embeddings ?? 0} /></div><div className="mt-3 grid gap-3 sm:grid-cols-2"><Meta flat label="Last rebuild" value={data.index?.lastRebuild?.occurred_at ?? "Not recorded"} /><Meta flat label="Coverage" value={data.index?.stale ? "Stale or partially covered" : "Current"} /></div>{providerTest && <pre className="mt-5 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-field border border-iris/30 bg-iris/10 p-4 font-mono text-xs text-iris">{JSON.stringify(providerTest, null, 2)}</pre>}</SectionPanel>
    <SectionPanel title="Built-in capabilities" description="Relay-managed search and safety capabilities.">
      <div className="mt-4"><DataTable<Provider> columns={[{ key: "capability", header: "Capability", render: (engine) => <span className="font-medium text-fg">{engine.name}</span> }, { key: "role", header: "Role", render: (engine) => engineRole[engine.type ?? ""] ?? "—" }, { key: "implementation", header: "Implementation", render: (engine) => engine.model ?? "—" }, { key: "status", header: "Status", render: (engine) => <StatusPill status={engine.status ?? "unknown"} /> }]} rows={engines} rowKey={(engine) => engine.name} /></div>
      <div className="mt-4 flex flex-wrap gap-2"><span className="rounded-full border border-mint/40 px-3 py-1 text-xs text-mint"><ShieldCheck size={12} className="mr-1 inline" /> Redaction boundary active</span></div>
    </SectionPanel>
    <SectionPanel title="Model providers" description="Configured model backends for embeddings, reranking and generation." actions={<Link to="/knowledge/integrated/providers" className="ui-button ui-button-ghost ui-button-sm">Manage providers</Link>}>
      {modelProviders.length === 0 ? <p className="mt-4 text-sm text-muted">No model providers are currently reported by the index service.</p> : <div className="mt-4"><DataTable<Provider> columns={[{ key: "provider", header: "Provider", render: (provider) => <span className="font-medium text-fg">{provider.id}{provider.secretConfigured && <span className="ml-2 text-xs text-muted">secret configured</span>}</span> }, { key: "purpose", header: "Purpose", render: (provider) => providerPurpose[provider.kind ?? ""] ?? provider.kind ?? "—" }, { key: "model", header: "Model", render: (provider) => provider.model ?? "—" }, { key: "status", header: "Status", render: (provider) => <StatusPill status={provider.status ?? "unknown"} /> }, { key: "lastCall", header: "Last call", render: (provider) => provider.lastCallAt ? formatDate(provider.lastCallAt) : "Not recorded" }]} rows={modelProviders} rowKey={(provider) => provider.id ?? provider.name} /></div>}
    </SectionPanel>
    <Confirmation confirmation={confirmation} close={() => setConfirmation(null)} />
  </div>;
}

export default function KnowledgeOperations() { const section = sectionFor(useLocation().pathname); const title = section === "capture" ? "Capture operations" : section === "ingest" ? "Ingest operations" : "Index and providers"; const description = section === "capture" ? "Capture worker availability, spool and drain state, backlog, dead-letter records, and smoke diagnostics." : section === "ingest" ? "Unified ingestion with stage timeline, source provenance, and retry semantics." : "FTS, vectors, rerank, redaction, and optional inference health with controlled rebuild actions."; return <StandardPage className="knowledge-operations-page"><PageHeader section={section} title={title} description={description} />{section === "capture" ? <CaptureOps /> : section === "ingest" ? <IngestOps /> : <IndexOps />}</StandardPage>; }
