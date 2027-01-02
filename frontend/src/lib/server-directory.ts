import type { ServerLinkSummary } from "../api/client";

export type DirectoryServer = {
  id: number;
  name: string;
  userId: number;
  setupRef?: string;
  instanceCount: number;
  links: ServerLinkSummary[];
  host?: string;
  port?: number;
  sshUser?: string;
  os?: string;
  connectionMode?: string;
  agentId?: string;
  setupState?: string;
  machine?: string;
  lastSeenAt?: string;
  status: string;
};

export type SshTest = {
  setupRef?: string;
  pending: boolean;
  at?: string;
  error?: string;
  requestFailed?: boolean;
};

export function currentSshTest(server: DirectoryServer, result?: SshTest, stale = false) {
  if (!result || server.connectionMode === "agent" || result.setupRef !== server.setupRef) return;
  // A stale list cannot supersede a timestamped result or establish readiness.
  if (stale || result.pending || result.requestFailed) return result;
  if (result.error ? server.status !== "connected" : server.status === "connected") return result;
}

// A pending replacement can share the previous agent's ID and cached heartbeat.
export function confirmedMachine(server: DirectoryServer) {
  if (server.connectionMode === "agent" && (server.setupState === "online" || server.setupState === "offline")) {
    return server.machine;
  }
}

function displayText(value: string) {
  return value.normalize("NFC").replace(/\s+/gu, " ").trim();
}

export function serverLabeler(servers: DirectoryServer[]) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { name } of servers) {
    const key = displayText(name).toLowerCase();
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  return ({ name, id }: DirectoryServer) => {
    const display = displayText(name);
    if (display && !duplicates.has(display.toLowerCase())) return display;
    // IDs distinguish generated labels. A literal name may already include the same suffix.
    const suffix = " · #" + id;
    let title = display || "Server";
    while (seen.has(title.toLowerCase() + suffix)) title = "“" + title + "”";
    return title + suffix;
  };
}

export function serverDetailParams(params: URLSearchParams, id?: number) {
  const next = new URLSearchParams(params);
  next.delete("serverId");
  if (id === undefined) next.delete("expand");
  else next.set("expand", String(id));
  return next;
}

export function serverListParams(params: URLSearchParams, text: string, status?: string) {
  const next = new URLSearchParams(params);
  if (text) next.set("q", text); else next.delete("q");
  if (status === "All") next.delete("status");
  else if (status) next.set("status", status);
  return next;
}

type Connection = {
  label: string;
  group: "Ready" | "Issues" | "Setup" | "Unknown";
  tone: "ok" | "warn" | "neutral";
  hint?: string;
  action?: string;
};

export function connectionFor(server: DirectoryServer, stale = false): Connection {
  if (stale) return { label: "Unknown", group: "Unknown", tone: "neutral", hint: "Refresh to check the connection." };
  if (server.connectionMode !== "agent") {
    if (server.status === "connected") return { label: "SSH verified", group: "Ready", tone: "ok" };
    if (server.status === "failed") return {
      label: "Test failed", group: "Issues", tone: "warn",
      hint: "Check the SSH host, user and public key, then test the connection again.",
    };
    return { label: "Untested", group: "Setup", tone: "neutral", hint: "Install the public key on this server, then test SSH." };
  }
  switch (server.setupState) {
    case "online":
      return { label: "Online", group: "Ready", tone: "ok" };
    case "offline":
      return {
        label: "Offline", group: "Issues", tone: "warn", action: "Reconnect",
        hint: server.os === "windows"
          ? "Check the Relay Agent service and URL. Reconnect to scan or link projects."
          : "Check the Relay Agent service and URL. Reconnect to link projects.",
      };
    case "approved":
      return {
        label: "Approved", group: "Setup", tone: "neutral", action: "Continue setup",
        hint: "Keep Relay Agent open on the server to finish pairing.",
      };
    case "waiting":
      return {
        label: "Waiting", group: "Setup", tone: "neutral", action: "Continue setup",
        hint: "Waiting for the first heartbeat. Start the Relay Agent service on the server.",
      };
    case "unpaired":
      return {
        label: "Not paired", group: "Setup", tone: "neutral", action: "Pair agent",
        hint: "Open Relay Agent on the server and get a pairing code.",
      };
    default:
      return {
        label: "Unknown", group: "Issues", tone: "neutral", action: "Check connection",
        hint: "Relay could not confirm the agent status.",
      };
  }
}

export function projectsById(links: ServerLinkSummary[]) {
  const projects = new Map<number, ServerLinkSummary[]>();
  for (const link of links) {
    const environments = projects.get(link.projectId) ?? [];
    environments.push(link);
    projects.set(link.projectId, environments);
  }
  return projects;
}

export function findServers(servers: DirectoryServer[], query: string, label = serverLabeler(servers)) {
  const text = displayText(query).toLowerCase();
  if (!text) return servers;
  const endsWithId = /#\d+$/.test(text);
  // Use the same numeric boundary in display labels, literal names and linked project metadata.
  function matches(value?: string | null) {
    if (!value) return false;
    const field = displayText(value).toLowerCase();
    if (!endsWithId) return field.includes(text);
    for (let i = field.indexOf(text); i !== -1; i = field.indexOf(text, i + 1)) {
      if (!/\d/.test(field.charAt(i + text.length))) return true;
    }
    return false;
  }
  return servers.filter(server => {
    const endpoint = server.connectionMode === "agent"
      ? matches(confirmedMachine(server)) || matches(server.agentId) : matches(server.host);
    return matches(label(server)) || text === "#" + server.id || endpoint ||
      server.links.some(link => [link.projectName, link.environment, link.instanceName].some(matches));
  });
}

export function heartbeatAge(value: string) {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(value)) / 1000));
  if (!Number.isFinite(seconds)) return "unknown";
  if (seconds < 60) return "just now";
  if (seconds < 3600) return Math.floor(seconds / 60) + " min ago";
  if (seconds < 86400) return Math.floor(seconds / 3600) + " h ago";
  return Math.floor(seconds / 86400) + " d ago";
}
