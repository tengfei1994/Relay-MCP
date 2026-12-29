import { useState } from "react";
import { Plus, Search, Trash2 } from "lucide-react";
import { api, type ProviderSummary } from "../../api/client";
import { providerName, type RuntimeModel } from "../../knowledge/provider-models";
import { formatDate } from "../KnowledgePrimitives";
import { Button, ConfirmDialog, Dialog, Field, Input, useToast } from "../ui";

export function ProviderConnections({ connections, providers, reload, isAdmin }: {
  connections: ProviderSummary[]; providers: RuntimeModel[]; reload: () => void; isAdmin: boolean;
}) {
  const [query, setQuery] = useState("");
  const match = (name: string, endpoint?: string) => (name + " " + (endpoint ?? "")).toLowerCase().includes(query.trim().toLowerCase());
  const [target, setTarget] = useState<ProviderSummary | "new">();
  const [removing, setRemoving] = useState<ProviderSummary>();
  const external = [...new Map(providers.filter(p => !isAdmin || !p.connectionId)
    .map(p => [p.connectionId ?? p.id, p])).values()];
  return <section className="settings-section" aria-label="Connections">
    <header className="settings-header">
      <div><h2>Connections</h2><p>{isAdmin ? "Manage endpoints and encrypted API tokens." : "Provider connections for this workspace."}</p></div>
      <div className="settings-tools">
      <label className="settings-search"><Search size={15}/><Input type="search" aria-label="Search connections" placeholder="Find a connection"
        value={query} onChange={event => setQuery(event.target.value)}/></label>
      {isAdmin && <Button size="sm" variant="primary" onClick={() => setTarget("new")}><Plus size={15}/>Add provider</Button>}
      </div>
    </header>
    <div className="settings-list">
      <div className="settings-row provider-row settings-columns" aria-hidden="true">
        <span>Provider</span><span>Base URL</span><span>API token</span><span/>
      </div>
      {!connections.length && !external.length && <p className="settings-empty">No providers connected.</p>}
      {query.trim() && !connections.some(c => match(c.name, c.baseUrl)) && !external.some(p => match(providerName(p), p.baseUrl)) && <p className="settings-empty">No matching connections.</p>}
      {connections.filter(c => match(c.name, c.baseUrl)).map(c => <div className="settings-row provider-row" key={c.id}>
        <strong><span className="km-icon" aria-hidden="true">{c.name.slice(0, 2).toUpperCase()}</span>{c.name}</strong>
        <span className="settings-url">{c.baseUrl}</span>
        <span className="settings-meta">Encrypted</span>
        <div className="settings-actions">
          <Button size="sm" variant="ghost" onClick={() => setTarget(c)}>Edit</Button>
          <Button size="sm" variant="ghost" aria-label={"Delete " + c.name} disabled={c.hasModels}
            title={c.hasModels ? "Remove this provider’s models in Models first" : "Delete provider"}
            onClick={() => setRemoving(c)}><Trash2 size={15}/></Button>
        </div>
      </div>)}
      {external.filter(p => match(providerName(p), p.baseUrl)).map(p => <div className="settings-row provider-row" key={p.id}>
        <strong><span className="km-icon" aria-hidden="true">{providerName(p).slice(0, 2).toUpperCase()}</span>{providerName(p)}</strong><span>{p.baseUrl || "—"}</span>
        <span className="settings-meta">{p.tokenConfigured ? "Configured" : "Missing"}</span><span className="settings-meta">Read only</span>
      </div>)}
    </div>
    {target && <ProviderEditor connection={target === "new" ? undefined : target} close={() => setTarget(undefined)} reload={reload}/>}
    <ConfirmDialog open={!!removing} title={"Delete " + removing?.name + "?"}
      description="Removes the connection and its encrypted API token." tone="danger" confirmLabel="Delete provider"
      onClose={() => setRemoving(undefined)} onConfirm={async () => {
        if (removing) { await api.knowledgeConnectionDelete(removing.id); reload(); }
      }}/>
  </section>;
}

function ProviderEditor({ connection, close, reload }: {
  connection?: ProviderSummary; close: () => void; reload: () => void;
}) {
  const toast = useToast();
  const [name, setName] = useState(connection?.name ?? "");
  const [baseUrl, setBaseUrl] = useState(connection?.baseUrl ?? "");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const endpointChanged = baseUrl.trim() !== connection?.baseUrl;
  const dirty = !!token.trim() || name.trim() !== connection?.name || endpointChanged;
  const valid = !!(name.trim() && baseUrl.trim() && (!endpointChanged || token.trim()));
  const locked = !!connection?.hasModels;
  async function save() {
    if (busy || !valid) return;
    setBusy(true); setError("");
    const details = { name:name.trim(), baseUrl:baseUrl.trim() };
    try {
      if (connection) await api.knowledgeConnectionEdit(connection.id, {...details, token:token.trim() || undefined});
      else await api.knowledgeConnectionCreate({...details, token:token.trim()});
      toast.success(connection ? "Provider updated." : "Provider connected. Add models in Models.");
      close(); reload();
    } catch (err) { setError(err instanceof Error ? err.message : "Unable to save provider."); }
    finally { setBusy(false); }
  }
  return <Dialog open title={connection ? "Edit provider" : "Add provider"}
    description={connection ? "Last updated " + formatDate(connection.updatedAt) : "Use an OpenAI-compatible endpoint. Tokens stay encrypted on the server."}
    dirty={connection ? dirty : !!(name || baseUrl || token)} busy={busy} onClose={close}
    footer={<>
      <Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
      <Button variant="primary" type="submit" form="provider-editor" loading={busy} disabled={!valid || !dirty || busy}>
        {connection ? "Save changes" : "Connect"}
      </Button>
    </>}>
    <form id="provider-editor" className="space-y-4" onSubmit={event => { event.preventDefault(); void save(); }}>
      <fieldset disabled={busy} className="space-y-4">
        <Field label="Provider name"><Input required value={name} maxLength={100} placeholder="botcf" onChange={e => setName(e.target.value)}/></Field>
        <Field label="Base URL" hint={locked ? "Remove this provider’s models before changing its endpoint." : undefined}>
          <Input required type="url" readOnly={locked} value={baseUrl} placeholder="https://gateway.example/v1"
            autoComplete="off" onChange={e => setBaseUrl(e.target.value)}/>
        </Field>
        <Field label="API token" hint={connection && endpointChanged ? "A new URL requires a new token." : undefined}>
          <Input required={endpointChanged} type="password" autoComplete="new-password" spellCheck={false}
            placeholder={connection && !endpointChanged ? "Leave blank to keep the current token" : ""}
            value={token} onChange={e => setToken(e.target.value)}/>
        </Field>
        {connection && !token && !endpointChanged && <p className="settings-meta">You can refresh the catalog under Models → Add models without re-entering a token.</p>}
        {connection && token && <p className="text-sm text-sun">Saving checks the model catalog only. A new token clears model test results and resets this provider’s Memory and Vision assignments.</p>}
      </fieldset>
      {error && <p className="text-sm text-coral" role="alert">{error}</p>}
    </form>
  </Dialog>;
}
