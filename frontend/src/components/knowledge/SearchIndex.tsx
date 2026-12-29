import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  ArrowRight, CheckCircle2, ChevronRight, Ellipsis, Globe2, Layers3, ListRestart, Network, RefreshCw,
  ScanText, ShieldCheck, Trash2, Waypoints, type LucideIcon,
} from "lucide-react";
import { api, type PendingReindex } from "../../api/client";
import { engines, modelLibrary, type RuntimeModel } from "../../knowledge/provider-models";
import { formatDate, StatePanel } from "../KnowledgePrimitives";
import { Button, ConfirmDialog, Drawer, StatusPill } from "../ui";
import { IndexCoverage } from "./IndexCoverage";
import { useManageLink } from "./ManageFrame";
import { ModelDetails, ReindexJobs } from "./ModelLibrary";

type Provider = {
  name: string; type?: string; status?: string; model?: string; id?: string; kind?: string;
  lastCallAt?: string | null; reindexRequired?: boolean;
};
interface Snapshot {
  index: { documents: number; indexedDocuments: number; facts: number; indexedFacts: number; lastRebuild?: { occurred_at?: string } };
  health?: { vectors?: { indexedRows?: number } };
  providers?: Provider[];
}
type Panel = "capabilities" | "maintenance" | "reindex" | "vectors" | "facts";

function IndexRow({ icon: Icon, tone, title, sub, note, result, onClick }: {
  icon: LucideIcon; tone?: string; title: string; sub: string; note?: string; result?: ReactNode; onClick: () => void;
}) {
  return <button type="button" className="km-row km-index-row" onClick={onClick}>
    <span className={"km-icon " + (tone ?? "")}><Icon aria-hidden="true"/></span>
    <span className="km-copy"><strong>{title}</strong><small>{sub}</small></span>
    {note && <span className="km-aux">{note}</span>}{result}<ChevronRight size={17} aria-hidden="true"/>
  </button>;
}

// Resolve the runtime record only when inspecting an alert. The index response has no credentials or catalog.
function AlertDetails({ id, reload, close }: { id: string; reload: () => void; close: () => void }) {
  const [provider, setProvider] = useState<RuntimeModel>();
  const [revision, refresh] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    setError("");
    api.knowledgeManagedProviders().then(result => {
      if (!live) return;
      const match = (result.providers as RuntimeModel[]).find(p => p.id === id);
      if (match) setProvider(match);
      else { setProvider(undefined); setError("This model is no longer available. Refresh the index."); }
    }).catch(err => {
      if (live) {
        setProvider(undefined);
        setError(err.message || "Unable to load model.");
      }
    });
    return () => { live = false; };
  }, [id, revision]);
  if (provider) return <ModelDetails isAdmin model={modelLibrary([provider], [])[0]}
    close={close} reload={() => { refresh(n => n + 1); reload(); }}/>;
  return <Drawer open title="Model details" className="km-sheet" onClose={close}>
    {error ? <StatePanel state="error" message={error} onRetry={() => refresh(n => n + 1)}/> : <p role="status">Loading model…</p>}
  </Drawer>;
}

function PendingJobs({ updated, providerId }: { updated: () => void; providerId?: string }) {
  const [jobs, setJobs] = useState<PendingReindex[]>();
  const [error, setError] = useState("");
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let live = true;
    setError("");
    api.knowledgeManagedProvidersReindex().then(result => { if (live) setJobs(result.jobs); })
      .catch(err => { if (live) setError(err.message || "Unable to load reindex jobs."); });
    return () => { live = false; };
  }, [revision]);
  if (error) return <StatePanel state="error" message={error} onRetry={() => refresh(n => n + 1)}/>;
  if (!jobs) return <p role="status">Loading model reindex jobs…</p>;
  const visible = providerId ? jobs.filter(item => item.provider.id === providerId) : jobs;
  return <ReindexJobs isAdmin jobs={visible} reload={() => { setJobs(undefined); refresh(n => n + 1); updated(); }}/>;
}

export function SearchIndex() {
  const [params, setParams] = useSearchParams();
  const href = useManageLink();
  const [data, setData] = useState<Snapshot>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [alert, setAlert] = useState<string>();
  const [panel, setPanel] = useState<Panel>();
  const [action, confirm] = useState<"rebuild" | "clear">();
  const openPanel = params.get("panel") === "reindex" ? "reindex" : panel;
  const jobProvider = params.get("panel") === "reindex" ? params.get("reindexProvider") || undefined : undefined;
  const showProviderJobs = (id: string) => {
    const next = new URLSearchParams(params);
    next.set("panel", "reindex");
    next.set("reindexProvider", id);
    setParams(next);
  };
  const [receipt, setReceipt] = useState("");
  const request = useRef<AbortController>();
  const load = useCallback(async () => {
    request.current?.abort();
    const {signal} = request.current = new AbortController();
    setError(""); setReceipt(""); setBusy(true);
    try {
      const snapshot = await api.knowledgeOperationsIndex({signal}) as Snapshot;
      if (!signal.aborted) setData(snapshot);
    } catch (err) {
      if (!signal.aborted) setError(err instanceof Error ? err.message : "Unable to load index.");
    } finally { if (!signal.aborted) setBusy(false); }
  }, []);
  useEffect(() => { void load(); return () => request.current?.abort(); }, [load]);

  const close = () => {
    setPanel(undefined);
    if (params.get("panel") === "reindex") {
      const next = new URLSearchParams(params);
      next.delete("panel"); next.delete("reindexProvider"); setParams(next, {replace:true});
    }
  };
  // Model jobs have their own API and remain available if the index snapshot fails.
  const jobs = openPanel === "reindex" && <Drawer open className="km-sheet" title="Model reindex jobs" onClose={close}>
    {jobProvider && <p className="km-note">Provider · {jobProvider}</p>}
    <PendingJobs key={jobProvider} providerId={jobProvider} updated={load}/>
  </Drawer>;
  if (!data) return <>
    {jobs}
    {error ? <StatePanel state="error" message={error} onRetry={load}/> :
      <StatePanel state="loading" message="Checking index coverage…"/>}
  </>;
  const { index, providers = [] } = data;
  const vectors = data.health?.vectors?.indexedRows;
  const redaction = providers.find(p => p.type === "redaction" && !p.id);
  const capabilities = providers.filter(p => !p.id || !p.kind);
  const alerts = providers.filter(p => p.id && p.kind && (p.status !== "ready" || p.reindexRequired || !p.lastCallAt));
  const panelTitle = {
    maintenance: "Index maintenance", capabilities: "Built-in capabilities",
    vectors: "Local vector index", facts: "Full-text search",
  };
  const reindex = <IndexRow title="Model reindex jobs" sub="Review index changes after switching models" icon={Layers3} onClick={() => setPanel("reindex")}/>;
  const canModify = !busy && !error;
  const count = (n?: number) => n?.toLocaleString() ?? "Unavailable";
  const clearing = action === "clear";
  return <>
    {jobs}
    <header className="km-head">
      <div><h2>Search index</h2><p><Globe2 size={15}/> All projects · Latest rebuild (any scope) {index.lastRebuild?.occurred_at ? formatDate(index.lastRebuild.occurred_at) : "not recorded"}</p></div>
      <div className="km-tools">
        <Button size="sm" variant="ghost" aria-label="Refresh status" title="Refresh status" loading={busy} onClick={load}>{!busy && <RefreshCw size={16}/>}</Button>
        <Button size="sm" disabled={!canModify} onClick={() => confirm("rebuild")}><ListRestart size={17}/>Rebuild text index</Button>
        <Button size="sm" variant="ghost" aria-label="More index actions" title="More index actions" onClick={() => setPanel("maintenance")}><Ellipsis size={18}/></Button>
      </div>
    </header>
    <div role="status">{receipt && <p className="km-note km-good"><CheckCircle2 size={17} className="shrink-0" aria-hidden="true"/>{receipt}</p>}</div>
    {error && <p className="ui-field-error" role="alert">Showing previous results. {error}</p>}
    <IndexCoverage total={index.documents} indexed={index.indexedDocuments}/>
    <div className="km-section"><h3>Search services</h3><button type="button" className="km-link" onClick={() => setPanel("capabilities")}>All capabilities <ArrowRight size={15}/></button></div>
    <div className="km-list">
      <IndexRow icon={ScanText} title="Fact index" sub="Full-text search · FTS5" note={count(index.indexedFacts) + " / " + count(index.facts) + " facts"}
        result={<StatusPill status={index.indexedFacts === index.facts ? "current" : "partial"}/>} onClick={() => setPanel("facts")}/>
      <IndexRow icon={Network} tone="purple" title="Local vector index" sub="Cached embeddings" note={count(vectors) + " local vectors"}
        result={<StatusPill status={vectors === undefined ? "unknown" : vectors ? "ready" : "empty"}/>} onClick={() => setPanel("vectors")}/>
      {redaction && <IndexRow icon={ShieldCheck} tone="green" title="Redaction" sub="Sensitive data filtering" note={redaction.model}
        result={<StatusPill status={redaction.status ?? "unknown"}/>} onClick={() => setPanel("capabilities")}/>}
    </div>
    <div className="km-section"><h3>Model alerts</h3><Link className="km-link" to={href("/knowledge/integrated/models")}>All models <ArrowRight size={15}/></Link></div>
    <div className="km-list">
      {!alerts.length && <p className="km-note">No model alerts reported.</p>}
      {alerts.map(p => {
        const purpose = engines.find(engine => engine.kind === p.kind)?.label ?? p.kind;
        const pending = p.status === "pending_reindex" || (p.reindexRequired && p.status === "ready");
        const issue = pending ? "reindex required" : !p.lastCallAt && p.status !== "disabled" ? "test required"
          : (p.status ?? "unknown").replaceAll("_", " ");
        return <IndexRow key={p.id} icon={Waypoints} tone="orange" title={purpose + " · " + issue}
          sub={[p.model, p.id].filter(Boolean).join(" · ")} note={p.lastCallAt ? "Last test " + formatDate(p.lastCallAt) : "Untested"}
          result={<span className="km-link">{pending ? "Review jobs" : "Inspect model"}</span>}
          onClick={() => pending && p.id ? showProviderJobs(p.id) : setAlert(p.id)}/>;
      })}
    </div>
    {alert && <AlertDetails id={alert} close={() => setAlert(undefined)} reload={load}/>}
    {openPanel && openPanel !== "reindex" && <Drawer open className="km-sheet" title={panelTitle[openPanel]} onClose={close}>
      {openPanel === "capabilities" && <>
        <p>Local service status. Refreshing this view makes no model calls.</p>
        {capabilities.map(p => <div className="km-row" key={p.name}>
          <div className="km-copy"><strong>{p.name}</strong><small>{p.model}</small></div><StatusPill status={p.status ?? "unknown"}/>
        </div>)}
        {error && <p role="alert" className="ui-field-error">{error}</p>}
        <Button variant="ghost" className="mt-5" loading={busy} onClick={load}>Refresh status</Button>
      </>}
      {openPanel === "facts" && <>
        <p>Indexed across all projects</p>
        <div className="km-row">Documents · {count(index.indexedDocuments)} / {count(index.documents)}</div>
        <div className="km-row">Facts · {count(index.indexedFacts)} / {count(index.facts)}</div>
      </>}
      {openPanel === "vectors" && <>
        <p>{count(vectors)} cached vectors across all projects. This count excludes vectors stored by the external knowledge engine.</p>
        {reindex}
        <Link className="km-link mt-5" to={href("/knowledge/integrated/engines")}>Engine assignments <ArrowRight size={15}/></Link>
      </>}
      {openPanel === "maintenance" && <>
        <p>These actions affect all projects.</p>{reindex}
        {canModify && !!vectors ? <IndexRow icon={Trash2} tone="red" title="Clear local embeddings" sub={"Remove " + count(vectors) + " cached vectors"}
          onClick={() => { setPanel(undefined); confirm("clear"); }}/> :
          <p className="km-note">{vectors === 0 ? "Local vector cache empty." : "Refresh the index to check stored vectors."}</p>}
      </>}
    </Drawer>}
    <ConfirmDialog open={!!action} onClose={() => confirm(undefined)}
      title={clearing ? "Clear local embeddings?" : "Rebuild the text index?"}
      description={clearing ?
        "Delete " + count(vectors) + " locally cached vectors across all projects. This cannot be undone. The external knowledge engine’s index stays unchanged." :
        "Rebuild full-text search for all projects, including product documents. The index covers " + count(index.documents) +
        " documents and " + count(index.facts) + " facts. Source files, embeddings and model reindex jobs stay unchanged."}
      tone={clearing ? "danger" : "primary"} confirmLabel={clearing ? "Clear local embeddings" : "Rebuild text index"}
      onConfirm={async () => {
        setReceipt("");
        let message: string;
        if (clearing) {
          const result = await api.knowledgeOperationsInvalidateEmbeddings(undefined, "embedding-invalidate:" + Date.now()) as {deleted: number};
          message = "Cleared " + count(result.deleted) + " local vectors across all projects.";
        } else {
          const result = await api.knowledgeOperationsRebuildIndex(undefined, "index-rebuild:" + Date.now()) as {documents: number; facts: number};
          message = "Rebuilt text index for " + count(result.documents) + " documents and " + count(result.facts) + " facts.";
        }
        await load();
        setReceipt(message);
      }}/>
  </>;
}
