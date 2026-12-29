import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Play, RefreshCw, RotateCcw, FolderClosed } from "lucide-react";
import { useLocation, useSearchParams } from "react-router-dom";
import { api } from "../api/client";
import CaptureHistory from "../components/CaptureHistory";
import { Button, ConfirmDialog, useToast, Dialog, Drawer, Input, StatusPill } from "../components/ui";
import { managePage } from "../components/shell/navigation";
import { ManageFrame } from "../components/knowledge/ManageFrame";
import { SearchIndex } from "../components/knowledge/SearchIndex";
import { formatDate, StatePanel } from "../components/KnowledgePrimitives";

import "./knowledge-operations.css";

type Tone = "primary" | "danger";
type UnknownRecord = Record<string, unknown>;

interface CaptureHealth { status?: string; checkedAt?: string; capture?: { lastSuccessAt?: string; lastError?: string; lastErrorAt?: string; consecutiveFailures?: number }; backlog?: { count?: number; oldestAvailableAt?: string }; spool?: { eventLossRisk?: boolean; oldestPendingAgeMs?: number; drainFailures?: number; pending?: number; drainingPath?: string; spoolPath?: string; deadLetterPaths?: string[] }; deadLetterCount?: number; diagnostics?: string[] }
interface QueueEntry { eventId: string; type?: string; attempts?: number; availableAt?: string; lastError?: string }
interface CaptureQueue { pending?: number; oldestAvailableAt?: string; entries?: QueueEntry[] }
interface ReplayResult extends UnknownRecord { matched: number; queued: number; eventIds: string[] }
interface SmokeResult extends UnknownRecord { ok?: boolean; readOnly?: boolean; event?: { id?: string; type?: string; occurredAt?: string }; checks?: UnknownRecord }
interface IngestRun { id: string; source_locator?: string; status?: string; imported?: number; skipped?: number; failed?: number; started_at?: string; finished_at?: string; error?: string; operation_idempotency_key?: string; source_root?: string; source_commit?: string; source_sha256?: string }
interface IngestItem { id?: string; relative_path?: string; status?: string; warning?: string; error?: string }
interface IngestDetail { run?: IngestRun; items?: IngestItem[]; diffs?: UnknownRecord[] }
interface Confirmation { title: string; description: string; confirmLabel: string; tone: Tone; requireReason?: boolean; run: (reason?: string) => Promise<void> }

const errorText = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;
const asCapture = (value: unknown) => value as CaptureHealth;
const asQueue = (value: unknown) => value as CaptureQueue;
const asReplay = (value: unknown) => value as ReplayResult;
const asSmoke = (value: unknown) => value as SmokeResult;
const asRuns = (value: unknown) => value as { runs?: IngestRun[]; page?: { total?: number } };
const asDetail = (value: unknown) => value as IngestDetail;

function ActionButton({ children, onClick, tone = "primary", disabled = false }: { children: ReactNode; onClick: () => void; tone?: Tone; disabled?: boolean }) {
  return <button type="button" disabled={disabled} onClick={onClick} className={`ui-button ui-button-${tone === "danger" ? "danger" : "primary"} ui-button-sm`}>{children}</button>;
}
function GhostButton({ children, onClick, disabled = false, className = "" }: { children: ReactNode; onClick: () => void; disabled?: boolean; className?: string }) {
  return <button type="button" disabled={disabled} onClick={onClick} className={`ui-button ui-button-ghost ui-button-sm ${className}`.trim()}>{children}</button>;
}
function Field({ label, children }: { label: string; children: ReactNode }) { return <label className="grid gap-1.5 text-sm text-fg"><span className="text-[13px] font-medium">{label}</span>{children}</label>; }
function HealthStrip({ cells }: { cells: Array<{ label: string; value: ReactNode; status?: string }> }) { return <section className="ops-health-strip grid grid-cols-2 divide-x divide-y divide-white/10 md:grid-cols-3 xl:grid-cols-6 xl:divide-y-0" aria-label="Operations health">{cells.map((cell) => <div key={cell.label} className="min-w-0 px-4 py-4 xl:px-5"><p className="text-[13px] text-muted">{cell.label}</p><div className="mt-2 font-display text-2xl font-semibold text-fg">{cell.status ? <StatusPill status={cell.status} /> : cell.value}</div></div>)}</section>; }
function Meta({ label, value }: { label: string; value: unknown }) {
  return <div className="min-w-0"><p className="text-[13px] text-muted">{label}</p>
    <p className="mt-1 break-words text-sm text-fg">{String(value ?? "—")}</p></div>;
}
function SectionPanel({ title, description, children, actions }: { title: string; description?: string; children: ReactNode; actions?: ReactNode }) { return <section className="section-panel"><div className="flex flex-wrap items-start justify-between gap-4"><div><h2 className="font-display text-[18px] font-semibold text-fg">{title}</h2>{description && <p className="mt-1 max-w-[68ch] text-sm text-muted">{description}</p>}</div>{actions}</div>{children}</section>; }
function Confirmation({ confirmation, close }: { confirmation: Confirmation | null; close: () => void }) { return <ConfirmDialog open={Boolean(confirmation)} onClose={close} title={confirmation?.title ?? "Confirm action"} description={confirmation?.description ?? "This action is recorded in the audit log."} confirmLabel={confirmation?.confirmLabel ?? "Confirm"} tone={confirmation?.tone ?? "primary"} requireReason={confirmation?.requireReason} onConfirm={async (reason?: string) => { if (confirmation) { await confirmation.run(reason); close(); } }} />; }

function CaptureOps() {
  const [capture, setCapture] = useState<CaptureHealth>();
  const [queue, setQueue] = useState<CaptureQueue>();
  const [historyRefresh, setHistoryRefresh] = useState(0);
  const [error, setError] = useState("");
  const [smoke, setSmoke] = useState<SmokeResult>();
  const [replay, setReplay] = useState<ReplayResult>();
  const [diagnosing, setDiagnosing] = useState(false);
  const [preview, setPreview] = useState<ReplayResult>();
  async function diagnose() {
    setDiagnosing(true); setError(""); setSmoke(undefined);
    try { setSmoke(asSmoke(await api.knowledgeOperationsSmokeTest({}, "capture-smoke:" + Date.now()))); }
    catch (err) { setError(errorText(err, "Diagnostic failed")); }
    finally { setDiagnosing(false); }
  }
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
    if (!dryRun) {
      if (!preview?.eventIds?.length) return;
      body.eventIds = preview.eventIds;
    }
    const run = async () => {
      setReplayBusy(true); setReplayError(""); setError("");
      try {
        if (dryRun) setPreview(undefined);
        const result = asReplay(await api.knowledgeOperationsReplayCapture(body, "capture-replay:" + Date.now()));
        if (dryRun) setPreview(result); else setReplay(result);
        if (!dryRun) { setReplayOpen(false); await load(); }
      } catch (err) {
        const message = errorText(err, "Capture replay failed");
        setReplayError(message);
        throw err;
      } finally { setReplayBusy(false); }
    };
    if (dryRun) void run().catch(() => undefined);
    else setConfirmation({ title: "Replay capture events", description: "Queue up to " + preview?.matched + " previewed events for processing. This action is logged.", confirmLabel: "Replay events", tone: "danger", run });
  };
  if (error && !capture) return <StatePanel state="error" message={error} onRetry={() => void load()} />;
  if (!capture) return <StatePanel state="loading" message="Loading capture health, event stream, and dead-letter state…" />;
  return <>
    <header className="km-head"><div><h2>Capture</h2><p>Event intake, queue health and failed deliveries.</p></div>
      <div className="km-tools">
        <Button size="sm" variant="ghost" onClick={() => { setReplayError(""); setPreview(undefined); setReplayOpen(true); }}><RotateCcw size={15}/>Replay events</Button>
        <Button size="sm" loading={diagnosing} onClick={diagnose}><Play size={15}/>Run diagnostic</Button>
      </div>
    </header>
    <div className="knowledge-operations-surface space-y-6"><HealthStrip cells={[{ label: "Capture availability", value: capture.status ?? "—", status: capture.status }, { label: "Last success", value: formatDate(capture.capture?.lastSuccessAt) }, { label: "Backlog", value: capture.backlog?.count ?? 0 }, { label: "Consecutive failures", value: capture.capture?.consecutiveFailures ?? 0 }, { label: "Event loss risk", value: capture.spool?.eventLossRisk ? "At risk" : "Low", status: capture.spool?.eventLossRisk ? "warning" : "healthy" }, { label: "Dead-letter", value: capture.deadLetterCount ?? 0 }]} />
    {error && <p role="alert" className="rounded-field border border-coral/40 bg-coral/10 p-3 text-sm text-coral">{error}</p>}
    {smoke && <SectionPanel title="Latest diagnostic" description={smoke.ok ? "Checks passed." : "Check the latest event and worker status."}>
      <details><summary>Technical details</summary><pre className="overflow-auto">{JSON.stringify(smoke, null, 2)}</pre></details>
    </SectionPanel>}
    {replay && <p className="p-4" role="status">Submitted {replay.matched} {replay.matched === 1 ? "event" : "events"} for replay. New queue entries · {replay.queued}</p>}
    <CaptureHistory kind="events" refresh={historyRefresh} />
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
        <Button type="button" variant="danger" disabled={replayBusy || !preview?.eventIds?.length} onClick={() => requestReplay(false)}><RotateCcw size={14} aria-hidden="true" /> Replay events</Button>
      </>}
    >
      <div className="space-y-4">
        <fieldset disabled={replayBusy} onChange={() => setPreview(undefined)} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="Event ID"><Input placeholder="Event ID" value={replayFilters.eventId} onChange={(event) => setReplayFilters({ ...replayFilters, eventId: event.target.value })} /></Field>
          <Field label="Type"><Input placeholder="job.finished" value={replayFilters.type} onChange={(event) => setReplayFilters({ ...replayFilters, type: event.target.value })} /></Field>
          <Field label="Limit"><Input type="number" min="1" max="5000" value={replayFilters.limit} onChange={(event) => setReplayFilters({ ...replayFilters, limit: event.target.value })} /></Field>
          <Field label="From"><Input type="datetime-local" value={replayFilters.from} onChange={(event) => setReplayFilters({ ...replayFilters, from: event.target.value })} /></Field>
          <Field label="To"><Input type="datetime-local" value={replayFilters.to} onChange={(event) => setReplayFilters({ ...replayFilters, to: event.target.value })} /></Field>
        </fieldset>
        {replayError && <p role="alert" className="rounded-field border border-coral/40 bg-coral/10 p-3 text-sm text-coral">{replayError}</p>}
        {preview && <details><summary>{preview.matched} matching events · Preview IDs</summary>
          <pre className="max-h-60 overflow-auto text-xs">{preview.eventIds.join("\n")}</pre></details>}
      </div>
    </Dialog>
    <Confirmation confirmation={confirmation} close={() => setConfirmation(null)} />
  </div></>;
}

function IngestOps() {
  const [runs, setRuns] = useState<IngestRun[]>([]);
  const [selected, setSelected] = useState<IngestDetail>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [params, setParams] = useSearchParams();
  const [retry, setRetry] = useState<IngestRun>();
  const [revision, setRevision] = useState(0);
  const runId = params.get("run");
  const location = useLocation();
  const activeLocation = useRef<typeof location>();
  useLayoutEffect(() => {
    activeLocation.current = location;
    setRetry(undefined);
    return () => { activeLocation.current = undefined; };
  }, [location]);
  const toast = useToast();
  const refresh = () => setRevision(value => value + 1);
  useEffect(() => {
    const request = new AbortController();
    setLoading(true); setError("");
    api.knowledgeOperationsIngestRuns(100, {signal:request.signal}).then(result => {
      if (!request.signal.aborted) setRuns(asRuns(result).runs ?? []);
    }).catch(err => {
      if (!request.signal.aborted) setError(errorText(err, "Unable to load ingest runs"));
    }).finally(() => { if (!request.signal.aborted) setLoading(false); });
    return () => request.abort();
  }, [revision]);
  useEffect(() => {
    let live = true;
    setSelected(undefined); setDetailError("");
    if (runId) api.knowledgeOperationsIngestRun(runId).then(result => {
      if (live) setSelected(asDetail(result));
    }).catch(err => { if (live) setDetailError(errorText(err, "Unable to load ingest run")); });
    return () => { live = false; };
  }, [runId, revision]);
  function choose(id?: string) {
    const next = new URLSearchParams(params);
    if (id) next.set("run", id); else next.delete("run");
    setParams(next, {replace: !id});
  }
  const run = selected?.run?.id === runId ? selected?.run : undefined;
  const counts = (item: IngestRun) => [item.imported ?? 0, "imported ·", item.skipped ?? 0, "skipped ·", item.failed ?? 0, "failed"].join(" ");
  return <>
    <header className="km-head">
      <div><h2>Ingest</h2><p>Review recent imports, failed items and retry options.</p></div>
      <Button size="sm" variant="ghost" loading={loading} onClick={refresh}><RefreshCw size={15}/>Refresh</Button>
    </header>
    {error && <p role="alert" className="ui-field-error">{error}</p>}
    {!error && !loading && !runs.length && <p>No ingest runs yet. Import product documents to start one.</p>}
    <div className="km-list">{runs.map(item =>
      <button className="km-row" type="button" key={item.id} onClick={() => choose(item.id)}>
        <span className="km-icon"><FolderClosed/></span>
        <span className="km-copy"><strong>{item.source_locator ?? item.id}</strong><small>{counts(item)}</small></span>
        <span className="km-aux">{formatDate(item.started_at)}</span>
        <StatusPill status={item.status ?? "unknown"}/><ChevronRight size={17}/>
      </button>)}</div>
    <Drawer open={!!runId} className="km-sheet" onClose={() => choose()}
      title={runs.find(item => item.id === runId)?.source_locator ?? runId ?? "Ingest run"}
      footer={run?.status === "failed" && <Button onClick={() => setRetry(run)}><RotateCcw size={15}/>Retry import</Button>}>
      {detailError ? <StatePanel state="error" message={detailError} onRetry={refresh}/> : !run ? <p role="status">Loading run…</p> : <>
        <StatusPill status={run.status ?? "unknown"}/>
        <p className="km-note">{counts(run)}</p>
        <div className="grid gap-2">
          <Meta label="Run" value={run.id}/><Meta label="Commit or hash" value={[run.source_commit,run.source_sha256].filter(Boolean).join(", ") || "Not recorded"}/>
          <Meta label="Started" value={formatDate(run.started_at)}/><Meta label="Finished" value={formatDate(run.finished_at)}/>
        </div>
        <h3 className="mt-5">Items and failure output</h3>
        {!selected?.items?.length && <p>No item details reported.</p>}
        {selected?.items?.map((item, i) => <div className="km-row" key={item.id ?? i}>
          <div className="km-copy"><strong>{item.relative_path ?? "Unknown item"}</strong>
            {item.error && <small className="km-bad">{item.error}</small>}{item.warning && <small>{item.warning}</small>}</div>
          <StatusPill status={item.status ?? "unknown"}/>
        </div>)}
      </>}
    </Drawer>
    <ConfirmDialog key={location.key} open={!!retry && retry.id === runId}
      onClose={() => setRetry(current => current === retry ? undefined : current)} title="Retry this import?" confirmLabel="Retry import"
      description={"Retry the source for run " + retry?.id + ". This action is logged."} onConfirm={async () => {
        if (!retry || retry.id !== runId || activeLocation.current !== location) return;
        await api.knowledgeOperationsRetryIngest(retry.id, "ingest-retry:" + retry.id + ":" + Date.now());
        if (activeLocation.current !== location) return;
        choose(); refresh(); toast.success("Import retry requested.");
      }}/>
  </>;
}

export default function KnowledgeOperations() {
  const section = managePage(useLocation().pathname)?.id;
  return <ManageFrame>
    {section === "capture" ? <CaptureOps/> : section === "ingest" ? <IngestOps/> : section === "index" ? <SearchIndex/> : null}
  </ManageFrame>;
}
