import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Boxes, Check, Database, Pencil, RefreshCw, Server, Trash2, Wrench } from "lucide-react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import { Button, ConfirmDialog, Dialog, Drawer, EmptyState, Field, Input, PageHeader, Select, Skeleton, StatusPill, Textarea, useToast } from "../components/ui";
import { AppPageFrame } from "../components/shell/AppPageFrame";

type ServiceRecord = {
  name: string;
  displayName?: string;
  state?: string;
  startMode?: string;
  pathName?: string;
};

type BuildProfile = {
  kind?: string;
  selectedPath?: string;
  targetFramework?: string;
  candidates?: unknown[];
};

type DatabaseProbe = {
  status?: string;
  tableCount?: number;
  sampleManagerTableCount?: number;
};

type InstanceRecord = {
  id: number;
  serverId: number;
  name: string;
  version?: string;
  runtimeKind: string;
  status?: string;
  rootPath: string;
  exePath?: string;
  formsPath?: string;
  formsBinPath?: string;
  solutionAssembliesPath?: string;
  logfilePath?: string;
  dataPath?: string;
  databaseHost?: string;
  databaseName?: string;
  databaseAuthType?: string;
  databaseConfigSource?: string;
  services?: ServiceRecord[];
  buildProfile?: BuildProfile;
};

type CandidateRecord = Omit<InstanceRecord, "id" | "serverId"> & {
  confidence?: number;
  warnings?: string[];
  databaseProbe?: DatabaseProbe;
};

type ServerRecord = {
  id: number;
  name: string;
  os?: string;
};

type EditForm = InstanceRecord & {
  serviceNames: string;
  buildKind: string;
  buildPath: string;
  targetFramework: string;
};

function runtimeLabel(value: string) {
  if (value === "framework") return ".NET Framework";
  if (value === "dotnet") return ".NET";
  return "Unknown";
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "The request could not be completed.";
}
function field(value: object, key: string): unknown {
  return key in value ? (value as Record<string, unknown>)[key] : undefined;
}

function present<T>(value: T | null): value is T {
  return value !== null;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function serviceFrom(value: unknown): ServiceRecord | null {
  if (typeof value !== "object" || value === null || typeof field(value, "name") !== "string") return null;
  return {
    name: field(value, "name") as string,
    displayName: optionalString(field(value, "displayName")),
    state: optionalString(field(value, "state")),
    startMode: optionalString(field(value, "startMode")),
    pathName: optionalString(field(value, "pathName")),
  };
}

function buildProfileFrom(value: unknown): BuildProfile | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidates = field(value, "candidates");
  return {
    kind: optionalString(field(value, "kind")),
    selectedPath: optionalString(field(value, "selectedPath")),
    targetFramework: optionalString(field(value, "targetFramework")),
    candidates: Array.isArray(candidates) ? candidates : undefined,
  };
}

function databaseProbeFrom(value: unknown): DatabaseProbe | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const tableCount = field(value, "tableCount");
  const sampleManagerTableCount = field(value, "sampleManagerTableCount");
  return {
    status: optionalString(field(value, "status")),
    tableCount: typeof tableCount === "number" ? tableCount : undefined,
    sampleManagerTableCount: typeof sampleManagerTableCount === "number" ? sampleManagerTableCount : undefined,
  };
}

function candidateFrom(value: unknown): CandidateRecord | null {
  if (typeof value !== "object" || value === null || typeof field(value, "name") !== "string" || typeof field(value, "runtimeKind") !== "string" || typeof field(value, "rootPath") !== "string") return null;
  const services = field(value, "services");
  const warnings = field(value, "warnings");
  const confidence = field(value, "confidence");
  return {
    name: field(value, "name") as string,
    version: optionalString(field(value, "version")),
    runtimeKind: field(value, "runtimeKind") as string,
    status: optionalString(field(value, "status")),
    rootPath: field(value, "rootPath") as string,
    exePath: optionalString(field(value, "exePath")),
    formsPath: optionalString(field(value, "formsPath")),
    formsBinPath: optionalString(field(value, "formsBinPath")),
    solutionAssembliesPath: optionalString(field(value, "solutionAssembliesPath")),
    logfilePath: optionalString(field(value, "logfilePath")),
    dataPath: optionalString(field(value, "dataPath")),
    databaseHost: optionalString(field(value, "databaseHost")),
    databaseName: optionalString(field(value, "databaseName")),
    databaseAuthType: optionalString(field(value, "databaseAuthType")),
    databaseConfigSource: optionalString(field(value, "databaseConfigSource")),
    services: Array.isArray(services) ? services.map(serviceFrom).filter(present) : undefined,
    buildProfile: buildProfileFrom(field(value, "buildProfile")),
    confidence: typeof confidence === "number" ? confidence : undefined,
    warnings: Array.isArray(warnings) ? warnings.filter((warning): warning is string => typeof warning === "string") : undefined,
    databaseProbe: databaseProbeFrom(field(value, "databaseProbe")),
  };
}

function instanceFrom(value: unknown): InstanceRecord | null {
  if (typeof value !== "object" || value === null || typeof field(value, "id") !== "number" || typeof field(value, "serverId") !== "number") return null;
  const details = candidateFrom(value);
  return details ? { ...details, id: field(value, "id") as number, serverId: field(value, "serverId") as number } : null;
}

function serverFrom(value: unknown): ServerRecord | null {
  if (typeof value !== "object" || value === null || typeof field(value, "id") !== "number" || typeof field(value, "name") !== "string") return null;
  return { id: field(value, "id") as number, name: field(value, "name") as string, os: optionalString(field(value, "os")) };
}

function instancesFrom(value: unknown): InstanceRecord[] {
  const items = typeof value === "object" && value !== null ? field(value, "instances") : undefined;
  return Array.isArray(items) ? items.map(instanceFrom).filter(present) : [];
}

function candidatesFrom(value: unknown): CandidateRecord[] {
  const items = typeof value === "object" && value !== null ? field(value, "instances") : undefined;
  return Array.isArray(items) ? items.map(candidateFrom).filter(present) : [];
}

function serversFrom(value: unknown): ServerRecord[] {
  const items = typeof value === "object" && value !== null ? field(value, "servers") : undefined;
  return Array.isArray(items) ? items.map(serverFrom).filter(present) : [];
}

export default function InstancesPage() {
  const toast = useToast();
  const [servers, setServers] = useState<ServerRecord[]>([]);
  const [serverId, setServerId] = useState("");
  const [instances, setInstances] = useState<InstanceRecord[]>([]);
  const [candidates, setCandidates] = useState<CandidateRecord[]>([]);
  const [scanning, setScanning] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editing, setEditing] = useState<InstanceRecord | null>(null);
  const [editForm, setEditForm] = useState<EditForm | null>(null);
  const editInitialRef = useRef<string>("");
  const [rootHint, setRootHint] = useState("");
  const [scanOpen, setScanOpen] = useState(false);
  const [error, setError] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<InstanceRecord | null>(null);
  const generation = useRef(0);
  const scanLock = useRef(false);
  const importLock = useRef(false);
  const [loading, setLoading] = useState(false);
  const [listAttempt, setListAttempt] = useState(0);
  const [listError, setListError] = useState("");
  const selectedServer = servers.find((server) => String(server.id) === serverId);

  useEffect(() => {
    api.listServers().then((result) => {
      const nextServers = serversFrom(result);
      setServers(nextServers);
      const firstWindows = nextServers.find((server) => server.os === "windows");
      if (firstWindows) changeServer(String(firstWindows.id));
    }).catch((reason: unknown) => setError(errorMessage(reason)));
  }, []);

  function changeServer(id: string) {
    generation.current += 1;
    scanLock.current = false;
    importLock.current = false;
    setServerId(id);
    setCandidates([]);
    setInstances([]);
    setScanning(false);
    setSaving(null);
    setError("");
    setListError("");
    setLoading(Boolean(id));
    setEditing(null);
    setDeleteTarget(null);
    setRootHint("");
  }

  useEffect(() => {
    if (!serverId) return;
    const revision = generation.current;
    let active = true;
    const live = () => active && revision === generation.current;
    setLoading(true);
    setListError("");
    api.listInstances(Number(serverId))
      .then((result) => { if (live()) setInstances(instancesFrom(result)); })
      .catch((reason: unknown) => { if (live()) setListError(errorMessage(reason)); })
      .finally(() => { if (live()) setLoading(false); });
    return () => { active = false; };
  }, [serverId, listAttempt]);

  const scan = async () => {
    if (!serverId || scanLock.current || importLock.current) return;
    const revision = generation.current;
    scanLock.current = true;
    setError("");
    setCandidates([]);
    setScanning(true);
    try {
      const result = await api.discoverInstances(Number(serverId), rootHint.trim() ? [rootHint.trim()] : []);
      if (revision !== generation.current) return;
      const found = candidatesFrom(result);
      setCandidates(found);
      if (found.length === 0) setError("No SampleManager instances were detected.");
    } catch (reason: unknown) {
      if (revision === generation.current) setError(errorMessage(reason));
    } finally {
      if (revision === generation.current) {
        scanLock.current = false;
        setScanning(false);
      }
    }
  };

  const importCandidate = async (candidate: CandidateRecord) => {
    if (!serverId || loading || listError || scanLock.current || importLock.current || !candidates.includes(candidate)) return;
    const revision = generation.current;
    importLock.current = true;
    setSaving(candidate.rootPath);
    setError("");
    try {
      await api.saveInstance(Number(serverId), candidate);
      if (revision !== generation.current) return;
      setCandidates((items) => items.filter((item) => item.rootPath !== candidate.rootPath));
      setListAttempt((value) => value + 1);
      toast.success("Instance imported.");
    } catch (reason: unknown) {
      if (revision === generation.current) setError(errorMessage(reason));
    } finally {
      if (revision === generation.current) {
        importLock.current = false;
        setSaving(null);
      }
    }
  };

  const remove = async () => {
    if (!deleteTarget) return;
    try {
      await api.deleteInstance(deleteTarget.id);
      setInstances((items) => items.filter((item) => item.id !== deleteTarget.id));
      setDeleteTarget(null);
      toast.success("Instance deleted.");
    } catch (reason: unknown) {
      throw new Error(errorMessage(reason));
    }
  };

  const openEdit = (instance: InstanceRecord) => {
    const nextEdit: EditForm = {
      ...instance,
      serviceNames: instance.services?.map((service) => service.name).join("\n") ?? "",
      buildKind: instance.buildProfile?.kind ?? "unknown",
      buildPath: instance.buildProfile?.selectedPath ?? "",
      targetFramework: instance.buildProfile?.targetFramework ?? "",
    };
    editInitialRef.current = JSON.stringify(nextEdit);
    setEditing(instance);
    setEditForm(nextEdit);
    setError("");
  };

  const saveEdit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editing || !editForm || savingEdit) return;
    setSavingEdit(true);
    setError("");
    try {
      const serviceNames = editForm.serviceNames.split(/\r?\n|,/).map((value) => value.trim()).filter(Boolean);
      const services = serviceNames.map((name) => editForm.services?.find((service) => service.name === name) ?? {
        name, displayName: "", state: "", startMode: "", pathName: "",
      });
      const payload = {
        ...editForm,
        services,
        buildProfile: {
          ...(editForm.buildProfile ?? {}),
          kind: editForm.buildKind,
          selectedPath: editForm.buildPath || undefined,
          targetFramework: editForm.targetFramework || undefined,
          candidates: editForm.buildProfile?.candidates ?? [],
        },
      };
      const result = await api.updateInstance(editing.id, payload);
      const instance = instanceFrom(typeof result === "object" && result !== null && "instance" in result ? result.instance : null);
      if (!instance) throw new Error("The server returned an invalid instance.");
      setInstances((items) => items.map((item) => item.id === editing.id ? instance : item));
      setEditing(null);
      setEditForm(null);
      toast.success("Instance saved.");
    } catch (reason: unknown) {
      setError(errorMessage(reason));
    } finally {
      setSavingEdit(false);
    }
  };

  const editablePaths: Array<[string, "rootPath" | "exePath" | "formsPath" | "formsBinPath" | "solutionAssembliesPath" | "logfilePath" | "dataPath"]> = [
    ["Root path", "rootPath"], ["Exe path", "exePath"], ["Forms path", "formsPath"], ["FormsBin path", "formsBinPath"],
    ["SolutionAssemblies path", "solutionAssembliesPath"], ["Log path", "logfilePath"], ["Data path", "dataPath"],
  ];

  return (
    <AppPageFrame variant="standard">
      <PageHeader
        title="Instances"
        description="LIMS instances with their paths, databases and services"
        actions={servers.some(s => s.os === "windows") && <div className="flex flex-wrap items-end justify-start gap-3">
          <Field label="Windows server"><Select value={serverId} onChange={(event) => changeServer(event.target.value)} className="min-w-52"><option value="">Select a Windows server</option>{servers.filter((server) => server.os === "windows").map((server) => <option key={server.id} value={server.id}>{server.name}</option>)}</Select></Field>
          <Button variant="primary" disabled={!serverId} onClick={() => { setError(""); setScanOpen(true); }}><RefreshCw size={15} aria-hidden="true" /> Scan &amp; import</Button>
        </div>}
      />

      {!scanOpen && error && <div className="mb-5 rounded-[10px] border border-coral/40 bg-coral/10 px-4 py-3 text-sm text-coral" role="alert">{error}</div>}

      <section>
        <div className="mb-3 flex items-center justify-between"><div><h2 className="font-display text-[22px] font-semibold text-fg">Confirmed instances</h2><p className="mt-1 text-sm text-muted">{selectedServer ? `Configured on ${selectedServer.name}` : "Select a Windows server to view instances"}</p></div><span className="font-mono text-[13px] text-muted">{instances.length} results</span></div>
        <div className="glass divide-y divide-white/[.09]">
          {instances.map((instance) => (
            <div key={instance.id} className="px-4 py-4 sm:px-5">
              <div className="flex items-start gap-4">
                <Boxes size={18} className="mt-1 shrink-0 text-iris" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2"><span className="font-medium text-fg">{instance.name}</span><span className="text-sm text-muted">{instance.version || "Version unknown"}</span><StatusPill status={runtimeLabel(instance.runtimeKind)} /><StatusPill status={instance.status || "unknown"} /></div>
                  <details className="mt-2">
                    <summary className="cursor-pointer text-sm font-medium text-mint">Technical details</summary>
                    <p className="mt-2 break-all font-mono text-[13px] text-muted">{instance.rootPath}</p>
                  <div className="mt-4 grid gap-4 sm:grid-cols-3">
                    <div className="flex items-start gap-2"><Server size={14} className="mt-0.5 text-muted" /><div><p className="text-[13px] text-muted">Services</p><p className="text-[13px] text-fg">{instance.services?.map((service) => service.name).join(", ") || "None configured"}</p></div></div>
                    <div className="flex items-start gap-2"><Database size={14} className="mt-0.5 text-muted" /><div><p className="text-[13px] text-muted">{instance.databaseName || "Database not configured"}</p><p className="text-[13px] text-fg">{instance.databaseHost || instance.databaseAuthType || "No target"}</p>{instance.databaseConfigSource && <p className="max-w-64 truncate text-[12px] text-muted" title={instance.databaseConfigSource}>{instance.databaseConfigSource}</p>}</div></div>
                    <div className="flex items-start gap-2"><Wrench size={14} className="mt-0.5 text-muted" /><div><p className="text-[13px] text-muted">{instance.buildProfile?.kind || "Builder unknown"}</p><p className="max-w-64 truncate text-[13px] text-fg">{instance.buildProfile?.selectedPath || "No tool selected"}</p></div></div>
                  </div>
                  </details>
                </div>
                <div className="flex shrink-0 items-center gap-1"><Button onClick={() => openEdit(instance)} variant="ghost" aria-label={`Edit ${instance.name}`}><Pencil size={15} /></Button><Button onClick={() => setDeleteTarget(instance)} variant="ghost" aria-label={`Delete ${instance.name}`}><Trash2 size={15} /></Button></div>
              </div>
            </div>
          ))}
          {loading && <Skeleton className="m-3 h-16" role="status" aria-label="Loading instances" />}
          {listError && <p className="p-3" role="alert">{listError} <Button variant="ghost" onClick={() => setListAttempt((value) => value + 1)}>Retry</Button></p>}
          {!loading && !listError && instances.length === 0 && (
            <EmptyState
              title="No instances configured"
              description={servers.some(s => s.os === "windows") ? "Select a Windows server and scan for SampleManager instances." : "Connect a Windows server before scanning for SampleManager instances."}
              action={serverId ? <Button variant="primary" onClick={() => { setError(""); setScanOpen(true); }}><RefreshCw size={15} aria-hidden="true" /> Scan &amp; import</Button> : !servers.some(s => s.os === "windows") ? <Link className="ui-button ui-button-primary" to="/servers">Connect a server</Link> : undefined}
            />
          )}
        </div>
      </section>

      <Dialog
        wide
        open={scanOpen}
        busy={scanning || Boolean(saving)}
        onClose={() => { if (!scanning && !saving) setScanOpen(false); }}
        title={selectedServer ? `Scan & import instances · ${selectedServer.name}` : "Scan & import instances"}
        description="Discover SampleManager installations on the selected Windows server and import them into Relay."
        footer={<Button type="button" variant="ghost" disabled={scanning || Boolean(saving)} onClick={() => setScanOpen(false)}>Close</Button>}
      >
        <div className="space-y-4">
          <form onSubmit={(event) => { event.preventDefault(); void scan(); }} className="flex flex-wrap items-end gap-3">
            <Field label="Root hint" className="min-w-[240px] flex-1">
              <Input value={rootHint} onChange={(event) => setRootHint(event.target.value)} placeholder="Optional custom root" />
            </Field>
            <Button type="submit" disabled={!serverId || scanning} loading={scanning} variant="primary"><RefreshCw size={15} aria-hidden="true" /> {scanning ? "Scanning" : "Scan"}</Button>
          </form>
          {error && <div className="rounded-[10px] border border-coral/40 bg-coral/10 px-4 py-3 text-sm text-coral" role="alert">{error}</div>}
          {candidates.length > 0 ? (
            <div>
              <div className="mb-2 flex items-center justify-between"><h3 className="text-sm font-medium text-fg">Discovered candidates</h3><span className="font-mono text-xs text-muted">{candidates.length} results</span></div>
              <div className="divide-y divide-line rounded-panel border border-line">
                {candidates.map((candidate) => (
                  <div key={candidate.rootPath} className="flex items-start gap-4 px-4 py-4">
                    <Boxes size={18} className="mt-1 shrink-0 text-sun" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2"><span className="font-medium text-fg">{candidate.name}</span><span className="text-sm text-muted">{candidate.version || "Version unknown"}</span><StatusPill status={runtimeLabel(candidate.runtimeKind)} />{typeof candidate.confidence === "number" && <span className="font-mono text-[12px] text-muted">{candidate.confidence}% confidence</span>}</div>
                      <p className="mt-1 truncate font-mono text-[13px] text-muted">{candidate.rootPath}</p>
                      <p className="mt-2 text-[13px] text-muted">{candidate.services?.length ?? 0} services, database {candidate.databaseName ? `${candidate.databaseHost || "?"}\\${candidate.databaseName}` : "not detected"}, builder {candidate.buildProfile?.kind || "unknown"}</p>
                      {candidate.databaseConfigSource && <p className="mt-1 truncate text-[13px] text-muted" title={candidate.databaseConfigSource}>Connection evidence: {candidate.databaseConfigSource}</p>}
                      {candidate.databaseProbe?.status === "verified" && <p className="mt-1 text-[13px] text-mint">Schema verified: {candidate.databaseProbe.tableCount} tables, {candidate.databaseProbe.sampleManagerTableCount ?? 0} SampleManager core tables</p>}
                      {(candidate.warnings?.length ?? 0) > 0 && <div className="mt-2 flex items-start gap-1 text-[13px] text-sun"><AlertTriangle size={14} className="mt-0.5 shrink-0" /><span>{candidate.warnings?.join(", ")}</span></div>}
                    </div>
                    <Button onClick={() => importCandidate(candidate)} disabled={loading || Boolean(listError) || scanning || saving !== null} loading={saving === candidate.rootPath} variant="ghost"><Check size={14} /> Import</Button>
                  </div>
                ))}
              </div>
            </div>
          ) : !scanning && !error && (
            <p className="py-4 text-sm text-muted">Run a scan to discover SampleManager installations on this server.</p>
          )}
        </div>
      </Dialog>

      {editing && editForm && (
        <Drawer open busy={savingEdit} dirty={JSON.stringify(editForm) !== editInitialRef.current} onClose={() => { setEditing(null); setEditForm(null); }} title={`Edit instance, ${editing.name}`}>
          <form onSubmit={saveEdit} className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-3"><Field label="Name"><Input value={editForm.name} onChange={(event) => setEditForm({ ...editForm, name: event.target.value })} /></Field><Field label="Version"><Input value={editForm.version ?? ""} onChange={(event) => setEditForm({ ...editForm, version: event.target.value })} /></Field><Field label="Runtime"><Select value={editForm.runtimeKind} onChange={(event) => setEditForm({ ...editForm, runtimeKind: event.target.value })}><option value="framework">.NET Framework</option><option value="dotnet">.NET</option><option value="unknown">Unknown</option></Select></Field></div>
            {editablePaths.map(([label, key]) => <Field key={key} label={label}><Input value={editForm[key] ?? ""} onChange={(event) => setEditForm({ ...editForm, [key]: event.target.value })} /></Field>)}
            <div className="grid gap-3 sm:grid-cols-2"><Field label="Database server"><Input value={editForm.databaseHost ?? ""} onChange={(event) => setEditForm({ ...editForm, databaseHost: event.target.value })} /></Field><Field label="Database name"><Input value={editForm.databaseName ?? ""} onChange={(event) => setEditForm({ ...editForm, databaseName: event.target.value })} /></Field></div>
            <Field label="Services in start order"><Textarea rows={4} value={editForm.serviceNames} onChange={(event) => setEditForm({ ...editForm, serviceNames: event.target.value })} className="font-mono" /></Field>
            <div className="grid gap-3 sm:grid-cols-3"><Field label="Build tool"><Select value={editForm.buildKind} onChange={(event) => setEditForm({ ...editForm, buildKind: event.target.value })}><option value="msbuild">MSBuild</option><option value="dotnet">dotnet</option><option value="unknown">Unknown</option></Select></Field><Field label="Tool path" className="sm:col-span-2"><Input value={editForm.buildPath} onChange={(event) => setEditForm({ ...editForm, buildPath: event.target.value })} /></Field></div>
            <Field label="Target framework"><Input value={editForm.targetFramework} onChange={(event) => setEditForm({ ...editForm, targetFramework: event.target.value })} placeholder="Optional, for example net48 or net8.0" /></Field>
            <div className="flex justify-end gap-2 pt-2"><Button type="button" variant="ghost" disabled={savingEdit} onClick={() => { setEditing(null); setEditForm(null); }}>Cancel</Button><Button type="submit" variant="primary" loading={savingEdit}>Save instance</Button></div>
          </form>
        </Drawer>
      )}
      <ConfirmDialog open={Boolean(deleteTarget)} onClose={() => setDeleteTarget(null)} title="Delete instance" description={`Delete LIMS instance '${deleteTarget?.name ?? ""}' from Relay configuration?`} confirmLabel="Delete instance" tone="danger" onConfirm={remove} />
    </AppPageFrame>
  );
}
