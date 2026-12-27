import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Plus, RefreshCw, Search } from "lucide-react";
import { api, type PendingReindex, type ProviderConnection } from "../../api/client";
import { engines, modelLibrary, type Assignments, type LibraryModel, type RuntimeModel } from "../../knowledge/provider-models";
import { formatDate } from "../KnowledgePrimitives";
import { Button, ConfirmDialog, Dialog, Field, Input, Select, useToast } from "../ui";

const failure = (error: unknown) => error instanceof Error ? error.message : "Unable to update models.";
const usage = (model: LibraryModel, bound: Assignments) =>
  engines.filter(e => model.records.some(r => r.id === bound[e.kind])).map(e => e.label);

export function ModelLibrary({ connections, providers, isAdmin, jobs, bound, engineKnown, reload }: {
  connections: ProviderConnection[]; providers: RuntimeModel[]; isAdmin: boolean; jobs: PendingReindex[];
  bound: Assignments; engineKnown: boolean; reload: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const [managing, setManaging] = useState("");
  const [removing, setRemoving] = useState<LibraryModel>();
  const library = useMemo(() => modelLibrary(providers, connections), [providers, connections]);
  const found = library.filter(m => (m.name + "-" + m.modelId).toLowerCase().includes(query.trim().toLowerCase()));
  const current = library.find(m => m.value === managing);
  const canAdd = isAdmin && connections.length > 0;
  return <section className="settings-section" aria-label="Models">
    <header className="settings-header">
      <div><h2>Models</h2><p>Choose which models appear in <Link to="/knowledge/integrated/engines">Engine assignments</Link>.</p></div>
      <div className="settings-tools">
        {!!library.length && <label className="settings-search">
          <Search size={15}/><Input type="search" aria-label="Search saved models" placeholder="Search provider or model"
            value={query} onChange={e => setQuery(e.target.value)}/>
        </label>}
        {canAdd && <Button size="sm" variant="primary" onClick={() => setAdding(true)}><Plus size={15}/>Add models</Button>}
        {isAdmin && !canAdd && <Link className="ui-button ui-button-primary ui-button-sm" to="/knowledge/integrated/providers">Connect a provider</Link>}
      </div>
    </header>
    <div className="settings-list">
      <div className="settings-row model-row settings-columns" aria-hidden="true">
        <span>Model ID</span><span>Provider</span><span>Assigned to</span><span/>
      </div>
      {!found.length && <p className="settings-empty">{library.length ? "No models match your search." : "No models added yet."}</p>}
      {found.map(model => {
        const uses = usage(model, bound);
        return <div key={model.value} className="settings-row model-row">
          <div><strong>{model.modelId}</strong>
            {model.missing && <p className="text-sun">Missing from the latest catalog</p>}
            {model.records.some(p => p.lastErrorCode || p.status === "disabled") && <p className="text-sun">Check model tests</p>}
            {model.records.some(p => !p.lastTestAt && !p.lastErrorCode && p.status !== "disabled") && <p className="settings-meta">Current token untested</p>}
          </div>
          <span className="settings-provider">{model.name}</span>
          <span className="settings-meta">{uses.join(", ") || (engineKnown ? "Unassigned" : "Unavailable")}</span>
          {isAdmin && <div className="settings-actions">
            <Button variant="ghost" size="sm" onClick={() => setManaging(model.value)}>Manage</Button>
          </div>}
        </div>;
      })}
    </div>
    {adding && <AddModels connections={connections} close={() => setAdding(false)} reload={reload}/>}
    {current && <ModelDetails model={current} bound={bound} close={() => setManaging("")} reload={reload}
      onRemove={() => { setManaging(""); setRemoving(current); }}/>}
    <ConfirmDialog open={!!removing} title={"Remove " + removing?.modelId + "?"}
      description={"Removes the model from " + removing?.name + ", including its test history and cached image descriptions. The provider and token are kept."}
      tone="danger" confirmLabel="Remove model" onClose={() => setRemoving(undefined)} onConfirm={async () => {
        if (removing?.connectionId) {
          await api.knowledgeRemoveModel(removing.connectionId, removing.modelId);
          reload();
        }
      }}/>
    {!!jobs.length && <ReindexJobs jobs={jobs} isAdmin={isAdmin} reload={reload}/>}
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

function ModelDetails({model, bound, close, onRemove, reload}: {
  model: LibraryModel; bound: Assignments; close: () => void; onRemove: () => void; reload: () => void;
}) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const uses = usage(model, bound);
  async function test(record: RuntimeModel) {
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
        }
      }
      reload();
    } catch (err) { setError(failure(err)); }
    finally { setBusy(""); }
  }
  return <Dialog open onClose={close} title={model.modelId} description={model.name} busy={!!busy}
    footer={<>
      {model.connectionId && <Button variant="danger" disabled={!!busy || !!uses.length} onClick={onRemove}>Remove model</Button>}
      <Button variant="ghost" disabled={!!busy} onClick={close}>Done</Button>
    </>}>
    <div className="space-y-4 text-sm">
      <p>{uses.length ? "Assigned to " + uses.join(", ") + ". Reassign before removing." : "No active assignments reported."}</p>
      {!model.records.length ? <p className="settings-meta">Relay tests this model when you first assign it to an engine.</p> :
        <p className="settings-meta">Tests use synthetic data. Provider charges may apply.</p>}
      {model.records.map(p => <div key={p.id} className="flex flex-wrap items-center justify-between gap-2">
        <div><strong>{engines.find(e => e.kind === p.kind)?.label ?? p.kind}</strong>
          <p className="settings-meta">{p.status === "disabled" ? "Disabled" : p.lastErrorCode || (p.lastTestAt ? "Tested " + formatDate(p.lastTestAt) : "Untested")}</p>
          {p.kind === "embedding" && <p className="settings-meta">{p.dimensions} dimensions · Index v{p.indexVersion}</p>}
        </div>
        <Button variant="ghost" size="sm" loading={busy === p.id} disabled={!!busy || (p.status === "disabled" && !p.connectionId)}
          onClick={() => void test(p)}>{p.status === "disabled" ? "Test and enable" : "Test"}</Button>
      </div>)}
      {error && <p role="alert" className="text-coral">{error}</p>}
    </div>
  </Dialog>;
}

function ReindexJobs({jobs, isAdmin, reload}: {jobs: PendingReindex[]; isAdmin: boolean; reload: () => void}) {
  const [error, setError] = useState("");
  return <section className="mt-6 space-y-3 text-sm">
    <h3 className="font-medium">Pending reindex</h3>
    {jobs.map(({provider, job}) => <div key={job.id} className="flex flex-wrap items-center justify-between gap-2">
      <span>{provider.connectionName || provider.provider} · {job.fromModelId || "?"} → {job.toModelId} · Index v{job.indexVersion} · {job.errorCode || job.status}</span>
      {isAdmin && <Button size="sm" variant="ghost" onClick={async () => {
        try { await api.knowledgeManagedProviderReindexComplete(job.id); reload(); }
        catch (err) { setError(failure(err)); }
      }}>Mark complete</Button>}
    </div>)}
    {error && <p role="alert" className="text-coral">{error}</p>}
  </section>;
}
