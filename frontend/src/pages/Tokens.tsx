import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Download, Pencil, Plus, Trash2 } from "lucide-react";
import { api } from "../api/client";
import { AppPageFrame } from "../components/shell/AppPageFrame";
import { Badge, Button, ConfirmDialog, CopyButton, Dialog, EmptyState, Field, Input, PageHeader, Select, StatusPill, useToast } from "../components/ui";
type TokenPermission = "read_only" | "read_write";
type Project = { id: number; userId?: number; name: string };
type Server = { id: number; userId?: number; name: string; host?: string; agentId?: string; sshUser?: string; port?: number; connectionMode?: string };
type ProjectScope = { projectId: number; projectName?: string };
type ServerScope = { serverId: number; serverName?: string };
type ApiToken = {
  id: number;
  userId?: number;
  username?: string;
  ownerIsAdmin?: boolean;
  name: string;
  projectId?: number;
  projectName?: string;
  projectServerId?: number;
  defaultServerId?: number;
  projectScopes?: ProjectScope[];
  serverScopes?: ServerScope[];
  environment?: string;
  allowAllProjects?: boolean;
  canCreateProjects?: boolean;
  permission?: TokenPermission;
  active?: boolean;
  createdAt?: string;
  lastUsedAt?: string;
};
type AgentToken = { id: number; userId?: number; username?: string; name: string; agentId?: string; serverName?: string; active?: boolean; createdAt?: string; lastUsedAt?: string };
type TokenForm = {
  name: string;
  defaultProjectId: string;
  projectServerId: string;
  projectIds: string[];
  serverIds: string[];
  defaultServerId: string;
  environment: string;
  allowAllProjects: boolean;
  canCreateProjects: boolean;
  permission: TokenPermission;
};

function normalizePermission(value?: string): TokenPermission {
  return value === "read_only" ? "read_only" : "read_write";
}

function permissionLabel(permission: TokenPermission): string {
  return permission === "read_only" ? "Read-only" : "Read-write";
}

function downloadTokenConfig(name: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const emptyForm: TokenForm = { name: "", defaultProjectId: "", projectServerId: "", projectIds: [], serverIds: [], defaultServerId: "", environment: "production", allowAllProjects: false, canCreateProjects: false, permission: "read_write" };
function messageOf(reason: unknown) { return reason instanceof Error ? reason.message : "The request could not be completed."; }

export default function TokensPage({ embedded: embeddedProp = false }: { embedded?: boolean }) {
  const location = useLocation();
  const query = new URLSearchParams(location.search);
  const embedded = embeddedProp || (location.pathname === "/admin" && query.get("view") === "tokens");
  const agentOnly = embedded ? query.get("section") === "agents" : location.pathname === "/tokens/agents";
  const toast = useToast();
  const [projectFilter, setProjectFilter] = useState("");
  const [serverFilter, setServerFilter] = useState("");
  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [agentTokens, setAgentTokens] = useState<AgentToken[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [servers, setServers] = useState<Server[]>([]);
  const [showCreate, setShowCreate] = useState(false);
  const [editingTokenId, setEditingTokenId] = useState<number | null>(null);
  const [showCreateAgent, setShowCreateAgent] = useState(false);
  const [createdToken, setCreatedToken] = useState("");
  const [createdAgentToken, setCreatedAgentToken] = useState("");
  const [secretAcknowledged, setSecretAcknowledged] = useState(false);
  const tokenInitialRef = useRef<string>(JSON.stringify(emptyForm));
  const [error, setError] = useState("");
  const [agentError, setAgentError] = useState("");
  const [loading, setLoading] = useState(true);
  const tokenSubmitLock = useRef(false);
  const agentSubmitLock = useRef(false);
  const [saving, setSaving] = useState(false);
  const [savingAgent, setSavingAgent] = useState(false);
  const [agentForm, setAgentForm] = useState({ name: "", serverId: "" });
  const [form, setForm] = useState<TokenForm>(emptyForm);
  const [deleteTarget, setDeleteTarget] = useState<ApiToken | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<AgentToken | null>(null);
  const selectedProject = useMemo(() => projects.find((project) => String(project.id) === form.defaultProjectId), [projects, form.defaultProjectId]);
  const editingOwner = tokens.find((token) => token.id === editingTokenId);
  const formProjects = editingOwner && !editingOwner.ownerIsAdmin ? projects.filter((project) => project.userId === editingOwner.userId) : projects;
  const formServers = editingOwner && !editingOwner.ownerIsAdmin ? servers.filter((server) => server.userId === editingOwner.userId) : servers;
  const agentServers = servers.filter((server) => server.connectionMode === "agent" && server.agentId);
  const chosenAgent = agentServers.find((server) => String(server.id) === agentForm.serverId);
  const [createdAgentId, setCreatedAgentId] = useState("");

  const clientConfig = '[Environment]::SetEnvironmentVariable("RELAY_MCP_TOKEN", "' + createdToken + '", "User")';

  const load = async () => {
    const [tokenResult, agentTokenResult, projectResult, serverResult] = await Promise.all([api.listTokens(), api.listAgentTokens(), api.listProjects(), api.listServers()]);
    setTokens(tokenResult.tokens as ApiToken[]);
    setAgentTokens(agentTokenResult.tokens as AgentToken[]);
    setProjects(projectResult.projects as Project[]);
    setServers(serverResult.servers as Server[]);
  };

  const reload = async () => {
    setLoading(true); setError("");
    try { await load(); } catch (reason: unknown) { setError(messageOf(reason)); }
    finally { setLoading(false); }
  };
  useEffect(() => { void reload(); }, []);
  useEffect(() => {
    setCreatedToken("");
    setCreatedAgentToken("");
  }, [location.pathname, location.search]);

  useEffect(() => {
    const create = query.get("create");
    if (create === "1" && !agentOnly) { tokenInitialRef.current = JSON.stringify(emptyForm); setForm(emptyForm); setShowCreate(true); }
    if (create === "agent" && agentOnly) setShowCreateAgent(true);
  }, [agentOnly, location.search]);

  const toggleProject = (projectId: string) => setForm((current) => {
    const projectIds = current.projectIds.includes(projectId) ? current.projectIds.filter((id) => id !== projectId) : [...current.projectIds, projectId];
    return { ...current, projectIds, defaultProjectId: projectIds.includes(current.defaultProjectId) ? current.defaultProjectId : "", canCreateProjects: projectIds.length > 0 && current.canCreateProjects };
  });
  const toggleServer = (serverId: string) => setForm((current) => {
    const serverIds = current.serverIds.includes(serverId) ? current.serverIds.filter((id) => id !== serverId) : [...current.serverIds, serverId];
    return { ...current, serverIds, defaultServerId: serverIds.includes(current.defaultServerId) ? current.defaultServerId : "" };
  });

  const createToken = async (event: React.FormEvent) => {
    event.preventDefault();
    if (tokenSubmitLock.current) return;
    tokenSubmitLock.current = true;
    setError("");
    setCreatedToken("");
    setSaving(true);
    try {
      const payload = {
        name: form.name || `${selectedProject?.name ?? "relay"} token`,
        projectId: form.defaultProjectId ? Number(form.defaultProjectId) : undefined,
        projectIds: form.allowAllProjects ? undefined : form.projectIds.map(Number),
        projectServerId: form.projectServerId ? Number(form.projectServerId) : undefined,
        defaultServerId: form.defaultServerId ? Number(form.defaultServerId) : undefined,
        serverIds: form.serverIds.map(Number),
        environment: form.environment || "production",
        allowAllProjects: form.allowAllProjects,
        canCreateProjects: form.permission === "read_write" ? form.canCreateProjects : false,
        permission: form.permission,
      };
      if (editingTokenId) await api.updateToken(editingTokenId, payload);
      else { const result = await api.createToken(payload); setSecretAcknowledged(false); setCreatedToken(result.token); toast.success("Token created"); }
      setShowCreate(false);
      setEditingTokenId(null);
      tokenInitialRef.current = JSON.stringify(emptyForm);
      setForm(emptyForm);
      void reload();
      if (editingTokenId) toast.success("Token permissions saved.");
    } catch (reason: unknown) { setError(messageOf(reason)); }
    finally { tokenSubmitLock.current = false; setSaving(false); }
  };

  const editToken = (token: ApiToken) => {
    setCreatedToken("");
    setError("");
    setEditingTokenId(token.id);
    const permission = normalizePermission(token.permission);
    const nextForm: TokenForm = {
      name: token.name ?? "",
      defaultProjectId: token.projectId ? String(token.projectId) : "",
      projectServerId: token.projectServerId ? String(token.projectServerId) : "",
      projectIds: token.projectScopes?.map((scope) => String(scope.projectId)) ?? [],
      serverIds: token.serverScopes?.map((scope) => String(scope.serverId)) ?? [],
      defaultServerId: token.defaultServerId ? String(token.defaultServerId) : "",
      environment: token.environment ?? "production",
      allowAllProjects: Boolean(token.allowAllProjects),
      canCreateProjects: permission === "read_write" && Boolean(token.canCreateProjects),
      permission,
    };
    tokenInitialRef.current = JSON.stringify(nextForm);
    setForm(nextForm);
    setShowCreate(true);
  };
  const closeTokenForm = () => {
    setProjectFilter("");
    setServerFilter(""); setShowCreate(false); setEditingTokenId(null); setError(""); };
  const deleteApiKey = async () => {
    if (!deleteTarget) return;
    try {
      await api.deleteApiKey(deleteTarget.id);
      await load();
      setDeleteTarget(null);
      toast.success("Token deleted.");
    } catch (reason: unknown) {
      throw new Error(messageOf(reason));
    }
  };
  const createAgentToken = async (event: React.FormEvent) => {
    event.preventDefault();
    if (agentSubmitLock.current || !agentForm.serverId) return;
    agentSubmitLock.current = true;
    setAgentError("");
    setCreatedAgentToken("");
    setSavingAgent(true);
    try {
      const result = await api.createAgentToken({ name: agentForm.name || "relay-agent", serverId: Number(agentForm.serverId) });
      setCreatedAgentId(chosenAgent?.agentId ?? "");

      setSecretAcknowledged(false);
      setCreatedAgentToken(result.token);
      setShowCreateAgent(false);
      setAgentForm({ name: "", serverId: "" });
      void reload();
    } catch (reason: unknown) { setAgentError(messageOf(reason)); }
    finally { agentSubmitLock.current = false; setSavingAgent(false); }
  };
  const revokeAgent = async () => {
    if (!revokeTarget) return;
    try {
      await api.revokeAgentToken(revokeTarget.id);
      await load();
      setRevokeTarget(null);
      toast.success("Relay Agent Token deleted.");
    } catch (reason: unknown) {
      throw new Error(messageOf(reason));
    }
  };
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); toast.success("Token copied."); }
    catch { toast.error("Could not copy the token. Select and copy it manually."); }
  };

  const tokenDirty = showCreate && JSON.stringify(form) !== tokenInitialRef.current;

  const content = (
      <div className={`tokens-page${embedded ? " admin-embedded-tokens" : ""}`}>
      {!embedded && <PageHeader title="Tokens" description="Access tokens for MCP clients and Relay agents" />}
      <div className="tokens-toolbar">
        <nav className={`shell-page-tabs tokens-mobile-tabs${embedded ? " admin-token-tabs" : ""}`} aria-label="Token sections"><Link to={embedded ? "/admin?view=tokens" : "/tokens"} className={`shell-page-tab${!agentOnly ? " active" : ""}`} aria-current={!agentOnly ? "page" : undefined}>MCP Access Tokens</Link><Link to={embedded ? "/admin?view=tokens&section=agents" : "/tokens/agents"} className={`shell-page-tab${agentOnly ? " active" : ""}`} aria-current={agentOnly ? "page" : undefined}>Relay Agent Tokens</Link></nav>
        {agentOnly ? <Button onClick={() => { setAgentError(""); setShowCreateAgent(true); }} variant="accent"><Plus size={15} /> New Relay Agent Token</Button> : <Button onClick={() => { setEditingTokenId(null); tokenInitialRef.current = JSON.stringify(emptyForm); setForm(emptyForm); setError(""); setShowCreate(true); }} variant="primary"><Plus size={15} /> New MCP Access Token</Button>}
      </div>

      {loading && <p className="mb-5 text-sm text-muted" role="status">Loading connection tokens…</p>}
      {!loading && error && !showCreate && <div className="mb-5 rounded-[10px] border border-coral/40 bg-coral/10 px-4 py-3 text-sm text-coral" role="alert">{error} <Button variant="ghost" onClick={() => void reload()}>Try again</Button></div>}
      {!loading && !error && <>
      {!agentOnly && (
      <section className="mb-10"><div className="tokens-list-head"><strong>MCP Access Tokens</strong><span>{tokens.length} results</span></div><div className="tokens-list divide-y divide-line">{tokens.map((token) => { const tokenPermission = normalizePermission(token.permission); return <div key={token.id} className="flex flex-wrap items-start justify-between gap-4 px-4 py-4 sm:px-5"><div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><p className="font-medium text-fg">{token.name}</p><StatusPill status={token.active ? "active" : "inactive"} /><Badge tone={tokenPermission === "read_only" ? "mint" : "sun"}>{permissionLabel(tokenPermission)}</Badge></div><p className="mt-1 text-[13px] text-muted">Owner: {token.username ?? "Unknown"}, permission: {tokenPermission === "read_only" ? "read-only" : "read-write"}, default project: {token.projectName ?? "None"}, projects: {token.allowAllProjects ? "all" : `${token.projectScopes?.length ?? 0}`}, servers: {token.serverScopes?.length ?? 0}, create projects: {tokenPermission === "read_write" && token.canCreateProjects ? "yes" : "no"}, environment: {token.environment ?? "production"}</p>{!token.allowAllProjects && (token.projectScopes?.length ?? 0) > 0 && <p className="mt-1 text-[13px] text-muted">Projects: {token.projectScopes?.map((scope) => scope.projectName).join(", ")}</p>}{(token.serverScopes?.length ?? 0) > 0 && <p className="mt-1 text-[13px] text-muted">Servers: {token.serverScopes?.map((scope) => scope.serverName).join(", ")}</p>}<p className="mt-1 text-[12px] text-muted">Created: {token.createdAt ?? "-"}, last used: {token.lastUsedAt ?? "-"}</p></div><div className="tokens-row-actions"><Button onClick={() => editToken(token)} variant="ghost" aria-label={`Edit ${token.name}`}><Pencil size={15} /></Button><Button onClick={() => setDeleteTarget(token)} variant="ghost" aria-label={`Delete ${token.name}`}><Trash2 size={15} /></Button></div></div>; })}{tokens.length === 0 && <EmptyState title="No MCP Access Tokens yet" description="Create a token to connect an MCP client." />}</div></section>
      )}

      {agentOnly && (
      <section><div className="tokens-list-head"><strong>Relay Agent Tokens</strong><span>{agentTokens.length} results</span></div><div className="tokens-list divide-y divide-line">{agentTokens.map((token) => <div key={token.id} className="flex flex-wrap items-start justify-between gap-4 px-4 py-4 sm:px-5"><div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><p className="font-medium text-fg">{token.name}</p><StatusPill status={token.active ? "active" : "inactive"} /></div><p className="mt-1 text-[13px] text-muted">Owner: {token.username ?? "Unknown"}, agent: {token.agentId ?? "-"}, server: {token.serverName ?? "-"}</p><p className="mt-1 text-[12px] text-muted">Created: {token.createdAt ?? "-"}, last used: {token.lastUsedAt ?? "-"}</p></div><div className="tokens-row-actions"><Button onClick={() => setRevokeTarget(token)} variant="ghost" aria-label={`Delete ${token.name}`}><Trash2 size={15} /></Button></div></div>)}{agentTokens.length === 0 && <EmptyState title="No Relay Agent Tokens yet" description="Create one to authorize a Windows agent." />}</div></section>
      )}
      </>}

      <Dialog wide busy={saving} dirty={tokenDirty} open={showCreate} onClose={closeTokenForm} title={editingTokenId ? "Edit token permissions" : "Create MCP Access Token"} description={editingTokenId ? undefined : "The full secret is shown once after creation."}>
        <form onSubmit={createToken} className="grid gap-4 sm:grid-cols-2">
          <Field label="Name"><Input value={form.name} onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))} placeholder="codex-newpharma" /></Field>
          <Field label="Default project"><Select value={form.defaultProjectId} onChange={(event) => setForm((current) => ({ ...current, defaultProjectId: event.target.value }))}><option value="">No default project</option>{formProjects.filter((project) => form.allowAllProjects || form.projectIds.includes(String(project.id))).map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</Select></Field>
          <Field
            label="Access permission"
            className="sm:col-span-2"
            hint={form.permission === "read_only"
              ? "Server-enforced: allows queries and read-only tools within scope; blocks mutations, uploads, deployments, and arbitrary commands."
              : "Server-enforced: allows read and write tools within the selected project, server, and environment scopes."}
          >
            <Select
              aria-label="Access permission"
              value={form.permission}
              onChange={(event) => {
                const nextPermission = normalizePermission(event.target.value);
                setForm((current) => ({
                  ...current,
                  permission: nextPermission,
                  canCreateProjects: nextPermission === "read_write" ? current.canCreateProjects : false,
                }));
              }}
            >
              <option value="read_write">Read-write — Read, query, edit, upload, deploy, and execute commands within scope</option>
              <option value="read_only">Read-only — Query and read within scope; block writes and commands</option>
            </Select>
          </Field>
          <Field label="Project access" className="sm:col-span-2"><label className="flex min-h-10 items-center gap-2 text-sm text-fg"><input type="checkbox" checked={form.allowAllProjects} onChange={(event) => setForm((current) => ({ ...current, allowAllProjects: event.target.checked, projectIds: event.target.checked ? [] : current.projectIds, canCreateProjects: event.target.checked ? current.canCreateProjects : current.projectIds.length > 0 && current.canCreateProjects }))} /> All current and future projects</label>{!form.allowAllProjects && <><Input aria-label="Search allowed projects" type="search" placeholder="Search projects" value={projectFilter} onChange={(event) => setProjectFilter(event.target.value)} /><div className="mt-2 space-y-1 rounded-[10px] border border-line p-2">{formProjects.filter((project) => project.name.toLowerCase().includes(projectFilter.trim().toLowerCase())).map((project) => <label key={project.id} className="flex min-h-8 items-center gap-2 text-sm text-muted"><input type="checkbox" checked={form.projectIds.includes(String(project.id))} onChange={() => toggleProject(String(project.id))} />{project.name}</label>)}{formProjects.length === 0 && <p className="text-sm text-muted">No projects yet</p>}</div></>}</Field>
          <p className="text-sm text-muted sm:col-span-2">With no projects selected, this token cannot access project tools or project Memory. Product Knowledge and general Memory follow your current user permission and need no project or server.</p>
          <Field label="Allowed servers" className="sm:col-span-2"><Input aria-label="Search allowed servers" type="search" placeholder="Search servers" value={serverFilter} onChange={(event) => setServerFilter(event.target.value)} /><div className="mt-2 space-y-1 rounded-[10px] border border-line p-2">{formServers.filter((server) => [server.name, server.agentId, server.host].join(" ").toLowerCase().includes(serverFilter.trim().toLowerCase())).map((server) => <label key={server.id} className="flex min-h-8 items-center gap-2 text-sm text-muted"><input type="checkbox" checked={form.serverIds.includes(String(server.id))} onChange={() => toggleServer(String(server.id))} />{server.name}, {(server.connectionMode ?? "ssh") === "agent" ? `agent: ${server.agentId ?? "-"}` : `${server.sshUser}@${server.host}:${server.port}`}</label>)}{formServers.length === 0 && <p className="text-sm text-muted">No servers yet</p>}</div></Field>
          <Field label="Default server"><Select value={form.defaultServerId} onChange={(event) => setForm((current) => ({ ...current, defaultServerId: event.target.value }))} disabled={form.serverIds.length === 0}><option value="">No default server</option>{formServers.filter((server) => form.serverIds.includes(String(server.id))).map((server) => <option key={server.id} value={server.id}>{server.name}, {(server.connectionMode ?? "ssh") === "agent" ? server.agentId : server.host}</option>)}</Select></Field>
          <Field label="Environment"><Input value={form.environment} onChange={(event) => setForm((current) => ({ ...current, environment: event.target.value }))} /></Field>
          <label className={`flex min-h-10 items-center gap-2 text-sm sm:col-span-2 ${form.permission === "read_only" ? "text-muted" : "text-fg"}`}><input type="checkbox" disabled={form.permission === "read_only" || (!form.allowAllProjects && form.projectIds.length === 0)} checked={form.permission === "read_write" && form.canCreateProjects && (form.allowAllProjects || form.projectIds.length > 0)} onChange={(event) => setForm((current) => ({ ...current, canCreateProjects: event.target.checked }))} /> Allow this client to create projects and project directories{form.permission === "read_only" ? " (requires read-write permission)" : ""}</label>
          <section className="rounded-field border border-line bg-[var(--bg-0)] p-3 text-sm sm:col-span-2" aria-label="Permission summary">
            <h3 className="font-medium">Permission summary</h3>
            <p>Access: {permissionLabel(form.permission)} · {form.allowAllProjects ? "All current and future projects" : form.projectIds.length + " selected projects"} · {form.serverIds.length} allowed servers</p>
            <p>Default project: {projects.find((project) => String(project.id) === form.defaultProjectId)?.name ?? "None"} · Default server: {servers.find((server) => String(server.id) === form.defaultServerId)?.name ?? "None"}</p>
            <p className="text-muted">{form.permission === "read_only" ? "Read-only token: all write, upload, deployment, and command execution tools are rejected server-side." : form.canCreateProjects ? "Can create projects and project directories." : "Project creation disabled."} Share the token only with clients you trust.</p>
          </section>
          {error && <p className="text-sm text-coral sm:col-span-2" role="alert">{error}</p>}
          <div className="flex justify-end gap-2 sm:col-span-2"><Button type="button" variant="ghost" disabled={saving} onClick={closeTokenForm}>Cancel</Button><Button type="submit" variant="primary" loading={saving}>{editingTokenId ? "Save permissions" : "Generate token"}</Button></div>
        </form>
      </Dialog>
      <Dialog open={showCreateAgent} busy={savingAgent} onClose={() => setShowCreateAgent(false)} title="Create Relay Agent Token" description="First add a server in Relay agent mode. It is a configuration record and does not need to be online yet."><form onSubmit={createAgentToken} className="space-y-4"><Field label="Name"><Input value={agentForm.name} onChange={(event) => setAgentForm((current) => ({ ...current, name: event.target.value }))} placeholder="Lab agent token" /></Field><Field label="Agent server" hint="The secret is shown once and is bound to this server's Agent ID."><Select required value={agentForm.serverId} onChange={(event) => setAgentForm((current) => ({ ...current, serverId: event.target.value }))}><option value="">Select an agent server</option>{agentServers.map((server) => <option key={server.id} value={server.id}>{server.name}, {server.agentId}</option>)}</Select></Field>{agentServers.length === 0 && <p className="text-sm text-muted">No Relay agent servers yet. <Link className="text-mint underline" to="/servers" onClick={() => setShowCreateAgent(false)}>Add a server</Link>, choose Relay agent, and enter an Agent ID before generating its token.</p>}{agentError && <p className="text-sm text-coral" role="alert">{agentError}</p>}<div className="flex justify-end gap-2"><Button type="button" variant="ghost" disabled={savingAgent} onClick={() => setShowCreateAgent(false)}>Cancel</Button><Button type="submit" variant="primary" loading={savingAgent} disabled={agentServers.length === 0}>Generate token</Button></div></form></Dialog>
      <Dialog dismissible={false} closeOnOverlay={false} open={Boolean(createdToken)} onClose={() => setCreatedToken("")} title="MCP Access Token created"
        description="Copy the secret now. The full token is shown only once."
        footer={<Button variant="primary" disabled={!secretAcknowledged} onClick={() => setCreatedToken("")}>Done</Button>}>
        <div className="space-y-3">
          <pre className="max-h-40 select-all overflow-auto rounded-field border border-line bg-[var(--bg-0)] p-3 font-mono text-sm">{createdToken}</pre>
          <div className="flex flex-wrap gap-2">
            <CopyButton value={createdToken} label="Copy token" onCopied={() => setSecretAcknowledged(true)} />
            <Button onClick={() => downloadTokenConfig("relay-mcp-setup.ps1", clientConfig)} variant="ghost"><Download size={14} /> Download PowerShell setup</Button>
          </div>
          <label className="flex items-center gap-2 text-sm text-fg">
            <input type="checkbox" checked={secretAcknowledged} onChange={(event) => setSecretAcknowledged(event.target.checked)} />
            I&apos;ve stored this token somewhere safe
          </label>
          <details><summary className="cursor-pointer text-sm font-medium">Codex PowerShell setup</summary>
            <pre className="mt-2 overflow-auto rounded-field border border-line bg-[var(--bg-0)] p-3 text-xs">{clientConfig}</pre>
          </details>
        </div>
      </Dialog>
      <Dialog dismissible={false} closeOnOverlay={false} open={Boolean(createdAgentToken)} onClose={() => setCreatedAgentToken("")} title="Relay Agent Token created"
        description="Copy the secret now and paste it into the Agent Client. The full token is shown only once."
        footer={<Button variant="primary" disabled={!secretAcknowledged} onClick={() => setCreatedAgentToken("")}>Done</Button>}>
        <div className="space-y-3">
          <pre className="max-h-40 select-all overflow-auto rounded-field border border-line bg-[var(--bg-0)] p-3 font-mono text-sm">{createdAgentToken}</pre>
          <div className="flex flex-wrap gap-2">
            <CopyButton value={createdAgentToken} label="Copy token" onCopied={() => setSecretAcknowledged(true)} />
            <Button onClick={() => downloadTokenConfig("relay-agent-connection.txt", "Relay URL: " + window.location.origin + "\nAgent ID: " + createdAgentId + "\nAgent Token: " + createdAgentToken + "\n")} variant="ghost"><Download size={14} /> Download connection details</Button>
          </div>
          <label className="flex items-center gap-2 text-sm text-fg">
            <input type="checkbox" checked={secretAcknowledged} onChange={(event) => setSecretAcknowledged(event.target.checked)} />
            I&apos;ve stored this token somewhere safe
          </label>
        </div>
      </Dialog>
      <ConfirmDialog open={Boolean(deleteTarget)} onClose={() => setDeleteTarget(null)} title="Delete token" description={deleteTarget ? `Delete MCP Access Token "${deleteTarget.name}" permanently? Existing MCP clients using it will stop working.` : ""} confirmLabel="Delete token" tone="danger" onConfirm={deleteApiKey} />
      <ConfirmDialog open={Boolean(revokeTarget)} onClose={() => setRevokeTarget(null)} title="Delete Relay Agent Token" description={revokeTarget ? `Delete Relay Agent Token "${revokeTarget.name}"? Subsequent agent requests using it will fail. An in-flight request may finish.` : ""} confirmLabel="Delete token" tone="danger" onConfirm={revokeAgent} />
      </div>
  );
  return embedded ? content : <AppPageFrame variant="standard">{content}</AppPageFrame>;
}
