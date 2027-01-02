import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRight, Boxes, ChevronDown, ChevronRight, Folder, Key, Link2, Pencil, Plug, RefreshCw, ScanLine, Server, Settings2, Terminal, Trash2 } from "lucide-react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { useProjectScope } from "../context/ProjectScope";
import { DirectorySearch } from "../components/DirectorySearch";
import { ServerGraphic } from "../components/SetupProgress";
import { Button, Dialog, StatusPill } from "../components/ui";
import { readSetup, setupWriter, type SetupTarget } from "../lib/server-setup";
import { confirmedMachine, connectionFor, currentSshTest, findServers, heartbeatAge, projectsById, serverDetailParams, serverLabeler, serverListParams, type DirectoryServer, type SshTest } from "../lib/server-directory";
import { ServerInstances, type InstanceEdit } from "./Instances";
import type { InstanceRecord } from "../lib/instances";

type Actions = {
  onReload: () => void;
  loading: boolean;
  revision: number;
  stale: boolean;
  onRefresh: () => void;
  onSetup: (server: DirectoryServer, start?: SetupTarget) => void;
  onEdit: (server: DirectoryServer) => void;
  onEditInstance: (edit: InstanceEdit) => void;
  onDeleteInstance: (instance: InstanceRecord) => void;
  onDelete: (id: number) => void;
  onPushKey: (server: DirectoryServer) => void;
  onTest: (id: number) => void;
  tests: Record<number, SshTest>;
};

const filters = ["All", "Ready", "Issues", "Setup"] as const;
function count(n: number, noun: string) {
  return n + " " + noun + (n === 1 ? "" : "s");
}

type DirectoryProps = Actions & {
  requested: string | null;
  servers: DirectoryServer[];
  onClose: () => void;
  onSwitch: (id: number) => void;
};

export function ServerDirectory({ requested, servers, onClose, onSwitch, ...actions }: DirectoryProps) {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const label = serverLabeler(servers);
  const query = params.get("q") ?? "";
  // Keep typing synchronous while the router updates the search parameters.
  const [input, setInput] = useState(query);
  useLayoutEffect(() => setInput(query), [query]);
  const selected = requested === "windows" ? servers.find(server => server.os === "windows")
    : requested ? servers.find(server => server.id === Number(requested)) : undefined;
  const group = filters.find(value => value === params.get("status")) ?? "All";
  const matches = findServers(servers, query);
  const visible = actions.stale || group === "All" ? matches : matches.filter(server => connectionFor(server).group === group);
  function updateFilter(text: string, status?: string) {
    setInput(text);
    setParams(serverListParams(params, text, status), { replace: true });
  }

  return <div className="server-directory">
    {!!servers.length && <section className="server-list directory-surface" aria-label="Server list">
      <div className="server-filters">
        <DirectorySearch label="Search servers or projects" value={input} onChange={updateFilter} />
        {!actions.stale && <div className="server-filter" role="group" aria-label="Filter by connection">
          {filters.map(value =>
            <button type="button" key={value} aria-pressed={group === value} onClick={() => updateFilter(input, value)}>
              {value} <span>{value === "All" ? matches.length : matches.filter(s => connectionFor(s).group === value).length}</span>
            </button>)}
        </div>}
      </div>
      {!!visible.length && <div className="server-list-head" aria-hidden="true">
        <span>Server</span><span>Status</span><span className="server-connection">Connection</span>
        <span className="server-last-seen">Last seen</span><span>Instances</span><span>Linked projects</span>
      </div>}
      <div className="server-rows" onKeyDown={event => {
        if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
        const rows = Array.from(event.currentTarget.querySelectorAll<HTMLAnchorElement>(".server-entry"));
        const index = rows.indexOf(event.target as HTMLAnchorElement);
        if (index === -1) return;
        const destination: Record<string, number> = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: rows.length - 1 };
        if (!(event.key in destination)) return;
        event.preventDefault();
        rows[destination[event.key]]?.focus();
      }}>
        {visible.map(server => {
          const state = connectionFor(server, actions.stale);
          const agent = server.connectionMode === "agent";
          const connection = agent ? "Relay Agent" : "SSH";
          const windows = server.os === "windows";
          const saved = user && readSetup(user.id, server);
          const projects = Array.from(projectsById(server.links).values(), links => links[0].projectName);
          const machine = agent ? confirmedMachine(server) : server.host;
          const seen = !actions.stale && agent && (server.setupState === "online" || server.setupState === "offline") && server.lastSeenAt;
          return <Link className="server-entry" key={server.id} data-server={server.id} aria-haspopup="dialog"
            to={{ search: serverDetailParams(params, server.id).toString() }} state={{ serverList: true }} preventScrollReset>
            <span className="server-row-name">
              <span className="server-symbol" aria-hidden="true">{agent ? <Server size={19}/> : <Terminal size={19}/>}</span>
              <span><strong>{label(server)}</strong>
                {machine && machine !== server.name && <small>{machine}</small>}
              </span>
            </span>
            <span className="server-row-status">
              <StatusPill status={state.label} tone={state.tone}/>
              {saved && <small>Setup saved</small>}
            </span>
            <span className="server-connection">{connection}<small>{windows ? "Windows" : "Linux"}</small></span>
            <span className="server-last-seen">{seen ? <time dateTime={seen} title={new Date(seen).toLocaleString()}>
              <span className="sr-only">Last seen </span>{heartbeatAge(seen)}
            </time> : "—"}</span>
            <span className="server-row-count">{windows ? <><Boxes size={16} aria-hidden="true"/>{count(server.instanceCount, "instance")}</> : "—"}</span>
            <span className="server-row-projects">{projects.length ? <>
              <Folder size={16} aria-hidden="true"/>
              <span><span className="sr-only">Linked projects </span>{projects.slice(0, 2).join(", ")}{projects.length > 2 && " +" + (projects.length - 2)}</span>
            </> : "No projects"}</span>
            <small className="server-row-summary">{windows ? count(server.instanceCount, "instance") : connection} · {count(projects.length, "project")}</small>
            <ChevronRight className="server-open" size={17} aria-hidden="true"/>
          </Link>;
        })}
        {!visible.length && <div className="server-no-match">
          <p role="status">No matching servers.</p>
          <Button variant="ghost" size="sm" onClick={() => updateFilter("", "All")}>Clear filters</Button>
        </div>}
      </div>
    </section>}
    {requested && <ServerDialog server={selected} servers={servers} label={label} onClose={onClose} onSwitch={onSwitch} {...actions}/>}
  </div>;
}

function ServerDialog({ server, servers, label, onSwitch, onClose, ...actions }: Omit<DirectoryProps, "requested"> & {
  server?: DirectoryServer;
  label: (server: DirectoryServer) => string;
}) {
  const title = server ? label(server) : "Server details";
  const state = server && connectionFor(server, actions.stale);
  return <Dialog open className="server-inspector" onClose={onClose} aria-labelledby="server-dialog-name"
    title={<span className="server-title">
      <span className="server-name">
        <span id="server-dialog-name" tabIndex={-1} data-initial-focus="true" title={title}>{title}</span>
        {server && servers.length > 1 && <label className="server-switch" title="Switch server">
          <ChevronDown size={18} aria-hidden="true"/>
          <select aria-label="Switch server" value={server.id} onChange={event => onSwitch(Number(event.target.value))}>
            {servers.map(item => <option key={item.id} value={item.id}>
              {label(item)} · {connectionFor(item, actions.stale).label}
            </option>)}
          </select>
        </label>}
      </span>
      {state && <StatusPill status={state.label} tone={state.tone}/>}
    </span>}>
    {server ? <ServerDetails key={server.id} server={server} {...actions}/> :
      <div className="server-no-match">
        <p role="status">{actions.loading ? "Loading server…" : actions.stale ? "Could not load this server." : "This server is no longer available."}</p>
        {!actions.loading && <Button variant="ghost" onClick={actions.onReload}>Refresh servers</Button>}
      </div>}
  </Dialog>;
}

function ServerDetails({ server, revision, stale, loading, onReload, onRefresh, onSetup, onEdit, onEditInstance, onDeleteInstance, onPushKey, onDelete, onTest, tests }: Actions & { server: DirectoryServer }) {
  const { user } = useAuth();
  const [settings, setSettings] = useState(false);
  const [instancesLoaded, setInstancesLoaded] = useState(false);
  const onLoaded = useCallback(() => setInstancesLoaded(true), []);
  const agent = server.connectionMode === "agent";
  const windows = server.os === "windows";
  const machine = confirmedMachine(server);
  const state = connectionFor(server, stale);
  const ready = state.group === "Ready";
  const test = currentSshTest(server, tests[server.id], stale);
  const resume = user && readSetup(user.id, server);
  const dismiss = user && resume && setupWriter(user.id, server);
  const endpoint = (server.sshUser ? server.sshUser + "@" : "") + (server.host ?? "") + ":" + (server.port ?? 22);
  const seen = !stale && (server.setupState === "online" || server.setupState === "offline") ? server.lastSeenAt : undefined;
  const hint = state.hint ?? (resume ? resume.stage === "scan" ? "Continue setup to scan for SampleManager."
    : resume.stage === "link" ? "Finish linking this server to a project." : "Choose an instance to finish setup."
    : undefined);

  function continueSetup() {
    const latest = user && readSetup(user.id, server);
    if (resume && !latest) { onRefresh(); return; }
    onSetup(server, latest || { stage: "choose" });
  }

  return <div className="server-details">
    <div className="server-overview">
      <div className="server-identity">
        <div className="server-metadata">
          <span>{windows ? "Windows" : "Linux"} · {agent ? "Relay Agent" : "SSH"}</span>
          {!agent && <span>{endpoint}</span>}
          {ready && machine && machine !== server.name && <span>Machine <strong>{machine}</strong></span>}
          {agent && seen && <span>Last seen <time dateTime={seen} title={new Date(seen).toLocaleString()}>{heartbeatAge(seen)}</time></span>}
        </div>
        {hint && <p className="server-hint">{hint}</p>}
        {!agent && test?.at && (!stale || test.error) && <p className="server-test" role={test.error ? "alert" : "status"}>
          <time dateTime={test.at}>{new Date(test.at).toLocaleTimeString()}</time> ·{" "}
          {test.requestFailed && server.status !== "failed" && "Could not complete the SSH test. "}
          {test.error || "SSH test passed."}
        </p>}
        <div className="server-controls">
          <Button size="sm" variant="ghost" loading={loading} onClick={onReload}>
            {!loading && <RefreshCw size={15} aria-hidden="true"/>}Refresh
          </Button>
          {!stale && (state.action || resume) && <Button size="sm" onClick={continueSetup}>
            <Plug size={15}/>{state.action || "Continue setup"}
          </Button>}
          {ready && dismiss && <button className="server-dismiss" type="button" onClick={() => { dismiss(); onRefresh(); }}>Dismiss</button>}
          {!agent && <Button size="sm" variant={ready || resume ? "ghost" : "primary"} loading={tests[server.id]?.pending}
            disabled={stale} onClick={() => onTest(server.id)}>{test?.error ? "Retry SSH" : "Test SSH"}</Button>}
          <Button variant="ghost" size="sm" aria-expanded={settings} aria-controls="server-settings" onClick={() => setSettings(!settings)}>
            <Settings2 size={15}/>Settings<ChevronDown size={14}/>
          </Button>
        </div>
      </div>
      <ServerGraphic windows={windows}/>
      <div className="server-settings" id="server-settings" hidden={!settings}>
        <dl className="server-facts">
          {agent ? <>
            {(!ready || !machine || machine === server.name) &&
              <div><dt>Machine</dt><dd>{machine || "Not reported"}</dd></div>}
            <div><dt>Agent ID</dt><dd>{server.agentId || "Not assigned"}</dd></div>
          </> : <>
            <div><dt>Host</dt><dd>{server.host}</dd></div>
            <div><dt>SSH user</dt><dd>{server.sshUser}</dd></div>
            <div><dt>Port</dt><dd>{server.port ?? 22}</dd></div>
          </>}
        </dl>
        <div className="server-controls">
          <Button size="sm" variant="ghost" onClick={() => onEdit(server)}><Pencil size={15}/>Edit server</Button>
          {agent ? ready && <Button size="sm" variant="ghost" onClick={() => onSetup(server)}>Manage connection</Button>
            : <Button size="sm" variant="ghost" disabled={stale || tests[server.id]?.pending} onClick={() => onPushKey(server)}><Key size={15}/>Set up SSH key</Button>}
          <Button size="sm" variant="ghost" className="server-delete" onClick={() => onDelete(server.id)}><Trash2 size={15}/>Delete server</Button>
        </div>
      </div>
    </div>
    <div className="server-sections">
      {windows && <section className="server-section">
        <div className="server-subhead">
          <h3><span className="server-product">SampleManager </span>instances</h3>
          {ready && <Button size="sm" variant="ghost" aria-label="Scan instances" onClick={() => onSetup(server, { stage: "scan" })}>
            <ScanLine size={16}/><span>Scan<span className="server-action-object"> instances</span></span>
          </Button>}
        </div>
        <ServerInstances key={revision} serverId={server.id} onDelete={onDeleteInstance} onEdit={onEditInstance} onLoaded={onLoaded}
          onLink={ready ? instance => onSetup(server, { stage: "link", instanceId: instance.id, instanceRevision: instance.revision }) : undefined}/>
      </section>}
      <ServerProjects server={server} layoutReady={!windows || instancesLoaded}
        onLink={ready ? () => onSetup(server, { stage: "link" }) : undefined}/>
    </div>
  </div>;
}

// Returning from a project remounts the dialog. Restore the link once the rows above it have loaded.
let projectOrigin: { entry: string; server: number; project: number } | undefined;

function ServerProjects({ server, layoutReady, onLink }: { server: DirectoryServer; layoutReady: boolean; onLink?: () => void }) {
  const scope = useProjectScope();
  const { key } = useLocation();
  const section = useRef<HTMLElement>(null);
  const projects = projectsById(server.links);
  useLayoutEffect(() => {
    if (!layoutReady || projectOrigin?.entry !== key || projectOrigin.server !== server.id) return;
    const link = section.current?.querySelector<HTMLAnchorElement>(`[data-project="${projectOrigin.project}"]`);
    projectOrigin = undefined;
    if (!link || (document.activeElement !== document.body && document.activeElement?.id !== "server-dialog-name")) return;
    link.focus({ preventScroll: true });
    link.scrollIntoView({ block: "nearest" });
  }, [key, server.id, layoutReady]);
  return <section ref={section} className="server-section server-projects">
    <div className="server-subhead">
      <h3>Linked projects</h3>
      {onLink && <Button variant={projects.size ? "ghost" : "primary"} size="sm" aria-label="Link project" title="Link this server to a project" onClick={onLink}>
        <Link2 size={16}/><span>Link<span className="server-action-object"> project</span></span>
      </Button>}
    </div>
    {!projects.size ? <p className="server-note">No projects linked.{onLink && " Select a project and environment to use this server."}</p> :
      <div className="server-mapping">
        <div className="server-columns" aria-hidden="true"><span>Project</span><span><span>Environment</span><span>Instance</span></span></div>
        {Array.from(projects, ([id, links]) =>
          <Link className="server-project" key={id} data-project={id} to={"/projects?project=" + id + "&view=servers"}
            onClick={event => {
              if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && !event.defaultPrevented) {
                projectOrigin = { entry: key, server: server.id, project: id };
              }
              if (!scope.projects.some(project => project.id === id)) scope.refresh();
            }}>
            <span className="server-project-name"><Folder size={18}/><strong>{links[0].projectName}</strong></span>
            <span className="server-environments">
              {links.map(link => <span className="server-target" key={link.environment}>
                <span><span className="sr-only">Environment </span>{link.environment || "Unspecified"}</span>
                <span><span className="sr-only">Instance </span>{link.instanceName || "Server only"}</span>
              </span>)}
            </span>
            <span className="server-project-open"><span>Open project</span><ArrowUpRight size={16} aria-hidden="true"/></span>
          </Link>)}
      </div>}
  </section>;
}
