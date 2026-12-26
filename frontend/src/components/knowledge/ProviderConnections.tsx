import { useState } from "react";
import { Plus, RefreshCw } from "lucide-react";
import { api, type ProviderConnection } from "../../api/client";
import { modelLabel, type RuntimeModel } from "../../knowledge/provider-models";
import { cardClass, formatDate } from "../KnowledgePrimitives";
import { Button, ConfirmDialog, Dialog, Field, Input, Select, useToast } from "../ui";

type Existing = RuntimeModel & { tokenConfigured: boolean; baseUrl?: string };

export function ProviderConnections({ connections, providers, reload }: {
  connections: ProviderConnection[]; providers: Existing[]; reload: () => void;
}) {
  const toast = useToast();
  const [target, setTarget] = useState<ProviderConnection | "new">();
  const [removing, setRemoving] = useState<ProviderConnection>();
  const [name, setName] = useState("");
  const [source, setSource] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const reusable = providers.filter(p => !p.connectionId && p.status !== "disabled" && p.tokenConfigured && p.baseUrl);
  const creating = target === "new";
  function reset() {
    setTarget(undefined); setSource(""); setToken(""); setName(""); setBaseUrl(""); setError("");
  }
  async function run(key: string, task: () => Promise<ProviderConnection>) {
    setBusy(key); setError("");
    try {
      const saved = await task();
      toast.success(`${saved.name} · ${saved.models.length} models available`);
      reset(); reload();
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to load models."); }
    finally { setBusy(""); }
  }
  const valid = creating ? name.trim() && (source || (baseUrl.trim() && token.trim())) : token.trim();
  return <section className={cardClass} aria-label="Provider connections">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h3 className="font-medium text-fg">Provider connections</h3>
      <Button size="sm" variant="primary" disabled={!!busy} onClick={() => { reset(); setTarget("new"); }}>
        <Plus size={15}/>Add provider
      </Button>
    </div>
    <p className="mt-1 text-xs text-muted">Connect once, then search by provider or model in any assignment.</p>
    {connections.map(c => {
      const count = providers.filter(p => p.connectionId === c.id).length;
      return <div key={c.id} className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
        <div className="min-w-0 break-all">
          <p className="text-sm font-medium">{c.name} <span className="ml-2 text-xs text-muted">{c.models.length} models</span></p>
          <p className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-xs text-muted"><span>{c.baseUrl}</span><span className="break-normal">Updated {formatDate(c.updatedAt)}</span></p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="ghost" disabled={!!busy} loading={busy === c.id}
            onClick={() => void run(c.id, () => api.knowledgeConnectionRefresh(c.id))}><RefreshCw size={14}/>Refresh models</Button>
          <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => { reset(); setTarget(c); }}>Replace token</Button>
          <Button size="sm" variant="danger" disabled={!!busy || !!count} title={count ? "Remove this provider’s configured models first" : undefined}
            onClick={() => setRemoving(c)}>Delete</Button>
        </div>
      </div>;
    })}
    {!target && error && <p className="mt-2 text-sm text-coral" role="alert">{error}</p>}
    <Dialog open={!!target} title={creating ? "Add provider" : "Replace token · " + target?.name}
      description={creating ? "The model list is fetched once and can be refreshed at any time. Tokens stay encrypted on the server."
        : "Tests every enabled model before replacing the shared token. Reconfirm Memory and Vision defaults afterwards."}
      busy={!!busy} dirty={!!(name || token || source || baseUrl)} onClose={reset}
      footer={<>
        <Button variant="ghost" disabled={!!busy} onClick={reset}>Cancel</Button>
        <Button variant="primary" type="submit" form="add-provider-connection" loading={!!busy} disabled={!!busy || !valid}>
          {creating ? "Connect and fetch models" : "Test and replace"}
        </Button>
      </>}>
      <form id="add-provider-connection" className="space-y-4" onSubmit={event => {
        event.preventDefault();
        if (!target || busy || !valid) return;
        void run("save", () => target === "new"
          ? api.knowledgeConnectionCreate(source ? { name: name.trim(), providerId: source }
            : { name: name.trim(), baseUrl: baseUrl.trim(), token: token.trim() })
          : api.knowledgeConnectionRefresh(target.id, token.trim()));
      }}>
        <fieldset disabled={!!busy} className="space-y-4">
          {creating && <>
            <Field label="Provider name"><Input value={name} maxLength={100} placeholder="botcf" onChange={e => setName(e.target.value)}/></Field>
            {!!reusable.length && <Field label="Connection details">
              <Select value={source} onChange={e => { setSource(e.target.value); setToken(""); setBaseUrl(""); }}>
                <option value="">Enter new credentials</option>
                {reusable.map(p => <option key={p.id} value={p.id}>Reuse {modelLabel(p)} · {p.baseUrl}</option>)}
              </Select>
            </Field>}
            {!source && <Field label="Base URL"><Input type="url" value={baseUrl} placeholder="https://gateway.example/v1"
              autoComplete="off" onChange={e => setBaseUrl(e.target.value)}/></Field>}
          </>}
          {!source && <Field label="API token"><Input type="password" autoComplete="new-password" spellCheck={false}
            value={token} onChange={e => setToken(e.target.value)}/></Field>}
        </fieldset>
        {error && <p className="text-sm text-coral" role="alert">{error}</p>}
      </form>
    </Dialog>
    <ConfirmDialog open={!!removing} title={"Delete " + removing?.name + "?"}
      description="Removes the encrypted token and cached model list." tone="danger" confirmLabel="Delete provider"
      onClose={() => setRemoving(undefined)} onConfirm={async () => {
        if (removing) { await api.knowledgeConnectionDelete(removing.id); reload(); }
      }}/>
  </section>;
}
