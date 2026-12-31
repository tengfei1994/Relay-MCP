import { useEffect, useRef, useState } from "react";
import { Boxes, Database, Pencil, Server, Trash2, Wrench, Link2 } from "lucide-react";
import { api } from "../api/client";
import { Button, ConfirmDialog, Drawer, Field, Input, Select, Skeleton, StatusPill, Textarea, useToast } from "../components/ui";
import { errorMessage, instanceFrom, instancesFrom, runtimeLabel, type InstanceRecord } from "../lib/instances";

type EditForm = InstanceRecord & {
  serviceNames: string;
  buildKind: string;
  buildPath: string;
  targetFramework: string;
};

export function ServerInstances({ serverId, onLink, onChange }: {
  serverId: number;
  onLink: (instance: InstanceRecord) => void;
  onChange: () => void;
}) {
  const toast = useToast();
  const [instances, setInstances] = useState<InstanceRecord[]>([]);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editing, setEditing] = useState<InstanceRecord | null>(null);
  const [editForm, setEditForm] = useState<EditForm | null>(null);
  const editInitialRef = useRef<string>("");
  const [error, setError] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<InstanceRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [listAttempt, setListAttempt] = useState(0);
  const [listError, setListError] = useState("");

  useEffect(() => {
    let active = true;
    setLoading(true);
    setListError("");
    api.listInstances(serverId)
      .then(result => { if (active) setInstances(instancesFrom(result).filter(item => item.serverId === serverId)); })
      .catch(reason => { if (active) setListError(errorMessage(reason)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [serverId, listAttempt]);

  const remove = async () => {
    if (!deleteTarget) return;
    try {
      await api.deleteInstance(deleteTarget.id);
      setInstances((items) => items.filter((item) => item.id !== deleteTarget.id));
      setDeleteTarget(null);
      onChange();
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
      onChange();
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
    <div className="server-instances">
      {instances.map(instance => (
        <div key={instance.id} className="server-instance">
          <div className="server-instance-body">
            <Boxes size={18} className="mt-1 shrink-0 text-iris" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-fg">{instance.name}</span>
                <span className="text-sm text-muted">{instance.version || "Version unknown"}</span>
                <StatusPill status={runtimeLabel(instance.runtimeKind)} />
                <StatusPill status={instance.status || "unknown"} />
              </div>
              <details className="mt-2">
                <summary className="cursor-pointer text-sm font-medium text-mint">Technical details</summary>
                <p className="mt-2 break-all font-mono text-[13px] text-muted">{instance.rootPath}</p>
                <div className="mt-4 grid gap-4 sm:grid-cols-3 text-[13px]">
                  <div className="flex items-start gap-2">
                    <Server size={14} className="mt-0.5 shrink-0 text-muted" />
                    <div className="min-w-0">
                      <p className="text-muted">Services</p>
                      <p>{instance.services?.map(service => service.name).join(", ") || "None configured"}</p>
                    </div>
                  </div>
                  <div className="flex items-start gap-2">
                    <Database size={14} className="mt-0.5 shrink-0 text-muted" />
                    <div className="min-w-0">
                      <p className="text-muted">{instance.databaseName || "Database not configured"}</p>
                      <p>{instance.databaseHost || instance.databaseAuthType || "No target"}</p>
                      {instance.databaseConfigSource && <p className="text-xs text-muted">{instance.databaseConfigSource}</p>}
                    </div>
                  </div>
                  <div className="flex items-start gap-2">
                    <Wrench size={14} className="mt-0.5 shrink-0 text-muted" />
                    <div className="min-w-0">
                      <p className="text-muted">{instance.buildProfile?.kind || "Builder unknown"}</p>
                      <p>{instance.buildProfile?.selectedPath || "No tool selected"}</p>
                    </div>
                  </div>
                </div>
              </details>
            </div>
            <div className="flex shrink-0 items-center flex-wrap gap-1">
              <Button size="sm" variant="ghost" onClick={() => onLink(instance)}><Link2 size={14} />Link project</Button>
              <Button onClick={() => openEdit(instance)} variant="ghost" aria-label={`Edit ${instance.name}`}><Pencil size={15} /></Button>
              <Button onClick={() => setDeleteTarget(instance)} variant="ghost" aria-label={`Delete ${instance.name}`}><Trash2 size={15} /></Button>
            </div>
          </div>
        </div>
      ))}
      {loading && <Skeleton className="m-3 h-16" role="status" aria-label="Loading instances" />}
      {listError && <p className="p-3" role="alert">
        {listError} <Button variant="ghost" onClick={() => setListAttempt(value => value + 1)}>Retry</Button>
      </p>}
      {!loading && !listError && !instances.length && <p className="text-sm text-muted py-2">No instances imported on this server.</p>}
      {editing && editForm && (
        <Drawer open busy={savingEdit} dirty={JSON.stringify(editForm) !== editInitialRef.current} onClose={() => { setEditing(null); setEditForm(null); }} title={`Edit instance, ${editing.name}`}>
          <form onSubmit={saveEdit} className="space-y-4">
            {error && <p role="alert" className="text-sm text-coral">{error}</p>}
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
    </div>
  );
}
