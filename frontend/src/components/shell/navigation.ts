import { Activity, BookOpen, Folder, Home, KeyRound, ListChecks, Layers, Server, ShieldCheck, Wrench, type LucideIcon } from "lucide-react";

/**
 * Match path segments rather than raw prefixes so `/knowledge/memory` does
 * not accidentally activate for an unrelated path such as
 * `/knowledge/memory-bank`.
 */
export function matchesPath(pathname: string, path: string, end = false): boolean {
  const current = pathname.replace(/\/+$/, "") || "/";
  const target = path.replace(/\/+$/, "") || "/";
  return end ? current === target : current === target || current.startsWith(`${target}/`);
}

const productDocsTabPaths = [
  "/knowledge/product-docs/topics",
  "/knowledge/product-docs/imports",
  "/knowledge/product-docs/versions",
  "/knowledge/product-docs/search",
] as const;

function matchesProductDocsTab(pathname: string, path: string): boolean {
  if (!matchesPath(pathname, path)) return false;
  // The documents tab owns otherwise-unclassified nested product-document
  // routes, while each named child route remains the active tab for its own
  // nested pages.
  return path !== "/knowledge/product-docs" || !productDocsTabPaths.some((tabPath) => matchesPath(pathname, tabPath));
}

export interface PrimaryNavItem {
  label: string;
  path: string;
  icon: LucideIcon;
  adminOnly?: boolean;
  userOnly?: boolean;
}

export const primaryNavigation: readonly PrimaryNavItem[] = [
  { label: "Workspace", path: "/workspace", icon: Home },
  { label: "Projects", path: "/projects", icon: Folder },
  { label: "Jobs", path: "/jobs", icon: ListChecks },
  { label: "Activity", path: "/activity", icon: Activity },
  { label: "Agents & servers", path: "/servers", icon: Server },
  { label: "Instances", path: "/instances", icon: Layers },
  { label: "Tools", path: "/tools", icon: Wrench },
  { label: "Knowledge", path: "/knowledge", icon: BookOpen },
  { label: "Tokens", path: "/tokens", icon: KeyRound, userOnly: true },
  { label: "Admin", path: "/admin", icon: ShieldCheck, adminOnly: true },
];
// Wiki endpoints accept an environment only within an explicit project.
export function knowledgeRouteScope(params: URLSearchParams) {
  const projectId = params.get("projectId")?.trim() || undefined;
  const environment = projectId ? params.get("environment")?.trim() || undefined : undefined;
  return { projectId, environment };
}

export const managePages = [
  { id: "capture", label: "Capture", group: "Operations", path: "/knowledge/operations/capture", adminOnly: true },
  { id: "ingest", label: "Ingest", group: "Operations", path: "/knowledge/operations/ingest", adminOnly: true },
  { id: "index", label: "Search index", group: "Operations", path: "/knowledge/operations/index", adminOnly: true },
  { id: "wiki-generation", label: "Wiki generation", group: "Operations", path: "/knowledge/operations/wiki-generation", adminOnly: true },
  { id: "gates", label: "Release checks", group: "Operations", path: "/knowledge/integrated/gates", adminOnly: true },
  { id: "providers", label: "Connections", group: "Configuration", path: "/knowledge/integrated/providers", adminOnly: false },
  { id: "models", label: "Models", group: "Configuration", path: "/knowledge/integrated/models", adminOnly: false },
  { id: "engines", label: "Engine assignments", group: "Configuration", path: "/knowledge/integrated/engines", adminOnly: true },
] as const;

export function managePage(path: string) {
  // Match the router's decoded path, keeping encoded separators inside their segment.
  try {
    const decoded = decodeURI(path).toLowerCase();
    return managePages.find(item => matchesPath(decoded, item.path, true));
  } catch { return undefined; }
}

export function manageHome(isAdmin: boolean, lastPath?: string | null) {
  const last = managePage(lastPath ?? "");
  if (last && (!last.adminOnly || isAdmin)) return last.path;
  return isAdmin ? "/knowledge/operations/index" : "/knowledge/integrated/providers";
}

export const knowledgeNavigation = [
  { label: "Overview", path: "/knowledge", matches: (pathname: string) => matchesPath(pathname, "/knowledge", true) },
  { label: "Wiki", path: "/knowledge/wiki", matches: (pathname: string) => matchesPath(pathname, "/knowledge/wiki") },
  { label: "Product docs", path: "/knowledge/product-docs", matches: (pathname: string) => matchesPath(pathname, "/knowledge/product-docs") },
  { label: "Solutions", path: "/knowledge/solution", matches: (pathname: string) => matchesPath(pathname, "/knowledge/solution") },
  {
    label: "Memory",
    path: "/knowledge/memory",
    matches: (pathname: string) => [
      "/knowledge/memory",
      "/knowledge/sessions",
      "/knowledge/evidence",
      "/knowledge/observations",
      "/knowledge/candidate-insights",
      "/knowledge/candidates",
      "/knowledge/cases",
      "/knowledge/patterns",
      "/knowledge/confirmed-memory",
      "/knowledge/memory-submissions",
    ].some((path) => matchesPath(pathname, path)),
  },
  { label: "Manage", path: "/knowledge/integrated/providers", matches: (path: string) => Boolean(managePage(path)) },
];

export const pageTabNavigation = {
  productDocs: [
    { label: "Documents", path: "/knowledge/product-docs", end: true, matches: (pathname: string) => matchesProductDocsTab(pathname, "/knowledge/product-docs") },
    { label: "Topics", path: "/knowledge/product-docs/topics", end: true, matches: (pathname: string) => matchesProductDocsTab(pathname, "/knowledge/product-docs/topics") },
    { label: "Imports", path: "/knowledge/product-docs/imports", end: true, adminOnly: true, matches: (pathname: string) => matchesProductDocsTab(pathname, "/knowledge/product-docs/imports") },
    { label: "Versions and diffs", path: "/knowledge/product-docs/versions", end: true, matches: (pathname: string) => matchesProductDocsTab(pathname, "/knowledge/product-docs/versions") },
    { label: "Search", path: "/knowledge/product-docs/search", end: true, matches: (pathname: string) => matchesProductDocsTab(pathname, "/knowledge/product-docs/search") },
  ],
  memory: [
    { label: "Project memory", path: "/knowledge/memory", end: true, matches: (pathname: string) => matchesPath(pathname, "/knowledge/memory", true) },
    { label: "Review", path: "/knowledge/memory-submissions", end: true, matches: (pathname: string) => matchesPath(pathname, "/knowledge/memory-submissions", true) },
  ],
} as const;

const otherPages: Record<string, string> = {
  "/knowledge/sessions": "Sessions", "/knowledge/evidence": "Evidence", "/knowledge/observations": "Observations",
  "/knowledge/candidate-insights": "Candidate insights", "/knowledge/confirmed-memory": "Confirmed memory",
  "/account": "Account", "/knowledge/candidates": "Historical candidates",
  "/knowledge/cases": "Cases", "/knowledge/patterns": "Patterns",
};

export function routeLabel(path: string, search: string) {
  const query = new URLSearchParams(search);
  if (path === "/admin") {
    const section = query.get("section");
    if (query.get("view") === "users") {
      if (section === "requests") return "Access requests";
      if (section === "permissions") return "Knowledge permissions";
      return "Users & access";
    }
    if (query.get("view") === "tokens") return section === "agents" ? "Agent tokens" : "Token management";
    return "Admin";
  }
  if (path === "/tokens/agents") return "Agent tokens";
  const section = knowledgeNavigation.find(item => item.matches(path));
  const label = managePage(path)?.label ?? otherPages[path] ?? Object.values(pageTabNavigation).flat().find(item => item.path === path)?.label;
  if (section && path !== "/knowledge") return label ? label + " · " + section.label : section.label;
  return label ?? primaryNavigation.find(item => item.path === path)?.label ?? "Workspace";
}
