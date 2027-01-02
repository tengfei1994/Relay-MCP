import test from "node:test";
import assert from "node:assert/strict";
import { api } from "../frontend/src/api/client.ts";
import { confirmedMachine, connectionFor, currentSshTest, findServers, projectsById, serverDetailParams, serverLabeler, serverListParams, type DirectoryServer } from "../frontend/src/lib/server-directory.js";

const host: DirectoryServer = {
  name: "Lab", machine: "WS-10", agentId: "lab-agent", connectionMode: "agent",
  status: "pending", os: "windows", setupState: "online", userId: 99, id: 1, instanceCount: 1,
  links: [
    { projectId: 2, projectName: "Atlas", environment: "test", instanceName: "sm21" },
    { projectId: 2, projectName: "Atlas", environment: "training", instanceName: null },
    { projectId: 3, projectName: "Atlas", environment: "qa", instanceName: "sm21" },
  ],
};
const ssh = { ...host, name: "Build", machine: undefined, agentId: undefined, connectionMode: "ssh",
  id: 2, os: "linux", host: "build.example.test", links: [], instanceCount: 0 };

test("opening and switching server details preserve list filters and replace legacy selection", () => {
  const list = new URLSearchParams("q=Lab&status=Ready&serverId=12");
  const first = serverDetailParams(list, 1);
  const next = serverDetailParams(first, 2);
  assert.equal(list.get("serverId"), "12");
  assert.equal(first.get("expand"), "1");
  assert.equal(next.has("serverId"), false);
  assert.deepEqual(next.getAll("expand"), ["2"]);
  assert.equal(next.get("q"), "Lab");
  assert.equal(next.get("status"), "Ready");
  const shortcut = new URLSearchParams("expand=windows&q=Lab&serverId=windows");
  assert.equal(serverDetailParams(shortcut).toString(), "q=Lab");
  assert.equal(serverDetailParams(shortcut, 4).toString(), "expand=4&q=Lab");
});

test("editing a search preserves the status even when a failed refresh hides the filter", () => {
  const list = new URLSearchParams("q=Lab&status=Issues");
  const search = serverListParams(list, "Build");
  assert.equal(search.get("q"), "Build");
  assert.equal(search.get("status"), "Issues");
  assert.equal(serverListParams(search, "").get("status"), "Issues");
  assert.equal(serverListParams(search, "", "All").toString(), "");
  assert.equal(list.get("q"), "Lab");
});

test("server status uses pairing state and only offers ready actions after an agent connects", () => {
  for (const [setupState, group, action] of [
    ["unpaired", "Setup", "Pair agent"], ["approved", "Setup", "Continue setup"],
    ["waiting", "Setup", "Continue setup"], ["offline", "Issues", "Reconnect"],
    ["online", "Ready", undefined], [undefined, "Issues", "Check connection"],
  ] as const) {
    const state = connectionFor({ ...host, setupState, status: "connected" });
    assert.equal(state.group, group);
    assert.equal(state.action, action);
  }
  assert.notEqual(connectionFor({ ...host, setupState: "waiting" }).hint, connectionFor({ ...host, setupState: "approved" }).hint);
});

test("SSH readiness follows the last test, and a stale list cannot suggest a live connection", () => {
  assert.equal(connectionFor(ssh).group, "Setup");
  assert.equal(connectionFor({ ...ssh, status: "failed" }).group, "Issues");
  assert.equal(connectionFor({ ...ssh, status: "connected" }).group, "Ready");
  for (const server of [host, { ...ssh, status: "connected" }]) {
    assert.equal(connectionFor(server, true).group, "Unknown");
    assert.equal(connectionFor(server, true).action, undefined);
  }
});

test("count distinct projects by ID and keep every environment with its own instance", () => {
  const groups = projectsById(host.links);
  assert.equal(groups.size, 2);
  assert.deepEqual(groups.get(2), host.links.slice(0, 2));
  assert.deepEqual(groups.get(3), [host.links[2]]);
  assert.equal(projectsById([]).size, 0);
});

test("SSH feedback cannot contradict the refreshed connection or outlive its credentials", () => {
  const passed = { pending: false, setupRef: "old" };
  const failed = { ...passed, error: "Connection failed" };
  const server = { ...ssh, setupRef: "old", status: "connected" };
  assert.equal(currentSshTest(server, passed), passed);
  assert.equal(currentSshTest(server, failed), undefined);
  assert.equal(currentSshTest(server, failed, true), failed);
  assert.equal(currentSshTest({ ...server, status: "failed" }, passed, true), passed);
  assert.equal(currentSshTest({ ...server, status: "pending" }, passed, true), passed);
  const pending = { pending: true, setupRef: "old" };
  assert.equal(currentSshTest(server, pending), pending);
  assert.equal(currentSshTest({ ...server, setupRef: "new" }, pending), undefined);
  assert.equal(currentSshTest({ ...server, setupRef: "new" }, failed, true), undefined);
  const interrupted = { ...failed, requestFailed: true };
  assert.equal(currentSshTest(server, interrupted), interrupted);
  assert.equal(currentSshTest({ ...server, setupRef: "another" }, interrupted), undefined);
  assert.equal(currentSshTest({ ...server, status: "failed" }, passed), undefined);
  assert.equal(currentSshTest({ ...server, status: "failed" }, failed), failed);
  assert.equal(currentSshTest({ ...server, status: "pending" }, failed), undefined);
  assert.equal(currentSshTest({ ...server, status: "pending" }, passed), undefined);
  assert.equal(currentSshTest({ ...server, status: "pending" }, failed, true), failed);
  assert.equal(currentSshTest({ ...server, setupRef: "new" }, passed), undefined);
  assert.equal(currentSshTest({ ...server, connectionMode: "agent" }, passed), undefined);
});

test("only an explicit SSH failure result is accepted from a 502 response", async () => {
  const originalFetch = globalThis.fetch;
  const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null } });
  try {
    const result = { ok: false, error: "SSH refused" };
    globalThis.fetch = async () => new Response(JSON.stringify(result), { status: 502 });
    assert.deepEqual(await api.testServer(2, "endpoint"), result);
    await assert.rejects(api.listServers(), /SSH refused/);
    globalThis.fetch = async () => new Response('{"error":"Proxy unavailable"}', { status: 502 });
    await assert.rejects(api.testServer(2, "endpoint"), /Proxy unavailable/);
    globalThis.fetch = async () => { throw new Error("Network unavailable"); };
    await assert.rejects(api.testServer(2, "endpoint"), /Network unavailable/);
  } finally {
    globalThis.fetch = originalFetch;
    if (storage) Object.defineProperty(globalThis, "localStorage", storage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("duplicate names remain distinguishable even when only one matches the active filter", () => {
  const other = { ...host, id: 18 };
  const servers = [host, other, ssh];
  const label = serverLabeler(servers);
  assert.notEqual(label(host), label(other));
  assert.equal(label(ssh), ssh.name);
  assert.deepEqual(findServers(servers, "#18"), [other]);
  assert.deepEqual(findServers(servers, "#1"), [host]);
  assert.deepEqual(findServers(servers, label(host)), [host]);
  assert.deepEqual(findServers(servers, label(other)), [other]);
});

test("pasted labels and short IDs cannot match a longer number in a literal name or project", () => {
  const duplicate = { ...host, id: 10 };
  const literal = { ...host, id: 3, name: "Lab · #18" };
  const project = { ...host, id: 4, name: "QA", links: [{ ...host.links[0], projectName: "Lab · #19" }] };
  const servers = [host, duplicate, literal, project];
  const label = serverLabeler(servers);
  assert.deepEqual(findServers(servers, label(host)), [host]);
  assert.deepEqual(findServers(servers, "#1"), [host]);
  assert.deepEqual(findServers(servers, label(literal)), [literal]);
  assert.deepEqual(findServers(servers, "#19"), [project]);
  const repeated = { ...literal, name: "Lab · #18 and Lab · #1 backup" };
  assert.deepEqual(findServers([repeated], "Lab · #1"), [repeated]);
});

test("generated labels cannot collide with literal server names containing ID suffixes", () => {
  const duplicates = [host, { ...host, id: 2 }];
  const literal = [{ ...host, id: 3, name: "Lab · #1" }, { ...host, id: 4, name: "“Lab” · #1" }];
  const servers = [...duplicates, ...literal];
  const label = serverLabeler(servers);
  assert.equal(new Set(servers.map(label)).size, servers.length);
  assert.deepEqual(literal.map(label), literal.map(server => server.name));
  assert.match(label(host), /#1$/);
  assert.equal(label(duplicates[1]), "Lab · #2");
  assert.deepEqual(servers.map(serverLabeler([...servers].reverse())), servers.map(label));
});

test("display and search agree on whitespace, blank names and literal suffixes", () => {
  const servers = ["Lab One", " Lab\t One ", "Lab One  · #1 ", " \n ", "Server · #4", "LAB ONE"]
    .map((name, i) => ({ ...host, name, id: i + 1 }));
  const label = serverLabeler(servers);
  const titles = servers.map(label);
  assert.equal(new Set(titles.map(title => title.toLowerCase())).size, servers.length);
  assert.equal(titles[1], "Lab One · #2");
  assert.equal(titles[2], "Lab One · #1");
  assert.match(titles[3], /#4$/);
  for (const server of servers) assert.deepEqual(findServers(servers, label(server)), [server]);
  assert.deepEqual(findServers(servers, "  lab    one  · #2  "), [servers[1]]);
});

test("search ignores old connection identities after changing modes", () => {
  const agent = { ...host, host: "old.example.net" };
  const key = { ...ssh, machine: "old-machine", agentId: "old-agent" };
  assert.deepEqual(findServers([agent, key], "old"), []);
  assert.deepEqual(findServers([agent, key], "ws-10"), [agent]);
  assert.deepEqual(findServers([agent, key], "build.example"), [key]);
});

test("replacement agents do not inherit the previous machine while awaiting a heartbeat", () => {
  for (const setupState of ["approved", "waiting", "unpaired", undefined]) {
    const replacement = { ...host, setupState };
    assert.equal(confirmedMachine(replacement), undefined);
    assert.deepEqual(findServers([replacement], "WS-10"), []);
    assert.deepEqual(findServers([replacement], "lab-agent"), [replacement]);
  }
  assert.equal(confirmedMachine(host), "WS-10");
  assert.equal(confirmedMachine({ ...host, setupState: "offline" }), "WS-10");
});

test("search matches server identities, hosts and linked project data without duplicating rows", () => {
  for (const query of ["  LAB ", "WS-10", "AGENT", "atlas", "SM21", "TRaining"]) {
    assert.deepEqual(findServers([host, ssh], query), [host]);
  }
  assert.deepEqual(findServers([host, ssh], "example.test"), [ssh]);
  assert.deepEqual(findServers([host, ssh], "  "), [host, ssh]);
  assert.deepEqual(findServers([host, ssh], "missing"), []);
});
