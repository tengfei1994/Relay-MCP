import { useEffect, useRef, useState } from "react";
import { Archive, ChevronDown } from "lucide-react";
import { api, type WikiCleanupPolicy, type WikiCleanupPreview, type WikiCleanupRules } from "../../api/client";
import type { KnowledgeScope } from "../../knowledge/integrated-search";
import { Badge, formatDate, inputClass } from "../KnowledgePrimitives";

const fields = [
  ["draftDays","Keep replaced drafts for","days",3650],
  ["keepRevisions","Keep per machine draft","revisions",100],
  ["jobDays","Keep successful jobs for","days",3650],
] as const;
const message = (error:unknown) => error instanceof Error ? error.message : "Unable to load Wiki cleanup.";
const counts = (value:Pick<WikiCleanupPreview,"drafts"|"revisions"|"jobs">) =>
  `${value.drafts.toLocaleString()} drafts · ${value.revisions.toLocaleString()} older revisions · ${value.jobs.toLocaleString()} jobs`;

export function WikiCleanup({scope}:{scope:KnowledgeScope}) {
  const [policy,setPolicy] = useState<WikiCleanupPolicy>();
  const [rules,setRules] = useState<WikiCleanupRules>();
  const [preview,setPreview] = useState<WikiCleanupPreview>();
  const [error,setError] = useState("");
  const [busy,setBusy] = useState<"preview"|"save"|"index">();
  const [needsIndex,setNeedsIndex] = useState(false);
  const indexing=useRef<AbortController>();
  useEffect(()=>()=>indexing.current?.abort(),[]);
  const [confirmed,setConfirmed] = useState(false);
  const [reload,setReload] = useState(0);
  const label = scope.projectId ? `Project ${scope.projectId} · ${scope.environment || "default environment"}` : "Global Wiki";
  const last = policy?.lastResult;
  function reset(next:WikiCleanupPolicy) {
    setPolicy(next); setRules(next.rules); setPreview(undefined); setConfirmed(false); setError(""); setNeedsIndex(false);
  }
  useEffect(()=>{
    let cancelled=false;
    api.wikiCleanupPolicy(scope).then(value=>{ if (!cancelled) reset(value); })
      .catch(err=>{ if (!cancelled) setError(message(err)); });
    return ()=>{cancelled=true;};
  },[scope,reload]);

  async function check(prepare=false) {
    if (!rules || busy) return;
    setError(""); setConfirmed(false); setPreview(undefined);
    const controller=new AbortController();
    try {
      if (prepare) {
        indexing.current=controller;
        setBusy("index");
        while (!controller.signal.aborted) {
          const state=await api.prepareWikiCleanupIndex(controller.signal);
          if (state.busy) throw new Error("Wait for imports and generation to finish, then resume indexing.");
          if (state.ready) break;
        }
        if (controller.signal.aborted) return;
      }
      setBusy("preview");
      const result=await api.previewWikiCleanup(scope,rules);
      setNeedsIndex("needsIndex" in result);
      if (!("needsIndex" in result)) setPreview(result);
    }
    catch(err) { if (!controller.signal.aborted) setError(message(err)); }
    finally { setBusy(undefined); }
  }
  async function save(enabled:boolean) {
    if (!policy || !rules || busy || (enabled && (!preview || !confirmed))) return;
    setBusy("save"); setError("");
    try { reset(await api.saveWikiCleanup(scope,enabled ? rules : policy.rules,enabled,policy.version)); }
    catch(err) { setError(message(err)); }
    finally { setBusy(undefined); }
  }
  return <details className="glass group mt-6" aria-label="Automatic Wiki cleanup">
    <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 p-4 sm:gap-3 sm:p-5">
      <Archive size={18} className="text-muted" />
      <span className="font-medium text-fg">Automatic cleanup</span>
      {policy && <Badge tone={policy.enabled?"mint":"muted"}>{policy.enabled?"Daily":"Off"}</Badge>}
      {last?.status==="failed" && <Badge tone="coral">Check backup storage</Badge>}
      <span className="order-last w-full break-words pl-[26px] text-xs text-muted sm:order-none sm:ml-auto sm:w-auto sm:pl-0">{label}</span>
      <ChevronDown size={16} className="ml-auto text-muted transition-transform group-open:rotate-180 sm:ml-0" />
    </summary>
    <div className="space-y-4 border-t border-line p-5 text-sm text-muted">
      {error && <div role="alert" className="flex flex-wrap items-center gap-3 text-coral">
        {error}<button type="button" className="underline" disabled={!!busy} onClick={()=>{setPolicy(undefined);setReload(n=>n+1);}}>Reload policy</button>
      </div>}
      {!policy && !error && <p>Loading policy…</p>}
      {policy && rules && <>
        <p>Cleanup applies only to {label}. A merged article must cover all sources of an old draft.
          The waiting period restarts when either page changes. Edited and published pages, original documents and images are protected.</p>
        {policy.enabled && <div className="flex flex-wrap items-center justify-between gap-3">
          <span>Next check {formatDate(policy.nextRun)}</span>
          <button type="button" className="ui-button ui-button-ghost ui-button-sm" disabled={!!busy} onClick={()=>void save(false)}>Turn off cleanup</button>
        </div>}
        {last && <div className="break-words text-xs">
          Last check {formatDate(policy.lastRun)} · {last.status==="busy" ? "Waiting for imports or generation to finish" :
            last.status==="failed" ? "Check failed. The server will retry." : counts(last)}
          {last.backup && <p className="mt-1 break-all">Backup {last.backup}</p>}
        </div>}
        <form onSubmit={event=>{event.preventDefault();void check();}} className="space-y-4">
          <div className="grid gap-4 md:grid-cols-3">
            {fields.map(([key,name,unit,max])=><label key={key} className="flex flex-col gap-2">
              {name}
              <span className="flex items-center gap-2">
                <input type="number" min={1} max={max} step={1} required disabled={!!busy} className={inputClass+" w-24"}
                  value={rules[key] || ""} onChange={event=>{
                    setRules({...rules,[key]:Number(event.target.value)});setPreview(undefined);setConfirmed(false);setNeedsIndex(false);
                  }}/>
                {unit}
              </span>
            </label>)}
          </div>
          <button type="submit" disabled={!!busy} className="ui-button ui-button-ghost ui-button-sm">
            {busy==="preview" ? "Checking…" : "Preview cleanup"}
          </button>
        </form>
        {needsIndex && <div className="space-y-2" aria-live="polite">
          <p>To finish this preview, prepare a link index across all Wiki pages and revisions.
            This saves page IDs and link fingerprints in batches. It does not enable cleanup or remove content.</p>
          {busy==="index" ? <button type="button" className="underline" onClick={()=>indexing.current?.abort()}>Pause after this batch</button>
            : <button type="button" className="ui-button ui-button-ghost ui-button-sm" disabled={!!busy}
                onClick={()=>void check(true)}>Prepare link index and retry</button>}
        </div>}
        {preview && <div className="space-y-3 border-t border-line pt-4" aria-live="polite">
          <p className="font-medium text-fg">Eligible now · {counts(preview)}</p>
          <p>{preview.waiting} replaced drafts are still in the waiting period. Each batch backs up and verifies up to {preview.batchSize} items before removal.</p>
          {preview.busy && <p className="text-sun">Cleanup will wait for active imports and generation to finish.</p>}
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-1" disabled={!!busy} checked={confirmed} onChange={event=>setConfirmed(event.target.checked)} />
            I understand that eligible items will be removed automatically from {label}, including future matches. Old draft links may stop working.
          </label>
          <button type="button" className="ui-button ui-button-primary ui-button-sm" disabled={!confirmed||!!busy} onClick={()=>void save(true)}>
            {policy.enabled ? "Save cleanup rules" : "Enable daily cleanup"}
          </button>
        </div>}
      </>}
    </div>
  </details>;
}
