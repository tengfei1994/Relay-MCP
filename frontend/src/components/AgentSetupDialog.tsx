import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowRight, Download, Laptop, Plus, RefreshCw, Server, ShieldCheck } from "lucide-react";
import { api, type AgentSetupState, type RelayServerSummary } from "../api/client";
import type { Project } from "../context/ProjectScope";
import { useAuth } from "../context/AuthContext";
import { recordScanReview, setupEntry, setupWriter, type SetupTarget } from "../lib/server-setup";
import { ServerGraphic, SetupProgress } from "./SetupProgress";
import { ServerTargets } from "./ServerTargets";
import { Button, CopyButton, Dialog, Field, Input, Select, StatusPill } from "./ui";
import "./agent-setup.css";

type Step = "code" | "review" | "manual" | "status" | "targets";
const stateLabels: Record<AgentSetupState, string> = {
  approved: "Pairing approved", waiting: "Awaiting heartbeat", online: "Online", offline: "Offline", unpaired: "Not paired",
};
type Props = {
  serverId?: number;
  project?: Project;
  start?: SetupTarget;
  writeSetup?: ReturnType<typeof setupWriter>;
  expectedRef?: string;
  mode?: string;
  onBack?: () => void;
  onSsh?: () => void;
  onClose: (server?: RelayServerSummary) => void;
};

function message(reason: unknown) {
  return reason instanceof Error ? reason.message : "Could not complete setup. Try again.";
}

function downloadDetails(details: string) {
  const url = URL.createObjectURL(new Blob([details], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "relay-agent-connection.txt";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function AgentSetupDialog(props: Props) {
  const { project, onClose } = props;
  const { user } = useAuth();
  const [device, setDevice] = useState<RelayServerSummary | "new">();
  const [choices, setChoices] = useState<RelayServerSummary[]>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const picking = !!project && !props.serverId && !device;
  useEffect(() => {
    if (!picking) return;
    let live = true;
    setChoices(undefined);
    setError("");
    api.listServers().then(result => {
      if (live) setChoices(result.servers.filter(s => s.userId === project?.userId));
    }).catch(reason => { if (live) setError(message(reason)); });
    return () => { live = false; };
  }, [picking, project?.userId, attempt]);

  if (picking && project) return <Dialog open wide title="Link server" className="agent-setup" onClose={() => onClose()}>
    <div className="agent-setup-stack">
      <div className="setup-between"><h3>{project.name}</h3>
        <Button onClick={() => setDevice("new")}><Plus size={16}/>Add server</Button>
      </div>
      {error ? <p role="alert">{error} <Button variant="ghost" onClick={() => setAttempt(n => n + 1)}>Retry</Button></p> :
        !choices ? <p role="status">Loading servers…</p> : !choices.length ? <p>No servers yet. Pair a Windows agent to get started.</p> :
        choices.map(item => <button key={item.id} className="setup-choice" onClick={() => setDevice(item)}>
          <Server size={18}/><span><strong>{item.name}</strong><small>{item.connectionMode === "agent"
            ? [item.machine || item.agentId, stateLabels[item.setupState ?? "unpaired"]].join(" · ") : ["SSH", item.host, item.status].join(" · ")}</small></span>
          <span className="setup-use">{item.connectionMode === "ssh" && item.status !== "connected" ? "Test SSH" :
            item.connectionMode === "agent" && item.setupState !== "online" ? "Connect" : "Use server"}<ArrowRight size={15}/></span>
        </button>)}
    </div>
  </Dialog>;
  const fromList = device && device !== "new" ? device : undefined;
  return <Connection {...props} serverId={fromList?.id ?? props.serverId}
    writeSetup={fromList && user ? setupWriter(user.id, fromList) : props.writeSetup}
    expectedRef={fromList?.setupRef ?? props.expectedRef} mode={fromList?.connectionMode ?? props.mode}
    start={fromList ? setupEntry(user?.id, fromList, { stage: "choose", projectId: project?.id }) : props.start}
    onBack={device ? () => setDevice(undefined) : undefined} />;
}

function Connection({ serverId, project, onClose, start, writeSetup, expectedRef, mode, onBack, onSsh }: Props) {
  const { user } = useAuth();
  const [target, setTarget] = useState(start);
  const [wantScan, setScan] = useState(true);
  const [step, setStep] = useState<Step>(serverId ? "status" : "code");
  const [servers, setServers] = useState<RelayServerSummary[]>([]);
  const [server, setServer] = useState<RelayServerSummary>();
  const [targetId, setTargetId] = useState(serverId ? String(serverId) : "");
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [review, setReview] = useState<{ machine: string; expiresAt: number }>();
  const [replace, setReplace] = useState(false);
  const [secret, setSecret] = useState("");
  const [stored, setStored] = useState(false);
  const [error, setError] = useState("");
  const [statusError, setStatusError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const lock = useRef(false);
  const expectedSetup = useRef<string | undefined>(expectedRef);
  // Carry the same checkpoint owner from the first status response through linking.
  const writer = useRef(writeSetup);
  const alive = useRef(true);
  const activeId = server?.id ?? serverId;
  const selected = servers.find(row => String(row.id) === targetId);
  const canScan = !selected || selected.os === "windows";
  const scan = wantScan && canScan;
  const needsConfirmation = !!(selected?.hasCredentials || selected?.setupState === "approved");
  const interrupted = !!expectedSetup.current && expectedSetup.current !== server?.setupRef;
  const online = !statusError && !interrupted && server?.setupState === "online";
  const waiting = !statusError && !interrupted && (server?.setupState === "waiting" || server?.setupState === "approved");
  const canLeave = !secret || stored || online;
  const relayUrl = window.location.origin;
  const details = ["Relay URL: " + relayUrl, "Agent ID: " + server?.agentId, "Agent Token: " + secret].join("\n");

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    if (step !== "status" || !activeId) return;
    let next: number | undefined;
    const controller = new AbortController();
    async function check(id: number) {
      try {
        const { server: fresh } = await api.getServer(id, controller.signal);
        if (controller.signal.aborted) return;
        if (fresh.id !== id || (project && fresh.userId !== project.userId) || fresh.connectionMode !== (mode ?? "agent")) {
          throw new Error("The server connection changed. Close setup and select the server again.");
        }
        // A previous agent may still be online if the pairing was cancelled.
        // Only this setup's credential may complete the current dialog.
        if (!expectedSetup.current && fresh.setupRef) expectedSetup.current = fresh.setupRef;
        if (user && !writer.current) writer.current = setupWriter(user.id, fresh);
        setServer(fresh);
        setStatusError("");
        if (fresh.setupState === "online" || fresh.setupRef !== expectedSetup.current) setSecret("");
        if (target && (!expectedSetup.current || fresh.setupRef === expectedSetup.current) &&
            (fresh.connectionMode === "ssh" ? fresh.status === "connected" : fresh.setupState === "online")) {
          setStep("targets");
          return;
        }
        if (fresh.connectionMode === "ssh") return;
      } catch (reason) {
        if (!controller.signal.aborted) setStatusError(message(reason));
      }
      if (!controller.signal.aborted) next = window.setTimeout(() => void check(id), 3000);
    }
    void check(activeId);
    return () => { controller.abort(); window.clearTimeout(next); };
  }, [activeId, step, refresh, target, mode, project?.userId, user?.id]);

  function go(next: Step) {
    setError("");
    setStatusError("");
    setStep(next);
  }

  async function run(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try { await work(); }
    catch (reason) { if (alive.current) setError(message(reason)); }
    finally { lock.current = false; if (alive.current) setBusy(false); }
  }

  function chooseTarget(manual: boolean) {
    void run(async () => {
      const [list, request] = await Promise.all([
        api.listServers(), manual ? undefined : api.reviewAgent(code),
      ]);
      if (!alive.current) return;
      const choices = list.servers.filter(item => item.connectionMode === "agent" && item.agentId &&
        (!project?.userId || item.userId === project.userId));
      if (activeId && !choices.some(item => item.id === activeId)) throw new Error("Server unavailable for this account.");
      setServers(choices);
      setTargetId(activeId ? String(activeId) : "");
      setReview(request);
      setName(request?.machine ?? "");
      setReplace(false);
      go(manual ? "manual" : "review");
    });
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (step === "code") { chooseTarget(false); return; }
    void run(async () => {
      const input = {
        ...(selected ? { serverId: selected.id } : { name: name.trim() }),
        projectId: project?.id, replace,
      };
      const owner = selected && user
        ? (selected.id === activeId ? writer.current : undefined) ?? setupWriter(user.id, selected)
        : undefined;
      const result = review
        ? await api.approveAgent({ ...input, code, machine: review.machine })
        : await api.setupManualAgent(input);
      if (!alive.current) return;
      expectedSetup.current = result.setupRef;
      const resume = result.server.id === activeId ? target : undefined;
      const next: SetupTarget = {
        // A replacement connection needs fresh confirmation before using a saved instance.
        stage: scan ? "scan" : resume?.instanceId ? "choose" : "link",
        instanceId: resume?.instanceId, instanceRevision: resume?.instanceRevision,
        chooseAgain: resume?.chooseAgain, pathRequired: resume?.pathRequired,
        reviewRequired: !!selected || resume?.reviewRequired,
        projectId: project?.id ?? resume?.projectId, environment: resume?.environment,
      };
      setTarget(next);
      if (user) {
        const approved = { ...result.server, setupRef: result.setupRef };
        if (selected) recordScanReview(user.id, approved, "all");
        writer.current = owner ?? setupWriter(user.id, approved);
        writer.current(next, approved);
      }
      setServer({ ...result.server, setupRef: result.setupRef, connectionMode: "agent", setupState: review ? "approved" : "waiting",
        pairingExpiresAt: review?.expiresAt });
      setSecret("token" in result ? result.token : "");
      setStored(false);
      setCode("");
      setReview(undefined);
      go("status");
    });
  }

  function closeConnection() {
    if (user && waiting && target && server?.setupRef && server.setupRef === expectedSetup.current) {
      writer.current?.({ ...target, projectId: project?.id ?? target.projectId }, server);
    }
    onClose(server);
  }

  if (step === "targets" && server && target) {
    if ((target.instanceId || target.stage === "scan") && server.os !== "windows") {
      return <Dialog open wide title="Check the server" className="agent-setup" onClose={() => onClose(server)}>
        <SetupProgress step={1}/>
        <div className="agent-setup-stack">
          <p role="alert">{server.name} is not configured for Windows. SampleManager discovery and instance linking require a Windows server.</p>
          <div className="agent-setup-actions">
            <Button variant="ghost" onClick={() => onClose(server)}>Close</Button>
            <Button onClick={() => setTarget({ ...target, stage: "link", instanceId: undefined })}>Continue without instance</Button>
          </div>
        </div>
      </Dialog>;
    }
    return <ServerTargets start={target} server={server} project={project} writeSetup={next => writer.current?.(next, server)}
      onClose={() => onClose(server)} onBack={onBack}/>;
  }
  if (mode === "ssh") {
    return <Dialog open wide title="SSH connection" className="agent-setup" busy={busy} onClose={() => onClose(server)}>
      <SetupProgress step={0}/>
      <div className="agent-setup-stack">
        {server && <div className="agent-endpoint"><Server size={18}/>
          <div><strong>{server.name}</strong><span>{server.sshUser}@{server.host}:{server.port}</span></div>
          <StatusPill status={server.status ?? "pending"}/>
        </div>}
        {statusError ? <p role="alert">{statusError}</p> : !server ? <p role="status">Checking SSH status…</p> :
          interrupted ? <p role="alert">The SSH destination changed. Close setup and select the server again.</p> :
          <p>Install the public key on the server, then test SSH to continue.</p>}
        {error && <p role="alert" className="setup-warning">{error}</p>}
        <div className="agent-setup-actions">
          {onBack && <Button variant="ghost" disabled={busy} onClick={onBack}>Change server</Button>}
          {statusError ? <Button onClick={() => setRefresh(n => n + 1)}>Retry</Button> :
            server && !interrupted && <Button loading={busy} onClick={() => void run(async () => {
              const current = (await api.getServer(server.id)).server;
              if (!server.setupRef || current.connectionMode !== "ssh" || current.setupRef !== server.setupRef || current.userId !== server.userId)
                throw new Error("The SSH destination changed. Select the server again.");
              if (!alive.current) return;
              const result = await api.testServer(server.id, server.setupRef);
              if (!result.ok) throw new Error(result.error || "SSH test failed.");
              if (alive.current) setRefresh(n => n + 1);
            })}>Test SSH &amp; continue</Button>}
        </div>
      </div>
    </Dialog>;
  }
  const title = step === "code" ? activeId ? "Pair agent" : "Add server" : step === "review" ? "Confirm pairing" :
    step === "manual" ? "Manual agent setup" : online ? "Agent connected" :
    waiting ? "Waiting for agent" : "Server connection";
  return <Dialog open wide onClose={closeConnection} busy={busy} dismissible={canLeave}
    closeOnOverlay={false} title={title} className="agent-setup">
    {!online && <SetupProgress step={0}/>}
    {step !== "status" ? <form onSubmit={submit} className="agent-setup-stack">
      {project && <div className="agent-setup-context">Project · {project.name}</div>}
      {step === "code" && <>
        {server && <strong>Connecting to {server.name}</strong>}
        <div className="setup-band">
          <div>
            <h3>Relay Agent for Windows</h3>
            <p>Run the client as administrator on the new server.</p>
            <div className="setup-url"><code>{relayUrl}</code><CopyButton value={relayUrl} label="Copy URL" /></div>
            <a href="https://github.com/tengfei1994/Relay-MCP/releases/latest" target="_blank" rel="noopener noreferrer"
              className="ui-button ui-button-ghost"><Download size={15}/>Get Windows client</a>
          </div>
          <ServerGraphic/>
        </div>
        <details className="setup-extra"><summary>Installation guide</summary>
          <ol><li>Save RelayAgent.Client.exe (v1.1.0 or later) in a permanent folder on the server.</li>
            <li>Run as administrator. In Connection, enter the Relay URL above.</li>
            <li>Select Get pairing code and keep the client open until the service connects.</li></ol>
        </details>
        <div className="setup-code">
          <div className="setup-between"><label htmlFor="setup-code">Pairing code</label><small>Valid for 10 minutes</small></div>
          <p id="setup-code-help">In Relay Agent, select Connection → Get pairing code.</p>
          <div className="setup-code-field">
            <span aria-hidden="true">{Array.from({ length: 9 }, (_, index) => <i key={index}/>)}</span>
            <input id="setup-code" aria-describedby="setup-code-help" className="agent-code" required data-initial-focus
              placeholder="XXXX-XXXX" value={code} maxLength={9} autoCapitalize="characters"
              autoComplete="off" spellCheck={false} onChange={event => {
                const value = event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
                setCode(value.length > 4 ? value.slice(0, 4) + "-" + value.slice(4) : value);
                setError("");
              }}/>
          </div>
        </div>
      </>}
      {(step === "manual" || step === "review") && <>
        {step === "manual" && <p className="setup-note">For clients without pairing. Connection details are shown only once.</p>}
        {review && <div className="agent-endpoint"><Laptop size={20} aria-hidden="true" />
          <div><span>Confirm the machine name before allowing this account to run tasks.</span><strong>{review.machine}</strong><span>Windows · Code expires {new Date(review.expiresAt).toLocaleTimeString()}</span></div>
        </div>}
        {activeId ? <div>Server · <strong>{selected?.name}</strong></div> : !servers.length ? null :
          <Field label="Server"><Select value={targetId} onChange={e => { setTargetId(e.target.value); setReplace(false); }}>
            <option value="">Create new server</option>
            {servers.map(item => <option key={item.id} value={item.id}>{item.name} · {item.agentId} ({stateLabels[item.setupState ?? "unpaired"]})</option>)}
          </Select></Field>}
        {!selected && <Field label="Server name" required hint="Relay assigns a unique Agent ID automatically.">
          <Input data-initial-focus={!review || undefined} value={name} maxLength={100} required onChange={e => setName(e.target.value)} placeholder="Windows server name" />
        </Field>}
        {selected && <div className="agent-setup-context">Agent ID · {selected.agentId}</div>}
        {needsConfirmation && <label className="agent-replace"><input type="checkbox" checked={replace} required onChange={e => setReplace(e.target.checked)} />
          <span>Replace this connection. Pending setup will be cancelled now. Active credentials will be retired when the new agent checks in.</span>
        </label>}
        {canScan ? <label className="agent-replace"><input type="checkbox" checked={scan} disabled={busy} onChange={e => setScan(e.target.checked)}/>
          <span><strong>Scan for SampleManager when online</strong><br/>Read-only discovery. You choose what to import.</span>
        </label> : <p className="setup-note">SampleManager discovery requires Windows. This server is configured for Linux. You can connect without scanning or update its operating system in Servers.</p>}
      </>}
      {step === "code" && <p className="setup-note"><ShieldCheck size={16}/>Pairing creates the Agent Token automatically.</p>}
      {error && <div role="alert" className="text-sm text-coral">{error}</div>}
      <div className={step === "code" && (onBack || onSsh && !activeId) ? "agent-setup-actions setup-connect-actions" : "agent-setup-actions"}>
        {step === "code" ? <>
          {onBack && <Button variant="ghost" type="button" disabled={busy} onClick={onBack}>Back</Button>}
          <Button variant="ghost" type="button" disabled={busy} onClick={() => chooseTarget(true)}>Manual setup</Button>
          {onSsh && !activeId && <Button variant="ghost" type="button" disabled={busy} onClick={onSsh}>Use SSH</Button>}
          <Button type="submit" loading={busy} disabled={code.length !== 9}>Review server <ArrowRight size={15} /></Button>
        </> : <>
          <Button variant="ghost" type="button" disabled={busy} onClick={() => go("code")}>Back</Button>
          <Button type="submit" loading={busy} disabled={
            (!selected && !name.trim()) || (needsConfirmation && !replace)}>
            {step === "manual" ? "Generate connection details" : scan ? "Approve & scan" : "Approve & connect"}
          </Button>
        </>}
      </div>
    </form> : <div className="agent-setup-stack">
      {server && <>
        <div className="agent-endpoint">
          <div><strong>{server.name}</strong><span>{online && server.machine && server.machine !== server.name ? server.machine + " · " : ""}{server.agentId}</span></div>
          <StatusPill tone={online ? "ok" : "neutral"} status={statusError ? "Status unavailable" : interrupted ? "Setup ended" :
            stateLabels[server.setupState ?? "unpaired"]} />
        </div>
        {!statusError && <div role="status" className="agent-setup-context">
          {interrupted ? "Setup expired, was cancelled or was replaced. Get a fresh code to retry on this server." :
            online ? "Heartbeat received. The agent is ready." :
            server.setupState === "approved" ? "Keep Relay Agent open on Windows to finish pairing. Approval expires at " +
              new Date(server.pairingExpiresAt!).toLocaleTimeString() + "." :
            waiting ? "Waiting for the first heartbeat from the new connection. Check that the Windows service is running." :
            server.setupState === "offline" ? "Check the Windows service and Relay URL first. Re-pair if the credentials need replacing." :
            "Pair this server with Relay Agent or use manual setup. The existing server record will be reused."}
        </div>}
        {secret && <div className="agent-setup-stack">
          <p className="text-sm">Enter these values in Connection → Manual setup, save securely, then install and start the service.</p>
          <pre className="agent-secret">{details}</pre>
          <div className="flex flex-wrap gap-2">
            <CopyButton label="Copy token" value={secret} />
            <Button variant="ghost" size="sm" onClick={() => downloadDetails(details)}><Download size={14} /> Download details</Button>
          </div>
          <label className="agent-replace"><input type="checkbox" checked={stored} onChange={e => setStored(e.target.checked)} />
            <span>I’ve stored the credential securely. It won’t be shown again.</span>
          </label>
        </div>}
      </>}
      {!server && !statusError && <p role="status">Checking agent status…</p>}
      {statusError && <div role="alert" className="text-sm text-coral">{statusError}
        <Button size="sm" variant="ghost" onClick={() => setRefresh(value => value + 1)}><RefreshCw size={14} /> Retry</Button></div>}
      {server && canLeave && (waiting || online) && <button className="agent-setup-retry" onClick={() => { setSecret(""); go("code"); }}>
        <ShieldCheck size={15} />{waiting ? "Restart setup" : "Replace credentials"}
      </button>}
      <div className="agent-setup-actions">
        {onBack && canLeave && !waiting && <Button variant="ghost" onClick={onBack}>Change server</Button>}
        <Button disabled={!canLeave} variant={online ? "primary" : "ghost"} onClick={closeConnection}>
          {online ? "Done" : waiting ? "Finish later" : "Close"}
        </Button>
        {server && !statusError && !waiting && !online && <Button onClick={() => go("code")}>Pair agent</Button>}
      </div>
    </div>}
  </Dialog>;
}
