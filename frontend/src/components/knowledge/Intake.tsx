import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api, type IntakeBinding, type IntakePreview, type IntakeSelection, type IntakeStats } from "../../api/client";
import { Button, Combobox, Input, Select } from "../ui";
import type { ProviderConnection } from "../../api/client";
import { modelChoices, resolveModel, selectedModel, type RuntimeModel } from "../../knowledge/provider-models";

const message = (err:unknown) => err instanceof Error ? err.message : "Request failed";
const panel = "min-w-0 space-y-4 rounded-panel border border-line p-5";
type CatalogProps = { providers: RuntimeModel[]; connections: ProviderConnection[] };

function DefaultProvider({binding,providers,connections,refresh}:CatalogProps & {binding:IntakeBinding;refresh:()=>void}) {
  const choices = useMemo(() => modelChoices(binding.purpose, providers, connections), [binding.purpose, providers, connections]);
  const current = selectedModel(choices, binding.providerId);
  const [pending,setChoice] = useState<string>();
  const choice = pending ?? current;
  const [automatic,setAutomatic] = useState(!!binding.enabledAt);
  const [consent,setConsent] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const memory = binding.purpose==="candidate_llm";
  const changed = choice !== current || automatic !== !!binding.enabledAt;
  const selected = choices.find(c => c.value === choice);
  const confirm = memory && automatic && !!choice;
  async function save() {
    setBusy(true);setError("");
    try {
      const id = choice ? await resolveModel(choices, choice, binding.purpose, api.knowledgePrepareModel) : null;
      await api.intakeConfigure(binding.purpose,id,automatic);
      refresh();
    }
    catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  }
  return <section className={panel}>
    <Combobox label={memory ? "Memory extraction" : "Image descriptions (Vision)"} value={choice} disabled={busy}
      onChange={value=>{setChoice(value);setConsent(false);setError("");}}
      options={[{value:"",label:memory ? "Local review drafts · no model" : "No default"}, ...choices]}/>
    <p className="text-sm text-muted">{memory ? "Only evidence-backed work enters the queue. Every draft needs human review." :
      "Use this model for screenshot previews and confirmed batches. The test sends only a synthetic color swatch."}</p>
    {memory && <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={automatic} disabled={busy}
      onChange={event=>{setAutomatic(event.target.checked);setConsent(false);}}/>Automatically extract new work across projects</label>}
    {changed && confirm && <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1"
      checked={consent} onChange={event=>setConsent(event.target.checked)}/>Allow this provider to process project summaries and redacted evidence excerpts.</label>}
    {selected && !selected.providerId && <p className="text-xs text-muted">Saving tests this model with synthetic data. API charges may apply.</p>}
    <Button variant="ghost" size="sm" disabled={!changed || busy || (confirm && !consent) || (!!choice && (!selected || selected.disabled))}
      loading={busy} onClick={()=>void save()}>{selected && !selected.providerId ? "Test and save default" : "Save default"}</Button>
    {error && <p role="alert" className="text-sm text-coral">{error}</p>}
  </section>;
}

export function IntakeDefaults({providers,connections,reload}:CatalogProps & {reload:()=>void}) {
  const [stats,setStats]=useState<IntakeStats>();
  const [revision,setRevision]=useState(0);
  const [error,setError]=useState("");
  useEffect(()=>{
    let live=true;
    api.intakeStats().then(value=>{if(live){setStats(value);setError("");}}).catch(err=>{if(live)setError(message(err));});
    return ()=>{live=false;};
  },[providers,revision]);
  return <div className="space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-medium">Processing defaults</h3>
      <Link className="text-sm text-mint underline" to="/knowledge/memory">Preview batches and activity</Link>
    </div>
    {stats && <div className="grid gap-4 lg:grid-cols-2">
      {[stats.memory,stats.vision].map(item=><DefaultProvider key={item.purpose+item.generation} binding={item}
        providers={providers} connections={connections} refresh={()=>{setRevision(n=>n+1);reload();}}/>)}
    </div>}
    {error && <p role="alert" className="text-sm text-coral">{error}</p>}
  </div>;
}

export function IntakeActivity({stats,refresh,projects}:{stats:IntakeStats;refresh:()=>void;projects:{id:number;name:string}[]}) {
  const [selection,setSelection]=useState<IntakeSelection>({source:"observations",limit:5});
  const [batch,setBatch]=useState<IntakePreview>();
  const [busy,setBusy]=useState(false);
  const [confirmed,setConfirmed]=useState(false);
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const vision=selection.source==="images", binding=vision?stats.vision:stats.memory;
  const change=(next:IntakeSelection)=>{setSelection(next);setBatch(undefined);setConfirmed(false);setError("");setNotice("");};
  const run=async(queue:boolean)=>{
    setBusy(true);setError("");setNotice("");setConfirmed(false);
    try {
      if(queue && batch && confirmed) {
        const result=await api.intakeQueue(selection,batch.token);
        setNotice(`${result.queued} queued. Processing continues in the background.`);setBatch(undefined);refresh();
      } else setBatch(await api.intakePreview(selection));
    } catch(err) {setError(message(err));setBatch(undefined);}
    finally {setBusy(false);}
  };
  const hits=stats.usage["memory.search_hit"] ?? 0;
  const waiting=(values:Record<string,number>)=>(values.queued??0)+(values.running??0);
  return <section className={panel}>
    <header className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-lg font-semibold">Processing activity</h2>
      <div className="flex items-center gap-4"><Link className="text-sm text-mint underline" to="/knowledge/integrated/providers">Provider settings</Link>
        <Button variant="ghost" size="sm" onClick={refresh}>Refresh</Button></div>
    </header>
    <div className="grid gap-4 text-sm sm:grid-cols-2 xl:grid-cols-4">
      <div><strong>Memory extraction · {stats.memory.enabledAt ? stats.memory.ready ? "On" : "Paused" : "Off"}</strong>
        <p className="text-muted">{stats.observations} observations · {stats.processed} selected sources</p>
        <p className="text-muted">{waiting(stats.jobs)} active · {stats.jobs.done??0} finished · {stats.fallback} local drafts · {stats.jobs.failed??0} failed</p></div>
      <div><strong>Awaiting review</strong><p className="text-muted">{stats.submissions.pending??0} submissions · {(stats.insights.draft??0)+(stats.insights.edited??0)} extracted · {stats.legacy} historical</p>
        <Link className="text-mint underline" to="/knowledge/memory-submissions">Review all sources</Link></div>
      <div><strong>Confirmed and used</strong><p className="text-muted">{stats.confirmed.project??0} project · {stats.confirmed.general??0} general</p>
        <p className="text-muted">{hits+(stats.usage["memory.search"]??0)} MCP searches · {hits} with results · {stats.usage["memory.reused"]??0} reported uses</p></div>
      <div><strong>Vision</strong><p className="text-muted">{stats.described} descriptions · {waiting(stats.images)} active · {stats.images.failed??0} failed</p></div>
    </div>
    <div className="space-y-3 border-t border-line pt-4">
      <h3 className="font-medium">Process a batch</h3>
      <fieldset disabled={busy} className="flex min-w-0 flex-wrap items-end gap-3 text-sm">
        <label>Source<Select className="mt-1" value={selection.source} onChange={e=>change({source:e.target.value as IntakeSelection["source"],limit:selection.limit})}>
          <option value="observations">Work observations</option><option value="legacy">Historical drafts</option><option value="images">Product screenshots</option>
        </Select></label>
        {vision ? <label>Product version<Input className="mt-1" placeholder="All versions" value={selection.version??""} onChange={e=>change({...selection,version:e.target.value || undefined})}/></label>
          : <label>Project<Select className="mt-1" value={selection.projectId??""} onChange={e=>change({...selection,projectId:e.target.value||undefined})}>
            <option value="">All projects</option>{projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</Select></label>}
        <label>Batch limit<Select className="mt-1" value={selection.limit} onChange={e=>change({...selection,limit:Number(e.target.value)})}>
          {[1,5,10,25].map(n=><option key={n}>{n}</option>)}</Select></label>
        <label className="flex items-center gap-2 py-2"><input type="checkbox" checked={!!selection.retryFailed}
          onChange={e=>change({...selection,retryFailed:e.target.checked})}/>Retry failed only</label>
        <Button variant="ghost" disabled={busy || !binding.ready} onClick={()=>void run(false)}>Preview batch</Button>
      </fieldset>
      <p className="text-sm text-muted">{!binding.ready ? "Bind a tested provider before processing." : vision ?
        "Scans published screenshots at least 400 × 180 px. Identical files and cached descriptions are skipped." :
        "Preview checks evidence and project access locally. Routine success logs and previously processed sources are excluded."}</p>
      {batch && <div className="space-y-3 text-sm">
        <p>{batch.scanned} scanned · {batch.count} selected · {batch.duplicate} similar or repeated · {batch.waiting} waiting · {vision ?
          `${batch.cached} cached · ${batch.failed} failed` : `${batch.noEvidence} without evidence · ${batch.ineligible} ineligible`}</p>
        <ol className="max-h-72 divide-y divide-line overflow-auto">{batch.preview.map((row,index)=><li key={index} className="break-words py-2">
          <p>{vision ? [row.title,row.caption].filter(Boolean).join(" · ") : row.statement}</p>
          <span className="text-xs text-muted">{[row.version,row.environment,vision ? `${row.width} × ${row.height}` :
            `Project ${row.projectId} · ${row.sources} sources · ${row.evidence} evidence records`].filter(Boolean).join(" · ")}</span>
        </li>)}</ol>
        {batch.count>0 && <>
          <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>
            {batch.providerId ? `Allow ${batch.connectionName ?? batch.providerId}-${batch.modelId} to process ${batch.count} ${vision?"image previews":"summaries with redacted evidence excerpts"}. API charges may apply.` :
              `Create ${batch.count} local drafts for review without calling a model.`}</label>
          <Button variant="primary" disabled={!confirmed || busy} onClick={()=>void run(true)}>Queue this batch</Button>
        </>}
      </div>}
      {error && <p role="alert" className="text-sm text-coral">{error}</p>}
      {notice && <p role="status" className="text-sm text-mint">{notice}</p>}
    </div>
  </section>;
}

export function GeneralizeMemory({id}:{id:string}) {
  const [title,setTitle]=useState(""),[statement,setStatement]=useState(""),[safe,setSafe]=useState(false);
  const [status,setStatus]=useState(""),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  const submit=async()=>{
    setBusy(true);setError("");
    try { setStatus((await api.generalizeMemory(id,title,statement)).submission.status); }
    catch(err){setError(message(err));} finally {setBusy(false);}
  };
  return <details className={panel}>
    <summary className="cursor-pointer font-medium">Propose a general lesson</summary>
    <p className="text-sm text-muted">Rewrite the lesson for other projects. The original and its evidence stay private. A reviewer must approve the new submission.</p>
    <Input aria-label="General title" placeholder="General title" maxLength={300} value={title} onChange={e=>{setTitle(e.target.value);setSafe(false);}}/>
    <textarea aria-label="General lesson" className="ui-control min-h-28 w-full" placeholder="Reusable lesson and limits" maxLength={8000} value={statement} onChange={e=>{setStatement(e.target.value);setSafe(false);}}/>
    <label className="flex gap-2 text-sm"><input type="checkbox" checked={safe} onChange={e=>setSafe(e.target.checked)}/>I removed project names, identifiers, paths and private data.</label>
    <Button variant="primary" disabled={busy||!!status||!title.trim()||!statement.trim()||!safe} onClick={()=>void submit()}>Submit for review</Button>
    {status && <p role="status">Submission · {status}</p>}{error && <p role="alert" className="text-sm text-coral">{error}</p>}
  </details>;
}
