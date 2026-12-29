import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronRight, Plus, RefreshCw, Search } from "lucide-react";
import { api, type PendingReindex, type ProviderConnection } from "../../api/client";
import { engines, modelLibrary, modelLibraryStatus, modelTestStatus, type Assignments, type LibraryModel, type RuntimeModel } from "../../knowledge/provider-models";
import { formatDate } from "../KnowledgePrimitives";
import { useManageLink } from "./ManageFrame";
import { Button, ConfirmDialog, Dialog, Drawer, Field, Input, Select, useToast } from "../ui";

const failure = (error: unknown) => error instanceof Error ? error.message : "Unable to update models.";
const usage = (model: LibraryModel, bound: Assignments) =>
  engines.filter(e => model.records.some(r => r.id === bound[e.kind])).map(e => e.label);

export function ModelLibrary({ connections, providers, isAdmin, jobs, bound, engineKnown, reload }: {
  connections: ProviderConnection[]; providers: RuntimeModel[]; isAdmin: boolean; jobs: PendingReindex[];
  bound: Assignments; engineKnown: boolean; reload: () => void;
}) {
  const href = useManageLink();
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const [managing, setManaging] = useState("");
  const [removing, setRemoving] = useState<LibraryModel>();
  const library = useMemo(() => modelLibrary(providers, connections), [providers, connections]);
  const found = library.filter(m => (m.name + "-" + m.modelId + " " + usage(m, bound).join(" ")).toLowerCase().includes(query.trim().toLowerCase()));
  const current = library.find(m => m.value === managing);
  const canAdd = isAdmin && connections.length > 0;
  return <section className="settings-section" aria-label="Models">
    <header className="settings-header">
      <div><h2>Models</h2><p>{isAdmin ? <>Test models or change <Link to={href("/knowledge/integrated/engines")}>engine assignments</Link>.</> : "Available models and their latest test results."}</p></div>
      <div className="settings-tools">
        {!!library.length && <label className="settings-search">
          <Search size={15}/><Input type="search" aria-label="Search saved models" placeholder="Search provider or model"
            value={query} onChange={e => setQuery(e.target.value)}/>
        </label>}
        {canAdd && <Button size="sm" variant="primary" onClick={() => setAdding(true)}><Plus size={15}/>Add models</Button>}
        {isAdmin && !canAdd && <Link className="ui-button ui-button-primary ui-button-sm" to={href("/knowledge/integrated/providers")}>Connect a provider</Link>}
      </div>
    </header>
    <div className="km-list">
      {!found.length && <p className="settings-empty">{library.length ? "No models match your search." : "No models added yet."}</p>}
      {found.map(model => {
        const uses = usage(model, bound);
        const status = model.missing ? "Missing from catalog" : modelLibraryStatus(model.records);
        return <button type="button" className="km-row" key={model.value} onClick={() => setManaging(model.value)}>
          <span className="km-icon" aria-hidden="true">{model.name.slice(0, 2).toUpperCase()}</span>
          <span className="km-copy"><strong>{model.modelId}</strong><small>{model.name}
            {isAdmin && " · " + (uses.join(", ") || (engineKnown ? "Unassigned" : "Assignments unavailable"))}</small></span>
          <span className={status.includes("Test failed") || model.missing ? "km-bad" : status === "Test passed" ? "km-good" : "km-muted"}>{status}</span>
          <ChevronRight size={17} aria-hidden="true"/>
        </button>;
      })}
    </div>
    {adding && <AddModels connections={connections} close={() => setAdding(false)} reload={reload}/>}
    {current && <ModelDetails key={current.value} model={current} isAdmin={isAdmin} bound={isAdmin ? bound : undefined} close={() => setManaging("")} reload={reload}
      onRemove={() => { setManaging(""); setRemoving(current); }}/>}
    <ConfirmDialog open={!!removing} title={"Remove " + removing?.modelId + "?"}
      description={"Removes the model from " + removing?.name + ", including its test history and cached image descriptions. The provider and token are kept."}
      tone="danger" confirmLabel="Remove model" onClose={() => setRemoving(undefined)} onConfirm={async () => {
        if (removing?.connectionId) {
          await api.knowledgeRemoveModel(removing.connectionId, removing.modelId);
          reload();
        }
      }}/>
    {!isAdmin && !!jobs.length && <ReindexJobs jobs={jobs} isAdmin={false} reload={reload}/>}
    {isAdmin && !!jobs.length && <p className="km-note"><Link to={href("/knowledge/operations/index?panel=reindex")}>Review pending model reindex jobs ({jobs.length})</Link></p>}
  </section>;
}

function AddModels({connections, close, reload}: {connections: ProviderConnection[]; close: () => void; reload: () => void}) {
  const toast = useToast();
  const [catalog, setCatalog] = useState(connections);
  const [id, setId] = useState(connections[0].id);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [limit, setLimit] = useState(100);
  const [busy, setBusy] = useState<"refresh" | "save">();
  const [error, setError] = useState("");
  const provider = catalog.find(c => c.id === id)!;
  const included = new Set(provider.includedModels);
  const available = provider.models.filter(m => !included.has(m));
  const matches = available.filter(m => m.toLowerCase().includes(query.trim().toLowerCase()));
  async function refresh() {
    setBusy("refresh"); setError("");
    try {
      const next = await api.knowledgeConnectionRefresh(id);
      setCatalog(list => list.map(c => c.id === id ? next : c));
      setSelected(prev => prev.filter(m => next.models.includes(m) && !next.includedModels.includes(m)));
      setLimit(100); reload();
    } catch (err) { setError(failure(err)); }
    finally { setBusy(undefined); }
  }
  async function save() {
    setBusy("save"); setError("");
    try {
      await api.knowledgeAddModels(id, selected);
      toast.success("Models added to " + provider.name + ".");
      close(); reload();
    } catch (err) { setError(failure(err)); }
    finally { setBusy(undefined); }
  }
  return <Dialog open title="Add models" description="Select models from one provider’s catalog."
    busy={!!busy} dirty={!!selected.length} onClose={close} footer={<>
      <Button variant="ghost" onClick={close} disabled={!!busy}>Cancel</Button>
      <Button variant="primary" onClick={() => void save()} disabled={!selected.length || !!busy} loading={busy === "save"}>
        Add selected{selected.length ? " (" + selected.length + ")" : ""}
      </Button>
    </>}>
    <fieldset disabled={!!busy} className="space-y-4">
      <Field label="Provider">
        <Select value={id} onChange={event => {
          setId(event.target.value); setQuery(""); setSelected([]); setLimit(100); setError("");
        }}>{catalog.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</Select>
      </Field>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="settings-meta">{available.length} available · {included.size} already added</span>
        <Button size="sm" variant="ghost" onClick={() => void refresh()} loading={busy === "refresh"}>
          <RefreshCw size={14}/>Refresh catalog
        </Button>
      </div>
      <Input type="search" aria-label="Search catalog" placeholder="Search model IDs" value={query}
        onChange={event => { setQuery(event.target.value); setLimit(100); }}/>
      <div className="model-catalog" key={id + ":" + query}>
        {!matches.length && <p className="settings-empty">{available.length ? "No matches." : "No other models listed. Refresh the catalog to check for more."}</p>}
        {matches.slice(0, limit).map(model => <label key={model} className="settings-check">
          <input type="checkbox" checked={selected.includes(model)} disabled={selected.length >= 250 && !selected.includes(model)}
            onChange={event => setSelected(event.target.checked ? [...selected, model] : selected.filter(m => m !== model))}/>
          {model}
        </label>)}
        {matches.length > limit && <Button size="sm" variant="ghost" onClick={() => setLimit(n => n + 100)}>Show more</Button>}
      </div>
      {selected.length >= 250 && <p className="settings-meta">You can add up to 250 models at a time.</p>}
    </fieldset>
    {error && <p role="alert" className="text-sm text-coral">{error}</p>}
  </Dialog>;
}

export function ModelDetails({model, bound, close, onRemove, reload, isAdmin}: {
  model: LibraryModel; bound?: Assignments; close: () => void; onRemove?: () => void; reload: () => void; isAdmin: boolean;
}) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [requestId, requestTest] = useState("");
  const record = model.records.find(p => p.id === requestId);
  const prompt = useRef<HTMLDivElement>(null);
  const done = useRef<HTMLButtonElement>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const previous = useRef("");
  useLayoutEffect(() => {
    if (record?.id) {
      previous.current = record.id;
      prompt.current?.focus();
    } else if (previous.current) {
      const button = buttons.current.get(previous.current);
      (button && !button.disabled ? button : done.current)?.focus();
      previous.current = "";
    }
  }, [record?.id, busy]);
  const toast = useToast();
  const uses = bound ? usage(model, bound) : [];
  async function test(record: RuntimeModel) {
    if (!isAdmin || busy) return;
    setBusy(record.id); setError("");
    try {
      if (record.status === "disabled" && model.connectionId) {
        await api.knowledgePrepareModel(model.connectionId, record.kind, model.modelId, record.id);
      } else {
        const { report } = await api.knowledgeManagedProviderTest(record.id);
        if (!report.ok) {
          const purpose = engines.find(e => e.kind === record.kind)?.label ?? record.kind;
          const status = report.httpStatus && report.httpStatus >= 400 ? "provider returned HTTP " + report.httpStatus : "";
          const reason = [status, report.failureMessage].filter(Boolean).join(". ") || report.errorCode || "request failed";
          setError(purpose + " test failed — " + reason + ". Provider credentials are unchanged.");
          reload(); return;
        }
      }
      toast.success(model.modelId + " passed the test.");
      close(); reload();
    } catch (err) { setError(failure(err)); }
    finally { setBusy(""); requestTest(""); }
  }
  return <Drawer className="km-sheet" open onClose={close} title={model.modelId} description={model.name} busy={!!busy}
    footer={record ? <>
      <Button variant="ghost" disabled={!!busy} onClick={() => requestTest("")}>Cancel</Button>
      <Button loading={!!busy} onClick={() => void test(record)}>{record.status === "disabled" ? "Test and enable" : "Run model test"}</Button>
    </> : <>
      {isAdmin && onRemove && model.connectionId && <Button variant="danger" disabled={!!uses.length} onClick={onRemove}>Remove model</Button>}
      <Button ref={done} variant="ghost" onClick={close}>Done</Button>
    </>}>
    {record ? <div ref={prompt} tabIndex={-1} className="space-y-4">
      <strong>Test {engines.find(e => e.kind === record.kind)?.label ?? record.kind} with {model.name}?</strong>
      <p>This sends a synthetic request to the provider. Charges may apply.</p>
      {record.status === "disabled" && <p>Passing the test will enable this model for this purpose.</p>}
    </div> : <>
      {bound && <p>{uses.length ? "Assigned to " + uses.join(", ") + ". Reassign before removing." : "No active assignments reported."}</p>}
      {!model.records.length && <p>Relay tests a model when it is first assigned to an engine.</p>}
      {model.records.map(p => <div key={p.id} className="km-row">
        <div className="km-copy"><strong>{engines.find(e => e.kind === p.kind)?.label ?? p.kind}</strong>
          <small>Last test · {p.lastTestAt ? formatDate(p.lastTestAt) : "Not recorded"}</small>
          <small className={p.lastErrorCode ? "km-bad" : undefined}>{p.status === "disabled" ? "Disabled" : p.lastErrorCode || modelTestStatus(p)}</small>
          {p.kind === "embedding" && <small>{p.dimensions ?? "Unknown"} dimensions · Index v{p.indexVersion ?? "—"}</small>}
        </div>
        {isAdmin && <Button variant="ghost" size="sm" disabled={p.status === "disabled" && !p.connectionId}
          ref={button => { if (button) buttons.current.set(p.id, button); else buttons.current.delete(p.id); }}
          onClick={() => { setError(""); requestTest(p.id); }}>Review test</Button>}
      </div>)}
      {isAdmin && !!model.records.length && <p className="km-note">Tests use synthetic data. Provider charges may apply.</p>}
      {error && <p role="alert" className="ui-field-error">{error}</p>}
    </>}
  </Drawer>;
}

export function ReindexJobs({jobs, isAdmin, reload}: {jobs: PendingReindex[]; isAdmin: boolean; reload: () => void}) {
  const [jobId, selectJob] = useState<string>();
  const target = jobs.find(item => item.job.id === jobId);
  return <section className="space-y-4 text-sm">
    <p>Verify the new model’s vectors before marking the job complete. Rebuilding the text index does not generate embeddings.</p>
    {!jobs.length && <p>No pending model reindex jobs.</p>}
    {jobs.map(({provider, job}) => <div key={job.id} className="km-row">
      <div className="km-copy"><strong>{provider.connectionName || provider.provider} · {provider.id}</strong>
        <small>Job {job.id}</small>
        <small>{job.fromModelId || "?"} → {job.toModelId} · Index v{job.indexVersion} · {job.errorCode || job.status}</small></div>
      {isAdmin && <Button size="sm" variant="ghost" onClick={() => selectJob(job.id)}>Mark complete</Button>}
    </div>)}
    <ConfirmDialog open={!!target} title="Mark reindex complete?" confirmLabel="Mark complete"
      description={target ? "Confirm that you verified " + target.job.toModelId + " index v" + target.job.indexVersion +
        " for " + target.provider.id + " (job " + target.job.id + "). This does not build an index." : ""}
      onClose={() => selectJob(undefined)} onConfirm={async () => {
        if (isAdmin && target) { await api.knowledgeManagedProviderReindexComplete(target.job.id); reload(); }
      }}/>
  </section>;
}
