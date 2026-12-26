// Restore only local console destinations captured by the route guard.
const consolePath = /^\/(workspace|projects|jobs|activity|servers|instances|tools|account|knowledge|admin|tokens|users)(?:[/?#]|$)/;

export function returnPath(from: unknown, fallback: string) {
  if (typeof from !== "string" || !consolePath.test(from)) return fallback;
  const url = new URL(from, "https://relay.invalid");
  if (url.origin !== "https://relay.invalid" || !consolePath.test(url.pathname)) return fallback;
  return url.pathname + url.search + url.hash;
}

// Older Activity links opened Jobs directly, including links with only list filters.
export function legacyActivityJobs(search: string): string | undefined {
  const params = new URLSearchParams(search);
  const view = params.get("view");
  const filtered = !view && ["q", "status", "sort"].some(key => params.has(key));
  if (view !== "jobs" && !params.has("job") && !filtered) return undefined;
  params.delete("view");
  return params.size ? "/jobs?" + params.toString() : "/jobs";
}
