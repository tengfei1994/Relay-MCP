import type { RelayServerSummary } from "../api/client";
import type { CandidateRecord, InstanceRecord } from "./instances";

export type SetupTarget = {
  stage: "scan" | "choose" | "link";
  instanceId?: number;
  projectId?: number;
  environment?: string;
};
type Device = Pick<RelayServerSummary, "id" | "userId" | "setupRef">;

function setupKey(actor: number, id: number) {
  return "relay.setup." + actor + "." + id;
}

// Never persist a pairing code, token, remote path or discovery payload.
export function saveSetup(actor: number, server: Device, target?: SetupTarget) {
  try {
    if (!target) localStorage.removeItem(setupKey(actor, server.id));
    else localStorage.setItem(setupKey(actor, server.id), JSON.stringify({
      owner: server.userId, ref: server.setupRef, stage: target.stage,
      projectId: target.projectId, instanceId: target.instanceId, environment: target.environment,
    }));
  } catch { /* Storage may be disabled. The current dialog still works. */ }
}

export function readSetup(actor: number, server: Device): SetupTarget | undefined {
  try {
    const item = JSON.parse(localStorage.getItem(setupKey(actor, server.id)) || "null");
    if (item?.owner !== server.userId || item.ref !== server.setupRef ||
        !["scan", "choose", "link"].includes(item.stage)) return;
    return {
      stage: item.stage, instanceId: Number.isSafeInteger(item.instanceId) ? item.instanceId : undefined,
      projectId: Number.isSafeInteger(item.projectId) ? item.projectId : undefined,
      environment: typeof item.environment === "string" ? item.environment : undefined,
    };
  } catch { return; }
}

export function choicesForServer(saved: InstanceRecord[], discovered: CandidateRecord[]) {
  const names = new Set(saved.map(item => item.name.trim().toLowerCase()));
  return [...saved, ...discovered.filter(item => !names.has(item.name.trim().toLowerCase()))];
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
    links.set(row.environment.trim(), name);
  }
  return links;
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
}
