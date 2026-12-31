import { useState, useEffect, useRef } from "react";
import { ChevronDown, Folder, Link2, ScanLine, Plus, RefreshCw, Server as ServerIcon, CheckCircle, XCircle, Clock, Trash2, Key, Pencil } from "lucide-react";
import { AgentSetupDialog } from "../components/AgentSetupDialog";
import { Link, useSearchParams } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { useProjectScope } from "../context/ProjectScope";
import { api, type ServerLinkSummary } from "../api/client";
import { readSetup, recordScanReview, saveSetup, setupEntry, setupWriter, type SetupTarget } from "../lib/server-setup";
import "./servers.css";
import { ServerInstances } from "./Instances";
import { Button, ConfirmDialog, CopyButton, Dialog, Field, Input, PageHeader, Select, Skeleton, StatusPill, useToast } from "../components/ui";
import { AppPageFrame } from "../components/shell/AppPageFrame";

type ServerStatus = "connected" | "failed" | "pending" | string;
type Server = {
  userId: number;
  setupRef?: string;
  instanceCount: number;
  links: ServerLinkSummary[];
  id: number;
  name: string;
  host?: string;
  port?: number;
  sshUser?: string;
  os?: "linux" | "windows" | string;
  connectionMode?: "ssh" | "agent" | string;
  agentId?: string;
  heartbeat?: string;
  setupState?: string;
  machine?: string;
  lastSeenAt?: string;
  status: ServerStatus;
};
type ServerFormKey = "name" | "host" | "port" | "sshUser" | "os" | "password" | "connectionMode" | "agentId";
type EditFormKey = Exclude<ServerFormKey, "password">;
type ServerForm = Record<ServerFormKey, string>;
type EditForm = Record<EditFormKey, string>;
type TerminalLine = { type: "log" | "success" | "error"; message: string };
type ConfirmState = { kind: "server"; id: number } | null;
function messageFrom(error: unknown): string { return error instanceof Error ? error.message : "Request failed"; }
function present<T>(value: T | null): value is T {
  return value !== null;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function serverFrom(value: unknown): Server | null {
  if (typeof value !== "object" || value === null || !("id" in value) || typeof value.id !== "number" || !("name" in value) || typeof value.name !== "string" || !("status" in value) || typeof value.status !== "string") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.userId !== "number") return null;
  return {
    userId: record.userId,
    setupRef: optionalString(record.setupRef),
    instanceCount: typeof record.instanceCount === "number" ? record.instanceCount : 0,
    links: Array.isArray(record.links) ? record.links : [],
    id: value.id,
    name: value.name,
    host: optionalString(record.host),
    port: typeof record.port === "number" ? record.port : undefined,
    sshUser: optionalString(record.sshUser),
    os: optionalString(record.os),
    connectionMode: optionalString(record.connectionMode),
    agentId: optionalString(record.agentId),
    heartbeat: optionalString(record.heartbeat),
    setupState: optionalString(record.setupState),
    machine: optionalString(record.machine),
    lastSeenAt: optionalString(record.lastSeenAt),
    status: value.status,
  };
}

function serversFrom(value: unknown): Server[] {
  return typeof value === "object" && value !== null && "servers" in value && Array.isArray(value.servers) ? value.servers.map(serverFrom).filter(present) : [];
}

function addedServerFrom(value: unknown): { server: Server; publicKey: string } | null {
  if (typeof value !== "object" || value === null || !("server" in value)) return null;
  const server = serverFrom(value.server);
  if (!server) return null;
  return { server, publicKey: "publicKey" in value && typeof value.publicKey === "string" ? value.publicKey : "" };
}

const STATUS_ICON: Record<string, JSX.Element> = {
  connected: <CheckCircle size={13} className="text-mint" />,
  failed: <XCircle size={13} className="text-coral" />,
  pending: <Clock size={13} className="text-sun" />,
};

function heartbeatAge(value: string) {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(value)) / 1000));
  if (!Number.isFinite(seconds)) return "Unknown heartbeat time";
  if (seconds < 60) return seconds + " s ago";
  if (seconds < 3600) return Math.floor(seconds / 60) + " min ago";
  if (seconds < 86400) return Math.floor(seconds / 3600) + " h ago";
  return Math.floor(seconds / 86400) + " d ago";
}

const emptyNewServer: ServerForm = { name: "", host: "", port: "22", sshUser: "root", os: "linux", password: "", connectionMode: "ssh", agentId: "" };
const emptyEditForm: EditForm = { name: "", host: "", port: "22", sshUser: "", os: "linux", connectionMode: "ssh", agentId: "" };

export default function ServersPage() {
  const toast = useToast();
  const { user } = useAuth();
  const scope = useProjectScope();
  const [params, setParams] = useSearchParams();
  const [revision, setRevision] = useState(0);
  const [servers, setServers] = useState<Server[]>([]);
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [pairing, setPairing] = useState<{ serverId?: number; mode?: string; expectedRef?: string; start?: SetupTarget;
    writeSetup?: ReturnType<typeof setupWriter> } | null>(null);
  const [newServer, setNewServer] = useState<ServerForm>(emptyNewServer);
  const [savingAdd, setSavingAdd] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const addInitialRef = useRef<string>(JSON.stringify(emptyNewServer));
  const editInitialRef = useRef<string>(JSON.stringify(emptyEditForm));
  const [addedKey, setAddedKey] = useState<{ id: number; key: string } | null>(null);
  const [editServer, setEditServer] = useState<Server | null>(null);
  const [editForm, setEditForm] = useState<EditForm>(emptyEditForm);
  const [error, setError] = useState("");
  const [listError, setListError] = useState(false);
  const [loadingServers, setLoadingServers] = useState(true);
  const [serverAttempt, setServerAttempt] = useState(0);

  // Terminal modal
  const [terminal, setTerminal] = useState<{ serverId: number; password: string; expectedSetupRef: string } | null>(null);
  const [termLines, setTermLines] = useState<TerminalLine[]>([]);
  const [termRunning, setTermRunning] = useState(false);
  const termRef = useRef<HTMLDivElement>(null);

  // Password confirmation before pushing an SSH key
  const [setupTarget, setSetupTarget] = useState<Server | null>(null);
  const [setupPassword, setSetupPassword] = useState("");
  const [setupError, setSetupError] = useState("");
  const [setupLoading, setSetupLoading] = useState(false);

  useEffect(() => {
    let active = true;
    let next: number | undefined;
    async function updateList() {
      try {
        const result = await api.listServers(true);
        if (!active) return;
        setServers(serversFrom(result));
        setListError(false);
      } catch {
        if (active) setListError(true);
      } finally {
        if (active) {
          setLoadingServers(false);
          next = window.setTimeout(updateList, 30000);
        }
      }
    }
    void updateList();
    return () => { active = false; window.clearTimeout(next); };
  }, [serverAttempt]);

  // Auto-scroll terminal
  useEffect(() => {
    if (termRef.current) termRef.current.scrollTop = termRef.current.scrollHeight;
  }, [termLines]);

  // Start setup stream when terminal modal opens
  useEffect(() => {
    if (!terminal) return;
    setTermLines([]);
    setTermRunning(true);
    api
      .setupServer(terminal.serverId, terminal.password, terminal.expectedSetupRef, (type, message) => {
        setTermLines((l) => [...l, { type, message }]);
      })
      .then(() => {
        setTermRunning(false);
        // Refresh server status
        api.listServers(true).then((r) => setServers(serversFrom(r)));
      })
      .catch((err: unknown) => {
        setTermLines((l) => [...l, { type: "error", message: messageFrom(err) }]);
        setTermRunning(false);
      });
  }, [terminal]);

  const addServer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingAdd) return;
    setSavingAdd(true);
    setError("");
    try {
      const r = await api.addServer({
        name: newServer.name,
        host: newServer.host,
        port: Number(newServer.port),
        sshUser: newServer.sshUser,
        os: newServer.os as "linux" | "windows",
        connectionMode: "ssh",
      });
      const added = addedServerFrom(r);
      if (!added) throw new Error("The server returned an invalid server.");
      setServers((s) => [...s, added.server]);
      setShowAdd(false);
      toast.success("Server added");
      const pwd = newServer.password.trim();
      addInitialRef.current = JSON.stringify(emptyNewServer);
      setNewServer(emptyNewServer);

      if (pwd && added.server.setupRef) {
        // Auto-launch terminal setup
        setTerminal({ serverId: added.server.id, password: pwd, expectedSetupRef: added.server.setupRef });
      } else {
        // Show public key for manual copy
        setAddedKey({ id: added.server.id, key: added.publicKey });
      }
    } catch (err: unknown) {
      setError(messageFrom(err));
    } finally {
      setSavingAdd(false);
    }
  };

  const openSetup = (s: Server) => {
    setSetupTarget(s);
    setSetupPassword("");
    setSetupError("");
  };

  const startSetup = () => {
    if (!setupTarget) return;
    if (!setupTarget.setupRef) {
      setSetupError("Refresh the server list to verify the SSH destination.");
      return;
    }
    const password = setupPassword.trim();
    if (!password) {
      setSetupError("Enter the SSH password to continue.");
      return;
    }
    setSetupError("");
    setSetupLoading(true);
    setTerminal({ serverId: setupTarget.id, password, expectedSetupRef: setupTarget.setupRef });
    setSetupTarget(null);
    setSetupPassword("");
    setSetupLoading(false);
  };

  const openEdit = (s: Server) => {
    const nextEdit: EditForm = { name: s.name, host: s.host ?? "", port: String(s.port ?? 22), sshUser: s.sshUser ?? "", os: s.os ?? "linux", connectionMode: s.connectionMode ?? "ssh", agentId: s.agentId ?? "" };
    editInitialRef.current = JSON.stringify(nextEdit);
    setEditServer(s);
    setEditForm(nextEdit);
    setError("");
  };

  const saveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editServer || savingEdit) return;
    const serverId = editServer.id;
    setSavingEdit(true);
    setError("");
    try {
      const r = await api.updateServer(serverId, {
        name: editForm.name,
        os: editForm.os as "linux" | "windows",
        ...(editForm.connectionMode === "agent"
          ? { connectionMode: "agent", agentId: editForm.agentId.trim() }
          : { connectionMode: "ssh", host: editForm.host.trim(), port: Number(editForm.port), sshUser: editForm.sshUser.trim() }),
      });
      const server = serverFrom(typeof r === "object" && r !== null && "server" in r ? r.server : null);
      if (!server) throw new Error("The server returned an invalid server.");
      setServers((s) => s.map((sv) => (sv.id === serverId ? server : sv)));
      setServerAttempt((attempt) => attempt + 1);
      setEditServer(null);
      if (r.publicKey) setAddedKey({ id: serverId, key: r.publicKey });
      toast.success("Server updated");
    } catch (err: unknown) {
      setError(messageFrom(err));
    } finally {
      setSavingEdit(false);
    }
  };

  const testLocks = useRef(new Set<number>());
  const [sshTests, setSshTests] = useState<Record<number, { pending: boolean; at?: string; error?: string }>>({});
  const testServer = async (id: number) => {
    if (testLocks.current.has(id)) return;
    testLocks.current.add(id);
    setSshTests((tests) => ({ ...tests, [id]: { pending: true } }));
    let failure: string | undefined;
    try {
      const result = await api.testServer(id, servers.find(server => server.id === id)?.setupRef);
      if (!result || typeof result !== "object" || !("ok" in result) || result.ok !== true) {
        failure = result && typeof result === "object" && "error" in result && typeof result.error === "string"
          ? result.error : "SSH test failed.";
      }
    } catch (reason) { failure = messageFrom(reason); }
    finally {
      testLocks.current.delete(id);
      setServerAttempt(attempt => attempt + 1);
      setSshTests((tests) => ({ ...tests, [id]: { pending: false, at: new Date().toISOString(), error: failure } }));
    }
  };

  const deleteServer = async (id: number) => {
    setConfirm({ kind: "server", id });
  };

  const confirmDeleteServer = async () => {
    if (!confirm || confirm.kind !== "server") return;
    await api.deleteServer(confirm.id);
    if (user && confirmServer) {
      saveSetup(user.id, confirmServer);
      recordScanReview(user.id, confirmServer, null);
    }
    setServers((s) => s.filter((sv) => sv.id !== confirm.id));
    setConfirm(null);
    toast.success("Server deleted");
  };

  const expanded = params.get("expand") === "windows" ? servers.find(server => server.os === "windows")?.id : Number(params.get("expand"));
  function expand(id: number) {
    const next = new URLSearchParams(params);
    next.delete("serverId");
    if (id === expanded) next.delete("expand"); else next.set("expand", String(id));
    setParams(next, { replace: true });
  }
  const refresh = () => { setServerAttempt(value => value + 1); };
  function openSsh() {
    setPairing(null);
    addInitialRef.current = JSON.stringify(emptyNewServer);
    setNewServer(emptyNewServer);
    setError("");
    setShowAdd(true);
  }
  function setup(server: Server, start?: SetupTarget) {
    setPairing({ serverId: server.id, expectedRef: server.setupRef, mode: server.connectionMode,
      writeSetup: user ? setupWriter(user.id, server) : undefined,
      start: start && setupEntry(user?.id, server, start) });
  }
  const addDirty = showAdd && JSON.stringify(newServer) !== addInitialRef.current;
  const editDirty = editServer !== null && JSON.stringify(editForm) !== editInitialRef.current;
  const confirmServer = confirm?.kind === "server" ? servers.find((s) => s.id === confirm.id) : undefined;

  return (
    <AppPageFrame>
      <PageHeader
        title="Servers"
        description={!loadingServers && !listError ? (servers.length ? servers.length + " configured" : "Connect with Relay Agent for Windows or SSH.") : undefined}
        actions={<>
          <Button variant="ghost" loading={loadingServers} onClick={() => { setLoadingServers(true); setRevision(n => n + 1); refresh(); }}><RefreshCw size={15} aria-hidden="true" />Refresh</Button>
          <Button onClick={() => setPairing({})}><Plus size={15} aria-hidden="true" />Add server</Button>
        </>}
      />

      {listError && <p className="mb-4 rounded-field border border-coral/40 bg-coral/10 p-3 text-sm text-coral" role="alert">Could not refresh servers. Use Refresh to try again.</p>}
      {loadingServers && !servers.length && <div role="status" aria-label="Loading servers"><Skeleton className="h-16 w-full" /></div>}
      {!servers.length && !loadingServers && !listError && <div className="server-empty">
        <span className="server-badge"><ServerIcon size={24}/></span>
        <h2>Connect your first server</h2>
        <p>Select Add server to pair a Windows agent, discover SampleManager and link a project.</p>
      </div>}
      {!!servers.length && <div className="server-directory">
        {servers.map(s => {
          const agent = s.connectionMode === "agent";
          const open = expanded === s.id;
          const resume = user && readSetup(user.id, s);
          const dismiss = user && resume && setupWriter(user.id, s);
          const projects = new Map<number, ServerLinkSummary[]>();
          for (const link of s.links) {
            const environments = projects.get(link.projectId) ?? [];
            environments.push(link);
            projects.set(link.projectId, environments);
          }
          const pending = agent && (s.setupState === "approved" || s.setupState === "waiting" || s.setupState === "unpaired");
          const ready = agent ? s.setupState === "online" : s.status === "connected";
          const endpoint = agent ? [s.machine !== s.name && s.machine, s.agentId].filter(Boolean).join(" · ")
            : [s.sshUser, "@", s.host, ":", s.port].join("");
          const status = listError ? "Status unavailable" : s.setupState === "approved" ? "Pairing approved" :
            s.setupState === "waiting" ? "Awaiting heartbeat" : s.setupState === "unpaired" ? "Not paired" :
            ready ? "Online" : "Offline";
          return <section className="server-entry" key={s.id}>
            <button type="button" className="server-summary" aria-expanded={open} onClick={() => expand(s.id)}>
              <span className="server-badge"><ServerIcon size={19}/></span>
              <span className="server-name"><strong>{s.name}</strong>
                <small>{s.os === "windows" ? "Windows" : "Linux"} · {agent ? "Relay Agent" : "SSH"}
                  {s.os === "windows" && " · " + s.instanceCount + (s.instanceCount === 1 ? " instance" : " instances")}
                  {" · " + s.links.length + (s.links.length === 1 ? " link" : " links")}</small>
              </span>
              {agent ? <StatusPill status={status} tone={listError ? "neutral" : ready ? "ok" : pending ? "neutral" : "warn"}/> :
                <span className="server-ssh">{STATUS_ICON[s.status] ?? STATUS_ICON.pending}{s.status}</span>}
              <ChevronDown size={17} aria-hidden="true"/>
            </button>
            {(resume || agent && !ready) && <div className="server-resume">
              <span>{!ready ? agent ? "Check the Windows service or resume pairing" : "Test SSH to resume" : resume?.stage === "link" ? "Ready to link" :
                resume?.stage === "scan" ? "Resume discovery" : "Select an instance"}</span>
              {ready && dismiss && <button type="button" className="server-dismiss" onClick={() => { dismiss(); refresh(); }}>Dismiss</button>}
              <Button size="sm" onClick={() => {
                const latest = user && readSetup(user.id, s);
                if (resume && !latest) { refresh(); return; }
                setup(s, latest || { stage: "choose" });
              }}>
                {s.setupState === "offline" ? "Reconnect" : "Continue setup"}
              </Button>
            </div>}
            {open && <div className="server-details">
              <div className="server-tools">
                <div className="min-w-0"><p>{endpoint}</p>
                  {agent && s.lastSeenAt && <time dateTime={s.lastSeenAt} title={s.lastSeenAt}>Heartbeat {heartbeatAge(s.lastSeenAt)}</time>}
                </div>
                <div className="server-actions">
                  {agent ? ready && <Button variant="ghost" size="sm" onClick={() => setup(s)}>Manage connection</Button> :
                    <>
                      <Button variant="ghost" size="sm" loading={sshTests[s.id]?.pending} onClick={() => void testServer(s.id)}>
                        {sshTests[s.id]?.error ? "Retry SSH" : "Test SSH"}
                      </Button>
                      <button onClick={() => openSetup(s)} title="Push key and set up" aria-label={"Push key and set up " + s.name}><Key size={16}/></button>
                    </>}
                  <button onClick={() => openEdit(s)} title="Edit" aria-label={"Edit " + s.name}><Pencil size={16}/></button>
                  <button onClick={() => deleteServer(s.id)} title="Delete" aria-label={"Delete " + s.name}><Trash2 size={16}/></button>
                </div>
              </div>
              {!agent && sshTests[s.id]?.at && <time dateTime={sshTests[s.id].at}>{new Date(sshTests[s.id].at!).toLocaleTimeString()}</time>}
              {!agent && sshTests[s.id]?.error && <p className="text-sm text-coral" role="alert">{sshTests[s.id]?.error}</p>}
              {s.os === "windows" && <>
                <div className="setup-between"><h3>SampleManager instances</h3>
                  <Button size="sm" variant="ghost" disabled={!ready} onClick={() => setup(s, { stage: "scan" })}><ScanLine size={16}/>Scan instances</Button>
                </div>
                <ServerInstances key={revision} serverId={s.id} onChange={refresh}
                  onLink={instance => setup(s, { stage: "link", instanceId: instance.id, instanceRevision: instance.revision })}/>
              </>}
              <div className="setup-between"><h3>Linked projects</h3>
                <Button variant="ghost" size="sm" onClick={() => setup(s, { stage: s.instanceCount ? "link" : "choose" })}>
                  <Link2 size={15}/>{s.instanceCount ? "Link server only" : "Link project"}
                </Button>
              </div>
              {!s.links.length && <p className="text-sm text-muted">No projects linked.</p>}
              {Array.from(projects, ([id, links]) => <Link className="server-project" key={id} to={"/projects?project=" + id + "&view=servers"}
                onClick={() => { if (!scope.projects.some(project => project.id === id)) scope.refresh(); }}>
                <span className="server-badge"><Folder size={17}/></span>
                <span><strong>{links[0].projectName}</strong>
                  {links.map(link => <small key={link.environment}>{link.environment} · {link.instanceName || "Server only"}</small>)}
                </span>
              </Link>)}
            </div>}
          </section>;
        })}
      </div>}

      {pairing && <AgentSetupDialog {...pairing} onSsh={openSsh} onClose={server => {
        setPairing(null);
        if (server) setParams({ expand: String(server.id) }, { replace: true });
        setRevision(n => n + 1);
        refresh();
      }}/>}
      <Dialog
        open={showAdd}
        busy={savingAdd}
        dirty={addDirty}
        onClose={() => setShowAdd(false)}
        title="Add SSH server"
        description="Connect a remote host using SSH."
        footer={
          <>
            <Button type="button" variant="ghost" disabled={savingAdd} onClick={() => setShowAdd(false)}>Cancel</Button>
            <Button type="submit" form="add-server-form" loading={savingAdd}>
              {newServer.password ? "Add and set up" : "Generate SSH key and add"}
            </Button>
          </>
        }
      >
        <form id="add-server-form" onSubmit={addServer} className="space-y-3">
          <Field label="Name" required>
            <Input value={newServer.name} onChange={(e) => setNewServer((s) => ({ ...s, name: e.target.value }))} placeholder="my-prod-server" required />
          </Field>
          <Field label="Host" required>
            <Input value={newServer.host} onChange={(e) => setNewServer((s) => ({ ...s, host: e.target.value }))} placeholder="192.168.1.100" required />
          </Field>
          <Field label="Port">
            <Input value={newServer.port} onChange={(e) => setNewServer((s) => ({ ...s, port: e.target.value }))} placeholder="22" inputMode="numeric" />
          </Field>
          <Field label="SSH user">
            <Input value={newServer.sshUser} onChange={(e) => setNewServer((s) => ({ ...s, sshUser: e.target.value }))} placeholder="root" required />
          </Field>
          <Field label="Operating system">
            <Select value={newServer.os} onChange={(e) => setNewServer((s) => ({ ...s, os: e.target.value }))}>
              <option value="linux">Linux / Unix</option>
              <option value="windows">Windows</option>
            </Select>
          </Field>
          <Field label="SSH password" hint="Optional; used to push the key automatically.">
            <Input type="password" value={newServer.password} onChange={(e) => setNewServer((s) => ({ ...s, password: e.target.value }))} placeholder="Leave blank to copy the key manually" />
          </Field>
          {error && <p className="text-sm text-coral" role="alert">{error}</p>}
        </form>
      </Dialog>

      <Dialog
        open={editServer !== null}
        busy={savingEdit}
        dirty={editDirty}
        onClose={() => { setEditServer(null); setError(""); }}
        title="Edit server"
        description="Update the connection details for this server."
        footer={
          <>
            <Button type="button" variant="ghost" disabled={savingEdit} onClick={() => { setEditServer(null); setError(""); }}>Cancel</Button>
            <Button type="submit" form="edit-server-form" loading={savingEdit}>Save</Button>
          </>
        }
      >
        <form id="edit-server-form" onSubmit={saveEdit} className="space-y-3">
          <Field label="Name" required>
            <Input value={editForm.name} onChange={(e) => setEditForm((f) => ({ ...f, name: e.target.value }))} required />
          </Field>
          <Field label="Connection">
            <div role="group" aria-label="Connection" className="flex flex-wrap gap-2">
              {(["ssh", "agent"] as const).map((mode) => <Button key={mode} type="button"
                variant={editForm.connectionMode === mode ? "primary" : "ghost"}
                aria-pressed={editForm.connectionMode === mode} onClick={() => setEditForm((f) => ({ ...f, connectionMode: mode }))}>{mode === "ssh" ? "SSH" : "Relay agent"}</Button>)}
            </div>
          </Field>
          {editForm.connectionMode === "ssh" ? (
            <>
              <Field label="Host" required>
                <Input value={editForm.host} onChange={(e) => setEditForm((f) => ({ ...f, host: e.target.value }))} required />
              </Field>
              <Field label="Port">
                <Input value={editForm.port} onChange={(e) => setEditForm((f) => ({ ...f, port: e.target.value }))} inputMode="numeric" />
              </Field>
              <Field label="SSH user" required>
                <Input value={editForm.sshUser} required onChange={(e) => setEditForm((f) => ({ ...f, sshUser: e.target.value }))} />
              </Field>
            </>
          ) : (
            <Field label="Agent ID" required>
              <Input value={editForm.agentId} onChange={(e) => setEditForm((f) => ({ ...f, agentId: e.target.value }))} required />
            </Field>
          )}
          <Field label="Operating system">
            <Select value={editForm.os} onChange={(e) => setEditForm((f) => ({ ...f, os: e.target.value }))}>
              <option value="linux">Linux / Unix</option>
              <option value="windows">Windows</option>
            </Select>
          </Field>
          {error && <p className="text-sm text-coral" role="alert">{error}</p>}
          {editForm.connectionMode === "ssh" ? <p className="text-sm text-sun">Changing the host or user resets connection status to pending.</p>
            : editServer?.agentId && editForm.agentId.trim() !== editServer.agentId &&
              <p role="alert" className="text-sm text-sun">Changing the Agent ID disconnects the current agent. Pair it again after saving.</p>}
        </form>
      </Dialog>

      <Dialog
        open={setupTarget !== null}
        onClose={() => {
          if (setupLoading) return;
          setSetupTarget(null);
          setSetupPassword("");
          setSetupError("");
        }}
        title="Set up SSH access"
        description={setupTarget ? `Enter the SSH password for ${setupTarget.sshUser}@${setupTarget.host}.` : "Enter the SSH password to push the key."}
        busy={setupLoading}
        footer={
          <>
            <Button
              type="button"
              variant="ghost"
              disabled={setupLoading}
              onClick={() => {
                setSetupTarget(null);
                setSetupPassword("");
                setSetupError("");
              }}
            >
              Cancel
            </Button>
            <Button type="button" onClick={startSetup} loading={setupLoading}>
              Push key and set up
            </Button>
          </>
        }
      >
        <Field label="SSH password" required>
          <Input
            type="password"
            autoFocus
            value={setupPassword}
            onChange={(event) => {
              setSetupPassword(event.target.value);
              if (setupError) setSetupError("");
            }}
            placeholder="Enter password"
            required
          />
        </Field>
        {setupError && <p className="mt-3 text-sm text-coral" role="alert">{setupError}</p>}
      </Dialog>

      <Dialog
        open={addedKey !== null}
        onClose={() => setAddedKey(null)}
        title="SSH key generated"
        description="Add this public key to the server's ~/.ssh/authorized_keys file."
        footer={<Button onClick={() => setAddedKey(null)}>Done</Button>}
        wide
      >
        {addedKey && (
          <div className="relative">
            <pre className="rounded-field border border-line bg-field p-3 font-mono text-xs text-mint break-all whitespace-pre-wrap">{addedKey.key}</pre>
            <div className="absolute right-2 top-2">
              <CopyButton value={addedKey.key} label="Copy" />
            </div>
          </div>
        )}
      </Dialog>

      <Dialog
        open={terminal !== null}
        onClose={() => setTerminal(null)}
        title="Server setup"
        description={termRunning ? "Setup is running…" : "Setup output"}
        wide
        busy={termRunning}
        footer={<Button variant="ghost" disabled={termRunning} onClick={() => setTerminal(null)}>{termRunning ? "Running…" : "Close"}</Button>}
      >
        <div ref={termRef} className="max-h-80 overflow-y-auto rounded-field border border-line bg-[var(--bg-0)] p-4 font-mono text-xs space-y-1">
          {termLines.map((l, i) => (
            <div key={i} className={l.type === "success" ? "text-mint" : l.type === "error" ? "text-coral" : "text-fg"}>
              <span className="mr-2 select-none text-muted">{l.type === "success" ? "✓" : l.type === "error" ? "✗" : "›"}</span>
              {l.message}
            </div>
          ))}
          {termRunning && <div className="animate-pulse text-muted">█</div>}
        </div>
      </Dialog>
      <ConfirmDialog
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        title="Delete server?"
        description={confirmServer ? `Delete server "${confirmServer.name}"? This removes the server connection and cannot be undone.` : "This removes the server connection and cannot be undone."}
        confirmLabel="Delete server"
        tone="danger"
        onConfirm={confirmDeleteServer}
      />
    </AppPageFrame>
  );
}
