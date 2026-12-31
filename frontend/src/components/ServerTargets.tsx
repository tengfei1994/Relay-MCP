import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, CheckCircle2, ChevronRight, Clock3, Layers, Link2, RefreshCw, ScanLine, Server, ShieldCheck, TriangleAlert } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { api, type RelayServerSummary } from "../api/client";
import { useAuth } from "../context/AuthContext";
import { useProjectScope, type Project } from "../context/ProjectScope";
import { candidatesFrom, errorMessage, instanceFrom, instancesFrom, runtimeLabel, type CandidateRecord, type InstanceRecord } from "../lib/instances";
import { checkConnection, choicesForServer, databaseLabel, installationSettings, linkedEnvironments, readSetup, recordScanReview, requiresReview, savedInstanceWarning, scanReview, scanSnapshot, type SetupTarget } from "../lib/server-setup";
import { Button, Dialog, Field, Input, Select, StatusPill } from "./ui";
import { ServerGraphic, SetupProgress } from "./SetupProgress";

type Props = {
  server: RelayServerSummary;
  start: SetupTarget;
  writeSetup?: (target?: SetupTarget) => void;
  project?: Project;
  onClose: () => void;
  onBack?: () => void;
};
type Choice = InstanceRecord | CandidateRecord;
const saved = (value: Choice): value is InstanceRecord => "id" in value;
const ambiguous = (item: Choice, found: CandidateRecord[] = []) =>
  found.filter(candidate => candidate.name.trim().toLowerCase() === item.name.trim().toLowerCase()).length > 1;
const environments = ["test", "validation", "production"];
const missingInstance = "The selected instance is no longer available. Choose another instance or skip this step.";

async function verify(server: RelayServerSummary) {
  checkConnection(server, (await api.getServer(server.id)).server);
  if (!server.setupRef) throw new Error("Could not verify the connection. Reopen setup.");
  return server.setupRef;
}

export function ServerTargets({ server, start, project, writeSetup, onClose, onBack }: Props) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [priorSetup] = useState(() => user ? readSetup(user.id, server) : undefined);
  const [pendingChecks, setPendingChecks] = useState(() => user ? scanReview(user.id, server) : []);
  const knownScan = useRef(user ? scanSnapshot(user.id, server) : null);
  const pendingReview = (item: InstanceRecord) => item.importedRef !== server.setupRef ||
    start.reviewRequired || pendingChecks === "all" || pendingChecks.includes(item.id);
  const scope = useProjectScope();
  const windows = server.os === "windows";
  const agent = server.connectionMode === "agent";
  const canCreate = user?.id === server.userId && !project;
  const available = scope.projects.filter(item => item.userId === server.userId);
  const [created, setCreated] = useState<Project>();
  if (created && !available.some(item => item.id === created.id)) available.push(created);
  const [projectId, setProjectId] = useState<number | "new" | undefined>(project?.id ?? start.projectId);
  const preferred = available.find(item => item.id === scope.projectId) ?? available[0];
  const selection = projectId ?? preferred?.id ?? (canCreate ? "new" : undefined);
  const chosen = available.find(item => item.id === selection);
  const [newName, setNewName] = useState("");
  const [environment, setEnvironment] = useState(start.environment ?? "test");
  const [path, setPath] = useState("");
  const [omitPath, setOmitPath] = useState(false);
  const needsPath = !!start.pathRequired && !omitPath;
  const [stage, setStage] = useState<"choose" | "link" | "done">(
    !windows || (start.stage === "link" && !start.instanceId) ? "link" : "choose");
  const [instance, setInstance] = useState<InstanceRecord>();
  const [confirmed, setConfirmed] = useState<InstanceRecord[]>([]);
  const [discovery, setDiscovery] = useState<CandidateRecord[]>();
  const [selected, setSelected] = useState<Choice>();
  const [chooseAgain, setChooseAgain] = useState(!!start.chooseAgain);
  const [missingId, setMissingId] = useState<number>();
  const [acknowledged, setAcknowledged] = useState(false);
  const [root, setRoot] = useState("");
  const [folderOpen, setFolderOpen] = useState(false);
  const [reading, setReading] = useState(stage === "choose");
  const [listError, setListError] = useState("");
  const [scanError, setScanError] = useState("");
  const [scanning, setScanning] = useState(false);
  const [conflicts, setConflicts] = useState<{ id: number; rows: Map<string, string> }>();
  const [attempt, setAttempt] = useState(0);
  const [conflictError, setConflictError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<Project>();
  const mounted = useRef(false);
  const lock = useRef(false);
  const scanLock = useRef(false);
  const initialPending = useRef(stage === "choose");
  // On a failed rescan keep the last comparison, but never import stale candidates.
  const choices = choicesForServer(confirmed, scanError ? [] : discovery ?? []);
  const warnings = new Map(confirmed.map(item => {
    const changed = item.id === (instance?.id ?? start.instanceId) && item.revision !== (instance?.revision ?? start.instanceRevision);
    const pending = !discovery && (pendingReview(item) || changed);
    const warning = savedInstanceWarning(item, discovery) ||
      (pending ? "The saved installation needs verification. Scan again or confirm its current path and database." :
        scanError ? "The scan failed. Confirm the saved path and database before continuing." : "");
    return [item.id, warning] as const;
  }));
  // A checkpoint has no scan payload. Keep unresolved findings for the whole server
  // so switching radio choices after a resume cannot discard a warning.
  const reviewRequired = scanning || !!scanError || (!discovery && !!start.reviewRequired) ||
    confirmed.some(item => !!warnings.get(item.id) && !requiresReview(item));
  const conflict = selected && !saved(selected) && ambiguous(selected, discovery);
  const review = selected && (saved(selected) ? warnings.get(selected.id) : conflict || requiresReview(selected));
  const occupied = conflicts?.id === selection ? conflicts?.rows.get(environment.trim().toLowerCase()) : undefined;
  const checking = selection !== "new" && (!chosen || conflicts?.id !== selection);
  const duplicate = selection === "new" && available.some(p => p.name === newName.trim());
  const invalid = checking || !environment.trim() || environment.trim().length > 50 || ((!agent || needsPath) && !path.trim()) || !!occupied ||
    (selection === "new" && (!canCreate || duplicate || !/^[a-zA-Z0-9_-]{1,100}$/.test(newName.trim())));

  function pick(item?: Choice) {
    if (item) {
      setMissingId(undefined);
      setChooseAgain(!saved(item));
    }
    setSelected(item);
    setAcknowledged(false);
    setError("");
  }

  function changeRoot(folder: string) {
    setRoot(folder);
    if (!discovery) return;
    setDiscovery(undefined);
    pick(selected && saved(selected) ? selected : undefined);
  }

  function changeServer() {
    // Restore the previous project selection, keeping any new findings for this server.
    writeSetup?.(reviewRequired
      ? { stage: "choose", ...priorSetup, reviewRequired: true }
      : priorSetup);
    onBack?.();
  }

  function rememberScan(pending: number[] | "all") {
    setPendingChecks(pending);
    if (!user) return;
    recordScanReview(user.id, server, pending);
    knownScan.current = scanSnapshot(user.id, server);
  }

  function reviewChanged() {
    if (!user || !instance || scanSnapshot(user.id, server) === knownScan.current) return false;
    const latest = scanReview(user.id, server);
    if (latest !== "all" && !latest.includes(instance.id)) return false;
    knownScan.current = scanSnapshot(user.id, server);
    setPendingChecks(latest);
    setDiscovery(undefined);
    pick(instance);
    setStage("choose");
    setError("A new scan needs your attention. Review this instance again before linking.");
    return true;
  }

  async function scan(existing: InstanceRecord[], preferred?: InstanceRecord, missing = !!missingId) {
    if (scanLock.current || lock.current) return;
    scanLock.current = true;
    rememberScan("all");
    setScanning(true);
    setScanError("");
    pick(preferred);
    try {
      const expectedSetupRef = await verify(server);
      if (!mounted.current) return;
      const response = await api.discoverInstances(server.id, root.trim() ? [root.trim()] : [], expectedSetupRef);
      if (!mounted.current) return;
      if (response.serverId !== server.id) throw new Error("The scan returned a different server.");
      const found = candidatesFrom(response);
      // Compare with the current saved list, including imports made during discovery.
      const current = instancesFrom(await api.listInstances(server.id)).filter(item => item.serverId === server.id);
      if (!mounted.current) return;
      const latest = preferred && current.find(item => item.id === preferred.id);
      if (preferred && !latest) {
        missing = true;
        setMissingId(preferred.id);
      }
      setConfirmed(current);
      setDiscovery(found);
      if (!found.length) setFolderOpen(true);
      const options = choicesForServer(current, found);
      // Only a saved ID can identify a previous choice across scans.
      pick(missing || chooseAgain ? undefined : latest ?? (options.length === 1 ? options[0] : undefined));
    } catch (reason) {
      if (mounted.current) {
        setScanError(errorMessage(reason));
        setFolderOpen(true);
        pick(missing || chooseAgain ? undefined : preferred ?? (existing.length === 1 ? existing[0] : undefined));
      }
    } finally {
      scanLock.current = false;
      if (mounted.current) {
        setScanning(false);
        if (missing) setError(missingInstance);
      }
    }
  }

  async function loadInstances(initial: boolean) {
    setReading(true);
    setListError("");
    setError("");
    try {
      const list = instancesFrom(await api.listInstances(server.id)).filter(item => item.serverId === server.id);
      if (!mounted.current) return;
      initialPending.current = false;
      setConfirmed(list);
      const previousId = initial ? start.instanceId : missingId ?? instance?.id ?? start.instanceId;
      const previous = list.find(item => item.id === previousId);
      const missing = !!previousId && !previous;
      setMissingId(missing ? previousId : undefined);
      pick(missing || chooseAgain ? undefined : previous ?? (list.length === 1 ? list[0] : undefined));
      if (initial && start.stage === "link" && previous && previous.revision === start.instanceRevision &&
          !pendingReview(previous) && !savedInstanceWarning(previous)) {
        setInstance(previous);
        setStage("link");
      } else if (initial && start.stage === "scan") {
        void scan(list, previous, missing);
      } else if (missing) {
        setError(missingInstance);
      }
    } catch (reason) {
      if (mounted.current) setListError(errorMessage(reason));
    } finally {
      if (mounted.current) setReading(false);
    }
  }

  useEffect(() => {
    mounted.current = true;
    // Finish later is available before the first instance request completes.
    if (initialPending.current) writeSetup?.({ ...start, projectId: project?.id ?? start.projectId });
    // Schedule once, including under React StrictMode. A status refresh must never start another scan.
    const timer = windows && stage === "choose" ? window.setTimeout(() => void loadInstances(true), 0) : undefined;
    return () => { mounted.current = false; window.clearTimeout(timer); };
  }, []);

  useEffect(() => {
    // A refresh or an import can change the comparison after discovery finishes.
    if (!discovery || scanning || scanError || (user && scanSnapshot(user.id, server) !== knownScan.current)) return;
    const unresolved = confirmed.filter(item => savedInstanceWarning(item, discovery));
    rememberScan(unresolved.map(item => item.id));
  }, [confirmed, discovery, scanning, scanError, user, server]);

  useEffect(() => {
    if (!user || reading || (stage === "choose" && listError) || stage === "done" || result) return;
    const savedChoice = stage === "link" ? instance : selected && saved(selected) ? selected : undefined;
    const rediscover = scanning || (discovery && (selected ? !saved(selected) || review : choices.some(item => !saved(item))));
    writeSetup?.({
      stage: stage === "choose" && !root.trim() && rediscover ? "scan" : stage,
      projectId: selection,
      instanceId: savedChoice?.id ?? missingId, instanceRevision: savedChoice?.revision,
      reviewRequired, chooseAgain: stage === "choose" && chooseAgain,
      pathRequired: needsPath || !!path.trim(),
      environment,
    });
  }, [stage, scanning, reading, listError, instance, selected, missingId, selection, environment, user, server, result, root, review, reviewRequired, discovery, chooseAgain, confirmed, needsPath, path]);

  useEffect(() => {
    if (stage !== "link" || typeof selection !== "number") return;
    let active = true;
    setConflicts(undefined);
    setConflictError("");
    api.listProjectServers(selection)
      .then(data => { if (active) setConflicts({ id: selection, rows: linkedEnvironments(data.servers) }); })
      .catch(reason => { if (active) setConflictError(errorMessage(reason)); });
    return () => { active = false; };
  }, [selection, stage, attempt]);

  async function run(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setError(""); setBusy(true);
    try { await work(); }
    catch (reason) { if (mounted.current) setError(errorMessage(reason)); }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  }

  function continueWith(item?: InstanceRecord) {
    setError("");
    setMissingId(undefined);
    setChooseAgain(false);
    setInstance(item);
    setStage("link");
  }

  function useSelection() {
    if (!selected || !choices.includes(selected) || (review && !acknowledged)) return;
    if (saved(selected)) { continueWith(selected); return; }
    void run(async () => {
      const expectedSetupRef = await verify(server);
      if (!mounted.current) return;
      if (user && scanSnapshot(user.id, server) !== knownScan.current) {
        throw new Error("Another scan changed this server. Scan again before importing.");
      }
      // A lost response can leave a committed import without an ID in this tab.
      if (conflict) rememberScan("all");
      const imported = instanceFrom((await api.saveInstance(server.id, { ...selected, expectedSetupRef }, true)).instance);
      if (!mounted.current) return;
      if (!imported || imported.serverId !== server.id) throw new Error("Could not confirm the imported instance. Refresh the list.");
      setConfirmed(items => [...items, imported]);
      pick(imported);
      if (user && scanSnapshot(user.id, server) !== knownScan.current) {
        // The newer scan may have finished before this import was visible to it.
        const pending = scanReview(user.id, server);
        rememberScan(pending === "all" ? pending : [...new Set([...pending, imported.id])]);
        setDiscovery(undefined);
        setError("Another scan ran during import. Verify this installation before linking.");
        return;
      }
      if (savedInstanceWarning(imported, discovery) && !acknowledged) return;
      continueWith(imported);
    });
  }

  function link() {
    if (invalid || scope.loading || scope.error) return;
    void run(async () => {
      const expectedSetupRef = await verify(server);
      if (!mounted.current) return;
      if (reviewChanged()) return;
      if (instance && !instance.revision) throw new Error("Refresh the instance list to verify the selected installation.");
      let target = chosen;
      if (selection === "new" && canCreate) {
        const { project: fresh } = await api.createProject(newName.trim());
        if (!mounted.current) return;
        if (!fresh || typeof fresh !== "object" || !("id" in fresh) || typeof fresh.id !== "number" ||
          !("userId" in fresh) || fresh.userId !== server.userId) throw new Error("Could not confirm the new project.");
        target = { id: fresh.id, userId: server.userId, name: newName.trim() };
        setCreated(target);
        setProjectId(target.id);
        scope.refresh();
        if (reviewChanged()) return;
      }
      if (!target || target.userId !== server.userId) throw new Error("Select a project owned by this server’s account.");
      try {
        await api.linkServer(target.id, server.id, path.trim(), environment.trim(), agent ? "agent" : "ssh",
          instance?.id, expectedSetupRef, instance?.revision);
      } catch (reason) {
        if (mounted.current) setAttempt(n => n + 1);
        throw reason;
      }
      writeSetup?.();
      if (mounted.current) { setResult(target); setStage("done"); }
    });
  }

  const notice = error && <p className="setup-warning" role="alert">{error}</p>;
  const later = <Button type="button" variant="ghost" disabled={busy} onClick={onClose}><Clock3 size={15}/>Finish later</Button>;
  const canScan = !busy && !reading && !scanning && !listError;
  return <Dialog open wide busy={busy} className="agent-setup" closeOnOverlay={false} onClose={onClose}
    title={stage === "done" ? "Setup complete" : "Server setup"}>
    <SetupProgress step={stage === "done" ? 3 : stage === "link" ? 2 : 1} skip={!instance}/>
    <div className="setup-context">
      <Server size={16}/><strong>{server.name}</strong>
      {agent ? <StatusPill status="Online" tone="ok" /> : <StatusPill status="SSH" />}
      {stage !== "choose" ? <><ChevronRight size={15}/><Layers size={16}/><span>{instance?.name ?? "Server only"}</span></> :
        project && <><ChevronRight size={15}/>{project.name}</>}
    </div>
    {stage === "choose" && <div className="agent-setup-stack">
      <div className="setup-between">
        <h3>Choose an instance</h3>
        {!reading && !listError && <Button variant="ghost" size="sm" disabled={!canScan} loading={scanning} onClick={() => void scan(confirmed, selected && saved(selected) ? selected : undefined)}>
          {!scanning && <ScanLine size={16}/>}{scanning ? "Scanning…" : discovery ? "Scan again" : "Scan instances"}
        </Button>}
      </div>
      {reading && <p role="status">Loading saved instances…</p>}
      {listError && <p role="alert">{listError} <Button variant="ghost" onClick={() => void loadInstances(initialPending.current)}>Retry</Button></p>}
      {scanning && <div className="setup-band"><div role="status"><h3>Scanning {server.name}</h3><p>Looking for SampleManager installations. This scan is read-only.</p></div><ServerGraphic/></div>}
      {scanError && <p className="setup-warning" role="alert">{scanError}</p>}
      {canScan && <details className="setup-extra" open={folderOpen} onToggle={event => setFolderOpen(event.currentTarget.open)}>
        <summary>Custom scan folder</summary>
        <Field label="Windows folder" hint="Leave blank to search default locations.">
          <Input value={root} onChange={e => changeRoot(e.target.value)} disabled={busy} placeholder="D:\SampleManager"/>
        </Field>
      </details>}
      {canScan && !scanError && discovery?.length === 0 && <p role="status">No installations found. Check the folder and try again or continue without an instance.</p>}
      {canScan && chooseAgain && !selected && <p className="setup-note">Your previous choice was not imported. Select the installation again or scan its folder.</p>}
      {canScan && !scanError && discovery && choices.length < confirmed.length + discovery.length &&
        <p className="setup-note">Already imported instances keep their saved settings.</p>}
      {canScan && !choices.length && !discovery && !scanError && <p className="text-sm text-muted">Scan this Windows server for SampleManager or link the server without an instance.</p>}
      {!reading && !scanning && !listError && choices.map((item, index) => <label className="setup-choice" key={saved(item) ? "saved-" + item.id : "new-" + index}>
        <input type="radio" name="instance" checked={item === selected} onChange={() => pick(item)} disabled={busy}/>
        <span><strong>{item.name}</strong> · {item.version || runtimeLabel(item.runtimeKind)}
          <small>{item.rootPath}</small><small>Database · {databaseLabel(item)}</small>
        </span>
        {(saved(item) ? warnings.get(item.id) : requiresReview(item) || ambiguous(item, discovery)) ? <StatusPill status="Review" tone="warn"/> :
          saved(item) ? <StatusPill status="Imported" tone="neutral"/> :
          <StatusPill status={item.databaseProbe?.status === "verified" ? "Verified" : "Detected"} tone="ok"/>}
      </label>)}
      {selected && !saved(selected) && <details className="setup-extra"><summary>Discovery details</summary>
        <p>{selected.services?.length ?? 0} services · {selected.buildProfile?.kind || "Builder unknown"} · {selected.databaseHost || "Database host unknown"}</p>
        <p>{selected.databaseConfigSource} {selected.databaseProbe?.status && " · Schema " + selected.databaseProbe.status}</p>
        {selected.confidence != null && <p>{selected.confidence}% confidence</p>}
      </details>}
      {canScan && review && selected && saved(selected) && <details className="setup-extra" key={selected.id}>
        <summary>Compare installation settings</summary>
        {[selected, ...discovery?.filter(item => item.name.trim().toLowerCase() === selected.name.trim().toLowerCase()) ?? []].map((item, index) =>
          <div key={index} className="my-2">
            <strong>{index === 0 ? "Saved" : "Last scan"} · {item.rootPath}</strong>
            {Object.entries(installationSettings(item)).map(([label, value]) => value && <p key={label}>{label} · {value}</p>)}
          </div>)}
      </details>}
      {canScan && review && selected && <div className="setup-warning"><TriangleAlert size={15}/>
        <span>{saved(selected) ? warnings.get(selected.id) : [
          conflict && "Multiple installations share this name. Confirm the path and database for " + selected.rootPath + " before importing.",
          selected.warnings?.join(" "),
        ].filter(Boolean).join(" ") || "Relay couldn’t verify this installation."}</span>
        <label className="agent-replace"><input type="checkbox" checked={acknowledged} onChange={e => setAcknowledged(e.target.checked)}/>I’ve reviewed the installation and database settings.</label>
      </div>}
      {notice}
      {error && <Button variant="ghost" size="sm" disabled={!canScan} onClick={() => void loadInstances(false)}><RefreshCw size={15}/>Refresh instances</Button>}
      <div className="agent-setup-actions">{later}
        {onBack && <Button variant="ghost" disabled={busy || scanning} onClick={changeServer}>Change server</Button>}
        <Button variant="ghost" disabled={busy || scanning || reading} onClick={() => continueWith()}>Skip instance</Button>
        <Button loading={busy} disabled={!selected || scanning || reading || !!listError || !!review && !acknowledged} onClick={useSelection}>
          {selected && saved(selected) ? "Use instance" : "Import & continue"}<ArrowRight size={15}/>
        </Button>
      </div>
    </div>}
    {stage === "link" && <form className="agent-setup-stack" onSubmit={e => { e.preventDefault(); link(); }}>
      <h3>Link to project</h3>
      <div className="setup-fields">
        <Field label="Project" required>
          <Select value={selection ?? ""} disabled={busy || !!project || scope.loading} onChange={e => {
            setProjectId(e.target.value === "new" ? "new" : Number(e.target.value)); setError("");
          }}>
            {!chosen && selection !== "new" && <option value={selection ?? ""} disabled>Select a project</option>}
            {available.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            {canCreate && <option value="new">+ New project</option>}
          </Select>
        </Field>
        <Field label="Environment" required>
          <Input required list="setup-env" disabled={busy} value={environment} onChange={e => { setEnvironment(e.target.value); setError(""); }}/>
        </Field>
        <datalist id="setup-env">{environments.map(value => <option key={value} value={value}>{selection !== "new" && conflicts?.rows.has(value) ? "In use" : ""}</option>)}</datalist>
      </div>
      {selection === "new" && <Field label="New project name" required hint="Letters, numbers, hyphens and underscores.">
        <Input required pattern="[a-zA-Z0-9_\-]+" maxLength={100} value={newName} disabled={busy} onChange={e => setNewName(e.target.value)}/>
      </Field>}
      {duplicate && <p role="alert" className="setup-warning">That project already exists. Select it from the project list.</p>}
      {created && !busy && <p role="status">Project {created.name} was created. Finish linking the server below.</p>}
      {scope.error && <div role="alert">{scope.error} <Button type="button" variant="ghost" onClick={scope.refresh}>Retry</Button></div>}
      {!scope.loading && !available.length && !canCreate && <p role="status">The server owner needs a project before you can link this server.</p>}
      {conflictError && chosen && <div role="alert">{conflictError} <Button type="button" variant="ghost" onClick={() => setAttempt(n => n + 1)}>Retry</Button></div>}
      {occupied && <p role="alert" className="setup-warning">{environment.trim()} already uses {occupied}. Choose another environment.</p>}
      {environment.trim().length > 50 && <p role="alert" className="setup-warning">Use at most 50 characters for the environment.</p>}
      {agent && start.pathRequired ? <div className="agent-setup-stack">
        <Field label="Remote path" hint="Remote paths are not saved. Re-enter the folder or confirm you want to omit it.">
          <Input value={path} disabled={busy || omitPath} required={needsPath} onChange={e => setPath(e.target.value)}/>
        </Field>
        <label className="agent-replace"><input type="checkbox" disabled={busy} checked={omitPath}
          onChange={e => { setOmitPath(e.target.checked); setPath(""); }}/>Link without a remote path</label>
      </div> : agent ? <details className="setup-extra"><summary>Remote path (optional)</summary>
        <Field label={windows ? "Windows folder" : "Remote folder"}><Input value={path} disabled={busy} onChange={e => setPath(e.target.value)}/></Field>
      </details> : <Field label="Remote path" required hint="Relay will create this folder over SSH if it does not exist.">
        <Input value={path} disabled={busy} required onChange={e => setPath(e.target.value)}/>
      </Field>}
      <p className="setup-note"><ShieldCheck size={16}/>Linking does not deploy files.</p>
      {notice}
      <div className="agent-setup-actions">{later}
        {windows ? <Button type="button" variant="ghost" disabled={busy} onClick={() => {
          setError(""); setStage("choose"); if ((error || !confirmed.length && !discovery) && !reading) void loadInstances(false);
        }}><ArrowLeft size={15}/>Instances</Button> : onBack && <Button type="button" variant="ghost" disabled={busy} onClick={changeServer}>Change server</Button>}
        <Button type="submit" loading={busy} disabled={invalid || scope.loading || !!scope.error}><Link2 size={15}/>{selection === "new" ? "Create & link" : "Link project"}</Button>
      </div>
    </form>}
    {stage === "done" && result && <div className="agent-setup-stack">
      <div className="setup-band"><div role="status"><h3><CheckCircle2 size={20}/>Project linked</h3>
        <p>{result.name} can now use {server.name} in {environment.trim()}.</p></div><ServerGraphic/></div>
      <div className="agent-setup-actions"><Button variant="ghost" onClick={onClose}>Done</Button>
        <Button onClick={() => { onClose(); navigate("/projects?project=" + result.id + "&view=servers"); }}>Open project<ArrowRight size={15}/></Button>
      </div>
    </div>}
  </Dialog>;
}
