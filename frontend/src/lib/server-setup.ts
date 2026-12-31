import type { RelayServerSummary, ServerLinkSummary } from "../api/client";
import type { CandidateRecord, InstanceRecord } from "./instances";

export type SetupTarget = {
  stage: "scan" | "choose" | "link";
  instanceId?: number;
  instanceRevision?: string;
  chooseAgain?: boolean;
  pathRequired?: boolean;
  reviewRequired?: boolean;
  projectId?: number | "new";
  environment?: string;
};
type Device = Pick<RelayServerSummary, "id" | "userId" | "setupRef">;

function setupKey(actor: number, id: number) {
  return "relay.setup." + actor + "." + id;
}

function scanKey(actor: number, server: Device) {
  // A pending replacement can expire, bringing the previous connection back.
  return ["relay.scan-review", actor, server.userId, server.id, server.setupRef].join(".");
}

// Discovery evidence outlives an individual project link. Only a completed scan
// can narrow a server-wide warning to the saved instances that still differ.
export function recordScanReview(actor: number, server: Device, pending: number[] | "all" | null) {
  const key = scanKey(actor, server);
  try {
    if (pending === null) localStorage.removeItem(key);
    else {
      // Even two clean scans may have discovered different unsaved candidates.
      const generation = crypto.getRandomValues(new Uint32Array(4)).join("-");
      localStorage.setItem(key, JSON.stringify({ pending, generation }));
    }
  } catch { /* The active dialog still checks its own scan results. */ }
}

export function scanSnapshot(actor: number, server: Device) {
  try { return localStorage.getItem(scanKey(actor, server)); }
  catch { return null; }
}

export function scanReview(actor: number, server: Device): number[] | "all" {
  try {
    const pending = JSON.parse(scanSnapshot(actor, server) || "null")?.pending;
    if (pending === "all") return "all";
    if (Array.isArray(pending)) return pending.filter(Number.isSafeInteger);
  } catch { /* Storage may be disabled. */ }
  return [];
}

// Never persist a pairing code, token, remote path or discovery payload.
export function saveSetup(actor: number, server: Device, target?: SetupTarget) {
  try {
    const generation = crypto.getRandomValues(new Uint32Array(4)).join("-");
    const key = setupKey(actor, server.id);
    if (!target) {
      // Retain only a version after completion, so an older writer that started
      // with no checkpoint cannot mistake the cleared state for its original one.
      localStorage.setItem("cleared." + key, generation);
      localStorage.removeItem(key);
    } else localStorage.setItem(key, JSON.stringify({
      owner: server.userId, ref: server.setupRef, stage: target.stage,
      generation,
      projectId: target.projectId, instanceId: target.instanceId, environment: target.environment,
      instanceRevision: target.instanceRevision, reviewRequired: target.reviewRequired || undefined,
      chooseAgain: target.chooseAgain || undefined,
      pathRequired: target.pathRequired || undefined,
    }));
  } catch { /* Storage may be disabled. The current dialog still works. */ }
}

// An older dialog must not replace or delete progress another tab has taken over.
export function setupWriter(actor: number, server: Device) {
  const key = setupKey(actor, server.id);
  const snapshot = () => {
    try { return localStorage.getItem(key) ?? localStorage.getItem("cleared." + key); }
    catch { return null; }
  };
  let owned = snapshot();
  return (target?: SetupTarget, connection: Device = server) => {
    // Pairing can change the credential while this dialog still owns the same server.
    if (connection.id !== server.id || connection.userId !== server.userId || snapshot() !== owned) return;
    saveSetup(actor, connection, target);
    owned = snapshot();
  };
}

export function readSetup(actor: number, server: Device): SetupTarget | undefined {
  try {
    const item = JSON.parse(localStorage.getItem(setupKey(actor, server.id)) || "null");
    if (item?.owner !== server.userId || item.ref !== server.setupRef ||
        !["scan", "choose", "link"].includes(item.stage)) return;
    return {
      stage: item.stage, instanceId: Number.isSafeInteger(item.instanceId) ? item.instanceId : undefined,
      ...(typeof item.instanceRevision === "string" ? { instanceRevision: item.instanceRevision } : {}),
      ...(item.reviewRequired === true ? { reviewRequired: true } : {}),
      ...(item.chooseAgain === true ? { chooseAgain: true } : {}),
      ...(item.pathRequired === true ? { pathRequired: true } : {}),
      projectId: item.projectId === "new" || Number.isSafeInteger(item.projectId) ? item.projectId : undefined,
      environment: typeof item.environment === "string" ? item.environment : undefined,
    };
  } catch { return; }
}

// A new entry point may change the project or selected instance. Pending checks
// still belong to the same connection, including before its first heartbeat.
export function setupEntry(actor: number | undefined, server: Device, request: SetupTarget): SetupTarget {
  const prior = actor === undefined ? undefined : readSetup(actor, server);
  if (!prior) return request;
  const serverOnly = request.stage === "link" && !request.instanceId;
  return {
    ...request,
    stage: !serverOnly && prior.stage === "scan" ? "scan" : request.stage,
    reviewRequired: request.reviewRequired || prior.reviewRequired,
  };
}

export function choicesForServer(saved: InstanceRecord[], discovered: CandidateRecord[]) {
  const names = new Set(saved.map(item => item.name.trim().toLowerCase()));
  return [...saved, ...discovered.filter(item => !names.has(item.name.trim().toLowerCase()))];
}

export function databaseLabel(item: CandidateRecord) {
  return (item.databaseName || "Not detected") + " · " + (item.databaseHost || "Unknown host");
}

// Include independently editable overrides, even when the installation root matches.
export function installationSettings(item: CandidateRecord): Record<string, string> {
  return {
    "Exe path": item.exePath ?? "",
    "Forms path": item.formsPath ?? "",
    "FormsBin path": item.formsBinPath ?? "",
    "SolutionAssemblies path": item.solutionAssembliesPath ?? "",
    "Log path": item.logfilePath ?? "",
    "Data path": item.dataPath ?? "",
    "Tool path": item.buildProfile?.selectedPath ?? "",
    Builder: item.buildProfile?.kind || "unknown",
    Framework: item.buildProfile?.targetFramework ?? "",
    Runtime: item.runtimeKind,
    Version: item.version ?? "",
    Services: item.services?.map(service => service.name).join(", ") ?? "",
    "Database authentication": item.databaseAuthType || "unknown",
  };
}

export function savedInstanceWarning(saved: InstanceRecord, discovered?: CandidateRecord[]) {
  const status = saved.warnings?.join(" ") || (requiresReview(saved) ? saved.status === "unavailable"
    ? "This saved installation is marked unavailable. Check its settings before continuing."
    : "This saved installation needs review. Check its path and database before continuing." : "");
  if (!discovered) return status;
  const normalize = (value: string) => value.trim().toLowerCase();
  const path = (value: string) => normalize(value).replaceAll("/", "\\").replace(/\\+$/, "");
  const matches = discovered.filter(item => normalize(item.name) === normalize(saved.name));
  if (!matches.length) return "This scan did not find the saved installation. Confirm the saved path before continuing.";
  const different = matches.find(item => path(item.rootPath) !== path(saved.rootPath));
  // SQL Server can use a case-sensitive collation for database identifiers.
  const changed = matches.find(item => (item.databaseName ?? "") !== (saved.databaseName ?? "") ||
    normalize(item.databaseHost ?? "") !== normalize(saved.databaseHost ?? ""));
  const settings = installationSettings(saved);
  const detected = matches.map(installationSettings);
  const mismatches = Object.keys(settings).filter(label => {
    const compare = label.endsWith(" path") ? path : normalize;
    return detected.some(item => compare(item[label]) !== compare(settings[label]));
  });
  if (different || changed || mismatches.length) return [
    different && "This scan found " + different.name + " at " + different.rootPath + ". The saved path is " + saved.rootPath + ".",
    changed && "The scan detected " + databaseLabel(changed) + ". The saved database is " + databaseLabel(saved) + ".",
    mismatches.length > 0 && "Other differences include " + mismatches.join(", ") + ".",
    "Using this instance keeps its saved settings.",
  ].filter(Boolean).join(" ");
  const uncertain = matches.find(requiresReview);
  return uncertain ? uncertain.warnings?.join(" ") || "The latest scan could not verify this saved installation." : status;
}

export function requiresReview(item: CandidateRecord) {
  return !!item.warnings?.length || item.status === "needs-review" || item.status === "unavailable" ||
    (!!item.databaseProbe && item.databaseProbe.status !== "verified");
}

export function linkedEnvironments(rows: unknown[]) {
  const links = new Map<string, string>();
  for (const row of rows) {
    if (!row || typeof row !== "object" || !("environment" in row) || typeof row.environment !== "string") continue;
    const name = "serverName" in row && typeof row.serverName === "string" ? row.serverName : "another server";
    links.set(row.environment.trim().toLowerCase(), name);
  }
  return links;
}

export function suggestedTokenEnvironment(
  servers: { id: number; links?: ServerLinkSummary[] }[],
  scope: { defaultServerId: string; serverIds: string[]; defaultProjectId: string; projectIds: string[]; allowAllProjects: boolean },
) {
  const allowed = scope.defaultServerId ? [scope.defaultServerId] : scope.serverIds;
  if (!scope.allowAllProjects && !scope.projectIds.length) return "production";
  const projects = scope.defaultProjectId ? [scope.defaultProjectId] : scope.allowAllProjects ? [] : scope.projectIds;
  const environments = new Map<string, string>();
  for (const server of servers) {
    if (!allowed.includes(String(server.id))) continue;
    for (const link of server.links ?? []) {
      if (projects.length && !projects.includes(String(link.projectId))) continue;
      const env = link.environment?.trim();
      if (env) environments.set(env.toLowerCase(), env);
    }
  }
  if (environments.size !== 1) return "production";
  const only = [...environments.values()][0];
  // Legacy links may exceed the token API limit. Never truncate or retarget them.
  return only.length <= 50 ? only : "";
}

export function checkConnection(previous: RelayServerSummary, fresh: RelayServerSummary) {
  const sshChanged = previous.connectionMode === "ssh" &&
    (previous.host !== fresh.host || previous.port !== fresh.port || previous.sshUser !== fresh.sshUser);
  if (previous.id !== fresh.id || previous.userId !== fresh.userId || previous.connectionMode !== fresh.connectionMode ||
      previous.setupRef !== fresh.setupRef || previous.agentId !== fresh.agentId || previous.os !== fresh.os || sshChanged) {
    throw new Error("The server connection changed. Reopen setup to confirm the target.");
  }
  if (fresh.connectionMode === "agent" && fresh.setupState !== "online") {
    throw new Error("The agent is offline. Check the Windows service, then try again.");
  }
  if (fresh.connectionMode === "ssh" && fresh.status !== "connected") {
    throw new Error("Test SSH in Servers before continuing setup.");
  }
}

export function pairingTarget(resume: SetupTarget | undefined, scan: boolean, replacing: boolean, projectId?: number): SetupTarget {
  // A replacement connection needs fresh confirmation before using a saved instance.
  return {
    stage: scan ? "scan" : resume?.instanceId ? "choose" : "link",
    instanceId: resume?.instanceId, instanceRevision: resume?.instanceRevision,
    chooseAgain: resume?.chooseAgain, pathRequired: resume?.pathRequired,
    reviewRequired: replacing || resume?.reviewRequired,
    projectId: projectId ?? resume?.projectId, environment: resume?.environment,
  };
}

type Choice = InstanceRecord | CandidateRecord;
type Selection = {
  selected?: Choice;
  missingId?: number;
  chooseAgain: boolean;
  acknowledged: boolean;
};
type SelectionAction =
  | { type: "pick"; item?: Choice }
  | { type: "missing"; id?: number }
  | { type: "acknowledge"; checked: boolean }
  | { type: "continue" };

export function reduceSelection(state: Selection, action: SelectionAction): Selection {
  switch (action.type) {
    case "pick":
      // An unsaved discovery cannot be identified across scans.
      return action.item
        ? { selected: action.item, chooseAgain: !("id" in action.item), acknowledged: false }
        : { ...state, selected: undefined, acknowledged: false };
    case "missing":
      return { ...state, missingId: action.id };
    case "acknowledge":
      return { ...state, acknowledged: action.checked };
    case "continue":
      return { ...state, missingId: undefined, chooseAgain: false };
  }
}

export function cancelSetup(prior: SetupTarget | undefined, reviewRequired: boolean): SetupTarget | undefined {
  return reviewRequired ? { stage: "choose", ...prior, reviewRequired: true } : prior;
}
