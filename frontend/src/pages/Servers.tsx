import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { Plus, RefreshCw, Server as ServerIcon } from "lucide-react";
import { AgentSetupDialog } from "../components/AgentSetupDialog";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { ServerDirectory } from "./ServerDirectory";
import { InstanceEditor, type InstanceEdit } from "./Instances";
import type { InstanceRecord } from "../lib/instances";
import { currentSshTest, serverDetailParams, type DirectoryServer as Server, type SshTest } from "../lib/server-directory";
import { api } from "../api/client";
import { recordScanReview, saveSetup, setupEntry, setupWriter, type SetupTarget } from "../lib/server-setup";
import "./servers.css";
import { Button, ConfirmDialog, CopyButton, Dialog, Field, Input, PageHeader, Select, Skeleton, useToast } from "../components/ui";
import { AppPageFrame } from "../components/shell/AppPageFrame";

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

const emptyNewServer: ServerForm = { name: "", host: "", port: "22", sshUser: "root", os: "linux", password: "", connectionMode: "ssh", agentId: "" };
const emptyEditForm: EditForm = { name: "", host: "", port: "22", sshUser: "", os: "linux", connectionMode: "ssh", agentId: "" };

export default function ServersPage() {
  const toast = useToast();
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const selector = params.get("expand") || params.get("serverId");
  const requested = selector === "windows" ? null : selector;
  const previousSelection = useRef<string | null>(null);
  const [editingInstance, setEditingInstance] = useState<InstanceEdit | null>(null);
  const [deleteInstance, setDeleteInstance] = useState<InstanceRecord | null>(null);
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
  const [addedKey, setAddedKey] = useState<{ id: number; key: string; newlyAdded?: boolean } | null>(null);
  const [editServer, setEditServer] = useState<Server | null>(null);
  const [editForm, setEditForm] = useState<EditForm>(emptyEditForm);
  const [error, setError] = useState("");
  const [listError, setListError] = useState(false);
  const [loadingServers, setLoadingServers] = useState(true);
  const [serverAttempt, setServerAttempt] = useState(0);
  const [sshTests, setSshTests] = useState<Record<number, SshTest>>({});

  // Resolve the legacy /instances shortcut once. No Windows host means the normal directory.
  useLayoutEffect(() => {
    if (selector !== "windows" || loadingServers || listError) return;
    const first = servers.find(server => server.os === "windows");
    setParams(serverDetailParams(params, first?.id), { replace: true, state: location.state, preventScrollReset: true });
  }, [selector, loadingServers, listError, servers, params, setParams, location.state]);

  // Terminal modal
  const [terminal, setTerminal] = useState<{ serverId: number; password: string; expectedSetupRef: string; newlyAdded?: boolean } | null>(null);
  const [termLines, setTermLines] = useState<TerminalLine[]>([]);
  const [termRunning, setTermRunning] = useState(false);
  const termRef = useRef<HTMLDivElement>(null);

  // Password confirmation before pushing an SSH key
  const [setupTarget, setSetupTarget] = useState<Server | null>(null);
  const [setupPassword, setSetupPassword] = useState("");
  const [setupError, setSetupError] = useState("");
  const [setupLoading, setSetupLoading] = useState(false);

  // Back may close the inspector underneath a form. Forward must not put it above that form.
  const formOpen = Boolean(editingInstance || deleteInstance || editServer || confirm || pairing || showAdd || addedKey || setupTarget || terminal);
  const [deferDetails, setDeferDetails] = useState(false);
  useLayoutEffect(() => {
    if (!formOpen) setDeferDetails(false);
    else if (!requested) setDeferDetails(true);
  }, [formOpen, requested]);

  // The trigger may have left the filtered list while a detail or edit dialog was open.
  useEffect(() => {
    if (requested) {
      previousSelection.current = requested;
      return;
    }
    if (!previousSelection.current || document.querySelector(".ui-dialog")) return;
    const id = Number(previousSelection.current);
    previousSelection.current = null;
    if (document.activeElement === document.body) {
      const target = document.querySelector<HTMLElement>(`.server-entry[data-server="${id}"]`)
        ?? document.querySelector<HTMLElement>(".server-filters input")
        ?? document.querySelector<HTMLElement>(".servers-header .ui-button-primary");
      target?.focus();
    }
  });

  useEffect(() => {
    let active = true;
    let next: number | undefined;
    async function updateList() {
      try {
        const result = await api.listServers(true);
        if (!active) return;
        const fresh = serversFrom(result);
        setServers(fresh);
        // Discard superseded results permanently so a later refresh error cannot resurrect them.
        setSshTests(tests => {
          const retained: Record<number, SshTest> = {};
          for (const server of fresh) {
            const test = currentSshTest(server, tests[server.id]);
            if (test) retained[server.id] = test;
          }
          return retained;
        });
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
      .catch((err: unknown) => {
        setTermLines((l) => [...l, { type: "error", message: messageFrom(err) }]);
      })
      .finally(() => {
        setTermRunning(false);
        setServerAttempt(attempt => attempt + 1);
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
      setServers((s) => [...s.filter(item => item.id !== added.server.id), added.server]);
      refresh();
      setShowAdd(false);
      toast.success("Server added");
      const pwd = newServer.password.trim();
      addInitialRef.current = JSON.stringify(emptyNewServer);
      setNewServer(emptyNewServer);

      if (pwd && added.server.setupRef) {
        // Auto-launch terminal setup
        setTerminal({ serverId: added.server.id, password: pwd, expectedSetupRef: added.server.setupRef, newlyAdded: true });
      } else {
        // Show public key for manual copy
        setAddedKey({ id: added.server.id, key: added.publicKey, newlyAdded: true });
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
    setSshTests(tests => {
      const next = { ...tests };
      delete next[setupTarget.id];
      return next;
    });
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
      setServers((s) => s.map(sv => sv.id === serverId ? { ...server, links: sv.links, instanceCount: sv.instanceCount } : sv));
      // Saving even a name-only change resets verification, independently of the next list refresh.
      setSshTests(tests => {
        const test = tests[serverId];
        if (!test || (test.pending && currentSshTest(server, test))) return tests;
        const next = { ...tests };
        delete next[serverId];
        return next;
      });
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

  const testRequests = useRef(new Map<number, SshTest>());
  const testServer = async (id: number) => {
    const server = servers.find(item => item.id === id);
    if (!server || server.connectionMode === "agent" || currentSshTest(server, sshTests[id])?.pending) return;
    const { setupRef } = server;
    const pending = { pending: true, setupRef };
    testRequests.current.set(id, pending);
    setSshTests(tests => ({ ...tests, [id]: pending }));
    let failure: string | undefined;
    let requestFailed = false;
    try {
      const result = await api.testServer(id, setupRef);
      if (typeof result?.ok !== "boolean") throw new Error("Invalid SSH test response.");
      if (!result.ok) failure = result.error || "SSH test failed.";
    } catch (reason) {
      failure = messageFrom(reason) || "SSH test request failed.";
      requestFailed = true;
    }
    // A replacement host can be tested immediately. Late replies must not finish its test.
    if (testRequests.current.get(id) !== pending) return;
    testRequests.current.delete(id);
    if (!requestFailed) {
      setServers(items => items.map(item =>
        item.id === id && item.connectionMode !== "agent" && item.setupRef === setupRef
          ? { ...item, status: failure ? "failed" : "connected" } : item));
    }
    const result = { pending: false, setupRef, at: new Date().toISOString(), error: failure, requestFailed };
    setSshTests(tests => tests[id] === pending ? { ...tests, [id]: result } : tests);
    refresh();
  };

  const deleteServer = (id: number) => {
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
    // Back may already have removed this history entry while the request was in flight.
    if (requested && (window.history.state?.key ?? "default") === location.key) closeDetails();
    refresh();
    toast.success("Server deleted");
  };

  const refresh = () => { setServerAttempt(value => value + 1); };
  function reload() {
    setLoadingServers(true);
    setRevision(n => n + 1);
    refresh();
  }
  function closeDetails() {
    if (location.state?.serverList) {
      navigate(-1);
      return;
    }
    setParams(serverDetailParams(params), { replace: true });
  }
  function showDetails(id: number) {
    if (requested === String(id)) return;
    setParams(serverDetailParams(params, id), {
      replace: !!requested, state: requested ? location.state : { serverList: true }, preventScrollReset: true,
    });
  }
  // For a new SSH host, let the user finish with the key or setup output before opening its details.
  function finishSsh() {
    const id = terminal?.newlyAdded ? terminal.serverId : addedKey?.newlyAdded ? addedKey.id : undefined;
    setTerminal(null);
    setAddedKey(null);
    if (id !== undefined && !requested) showDetails(id);
  }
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
      <PageHeader className="servers-header"
        title="Servers"
        description={!requested && !loadingServers && !listError && !servers.length ? "Connect with Relay Agent for Windows or SSH." : undefined}
        actions={<>
          <Button variant="ghost" aria-label="Refresh" title="Refresh" loading={loadingServers} onClick={reload}>{!loadingServers && <RefreshCw size={15} aria-hidden="true" />}<span>Refresh</span></Button>
          <Button onClick={() => setPairing({})}><Plus size={15} aria-hidden="true" />Add server</Button>
        </>}
      />

      {listError && <p className="mb-4 rounded-field border border-coral/40 bg-coral/10 p-3 text-sm text-coral" role="alert">Could not refresh servers. Use Refresh to try again.</p>}
      {loadingServers && !servers.length && <div role="status" aria-label="Loading servers"><Skeleton className="h-16 w-full" /></div>}
      {!requested && !servers.length && !loadingServers && !listError && <div className="server-empty">
        <span className="server-badge"><ServerIcon size={24}/></span>
        <h2>Connect your first server</h2>
        <p>Select Add server to pair a Windows agent, discover SampleManager and link a project.</p>
      </div>}
      {(!!servers.length || !!requested) && <ServerDirectory
        requested={deferDetails ? null : requested} servers={servers} loading={loadingServers} stale={listError} revision={revision}
        onClose={closeDetails} onSwitch={showDetails} onReload={reload}
        onEditInstance={edit => setEditingInstance(current => current ?? edit)}
        onDeleteInstance={setDeleteInstance}
        onRefresh={refresh} onSetup={setup} onEdit={openEdit} onDelete={deleteServer}
        onPushKey={openSetup} onTest={testServer} tests={sshTests}
      />}

      {editingInstance && <InstanceEditor editing={editingInstance} onClose={() => setEditingInstance(null)}
        onSaved={() => { setEditingInstance(null); refresh(); }}/>}
      <ConfirmDialog open={deleteInstance !== null} onClose={() => setDeleteInstance(null)}
        title="Delete instance" description={`Delete LIMS instance '${deleteInstance?.name ?? ""}' from Relay configuration?`}
        confirmLabel="Delete instance" tone="danger" onConfirm={async () => {
          if (!deleteInstance) return;
          await api.deleteInstance(deleteInstance.id);
          reload();
          toast.success("Instance deleted.");
        }}/>
      {pairing && <AgentSetupDialog {...pairing} onSsh={openSsh} onClose={server => {
        setPairing(null);
        if (server && !pairing.serverId && !requested) showDetails(server.id);
        reload();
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
            data-initial-focus="true"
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
        onClose={finishSsh}
        title="SSH key generated"
        description="Add this public key to the server's ~/.ssh/authorized_keys file."
        footer={<Button onClick={finishSsh}>Done</Button>}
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
        onClose={finishSsh}
        title="Server setup"
        description={termRunning ? "Setup is running…" : "Setup output"}
        wide
        busy={termRunning}
        footer={<Button variant="ghost" disabled={termRunning} onClick={finishSsh}>{termRunning ? "Running…" : "Close"}</Button>}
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
