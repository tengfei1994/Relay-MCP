// Restore only local console destinations captured by the route guard.
const consolePath = /^\/(workspace|projects|jobs|activity|servers|instances|tools|account|knowledge|admin|tokens|users)(?:[/?#]|$)/;

export function returnPath(from: unknown, fallback: string) {
  if (typeof from !== "string" || !consolePath.test(from)) return fallback;
  const url = new URL(from, "https://relay.invalid");
  if (url.origin !== "https://relay.invalid" || !consolePath.test(url.pathname)) return fallback;
  return url.pathname + url.search + url.hash;
}

export function activityView(search: string) {
  const params = new URLSearchParams(search);
  const view = params.get("view");
  return !params.has("job") && (view === "history" || view === "sessions") ? "sessions" : "jobs";
}

export function legacyConsolePath(path: "jobs" | "instances", search: string, hash: string) {
  const query = new URLSearchParams(search);
  if (path === "jobs") query.delete("view");
  else query.set("expand", query.get("serverId") || "windows");
  return (path === "jobs" ? "/activity" : "/servers") + (query.size ? "?" + query : "") + hash;
}
