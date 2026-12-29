import { useMemo, useState } from "react";
import { useManageLink } from "./ManageFrame";
import { Link } from "react-router-dom";
import { api, type EngineStatus, type ProviderConnection } from "../../api/client";
import {
  assignmentIds, engines, modelChoices, resolveModel, selectedModel,
  type Assignments, type IntakeSettings, type RuntimeModel,
} from "../../knowledge/provider-models";
import { Button, Combobox, useToast } from "../ui";

export function EngineAssignments({ engine, intake, connections, providers, reload }: {
  engine?: EngineStatus; intake: IntakeSettings; connections: ProviderConnection[]; providers: RuntimeModel[]; reload: () => void;
}) {
  const href = useManageLink();
  const toast = useToast();
  const [draft, setDraft] = useState<Assignments>({});
  const [automaticDraft, setAutomatic] = useState<boolean>();
  const automatic = automaticDraft ?? !!intake.memory.enabledAt;
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const coreUnavailable = !engine || ["not_installed", "initializing", "unavailable"].includes(engine.phase);
  const options = useMemo(() => {
    const ids = assignmentIds(engine, intake);
    return engines.map(field => {
      const choices = modelChoices(field.kind, providers, connections);
      const id = ids[field.kind];
      const current = selectedModel(choices, id);
      if (id && !current) {
        const missing = JSON.stringify([id]);
        choices.unshift({ value: missing, label: "Unavailable model", providerId:id, modelId:"", disabled:true });
      }
      const core = field.key !== "memory" && field.key !== "vision";
      return { ...field, choices, core, current: current || selectedModel(choices, id) };
    });
  }, [engine, intake, connections, providers]);
  const rows = options.map(field => {
    const {kind, current, choices} = field;
    const value = draft[kind] ?? current;
    const selected = choices.find(c => c.value === value);
    const changed = current !== value || (kind === "candidate_llm" && automatic !== !!intake.memory.enabledAt);
    return { ...field, value, selected, changed };
  });
  const changes = rows.filter(r => r.changed);
  const coreChanges = changes.some(r => r.core);
  const needsEmbedding = coreChanges && !rows.find(r => r.kind === "embedding")?.value;
  const confirm = automatic && changes.some(r => r.kind === "candidate_llm" && r.value);
  const retry = !changes.length && engine && ["failed", "stale"].includes(engine.phase) && !!engine.embeddingProviderId;
  const valid = (changes.length || retry) && !needsEmbedding && (!confirm || consent)
    && !changes.some(r => (r.core && coreUnavailable) || (r.value && (!r.selected || r.selected.disabled)));
  const hasModels = rows.some(r => r.choices.length);
  function reset() {
    setDraft({}); setConsent(false); setAutomatic(undefined); setError("");
  }
  async function save() {
    if (busy || !valid) return;
    setBusy(true); setError("");
    let step = "";
    const saved: string[] = [];
    try {
      // A failed test must leave every current assignment in place.
      const resolved = new Map<string, string | null>();
      for (const row of changes) {
        step = row.label;
        const id = row.value ? await resolveModel(row.choices, row.value, row.kind, api.knowledgePrepareModel) : null;
        resolved.set(row.key, id);
      }
      if (coreChanges || retry) {
        step = "Knowledge engine";
        const core = changes.filter(r => r.core);
        const body = Object.fromEntries(core.map(r => [r.key, resolved.get(r.key)!]));
        await api.knowledgeEngineInitialize(body);
        saved.push(...core.map(r => r.label));
      }
      const local = changes.flatMap(row => {
        if (row.kind !== "candidate_llm" && row.kind !== "vision_llm") return [];
        const memory = row.kind === "candidate_llm";
        return [{purpose:row.kind, providerId:resolved.get(row.key)!, automatic:memory && automatic,
          generation:(memory ? intake.memory : intake.vision).generation}];
      });
      if (local.length) {
        step = changes.filter(r => !r.core).map(r => r.label).join(", ");
        await api.intakeConfigure(local);
      }
      reset();
      toast.success("Engine assignments saved.");
      reload();
    } catch (err) {
      setConsent(false);
      setError((saved.length ? "Saved " + saved.join(", ") + ". " : "") + step + " — " +
        (err instanceof Error ? err.message : "Unable to save changes."));
      reload();
    } finally { setBusy(false); }
  }

  return <section className="settings-section" aria-label="Engine assignments">
    <header className="settings-header">
      <div><h2>Engine assignments</h2>
        <p>Choose a provider and model together. <Link to={href("/knowledge/integrated/models")}>{hasModels ? "Manage models" : "Add models"}</Link></p>
      </div>
      {engine && <p className="settings-meta">Knowledge engine{engine.version ? " " + engine.version : ""} · {engine.phase.replaceAll("_", " ")}</p>}
    </header>
    {coreUnavailable && <p className="settings-notice">Embedding, Wiki and Rerank require a running knowledge engine. Memory and Vision can be set independently.</p>}
    {engine?.ingestionProfile === "bulk" && <p className="settings-notice">The bulk ingestion profile pauses Wiki generation.</p>}
    <div className="settings-list">
      {rows.map(({kind, label, hint, choices, value, current, core, changed, selected}) => {
        const memory = kind === "candidate_llm";
        const empty = memory ? "No consolidation model" : kind === "embedding" ? "Choose an embedding model" : "Off";
        const disabled = busy || (core && coreUnavailable);
        return <div className="settings-row engine-row" key={kind}>
          <div><strong>{label}</strong><p className="settings-meta">{hint}</p></div>
          <div className="engine-control">
            <Combobox label={label} value={value} disabled={disabled}
              options={[{value:"", label:empty, disabled:kind === "embedding" && !!current}, ...choices]}
              onChange={next => {
                setDraft(prev => ({...prev, [kind]:next})); setError("");
                if (memory) setConsent(false);
              }}/>
            {selected?.disabled && <p className="text-sun">{selected.group || "Unavailable"}. Check this model in Models.</p>}
            {!changed && selected?.needsTest && !selected.disabled && <p className="settings-meta">Current token untested. <Link to={href("/knowledge/integrated/models")}>Test in Models</Link></p>}
            {kind === "embedding" && current && changed && <p className="text-sun">This change uses a separate index. Documents may need reindexing.</p>}
            {memory && <label className="settings-check">
              <input type="checkbox" checked={automatic} disabled={busy}
                onChange={event => {setAutomatic(event.target.checked); setConsent(false);}}/>
              Automatically extract job drafts across all projects (legacy)
            </label>}
            {memory && confirm && <label className="settings-check">
              <input type="checkbox" checked={consent} disabled={busy} onChange={event => setConsent(event.target.checked)}/>
              Allow this provider to process project summaries and redacted evidence excerpts.
            </label>}
          </div>
        </div>;
      })}
    </div>
    {error && <p role="alert" className="mt-3 text-sm text-coral">{error}</p>}
    {needsEmbedding && <p role="alert" className="mt-3 text-sm text-sun">Choose an embedding model before starting the knowledge engine.</p>}
    <footer className="settings-footer">
      <p className="settings-meta">{changes.some(r => r.value && (!r.selected?.providerId || r.selected.needsTest))
        ? "New assignments are tested with synthetic data. Vision uses a color swatch. Provider charges may apply."
        : <Link to="/knowledge/memory?view=activity">View processing activity</Link>}</p>
      <div className="settings-actions">
        {!!changes.length && <Button size="sm" variant="ghost" disabled={busy} onClick={reset}>Discard</Button>}
        <Button size="sm" variant="primary" loading={busy} disabled={!valid || busy} onClick={() => void save()}>
          {retry ? "Retry initialization" : "Save changes"}
        </Button>
      </div>
    </footer>
  </section>;
}
