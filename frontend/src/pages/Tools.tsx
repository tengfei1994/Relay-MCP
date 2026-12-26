import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { BookOpen, CheckCircle2, ChevronRight, CircleAlert, Boxes, Folder, Terminal, AppWindow, FolderSync, Files, Workflow, FlaskConical, Library, Eye, Zap, Cloud, Monitor, Copy, Star, type LucideIcon } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api/client";
import { DirectorySearch } from "../components/DirectorySearch";
import { Badge, Drawer, PageHeader, Skeleton, useToast } from "../components/ui";
import { AppPageFrame } from "../components/shell/AppPageFrame";

import "./tools.css";

type Tool = {
  name: string;
  category: string;
  description: string;
  access: "read-only" | "mutation";
  execution: "remote-capable" | "local-service";
  lifecycle: "preferred" | "standard" | "legacy";
  entity?: string;
  capability?: string;
};

type Inspector = {
  id: string;
  label: string;
  status: "ready" | "planned" | "unavailable";
  readOnly: boolean;
  description: string;
  plannedTool?: string;
  relatedEntities?: string[];
  evidenceKinds: string[];
};

type SampleManagerEntity = {
  id: string;
  label: string;
  description: string;
  inspectors: Inspector[];
};

type Category = {
  id: string;
  label: string;
};

type Selection =
  | { kind: "tool"; tool: Tool }
  | { kind: "inspector"; entity: SampleManagerEntity; inspector: Inspector };

function friendlySampleManagerName(value: string, fallback?: string): string {
  const candidate = value.trim();
  if (candidate && !candidate.toLowerCase().startsWith("samplemanager_")) return candidate;
  const source = (fallback ?? candidate).replace(/^samplemanager_/i, "").replace(/_/g, " ").trim();
  return source.replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function normalizeSampleManagerEntities(value: SampleManagerEntity[]): SampleManagerEntity[] {
  return value.map((entity) => ({
    ...entity,
    label: friendlySampleManagerName(entity.label, entity.id),
    inspectors: entity.inspectors.map((inspector) => ({
      ...inspector,
      label: friendlySampleManagerName(inspector.label, inspector.plannedTool ?? inspector.id),
    })),
  }));
}

const categoryOrder = ["project", "remote-execution", "playwright", "remote-files", "workspace", "jobs", "context", "samplemanager"];
const categoryLabels: Record<string, string> = {
  project: "Project",
  "remote-execution": "Remote execution",
  playwright: "Playwright",
  "remote-files": "Remote files",
  workspace: "Workspace",
  jobs: "Jobs",
  context: "Knowledge",
  samplemanager: "SampleManager",
};

const badgeTone: Record<string, "mint" | "sun" | "coral" | "neutral"> = {
  "read-only": "mint",
  mutation: "sun",
  "remote-capable": "mint",
  "local-service": "neutral",
  preferred: "mint",
  standard: "neutral",
  legacy: "coral",
  ready: "mint",
  planned: "sun",
  unavailable: "neutral",
};

function CatalogBadge({ children }: { children: string }) {
  return <Badge tone={badgeTone[children] ?? "neutral"}>{children}</Badge>;
}

const categoryIcons: Record<string, LucideIcon> = {
  all: Boxes, project: Folder, "remote-execution": Terminal, playwright: AppWindow, "remote-files": FolderSync,
  workspace: Files, jobs: Workflow, context: Library, samplemanager: FlaskConical,
};

function CategoryIcon({ id }: { id: string }) {
  const Icon = categoryIcons[id] ?? Boxes;
  return <span aria-hidden="true" className="tools-symbol" data-category={id}><Icon size={17} strokeWidth={1.85} /></span>;
}

function categoryKeys(event: KeyboardEvent<HTMLElement>) {
  const items = Array.from(event.currentTarget.querySelectorAll("button"));
  const index = items.indexOf(event.target as HTMLButtonElement);
  let target;
  switch (event.key) {
    case "ArrowDown": target = items[index + 1]; break;
    case "ArrowUp": target = items[index - 1]; break;
    case "Home": target = items[0]; break;
    case "End": target = items.at(-1); break;
    default: return;
  }
  event.preventDefault();
  target?.focus();
}

function AccessSummary({ tools }: { tools: Tool[] }) {
  const read = tools.filter(tool => tool.access === "read-only").length;
  const caption = read + " read-only, " + (tools.length - read) + " mutation";
  return <span className="tools-distribution" role="img" aria-label={caption} title={caption}>
    {tools.map((tool, index) => <span aria-hidden="true" key={tool.name} data-read={index < read} />)}
  </span>;
}

function ToolRow({ tool, active, select }: { tool: Tool; active: boolean; select: () => void }) {
  const toast = useToast();
  const name = useRef<HTMLElement>(null);
  const readOnly = tool.access === "read-only";
  const remote = tool.execution === "remote-capable";
  async function copyName() {
    try {
      await navigator.clipboard.writeText(tool.name);
      toast.success("Tool name copied.");
    } catch {
      // HTTP installations may have no Clipboard API. Leave a usable text selection.
      if (name.current) {
        const range = document.createRange();
        range.selectNodeContents(name.current);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
        if (document.queryCommandSupported?.("copy") && document.execCommand("copy")) {
          window.getSelection()?.removeAllRanges();
          toast.success("Tool name copied.");
          return;
        }
      }
      toast.error("Use your browser’s Copy command for the selected name.");
    }
  }
  return <div className="tools-row">
    <button type="button" aria-current={active || undefined} onClick={select} className="tools-item">
      <span className="tools-item-copy">
        <span className="tools-item-title">
          <code ref={name}>{tool.name}</code>
          {tool.lifecycle === "preferred" && <span title="Preferred command" className="tools-preferred"><Star size={13} fill="currentColor" aria-hidden="true" /><span className="sr-only">Preferred</span></span>}
          {tool.lifecycle === "legacy" && <CatalogBadge>legacy</CatalogBadge>}
        </span>
        <span className="tools-description">{tool.description}</span>
      </span>
      <span className="tools-permission" data-access={tool.access}>
        {readOnly ? <Eye size={15} aria-hidden="true" /> : <Zap size={15} aria-hidden="true" />}{readOnly ? "Read-only" : "Mutation"}
      </span>
      <span className="tools-runtime" title={tool.execution}>
        {remote ? <Cloud size={16} aria-hidden="true" /> : <Monitor size={15} aria-hidden="true" />}{remote ? "Remote capable" : "Local service"}
      </span>
      <ChevronRight size={16} className="tools-chevron" aria-hidden="true" />
    </button>
    <button type="button" className="directory-action tools-copy" aria-label={"Copy " + tool.name} title="Copy tool name" onClick={copyName}><Copy size={15} /></button>
  </div>;
}

export default function ToolsPage() {
  const directory = useRef<HTMLDivElement>(null);
  const [tools, setTools] = useState<Tool[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [sampleManagerEntities, setSampleManagerEntities] = useState<SampleManagerEntity[]>([]);
  const [params, setParams] = useSearchParams();
  // A second filter change may arrive before the router paints the first one.
  const latest = useRef(params);
  useLayoutEffect(() => { latest.current = params; }, [params]);
  function replace(next: URLSearchParams) {
    latest.current = next;
    setParams(next, { replace: true });
  }
  const category = params.get("category") || "all";
  const entity = params.get("entity") || "all";
  const access = params.get("access") || "all";
  const query = params.get("q") ?? "";
  const tool = tools.find(t => t.name === params.get("tool"));
  const group = sampleManagerEntities.find(e => e.id === params.get("group"));
  const inspector = group?.inspectors.find(item => item.id === params.get("inspector"));
  const selected: Selection | null = tool ? { kind: "tool", tool }
    : group && inspector ? { kind: "inspector", entity: group, inspector } : null;
  function update(patch: Record<string, string> = {}) {
    const next = new URLSearchParams(latest.current);
    for (const key of ["tool", "group", "inspector"]) next.delete(key);
    for (const [key, value] of Object.entries(patch)) {
      if (value && (key === "q" || value !== "all")) next.set(key, value);
      else next.delete(key);
    }
    replace(next);
  }
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    api.listTools()
      .then((result) => {
        const nextTools = result.tools as Tool[];
        setTools(nextTools);
        setCategories(result.categories as Category[]);
        setSampleManagerEntities(normalizeSampleManagerEntities((result.sampleManagerEntities ?? []) as SampleManagerEntity[]));
      })
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Unable to load tools"))
      .finally(() => setLoading(false));
  }, []);

  const matching = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return tools.filter((tool) => {
      const matchesAccess = access === "all" || tool.access === access;
      const matchesQuery = !needle || [tool.name, tool.description, tool.category, tool.entity, tool.capability].join(" ").toLowerCase().includes(needle);
      return matchesAccess && matchesQuery;
    });
  }, [tools, access, query]);
  const filtered = category === "all" ? matching : matching.filter(tool => tool.category === category);

  const matchingEntities = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return sampleManagerEntities
      .map((item) => ({
        ...item,
        inspectors: item.inspectors.filter((inspector) => (access === "all" || (inspector.readOnly ? "read-only" : "mutation") === access) && (!needle || `${item.label} ${item.description} ${inspector.label} ${inspector.description} ${inspector.id}`.toLowerCase().includes(needle))),
      }))
      .filter((item) => item.inspectors.length > 0);
  }, [sampleManagerEntities, query, access]);
  const visibleEntities = matchingEntities.filter(item => entity === "all" || item.id === entity);


  const categoryItems = useMemo(() => {
    const labels = new Map(categories.map((item) => [item.id, item.label]));
    const ordered = categoryOrder.map((id) => ({ id, label: labels.get(id) ?? categoryLabels[id] ?? id })).filter((item) => categories.some((categoryItem) => categoryItem.id === item.id) || tools.some((tool) => tool.category === item.id));
    const known = new Set(categoryOrder);
    const extras = Array.from(new Set([...categories.map((item) => item.id), ...tools.map((tool) => tool.category)])).filter((id) => !known.has(id)).map((id) => ({ id, label: labels.get(id) ?? id }));
    return [...ordered, ...extras];
  }, [categories, tools]);
  const grouped = categoryItems.map(({ id, label }) => ({ id, label, tools: filtered.filter((tool) => tool.category === id) })).filter((group) => group.tools.length);
  const shownCount = category === "samplemanager"
    ? visibleEntities.reduce((total, item) => total + item.inspectors.length, 0)
    : filtered.length;

  const inspectors = matchingEntities.reduce((sum, item) => sum + item.inspectors.length, 0);
  const allCategories = [{ id: "all", label: "All tools" }, ...categoryItems];
  const noun = category === "samplemanager" ? "inspector" : "command";
  const hasFilters = Boolean(query || access !== "all" || category !== "all");
  const showFirst = () => {
    const panel = directory.current;
    if (panel && panel.getBoundingClientRect().top < 64) panel.scrollIntoView({ block: "start" });
  };
  function filter(patch: Record<string, string>) {
    update(patch);
    showFirst();
  }
  return (
    <AppPageFrame variant="standard" className="catalog-frame">
      <div className="tools-page">
        <PageHeader title="MCP tools" description="Browse commands available to connected agents" />
        <div className="tools-layout" ref={directory}>
          <nav className="tools-category-rail directory-surface" aria-label="Tool categories" onKeyDown={categoryKeys}>
            <h2>Categories</h2>
            {allCategories.map(({id, label}) => {
              const count = id === "all" ? matching.length : id === "samplemanager" ? inspectors :
                matching.filter(item => item.category === id).length;
              return <button type="button" key={id} aria-pressed={category === id}
                onClick={() => filter({ category: id, entity: "all" })}>
                <CategoryIcon id={id} /><span>{label}</span>
                <span className="tools-number" title={id === "samplemanager" ? "Matching inspectors" : "Matching commands"}>{count}</span>
              </button>;
            })}
          </nav>
          <div className="ui-detail-layout"><div className="tools-directory-column directory-surface">
            <header className="tools-filters">
              <div className="tools-filter-row">
                <DirectorySearch label="Search commands" value={query} onChange={q => filter({ q })} />
                <div className="directory-choice tools-access" role="group" aria-label="Filter access">
                  {["all", "read-only", "mutation"].map(value =>
                    <button type="button" key={value} aria-pressed={access === value} onClick={() => filter({ access: value })}>
                      {value === "all" ? "All" : value === "read-only" ? "Read-only" : "Mutation"}
                    </button>)}
                </div>
              </div>
              <div className="tools-filter-meta">
                <label className="tools-select-wrap tools-compact-category">
                  <select aria-label="Tool category" value={category} onChange={e => filter({category: e.target.value, entity: "all"})}>
                    <option value="all">All categories</option>
                    {categoryItems.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
                  </select>
                </label>
                {category === "samplemanager" && <label className="tools-select-wrap"><span className="sr-only">Entity</span><select aria-label="Filter SampleManager entity" value={entity} onChange={(event) => filter({ entity: event.target.value })}><option value="all">All entities</option>{sampleManagerEntities.map((item) => <option key={item.id} value={item.id}>{item.label} ({item.inspectors.length})</option>)}</select></label>}
                <span role="status">{loading ? "Loading tools…" : shownCount + " " + noun + (shownCount === 1 ? "" : "s")}</span>
                {hasFilters && <button type="button" className="tools-reset" onClick={() => { replace(new URLSearchParams()); showFirst(); }}>Clear filters</button>}
              </div>
            </header>

            <div className="tools-directory" aria-label="Tool directory results">
              {loading && <div className="tools-state"><Skeleton className="h-5 w-48" /><Skeleton className="h-12 w-full" /><Skeleton className="h-12 w-full" /></div>}
              {error && <div className="tools-state" role="alert"><CircleAlert size={18} className="text-coral" /><p>{error}</p></div>}
              {!loading && !error && category === "samplemanager" && visibleEntities.length === 0 && <div className="tools-state"><p>No inspectors match the current filters.</p></div>}
              {!loading && !error && category !== "samplemanager" && filtered.length === 0 && <div className="tools-state"><p>No commands match the current filters.</p></div>}
              {!loading && !error && category === "samplemanager" && visibleEntities.map((item) => <div key={item.id} className="tools-group">
                <div className="tools-group-heading"><CategoryIcon id="samplemanager" /><div><h2>{item.label}</h2><p>{item.description}</p></div><span>{item.inspectors.length}</span></div>
                {item.inspectors.map((inspector) => <button type="button" key={`${item.id}.${inspector.id}`} aria-current={group?.id === item.id && selected?.kind === "inspector" && selected.inspector.id === inspector.id ? "true" : undefined} onClick={() => update({ group: item.id, inspector: inspector.id })} className="tools-item"><div className="tools-item-copy"><div className="tools-item-title"><span>{inspector.label}</span><CatalogBadge>{inspector.status}</CatalogBadge></div><span className="tools-description">{inspector.description}</span></div>{inspector.plannedTool && <code className="tools-item-code">{inspector.plannedTool}</code>}<ChevronRight size={16} aria-hidden="true" /></button>)}
              </div>)}
              {!loading && !error && category !== "samplemanager" && grouped.map((group) => <div key={group.id} className="tools-group">
                <div className="tools-group-heading">
                  <CategoryIcon id={group.id} /><h2>{group.label}</h2>
                  <span className="tools-number">{group.tools.length}</span>
                  <AccessSummary tools={group.tools} />
                </div>
                {group.tools.map(tool => <ToolRow key={tool.name} tool={tool}
                  active={selected?.kind === "tool" && selected.tool.name === tool.name} select={() => update({ tool: tool.name })} />)}
              </div>)}
            </div>
          </div>
        <Drawer className="tool-inspector" presentation="responsive" open={Boolean(selected)} onClose={() => update()} title={selected?.kind === "tool" ? selected.tool.name : selected?.kind === "inspector" ? selected.inspector.label : "Tool details"} description={selected?.kind === "tool" ? categoryLabels[selected.tool.category] : selected?.kind === "inspector" ? selected.entity.label : undefined}>
          {selected?.kind === "tool" ? <div className="tools-detail"><div className="tools-detail-intro"><BookOpen size={18} aria-hidden="true" /><p>{selected.tool.description}</p></div><dl className="tools-detail-facts">{selected.tool.entity && <div><dt>Entity</dt><dd>{sampleManagerEntities.find((item) => item.id === selected.tool.entity)?.label ?? selected.tool.entity}</dd></div>}{selected.tool.capability && <div><dt>Capability</dt><dd>{selected.tool.capability.replace(/_/g, " ")}</dd></div>}<div><dt>Access</dt><dd><CatalogBadge>{selected.tool.access}</CatalogBadge></dd></div><div><dt>Execution</dt><dd><CatalogBadge>{selected.tool.execution}</CatalogBadge></dd></div><div><dt>Lifecycle</dt><dd><CatalogBadge>{selected.tool.lifecycle}</CatalogBadge></dd></div></dl><p className="tools-detail-note">{selected.tool.access === "mutation" ? <><CircleAlert size={16} aria-hidden="true" />This command can change data or trigger an operation. Review its requirements before use.</> : <><CheckCircle2 size={16} aria-hidden="true" />This command is read-only in the Relay catalog.</>}</p></div> : selected?.kind === "inspector" ? <div className="tools-detail"><div className="tools-detail-intro"><BookOpen size={18} aria-hidden="true" /><p>{selected.inspector.description}</p></div><dl className="tools-detail-facts"><div><dt>Status</dt><dd><CatalogBadge>{selected.inspector.status}</CatalogBadge></dd></div><div><dt>Access</dt><dd><CatalogBadge>{selected.inspector.readOnly ? "read-only" : "mutation"}</CatalogBadge></dd></div>{selected.inspector.plannedTool && <div><dt>MCP tool</dt><dd><code>{selected.inspector.plannedTool}</code></dd></div>}</dl>{selected.inspector.relatedEntities && selected.inspector.relatedEntities.length > 0 && <div className="tools-detail-tags"><span>Related entities</span><div>{selected.inspector.relatedEntities.map((value) => <span key={value}>{sampleManagerEntities.find((item) => item.id === value)?.label ?? value}</span>)}</div></div>}<div className="tools-detail-tags"><span>Evidence</span><div>{selected.inspector.evidenceKinds.map((value) => <span key={value}>{value}</span>)}</div></div><p className="tools-detail-note">{selected.inspector.status === "ready" ? <><CheckCircle2 size={16} aria-hidden="true" />This inspector is available through the listed MCP tool.</> : <><CircleAlert size={16} aria-hidden="true" />This inspector is part of the Capability Pack roadmap and is not yet callable.</>}</p></div> : null}
        </Drawer>
        </div>
        </div>
      </div>
    </AppPageFrame>
  );
}
