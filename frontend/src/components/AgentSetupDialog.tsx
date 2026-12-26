import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowRight, CheckCircle, Download, Laptop, RefreshCw, ShieldCheck } from "lucide-react";
import { api, type AgentSetupState, type RelayServerSummary } from "../api/client";
import { useProjectScope, type Project } from "../context/ProjectScope";
import { Button, CopyButton, Dialog, Field, Input, Select, StatusPill, useToast } from "./ui";
import "./agent-setup.css";

type Step = "code" | "review" | "manual" | "status" | "link";
const stateLabels: Record<AgentSetupState, string> = {
  approved: "Pairing approved", waiting: "Awaiting heartbeat", online: "Online", offline: "Offline", unpaired: "Not paired",
};
type Props = {
  serverId?: number;
  project?: Project;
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

export function AgentSetupDialog({ serverId, project, onClose }: Props) {
  const { projects, projectId } = useProjectScope();
  const toast = useToast();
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
  const [linkProject, setLinkProject] = useState("");
  const [environment, setEnvironment] = useState("production");
  const [path, setPath] = useState("");
  const [error, setError] = useState("");
  const [statusError, setStatusError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const lock = useRef(false);
  const expectedSetup = useRef<string>();
  const alive = useRef(true);
  const activeId = server?.id ?? serverId;
  const selected = servers.find(row => String(row.id) === targetId);
  const needsConfirmation = !!(selected?.hasCredentials || selected?.setupState === "approved");
  const availableProjects = projects.filter(item => !item.userId || item.userId === server?.userId);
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
        if (fresh.connectionMode !== "agent") throw new Error("This server is no longer configured for an agent.");
        // A previous agent may still be online if the pairing was cancelled.
        // Only this setup's credential may complete the current dialog.
        if (!expectedSetup.current && (fresh.setupState === "approved" || fresh.setupState === "waiting")) {
          expectedSetup.current = fresh.setupRef;
        }
        setServer(fresh);
        setStatusError("");
        if (fresh.setupState === "online" || fresh.setupRef !== expectedSetup.current) setSecret("");
      } catch (reason) {
        if (!controller.signal.aborted) setStatusError(message(reason));
      }
      if (!controller.signal.aborted) next = window.setTimeout(() => void check(id), 3000);
    }
    void check(activeId);
    return () => { controller.abort(); window.clearTimeout(next); };
  }, [activeId, step, refresh]);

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
      if (step === "link" && server) {
        await api.linkServer(Number(linkProject), server.id, path.trim(), environment.trim(), "agent");
        toast.success("Server linked");
        onClose(server);
        return;
      }
      const input = {
        ...(selected ? { serverId: selected.id } : { name: name.trim() }),
        projectId: project?.id, replace,
      };
      const result = review
        ? await api.approveAgent({ ...input, code, machine: review.machine })
        : await api.setupManualAgent(input);
      if (!alive.current) return;
      expectedSetup.current = result.setupRef;
      setServer({ ...result.server, setupRef: result.setupRef, connectionMode: "agent", setupState: review ? "approved" : "waiting",
        pairingExpiresAt: review?.expiresAt });
      setSecret("token" in result ? result.token : "");
      setStored(false);
      setCode("");
      setReview(undefined);
      go("status");
    });
  }

  function openLink() {
    setLinkProject(String(availableProjects.find(p => p.id === projectId)?.id ?? availableProjects[0]?.id ?? ""));
    go("link");
  }

  const title = step === "code" ? "Pair Windows agent" : step === "review" ? "Confirm pairing" :
    step === "manual" ? "Manual agent setup" : step === "link" ? "Link to project" :
    online ? "Agent connected" : waiting ? "Waiting for agent" : "Agent connection";
  const description = step === "code" ? "Open Relay Agent as administrator on the Windows server and select Get pairing code." :
    step === "manual" ? "For clients without pairing. The connection details will be shown once." :
    step === "review" ? "Confirm the computer name matches the Windows server you control." : undefined;

  return <Dialog open onClose={() => onClose(server)} busy={busy} dismissible={canLeave}
    closeOnOverlay={false} title={title} description={description} className="agent-setup">
    {step !== "status" ? <form onSubmit={submit} className="agent-setup-stack">
      {project && <div className="agent-setup-context">Project · {project.name}</div>}
      {step === "code" && <>
        {server && <strong>Connecting to {server.name}</strong>}
        <div className="agent-endpoint">
          <div><span>Relay URL</span><code>{relayUrl}</code></div>
          <CopyButton value={relayUrl} label="Copy URL" />
        </div>
        <Field label="Pairing code" required hint="Use the one-time code shown on the Windows agent. Valid for 10 minutes.">
          <Input className="agent-code" required data-initial-focus placeholder="XXXX-XXXX" value={code} maxLength={9}
            autoComplete="off" spellCheck={false} onChange={event => {
              const value = event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
              setCode(value.length > 4 ? value.slice(0, 4) + "-" + value.slice(4) : value);
              setError("");
            }} />
        </Field>
      </>}
      {(step === "manual" || step === "review") && <>
        {review && <div className="agent-endpoint"><Laptop size={20} aria-hidden="true" />
          <div><strong>{review.machine}</strong><span>Windows · Code expires {new Date(review.expiresAt).toLocaleTimeString()}</span></div>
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
      </>}
      {step === "link" && <>
        <div className="agent-endpoint"><CheckCircle size={18} /><strong>{server?.name}</strong></div>
        <Field label="Project" required><Select required value={linkProject} onChange={e => setLinkProject(e.target.value)}>
          {availableProjects.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
        </Select></Field>
        <Field label="Environment" required><Input required value={environment} onChange={e => setEnvironment(e.target.value)} /></Field>
        <Field label="Remote path"><Input value={path} onChange={e => setPath(e.target.value)} placeholder="Optional for agent mode" /></Field>
      </>}
      {error && <div role="alert" className="text-sm text-coral">{error}</div>}
      <div className="agent-setup-actions">
        {step === "code" ? <>
          <Button variant="ghost" type="button" disabled={busy} onClick={() => chooseTarget(true)}>Manual setup</Button>
          <Button type="submit" loading={busy} disabled={code.length !== 9}>Review agent <ArrowRight size={15} /></Button>
        </> : <>
          <Button variant="ghost" type="button" disabled={busy} onClick={() => go(step === "link" ? "status" : "code")}>Back</Button>
          <Button type="submit" loading={busy} disabled={step === "link" ? !linkProject || !environment.trim() :
            (!selected && !name.trim()) || (needsConfirmation && !replace)}>
            {step === "link" ? "Link server" : step === "manual" ? "Generate connection details" : "Approve & connect"}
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
        {online && !project && availableProjects.length > 0 && <Button variant="ghost" onClick={openLink}>Link to project</Button>}
        <Button disabled={!canLeave} variant={online ? "primary" : "ghost"} onClick={() => onClose(server)}>
          {online ? project ? "Continue to project" : "Done" : waiting ? "Finish later" : "Close"}
        </Button>
        {server && !statusError && !waiting && !online && <Button onClick={() => go("code")}>Pair agent</Button>}
      </div>
    </div>}
  </Dialog>;
}
