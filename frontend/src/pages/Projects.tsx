import { Fragment, useEffect, useLayoutEffect, useId, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowLeft, ArrowDownAZ, ArrowDownZA, ArrowDownWideNarrow, ArrowUpNarrowWide, ChevronDown, ListTree, Boxes, FileArchive, FileCode2, FileJson, FileSpreadsheet, LayoutGrid, List, Archive, ChevronRight, Eye, Ellipsis, File, FileImage, FileText, Folder, Plus, Server as ServerIcon, Link2, Unlink, Pencil, Trash2 } from "lucide-react";
import { api } from "../api/client";
import { useProjectScope, type Project } from "../context/ProjectScope";
import { Button, Combobox, ConfirmDialog, Dialog, Drawer, EmptyState, Field, Input, Select, useToast } from "../components/ui";
import { CompactName } from "../components/shell/ProjectPicker";
import { AppPageFrame } from "../components/shell/AppPageFrame";
import { AgentSetupDialog } from "../components/AgentSetupDialog";

import { DirectorySearch } from "../components/DirectorySearch";
import { directoryContents, fileSortOptions, orderEntries, type FileSort } from "./project-file-order";
import "./project-files.css";

type FileTarget = { linkId: number; path?: string; server: string; instance?: string; environment?: string };
type FileEntry = { name: string; type?: string; size?: number; modifiedAt?: string; target?: FileTarget; targetInherited?: boolean };
type FilePreview = { path: string; name?: string; content: string; size: number; modifiedAt: string; truncated: boolean };
type PreviewKind = "text" | "image" | "archive";
type PreviewMeta = { size?: number; modifiedAt?: string };
type ArchiveEntry = { path: string; size: number; type: "file" | "directory" };
type ArchivePreview = { path: string; name?: string; size: number; modifiedAt: string; entries: ArchiveEntry[] };
type ProjectServer = {
  id: number;
  serverId: number;
  serverName?: string;
  serverAgentId?: string;
  serverSshUser?: string;
  serverHost?: string;
  serverPort?: number;
  limsInstanceId?: number | null;
  limsInstanceName?: string;
  limsInstanceVersion?: string;
  limsRuntimeKind?: string;
  limsDatabaseName?: string;
  remotePath?: string;
  environment?: string;
  connectionMode?: "ssh" | "agent" | string;
  serverConnectionMode?: "ssh" | "agent" | string;
};
type Server = { id: number; userId?: number; name: string; host?: string; agentId?: string; connectionMode?: string; setupState?: string };
type Instance = { id: number; name?: string; version?: string; runtimeKind?: string; databaseName?: string };
type ConfirmState = { kind: "project" | "link"; id: number } | null;
function present<T>(value: T | null): value is T {
  return value !== null;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function projectFrom(value: unknown): Project | null {
  if (typeof value !== "object" || value === null || !("id" in value) || typeof value.id !== "number" || !("name" in value) || typeof value.name !== "string") return null;
  const record = value as Record<string, unknown>;
  return { id: value.id, name: value.name, description: optionalString(record.description) };
}

function fileFrom(value: unknown): FileEntry | null {
  if (typeof value !== "object" || value === null || !("name" in value) || typeof value.name !== "string") return null;
  const record = value as Record<string, unknown>;
  const raw = record.target as Partial<FileTarget> | undefined;
  const target = raw && typeof raw.linkId === "number" && typeof raw.server === "string"
    ? { linkId: raw.linkId, path: optionalString(raw.path), server: raw.server, instance: optionalString(raw.instance), environment: optionalString(raw.environment) }
    : undefined;
  return { name: value.name, target, targetInherited: record.targetInherited === true, type: optionalString(record.type), size: optionalNumber(record.size), modifiedAt: optionalString(record.modifiedAt) };
}

function projectServerFrom(value: unknown): ProjectServer | null {
  if (typeof value !== "object" || value === null || !("id" in value) || typeof value.id !== "number" || !("serverId" in value) || typeof value.serverId !== "number") return null;
  const record = value as Record<string, unknown>;
  return {
    id: value.id,
    serverId: value.serverId,
    serverName: optionalString(record.serverName),
    serverAgentId: optionalString(record.serverAgentId),
    serverSshUser: optionalString(record.serverSshUser),
    serverHost: optionalString(record.serverHost),
    serverPort: optionalNumber(record.serverPort),
    limsInstanceId: record.limsInstanceId === null ? null : optionalNumber(record.limsInstanceId),
    limsInstanceName: optionalString(record.limsInstanceName),
    limsInstanceVersion: optionalString(record.limsInstanceVersion),
    limsRuntimeKind: optionalString(record.limsRuntimeKind),
    limsDatabaseName: optionalString(record.limsDatabaseName),
    remotePath: optionalString(record.remotePath),
    environment: optionalString(record.environment),
    connectionMode: optionalString(record.connectionMode),
    serverConnectionMode: optionalString(record.serverConnectionMode),
  };
}

function serverFrom(value: unknown): Server | null {
  if (typeof value !== "object" || value === null || !("id" in value) || typeof value.id !== "number" || !("name" in value) || typeof value.name !== "string") return null;
  const record = value as Record<string, unknown>;
  return {
    id: value.id,
    name: value.name,
    userId: typeof record.userId === "number" ? record.userId : undefined,
    setupState: optionalString(record.setupState),
    host: optionalString(record.host),
    agentId: optionalString(record.agentId),
    connectionMode: optionalString(record.connectionMode),
  };
}

function instanceFrom(value: unknown): Instance | null {
  if (typeof value !== "object" || value === null || !("id" in value) || typeof value.id !== "number") return null;
  const record = value as Record<string, unknown>;
  return {
    id: value.id,
    name: optionalString(record.name),
    version: optionalString(record.version),
    runtimeKind: optionalString(record.runtimeKind),
    databaseName: optionalString(record.databaseName),
  };
}

function projectsFrom(value: unknown): Project[] {
  return typeof value === "object" && value !== null && "projects" in value && Array.isArray(value.projects) ? value.projects.map(projectFrom).filter(present) : [];
}

function filesFrom(value: unknown): FileEntry[] {
  if (typeof value !== "object" || value === null || !("entries" in value) || !Array.isArray(value.entries)) return [];
  return value.entries.map(fileFrom).filter(present);
}

function projectServersFrom(value: unknown): ProjectServer[] {
  return typeof value === "object" && value !== null && "servers" in value && Array.isArray(value.servers) ? value.servers.map(projectServerFrom).filter(present) : [];
}

function serversFrom(value: unknown): Server[] {
  return typeof value === "object" && value !== null && "servers" in value && Array.isArray(value.servers) ? value.servers.map(serverFrom).filter(present) : [];
}

function instancesFrom(value: unknown): Instance[] {
  return typeof value === "object" && value !== null && "instances" in value && Array.isArray(value.instances) ? value.instances.map(instanceFrom).filter(present) : [];
}

const IMAGE_EXTENSIONS: Record<string, true> = { png: true, jpg: true, jpeg: true, gif: true, webp: true, svg: true, bmp: true, ico: true, avif: true };

function fileExtension(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? path;
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
}

function previewKindFor(path: string): PreviewKind {
  const extension = fileExtension(path);
  if (IMAGE_EXTENSIONS[extension]) return "image";
  if (extension === "zip") return "archive";
  return "text";
}

function formatBytes(value?: number): string {
  if (value === undefined) return "";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function formatDate(value?: string): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}

function previewKindLabel(kind: PreviewKind): string {
  return kind === "image" ? "Image" : kind === "archive" ? "ZIP archive" : "Text document";
}

function previewIcon(kind: PreviewKind) {
  return kind === "image" ? <FileImage size={14} aria-hidden="true" /> : kind === "archive" ? <Archive size={14} aria-hidden="true" /> : <FileText size={14} aria-hidden="true" />;
}

function filePreviewDetails(size?: number, modifiedAt?: string): string {
  return [
    size === undefined ? "" : `${size.toLocaleString()} bytes`,
    formatDate(modifiedAt) ? `modified ${formatDate(modifiedAt)}` : "",
  ].filter(Boolean).join(" · ");
}

type FileActions = {
  open: (file: FileEntry, path: string) => void;
  assign: (file: FileEntry, path: string) => void;
  rename: (file: FileEntry, path: string) => void;
  remove: (file: FileEntry, path: string) => void;
};

const modifiedDate = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });

type FileLayout = "list" | "grid" | "tree";

function FileSortControl({ sort, onChange }: { sort: FileSort; onChange: (sort: FileSort) => void }) {
  const Icon = {
    name: ArrowDownAZ, nameDesc: ArrowDownZA,
    newest: ArrowDownWideNarrow, oldest: ArrowUpNarrowWide,
    largest: ArrowDownWideNarrow, smallest: ArrowUpNarrowWide,
  }[sort];
  return <label className="file-sort" title={fileSortOptions[sort]}>
    <Icon size={17} aria-hidden="true" />
    <span aria-hidden="true">{fileSortOptions[sort].split(" ")[0]}</span>
    <ChevronDown size={14} aria-hidden="true" />
    <select aria-label="Sort by" value={sort} onChange={event => onChange(event.target.value as FileSort)}>
      {Object.entries(fileSortOptions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </select>
  </label>;
}

function DocumentIcon({ extension }: { extension: string }) {
  const tag = extension === "smpkg" ? "PKG" : /^[a-z0-9]{1,4}$/.test(extension) ? extension.toUpperCase() : "FILE";
  const archive = ["zip", "gz", "7z", "rar", "tar"].includes(extension);
  return <span className="file-document" data-extension={extension} aria-hidden="true">
    <svg width="34" height="36" viewBox="0 0 34 36" fill="none">
      <path d="M6.5 4.5A3.5 3.5 0 0 1 10 1h11l9 9v21a3.5 3.5 0 0 1-3.5 3.5H10A3.5 3.5 0 0 1 6.5 31z" fill="var(--paper)" stroke="var(--edge)" />
      <path d="M21 1v6a3 3 0 0 0 3 3h6" fill="var(--fold)" stroke="var(--edge)" strokeLinejoin="round" />
      {archive ? <>
        <path d="M13 2h3v2h-3zM16 4h3v2h-3zM13 6h3v2h-3zM16 8h3v2h-3zM13 10h3v2h-3z" fill="currentColor" />
        <rect x="13.5" y="12" width="5" height="4.5" rx="1.25" stroke="currentColor" strokeWidth="1.3" />
      </> : <path d="M10 9h7m-7 3h10m-10 3h15" opacity=".6" stroke="currentColor" strokeLinecap="round" strokeWidth="1.5" />}
    </svg>
    <span>{tag}</span>
  </span>;
}

function FileGlyph({ file, layout }: { file: FileEntry; layout: FileLayout }) {
  if (file.type === "directory") return <span className="file-folder" data-linked={Boolean(file.target)} aria-hidden="true">
    {file.target && layout === "grid" && <Link2 size={21} />}
  </span>;
  const extension = fileExtension(file.name);
  if (layout === "list") return <DocumentIcon extension={extension} />;
  const kind = previewKindFor(file.name);
  const Icon = kind === "image" ? FileImage : kind === "archive" ? FileArchive :
    ["csv", "tsv", "xls", "xlsx"].includes(extension) ? FileSpreadsheet :
    ["json", "jsonl"].includes(extension) ? FileJson :
    ["ts", "tsx", "js", "jsx", "py", "sql", "ps1", "cs", "xml", "sh", "html", "yml", "yaml"].includes(extension) ? FileCode2 : FileText;
  if (layout === "grid") return <span className="file-paper" aria-hidden="true">
    <Icon size={19} />
    <span>{/^[a-z0-9]{1,5}$/.test(extension) ? extension.toUpperCase() : "FILE"}</span>
  </span>;
  return <Icon className="file-glyph" size={22} strokeWidth={1.7} aria-hidden="true" />;
}

type FolderExpansion = {
  paths: ReadonlySet<string>;
  toggle: (path: string) => void;
};

function FileRow({ file, path, projectId, actions, layout, sort, expansion, depth = 0 }: {
  file: FileEntry; path: string; projectId: number; actions: FileActions; layout: FileLayout; sort: FileSort; depth?: number;
  expansion: FolderExpansion;
}) {
  const id = useId();
  const menu = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [children, setChildren] = useState<FileEntry[]>();
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const isDirectory = file.type === "directory";
  const target = file.target;
  const grid = layout === "grid";
  const tree = layout === "tree";
  const expanded = tree && isDirectory && expansion.paths.has(path);
  const orderedChildren = useMemo(() => children && orderEntries(children, sort), [children, sort]);
  const targetInfo = target
    ? [target.server, target.instance ?? "No instance", target.environment, file.targetInherited ? "Inherited" : ""].filter(Boolean).join(" · ")
    : "No target assigned";
  const modified = formatDate(file.modifiedAt);
  const dateLabel = modified && file.modifiedAt && modifiedDate.format(new Date(file.modifiedAt));
  useEffect(() => {
    if (!expanded) return;
    const controller = new AbortController();
    setChildren(undefined);
    setLoadError("");
    api.listFiles(projectId, path, controller.signal)
      .then((result) => { if (!controller.signal.aborted) setChildren(filesFrom(result)); })
      .catch((reason) => { if (!controller.signal.aborted) setLoadError(reason instanceof Error ? reason.message : "Could not load this folder."); });
    return () => controller.abort();
  }, [expanded, projectId, path, attempt]);

  function run(action: keyof FileActions) {
    menu.current?.focus();
    setMenuOpen(false);
    actions[action](file, path);
  }

  return <li className="file-entry">
    <div className="file-row" data-open={expanded} data-menu={menuOpen}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setMenuOpen(false); }}
      onKeyDown={event => {
        if (event.key === "Escape" && menuOpen) {
          event.preventDefault();
          setMenuOpen(false);
          menu.current?.focus();
        }
      }}
      onContextMenu={event => {
        event.preventDefault();
        menu.current?.focus();
        setMenuOpen(true);
      }}>
      {tree && (isDirectory ? <button type="button" className="file-toggle"
        aria-label={(expanded ? "Collapse " : "Expand ") + file.name} aria-expanded={expanded} aria-controls={expanded ? id + "-children" : undefined}
        onClick={() => expansion.toggle(path)}>
        <ChevronRight size={15} aria-hidden="true" />
      </button> : <span className="file-spacer" />)}
      <button type="button" className="file-open" aria-describedby={id + "-info"}
        aria-label={(isDirectory ? "Open folder " : "Preview ") + file.name} onClick={() => actions.open(file, path)}>
        <span className="file-identity">
          <FileGlyph file={file} layout={layout} />
          {layout === "list" ? <span className="entry-name">{file.name.split("_").map((part, i) =>
            <Fragment key={i}>{i > 0 && <>_<wbr /></>}{part}</Fragment>)}</span>
            : <CompactName name={file.name} tail={isDirectory ? 6 : 9} />}
        </span>
        <span className="file-target" data-linked={Boolean(target)} title={targetInfo}>
          {target ? <><Link2 size={14} aria-hidden="true" /><span>{grid ? target.server : targetInfo}</span></> : "—"}
        </span>
        <span className="file-modified" title={modified}>{dateLabel || "—"}</span>
        <span className="file-size">{isDirectory ? (grid ? target ? "" : "Folder" : "—") : formatBytes(file.size)}</span>
      </button>
      <span id={id + "-info"} className="sr-only">{[targetInfo, modified, !isDirectory && formatBytes(file.size)].filter(Boolean).join(", ")}</span>
      <button type="button" ref={menu} className="directory-action file-actions-trigger"
        aria-label={"More actions for " + file.name} aria-expanded={menuOpen} aria-controls={menuOpen ? id + "-actions" : undefined}
        onClick={() => setMenuOpen(!menuOpen)}>
        <Ellipsis size={18} aria-hidden="true" />
      </button>
      {menuOpen && <div id={id + "-actions"} role="group" aria-label={"Actions for " + file.name} className="file-actions">
        <span title={targetInfo}>{targetInfo}</span>
        <button type="button" onClick={() => run("assign")} aria-label={"Assign target for " + file.name}><Link2 size={15} />Assign target</button>
        {!isDirectory && <button type="button" onClick={() => run("open")}><Eye size={15} />Preview</button>}
        <button type="button" onClick={() => run("rename")} aria-label={"Rename " + file.name}><Pencil size={15} />Rename</button>
        <button type="button" onClick={() => run("remove")} aria-label={"Delete " + file.name}><Trash2 size={15} />Delete</button>
      </div>}
    </div>
    {expanded && <div id={id + "-children"} className={depth < 5 ? "file-children" : undefined}>
      {loadError ? <div className="px-3 text-sm text-coral" role="alert">{loadError} <Button variant="ghost" type="button" onClick={() => setAttempt((value) => value + 1)}>Retry</Button></div>
        : !orderedChildren ? <p className="px-3 text-sm text-muted" role="status">Loading folder…</p>
          : orderedChildren.length === 0 ? <p className="px-3 text-sm text-muted">Empty directory</p>
            : <ul>{orderedChildren.map((child) => <FileRow layout={layout} sort={sort} expansion={expansion}
                key={child.name} file={child} path={path + "/" + child.name} projectId={projectId} actions={actions} depth={depth + 1} />)}</ul>}
    </div>}
  </li>;
}

const emptyLinkForm = { serverId: "", limsInstanceId: "", remotePath: "", environment: "production", connectionMode: "ssh" };

export default function ProjectsPage() {
  const toast = useToast();
  const location = useLocation();
  const navigate = useNavigate();
  const { projects, selectedProject: selected, refresh: refreshScope, loading: projectsLoading, error: projectsError } = useProjectScope();
  const params = new URLSearchParams(location.search);
  const currentPath = params.get("path") ?? "";
  const showServers = params.get("view") === "servers";
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [projectQuery, setProjectQuery] = useState("");
  const activeProject = useRef<HTMLDivElement>(null);
  const [fileQuery, setFileQuery] = useState("");
  const [layout, setLayout] = useState<FileLayout>("list");
  const [fileSort, setFileSort] = useState<FileSort>("name");
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set());
  const [filesLoading, setFilesLoading] = useState(false);
  const [projectSize, setProjectSize] = useState<number>();
  const [projectSizeLoading, setProjectSizeLoading] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [error, setError] = useState("");
  const [workspaceError, setWorkspaceError] = useState("");
  const [previewPath, setPreviewPath] = useState("");
  const [previewData, setPreviewData] = useState<FilePreview | null>(null);
  const [previewKind, setPreviewKind] = useState<PreviewKind>("text");
  const [previewMeta, setPreviewMeta] = useState<PreviewMeta>({});
  const [previewImageUrl, setPreviewImageUrl] = useState("");
  const [archiveData, setArchiveData] = useState<ArchivePreview | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{ path: string; name: string } | null>(null);
  const [renameName, setRenameName] = useState("");
  const [fileBusy, setFileBusy] = useState(false);
  const [deleteFileTarget, setDeleteFileTarget] = useState<{ path: string; name: string; type?: string } | null>(null);

  // Server association
  const [targetEditor, setTargetEditor] = useState<{ path: string; linkId: string; original?: FileTarget; inherited?: boolean }>();
  const [fallback, setFallback] = useState<FileTarget | null | "unknown" | "loading">(null);
  const targetLock = useRef(false);
  const [targetOptions, setTargetOptions] = useState<ProjectServer[]>();
  const [targetError, setTargetError] = useState("");
  const [targetSaving, setTargetSaving] = useState(false);
  const targetRequest = useRef(0);
  const [linkedServers, setLinkedServers] = useState<ProjectServer[]>([]);
  const [allServers, setAllServers] = useState<Server[]>([]);
  const [pairing, setPairing] = useState<{ serverId?: number } | null>(null);
  const [availableInstances, setAvailableInstances] = useState<Instance[]>([]);
  const [linkForm, setLinkForm] = useState(emptyLinkForm);
  const [linkDialogOpen, setLinkDialogOpen] = useState(false);
  const linkInitialRef = useRef<string>(JSON.stringify(emptyLinkForm));
  const [editingLinkId, setEditingLinkId] = useState<number | null>(null);
  const [linkError, setLinkError] = useState("");
  const previewRequest = useRef(0);
  const filesRequest = useRef(0);

  useEffect(() => () => {
    if (previewImageUrl) URL.revokeObjectURL(previewImageUrl);
  }, [previewImageUrl]);

  useEffect(() => {
    let active = true;
    api.listServers().then((r) => { if (active) setAllServers(serversFrom(r)); }).catch((err: unknown) => { if (active) setWorkspaceError(err instanceof Error ? err.message : "Unable to load servers"); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (new URLSearchParams(location.search).get("create") === "1") { setError(""); setShowCreate(true); }
  }, [location.search]);

  const pathFor = (name: string) => currentPath ? `${currentPath}/${name}` : name;
  const refreshFiles = async (projectId: number, path: string) => {
    const request = ++filesRequest.current;
    setFilesLoading(true); setFiles([]); setWorkspaceError("");
    try {
      const r = await api.listFiles(projectId, path);
      if (request === filesRequest.current) setFiles(filesFrom(r));
    } catch (err: unknown) {
      if (request === filesRequest.current) setWorkspaceError(err instanceof Error ? err.message : "Unable to load project files");
    } finally {
      if (request === filesRequest.current) setFilesLoading(false);
    }
  };

  useEffect(() => {
    if (!selected) { setProjectSize(undefined); return; }
    let active = true;
    setProjectSizeLoading(true);
    api.projectSize(selected.id)
      .then((result) => { if (active) setProjectSize(result.bytes); })
      .catch(() => { if (active) setProjectSize(undefined); })
      .finally(() => { if (active) setProjectSizeLoading(false); });
    return () => { active = false; };
  }, [selected?.id]);

  const closePreview = () => {
    previewRequest.current += 1;
    setPreviewPath("");
    setPreviewData(null);
    setArchiveData(null);
    setPreviewImageUrl("");
    setPreviewError("");
    setPreviewMeta({});
    setPreviewLoading(false);
  };

  function openLocation(projectId: number, path = "", view?: "servers") {
    const next = new URLSearchParams({ project: String(projectId) });
    if (path) next.set("path", path);
    if (view) next.set("view", view);
    if (next.toString() !== params.toString()) navigate("/projects?" + next.toString());
  }

  const openProject = (project: Project) => openLocation(project.id);

  useLayoutEffect(() => {
    closePreview();
    closeTargetEditor();
    setRenameTarget(null);
    setDeleteFileTarget(null);
    setConfirm(null);
    setFileQuery("");
    setExpandedPaths(new Set());
    if (selected && !showServers) void refreshFiles(selected.id, currentPath);
    return () => { filesRequest.current += 1; previewRequest.current += 1; targetRequest.current += 1; };
  }, [selected?.id, currentPath, showServers]);

  const goUp = () => {
    if (selected) openLocation(selected.id, currentPath.split("/").slice(0, -1).join("/"));
  };
  const openBreadcrumb = (parts: string[], index: number) => {
    if (selected) openLocation(selected.id, parts.slice(0, index + 1).join("/"));
  };

  const openPreview = async (path: string, entry?: FileEntry) => {
    if (!selected) return;
    const kind = previewKindFor(path);
    const requestId = ++previewRequest.current;
    setPreviewPath(path);
    setPreviewData(null);
    setArchiveData(null);
    setPreviewImageUrl("");
    setPreviewError("");
    setPreviewKind(kind);
    setPreviewMeta({ size: entry?.size, modifiedAt: entry?.modifiedAt });
    setPreviewLoading(true);
    setWorkspaceError("");
    try {
      if (kind === "image") {
        const blob = await api.previewImage(selected.id, path);
        const url = URL.createObjectURL(blob);
        if (requestId !== previewRequest.current) {
          URL.revokeObjectURL(url);
          return;
        }
        setPreviewImageUrl(url);
      } else if (kind === "archive") {
        const archive = await api.previewArchive(selected.id, path);
        if (requestId === previewRequest.current) setArchiveData(archive);
      } else {
        const text = await api.previewFile(selected.id, path);
        if (requestId === previewRequest.current) setPreviewData(text);
      }
    } catch (err: unknown) {
      if (requestId === previewRequest.current) setPreviewError(err instanceof Error ? err.message : "Unable to preview file");
    } finally {
      if (requestId === previewRequest.current) setPreviewLoading(false);
    }
  };

  const submitRename = async () => {
    if (!selected || !renameTarget || !renameName.trim()) return;
    const request = filesRequest.current;
    setFileBusy(true); setWorkspaceError("");
    try { await api.renameFile(selected.id, renameTarget.path, renameName.trim()); if (request !== filesRequest.current) return; setRenameTarget(null); toast.success("File renamed"); await refreshFiles(selected.id, currentPath); }
    catch (err: unknown) { if (request === filesRequest.current) setWorkspaceError(err instanceof Error ? err.message : "Unable to rename item"); }
    finally { setFileBusy(false); }
  };

  const confirmDeleteFile = async () => {
    if (!selected || !deleteFileTarget) return;
    const request = filesRequest.current;
    setFileBusy(true); setWorkspaceError("");
    try { await api.deleteFile(selected.id, deleteFileTarget.path); if (request !== filesRequest.current) return; setDeleteFileTarget(null); toast.success("File deleted"); await refreshFiles(selected.id, currentPath); }
    catch (err: unknown) { if (request === filesRequest.current) setWorkspaceError(err instanceof Error ? err.message : "Unable to delete item"); }
    finally { setFileBusy(false); }
  };

  const createProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creatingProject) return;
    setCreatingProject(true);
    setError("");
    try {
      const r = await api.createProject(newName, newDesc);
      const project = projectFrom(typeof r === "object" && r !== null && "project" in r ? r.project : null);
      if (!project) throw new Error("The server returned an invalid project.");
      refreshScope();
      setShowCreate(false);
      setNewName("");
      setNewDesc("");
      toast.success("Project created");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Unable to create project");
    } finally {
      setCreatingProject(false);
    }
  };

  const deleteProject = async (id: number) => {
    setConfirm({ kind: "project", id });
  };

  const confirmDeleteProject = async () => {
    if (!confirm || confirm.kind !== "project") return;
    await api.deleteProject(confirm.id);
    refreshScope();
    setConfirm(null);
    toast.success("Project deleted");
  };

  function closeTargetEditor() {
    targetRequest.current += 1;
    setTargetEditor(undefined);
  }

  async function editFileTarget(file: FileEntry, filePath: string) {
    if (!selected || targetLock.current) return;
    const request = ++targetRequest.current;
    const parentPath = filePath.split("/").slice(0, -1).join("/");
    setTargetEditor({ path: filePath, linkId: file.target && !file.targetInherited ? String(file.target.linkId) : "", original: file.target, inherited: file.targetInherited });
    setFallback(file.targetInherited ? file.target ?? null : parentPath && file.target ? "loading" : null);
    setTargetOptions(undefined);
    setTargetError("");
    if (parentPath && file.target && !file.targetInherited) {
      const parts = parentPath.split("/");
      const parentName = parts.pop();
      void api.listFiles(selected.id, parts.join("/")).then((result) => {
        if (request !== targetRequest.current) return;
        const parent = filesFrom(result).find((item) => item.name === parentName);
        setFallback(parent ? parent.target ?? null : "unknown");
      }).catch(() => { if (request === targetRequest.current) setFallback("unknown"); });
    }
    try {
      const result = await api.listProjectServers(selected.id);
      if (request === targetRequest.current) setTargetOptions(projectServersFrom(result));
    } catch {
      if (request === targetRequest.current) setTargetError("Could not load the project's server links.");
    }
  }

  async function saveFileTarget(event: React.FormEvent) {
    event.preventDefault();
    if (!selected || !targetEditor || !targetOptions || targetLock.current) return;
    const revision = targetRequest.current;
    targetLock.current = true;
    setTargetSaving(true);
    setTargetError("");
    try {
      await api.setProjectFileTarget(selected.id, targetEditor.path, targetEditor.linkId ? Number(targetEditor.linkId) : null);
      if (revision === targetRequest.current) {
        closeTargetEditor();
        await refreshFiles(selected.id, currentPath);
      }
    } catch (error) {
      if (revision === targetRequest.current) setTargetError(error instanceof Error ? error.message : "Could not save the target.");
    } finally { targetLock.current = false; setTargetSaving(false); }
  }
  const chosenTarget = targetOptions?.find((option) => String(option.id) === targetEditor?.linkId);
  const linkLabel = (link: ProjectServer) => [link.limsInstanceName ?? "No instance", link.environment].filter(Boolean).join(" / ");
  const effectiveLabel = (target: FileTarget | null | "unknown" | "loading" | undefined) =>
    target === "loading" ? "Checking parent target..." : target === "unknown" ? "Parent target unknown" : target
      ? [target.server, target.instance ?? "No instance", target.environment].filter(Boolean).join(" / ") : "No target assigned";

  const openServerPanel = (project: Project) => openLocation(project.id, "", "servers");

  const linksRequest = useRef(0);
  const instancesRequest = useRef(0);
  const linkLock = useRef(false);
  const [linksLoading, setLinksLoading] = useState(false);
  const [instancesLoading, setInstancesLoading] = useState(false);
  const [linksError, setLinksError] = useState("");
  const [linkSaving, setLinkSaving] = useState(false);
  const [linkLoadAttempt, setLinkLoadAttempt] = useState(0);

  useLayoutEffect(() => {
    const request = ++linksRequest.current;
    setPairing(null);
    instancesRequest.current += 1;
    setLinkedServers([]);
    setAvailableInstances([]);
    setLinkError("");
    setLinksError("");
    setLinksLoading(false);
    setInstancesLoading(false);
    setEditingLinkId(null);
    setLinkDialogOpen(false);
    setLinkForm(emptyLinkForm);
    linkInitialRef.current = JSON.stringify(emptyLinkForm);
    if (selected && showServers) {
      setLinksLoading(true);
      api.listProjectServers(selected.id)
        .then((result) => { if (request === linksRequest.current) setLinkedServers(projectServersFrom(result)); })
        .catch(() => { if (request === linksRequest.current) setLinksError("Could not load server links."); })
        .finally(() => { if (request === linksRequest.current) setLinksLoading(false); });
    }
    return () => { linksRequest.current += 1; instancesRequest.current += 1; };
  }, [selected?.id, showServers, linkLoadAttempt]);

  async function loadLinkInstances(serverId: number) {
    const request = ++instancesRequest.current;
    setAvailableInstances([]);
    setInstancesLoading(true);
    try {
      const result = await api.listInstances(serverId);
      if (request === instancesRequest.current) setAvailableInstances(instancesFrom(result));
    } catch {
      if (request === instancesRequest.current) setLinkError("Could not load instances for this server.");
    } finally {
      if (request === instancesRequest.current) setInstancesLoading(false);
    }
  }

  const linkServer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected || linkLock.current || instancesLoading || linksLoading || linksError) return;
    const request = linksRequest.current;
    const projectId = selected.id;
    setLinkError("");
    if (!linkForm.serverId || (linkForm.connectionMode === "ssh" && !linkForm.remotePath)) {
      setLinkError(linkForm.connectionMode === "ssh" ? "Select a server and enter remote path" : "Select a server");
      return;
    }
    linkLock.current = true;
    setLinkSaving(true);
    try {
      if (editingLinkId) {
        await api.updateProjectServer(projectId, editingLinkId, {
          remotePath: linkForm.remotePath,
          environment: linkForm.environment,
          connectionMode: linkForm.connectionMode as "ssh" | "agent",
          limsInstanceId: linkForm.limsInstanceId ? Number(linkForm.limsInstanceId) : null,
        });
      } else {
        await api.linkServer(
          projectId,
          Number(linkForm.serverId),
          linkForm.remotePath,
          linkForm.environment,
          linkForm.connectionMode as "ssh" | "agent",
          linkForm.limsInstanceId ? Number(linkForm.limsInstanceId) : undefined
        );
      }
      if (request === linksRequest.current) {
        setLinkDialogOpen(false);
        toast.success(editingLinkId ? "Server link updated" : "Server linked");
        setLinkLoadAttempt((value) => value + 1);
      }
    } catch (err: unknown) {
      if (request === linksRequest.current) setLinkError(err instanceof Error ? err.message : "Unable to link server");
    } finally {
      linkLock.current = false;
      setLinkSaving(false);
    }
  };

  const unlinkServer = async (linkId: number) => {
    setConfirm({ kind: "link", id: linkId });
  };

  const confirmUnlinkServer = async () => {
    if (!confirm || confirm.kind !== "link" || !selected) return;
    const request = linksRequest.current;
    await api.unlinkServer(selected.id, confirm.id);
    if (request !== linksRequest.current) return;
    setLinkedServers((s) => s.filter((l) => l.id !== confirm.id));
    setConfirm(null);
  };

  const openCreateServerLink = () => {
    instancesRequest.current += 1;
    setInstancesLoading(false);
    setEditingLinkId(null);
    setLinkError("");
    setLinkForm(emptyLinkForm);
    linkInitialRef.current = JSON.stringify(emptyLinkForm);
    setAvailableInstances([]);
    setLinkDialogOpen(true);
  };

  const editServerLink = async (link: ProjectServer) => {
    const nextForm = {
      serverId: String(link.serverId),
      limsInstanceId: link.limsInstanceId ? String(link.limsInstanceId) : "",
      remotePath: link.remotePath || "",
      environment: link.environment || "production",
      connectionMode: link.connectionMode ?? link.serverConnectionMode ?? "ssh",
    };
    linkInitialRef.current = JSON.stringify(nextForm);
    setEditingLinkId(link.id);
    setLinkError("");
    setLinkForm(nextForm);
    setLinkDialogOpen(true);
    await loadLinkInstances(link.serverId);
  };

  const closeLinkDialog = () => {
    instancesRequest.current += 1;
    setInstancesLoading(false);
    setLinkDialogOpen(false);
    setEditingLinkId(null);
    setLinkError("");
    setLinkForm(emptyLinkForm);
    linkInitialRef.current = JSON.stringify(emptyLinkForm);
    setAvailableInstances([]);
  };

  useLayoutEffect(() => {
    // Clearing a filter can move the selection far down the list. Keep the file pane still.
    const row = activeProject.current;
    const list = row?.parentElement;
    if (projectQuery || !row || !list?.clientHeight) return;
    if (row.offsetTop < list.scrollTop || row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = row.offsetTop - (list.clientHeight - row.offsetHeight) / 2;
    }
  }, [selected?.id, projectQuery, projects]);

  const nameCounts = new Map<string, number>();
  for (const project of projects) nameCounts.set(project.name, (nameCounts.get(project.name) ?? 0) + 1);
  const projectOwner = (project: Project) => (nameCounts.get(project.name) ?? 0) > 1
    ? project.ownerUsername ?? `#${project.id}` : "";
  const projectNeedle = projectQuery.trim().toLowerCase();
  const showProjectSearch = projects.length >= 8;
  const visibleProjects = showProjectSearch && projectNeedle
    ? projects.filter(project => [project.name, project.ownerUsername, project.id].join(" ").toLowerCase().includes(projectNeedle))
    : projects;
  const { ordered: visibleFiles, folders, files: documents } = useMemo(
    () => directoryContents(files, fileQuery, fileSort), [files, fileQuery, fileSort],
  );
  const expansion: FolderExpansion = {
    paths: expandedPaths,
    toggle: path => setExpandedPaths(current => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    }),
  };
  function renderEntry(file: FileEntry) {
    if (!selected) return null;
    const path = pathFor(file.name);
    return <FileRow key={path} layout={layout} sort={fileSort} expansion={expansion} file={file} path={path} projectId={selected.id} actions={{
      open: (item, path) => item.type === "directory" ? openLocation(selected.id, path) : void openPreview(path, item),
      assign: (item, path) => void editFileTarget(item, path),
      rename: (item, path) => { setRenameTarget({ path, name: item.name }); setRenameName(item.name); },
      remove: (item, path) => setDeleteFileTarget({ path, name: item.name, type: item.type }),
    }} />;
  }
  function projectActions(project: Project, compact = false) {
    const owner = projectOwner(project);
    const label = owner ? `${project.name} · ${owner}` : project.name;
    return <details key={project.id} className="project-actions"
      onToggle={event => {
        if (event.currentTarget.open) event.currentTarget.querySelector("div")?.scrollIntoView({ block: "nearest" });
      }}
      onKeyDown={event => {
        if (event.key !== "Escape") return;
        event.currentTarget.open = false;
        event.currentTarget.querySelector("summary")?.focus();
      }}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }}>
      <summary aria-label={compact ? "Project actions" : "Project actions for " + label}><Ellipsis size={17} /></summary>
      <div>
        <strong title={label}>{label}</strong>
        <button type="button" onClick={event => {
          event.currentTarget.closest("details")?.removeAttribute("open");
          openServerPanel(project);
        }}><ServerIcon size={15} />Manage servers</button>
        <button type="button" className="text-coral" onClick={event => {
          event.currentTarget.closest("details")?.removeAttribute("open");
          deleteProject(project.id);
        }}><Trash2 size={15} />Delete project</button>
      </div>
    </details>;
  }

  const linkTarget = allServers.find(s => String(s.id) === linkForm.serverId);
  function chooseServer(server?: Server) {
    setLinkForm(current => ({ ...current, serverId: server ? String(server.id) : "",
      limsInstanceId: "", connectionMode: server?.connectionMode ?? "ssh" }));
    setAvailableInstances([]);
    setLinkError("");
    if (server) void loadLinkInstances(server.id);
    else { instancesRequest.current += 1; setInstancesLoading(false); }
  }


  return (
    <AppPageFrame variant="wide" className="app-page-frame-workspace project-workbench">
      {(workspaceError || projectsError) && <p className="mb-3 rounded-[10px] border border-coral/40 bg-coral/10 px-4 py-3 text-sm text-coral" role="alert">{workspaceError || projectsError}</p>}
      <div className="app-workspace-panel directory-surface flex min-h-0 flex-1">
      <aside className="app-project-sidebar flex flex-col border-r border-line">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <h1 className="project-heading"><Boxes size={18} aria-hidden="true" />Projects</h1>
          {selected && projectActions(selected, true)}
          <button type="button" onClick={() => { setError(""); setShowCreate(true); }} className="inline-flex min-h-11 min-w-11 items-center justify-center rounded text-muted transition-colors hover:text-mint" aria-label="Create project">
            <Plus size={16} />
          </button>
        </div>

        <div className="project-list">
          {showProjectSearch && <div className="project-search">
            <DirectorySearch label="Filter projects" value={projectQuery} onChange={setProjectQuery} />
          </div>}
          <div className="project-rows">
            {visibleProjects.map(p => (
              <div className="project-row" key={p.id} ref={selected?.id === p.id ? activeProject : undefined}>
                <button type="button" onClick={() => { setProjectQuery(""); openProject(p); }}
                  aria-current={selected?.id === p.id ? "page" : undefined} className="project-select">
                  <span className="project-initial" aria-hidden="true">{Array.from(p.name)[0]?.toUpperCase()}</span>
                  <span className="project-list-name">
                    <span title={p.name}>{p.name}</span>
                    {projectOwner(p) && <small>{projectOwner(p)}</small>}
                  </span>
                </button>
                {projectActions(p)}
              </div>
            ))}
            {projects.length > 0 && !visibleProjects.length && <p role="status" className="text-sm text-muted p-2">No matching projects.</p>}
            {projectsLoading ? <p className="px-3 py-2 text-xs text-muted" role="status">Loading projects…</p> : projects.length === 0 && !workspaceError && <p className="px-3 py-2 text-xs text-muted">No projects yet.</p>}
          </div>
        </div>
      </aside>

      {/* Main panel */}
      <div className="file-panel flex min-w-0 flex-1 flex-col">
        {!selected ? (
          <div className="project-start"><div className="project-start-icon"><Folder size={28} /></div><h2>{projects.length ? "Select a project" : "No projects yet"}</h2><p>{projects.length ? "Open a project to browse files and manage its runtime links." : "Create a project to start organizing files and runtime links."}</p>{!projectsLoading && !workspaceError && <Button variant="ghost" onClick={() => { if (projects.length) openProject(projects[0]); else { setError(""); setShowCreate(true); } }}>{projects.length ? "Open a project" : "Create a project"}<ChevronRight size={15} /></Button>}</div>
        ) : showServers ? (
          /* Server association panel */
          <div className="max-w-5xl flex-1 overflow-y-auto p-6">

            <div className="mb-6 flex flex-wrap items-center gap-2">
              <ServerIcon size={16} className="text-mint" />
              <h2 className="font-display text-[22px] font-semibold text-fg">Servers for {selected.name}</h2>
              <div className="ml-auto flex flex-wrap items-center gap-2">
                <Button type="button" variant="primary" size="sm" onClick={openCreateServerLink}>
                  <Plus size={14} aria-hidden="true" /> Link server
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => selected && openProject(selected)}>
                  Back to files
                </Button>
              </div>
            </div>

            <div className="mb-6 space-y-2">
              {linksLoading && <p role="status">Loading server links...</p>}
              {linksError && <p role="alert">{linksError} <Button variant="ghost" onClick={() => setLinkLoadAttempt((value) => value + 1)}>Retry</Button></p>}
              {!linksLoading && !linksError && linkedServers.length === 0 && (
                <EmptyState
                  title="No servers linked yet"
                  description="Link a configured SSH or Relay agent server to deploy and run tools for this project."
                  action={<Button type="button" variant="primary" size="sm" onClick={openCreateServerLink}><Plus size={14} aria-hidden="true" /> Link server</Button>}
                />
              )}
              {linkedServers.map((l) => (
                <div key={l.id} className="glass flex items-center justify-between rounded-panel px-4 py-3">
                  <div className="flex items-center gap-3">
                    <Link2 size={14} className="text-mint" />
                    <div>
                      <p className="text-sm font-medium text-fg">{l.serverName}</p>
                      <p className="text-xs text-muted">
                        {(l.connectionMode ?? l.serverConnectionMode ?? "ssh") === "agent"
                          ? `agent: ${l.serverAgentId ?? "-"}`
                          : `${l.serverSshUser}@${l.serverHost}:${l.serverPort}`}, environment {l.environment}, mode {l.connectionMode ?? "ssh"}
                      </p>
                      <p className="text-xs text-muted">Path: {l.remotePath || "-"}</p>
                      <p className="text-xs text-muted">
                        LIMS: {l.limsInstanceName
                          ? `${l.limsInstanceName} ${l.limsInstanceVersion || ""}, ${l.limsRuntimeKind || "unknown"}, DB ${l.limsDatabaseName || "-"}`
                          : "not bound"}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <button type="button" onClick={() => editServerLink(l)} className="text-muted hover:text-mint" title="Edit link" aria-label="Edit link">
                      <Pencil size={14} />
                    </button>
                    <button type="button" onClick={() => unlinkServer(l.id)} className="text-muted hover:text-coral" title="Unlink" aria-label="Unlink server">
                      <Unlink size={14} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : (
          /* File browser */
          <>
            <div className="project-file-header flex min-w-0 flex-wrap items-center gap-1 border-b border-line px-4 py-3 text-sm text-muted">
              {currentPath && <button type="button" onClick={goUp} className="directory-action file-parent" aria-label="Parent folder" title="Parent folder"><ArrowLeft size={19} /></button>}
              <nav aria-label="Workspace path" className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                <button
                  type="button"
                  onClick={() => openProject(selected)}
                  title={selected.name}
                  className={`max-w-full min-w-0 rounded px-1 py-0.5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-sun ${currentPath ? "hover:text-fg" : "cursor-default text-fg"}`}
                  aria-current={currentPath ? undefined : "page"}
                >
                  <span className="file-folder" aria-hidden="true" /><CompactName name={selected.name} />
                </button>
                {currentPath.split("/").filter(Boolean).map((part, i, arr) => (
                  <span key={`${part}-${i}`} className="flex min-w-0 max-w-full items-center gap-1">
                    <ChevronRight size={11} />
                    {i === arr.length - 1 ? (
                      <span className="max-w-64 truncate px-1 py-0.5 text-fg" title={part} aria-current="page"><CompactName name={part} /></span>
                    ) : (
                      <button type="button" onClick={() => openBreadcrumb(arr, i)} title={arr.slice(0, i + 1).join("/")} className="max-w-64 truncate rounded px-1 py-0.5 hover:text-fg">
                        <CompactName name={part} />
                      </button>
                    )}
                  </span>
                ))}
              </nav>
              <Button type="button" variant="ghost" size="sm" onClick={() => openServerPanel(selected)} aria-label="Servers" className="ml-auto file-servers">
                <ServerIcon size={15} /> <span>Servers</span>
              </Button>
            </div>

            <div className="ui-detail-layout flex-1">
            <div className="file-browser">
              <div className="file-toolbar">
                <DirectorySearch label="Filter this folder" value={fileQuery} onChange={setFileQuery} />
                <FileSortControl sort={fileSort} onChange={setFileSort} />
                <div className="directory-choice" role="group" aria-label="File layout">
                  <button type="button" aria-label="List view" title="List view" aria-pressed={layout === "list"} onClick={() => setLayout("list")}><List size={18} /></button>
                  <button type="button" aria-label="Grid view" title="Grid view" aria-pressed={layout === "grid"} onClick={() => setLayout("grid")}><LayoutGrid size={17} /></button>
                  <button type="button" aria-label="Tree view" title="Tree view" aria-pressed={layout === "tree"} onClick={() => setLayout("tree")}><ListTree size={19} /></button>
                </div>
              </div>
              {layout === "tree" ? <>
                <div className="file-columns" aria-hidden="true">
                  <span>Name</span><span className="file-target">Server target</span><span className="file-modified">Modified</span><span className="file-size">Size</span>
                </div>
                <ul className="file-list" aria-label="Project files">{visibleFiles.map(renderEntry)}</ul>
              </> : <>
                {folders.length > 0 && <section className="file-group">
                  <h2>Folders <span>{folders.length}</span></h2>
                  <ul aria-label="Folders" className={layout === "grid" ? "file-grid" : "folder-tiles"}>{folders.map(renderEntry)}</ul>
                </section>}
                {documents.length > 0 && <section className="file-group">
                  <div className={layout === "list" ? "document-columns" : undefined}>
                    <h2>Files <span>{documents.length}</span></h2>
                    {layout === "list" && <><span className="file-modified">Modified</span><span className="file-size">Size</span></>}
                  </div>
                  <ul aria-label="Files" className={layout === "grid" ? "file-grid" : "document-list"}>{documents.map(renderEntry)}</ul>
                </section>}
              </>}
              {filesLoading ? <p className="file-message" role="status">Loading files…</p> : visibleFiles.length === 0 && !workspaceError &&
                <p className="file-message">{fileQuery.trim() ? "No matching names in this folder." : "This folder is empty."}</p>}
              <footer className="file-summary">
                <span role="status">{!filesLoading && !workspaceError && <>{folders.length} {folders.length === 1 ? "folder" : "folders"} · {documents.length} {documents.length === 1 ? "file" : "files"}</>}</span>
                <span title="Total size of this project folder">Project size · {projectSizeLoading ? "Calculating…" : formatBytes(projectSize) || "Unavailable"}</span>
              </footer>
            </div>
              <Drawer presentation="responsive" open={!!targetEditor} onClose={closeTargetEditor} busy={targetSaving}
                title="Assign server target" description={selected ? selected.name + " / " + targetEditor?.path : undefined}>
                {targetEditor && <form onSubmit={saveFileTarget} className="space-y-4">
                  {targetError && <p role="alert" className="text-sm text-coral">{targetError}</p>}
                  {!targetOptions && !targetError && <p role="status">Loading linked targets...</p>}
                  {targetOptions && <Combobox label="Server and instance" value={targetEditor.linkId} disabled={targetSaving}
                    onChange={(linkId) => setTargetEditor({ ...targetEditor, linkId })}
                    options={[{ value: "", label: "Use parent assignment" }, ...[...targetOptions]
                      .sort((a, b) => (a.serverName ?? "").localeCompare(b.serverName ?? ""))
                      .map((link) => ({ value: String(link.id), group: link.serverName ?? String(link.serverId), label: linkLabel(link) }))]} />}
                  <dl className="grid gap-3 text-sm sm:grid-cols-2">
                    <div><dt className="text-muted">Current target</dt><dd>{effectiveLabel(targetEditor.original)}</dd>
                      {targetEditor.original && <small>{targetEditor.inherited ? "Inherited from " + (targetEditor.original.path ?? "unknown folder") : "Explicit assignment"}</small>}</div>
                    <div><dt className="text-muted">After saving</dt><dd>{chosenTarget ? (chosenTarget.serverName ?? chosenTarget.serverId) + " / " + linkLabel(chosenTarget) : effectiveLabel(fallback)}</dd>
                      <small>{chosenTarget ? "Explicit assignment" : fallback && typeof fallback === "object" ? "Inherited from " + (fallback.path ?? "unknown folder") : ""}</small></div>
                  </dl>
                  {chosenTarget?.environment?.toLowerCase() === "production" && <p className="text-sm text-sun">This assignment targets production.</p>}
                  {targetOptions?.length === 0 && selected && <Button type="button" variant="ghost" onClick={() => openServerPanel(selected)}>Manage project server links</Button>}
                  <Button type="submit" variant="primary" loading={targetSaving} disabled={!targetOptions || fallback === "loading"}>Save assignment</Button>
                </form>}
              </Drawer>
            </div>
          </>
        )}
      <Dialog
        open={showCreate}
        busy={creatingProject}
        dirty={Boolean(newName.trim() || newDesc.trim())}
        onClose={() => { setShowCreate(false); setError(""); setNewName(""); setNewDesc(""); }}
        title="Create project"
        description="Organize workspace files and link remote servers."
        footer={<>
          <Button type="button" variant="ghost" disabled={creatingProject} onClick={() => { setShowCreate(false); setError(""); setNewName(""); setNewDesc(""); }}>Cancel</Button>
          <Button type="submit" form="create-project-form" variant="primary" loading={creatingProject}>Create project</Button>
        </>}
      >
        <form id="create-project-form" onSubmit={createProject} className="space-y-4">
          <Field label="Name" required hint="Use letters, numbers, hyphens, or underscores.">
            <Input autoFocus placeholder="my-project" value={newName} onChange={(e) => setNewName(e.target.value)} required />
          </Field>
          <Field label="Description">
            <Input placeholder="Optional description" value={newDesc} onChange={(e) => setNewDesc(e.target.value)} />
          </Field>
          {error && <p className="text-sm text-coral" role="alert">{error}</p>}
        </form>
      </Dialog>
      {pairing && selected && <AgentSetupDialog project={selected} serverId={pairing.serverId} onClose={server => {
        setPairing(null);
        if (!server) return;
        setAllServers(current => [...current.filter(item => item.id !== server.id), server]);
        chooseServer(server);
      }} />}
      <Dialog
        open={linkDialogOpen && !pairing}
        busy={linkSaving}
        dirty={linkDialogOpen && JSON.stringify(linkForm) !== linkInitialRef.current}
        onClose={closeLinkDialog}
        title={editingLinkId ? "Edit server link" : "Link server"}
        description={selected ? `Configure server access for ${selected.name}.` : undefined}
        footer={<>
          <Button type="button" variant="ghost" disabled={linkSaving} onClick={closeLinkDialog}>Cancel</Button>
          <Button type="submit" form="project-server-link-form" variant="primary" loading={linkSaving} disabled={linksLoading || instancesLoading}>
            {editingLinkId ? "Save link" : "Link server"}
          </Button>
        </>}
      >
        <form id="project-server-link-form" onSubmit={linkServer} className="space-y-4">
          <Field label="Server" required>
            <Select
              value={linkForm.serverId}
              disabled={Boolean(editingLinkId)}
              onChange={e => chooseServer(allServers.find(s => String(s.id) === e.target.value))}
            >
              <option value="">Select server…</option>
              {allServers.filter(s => !s.userId || !selected?.userId || s.userId === selected.userId).map((s) => (
                <option key={s.id} value={s.id}>{s.name} ({(s.connectionMode ?? "ssh") === "agent" ? s.agentId : s.host})</option>
              ))}
            </Select>
          </Field>
          {!editingLinkId && <div className="flex flex-wrap gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={linkSaving} onClick={() => setPairing({})}>
              <Plus size={14} /> Pair agent
            </Button>
            {linkTarget?.connectionMode === "agent" && linkTarget.setupState !== "online" &&
              <Button type="button" variant="ghost" size="sm" disabled={linkSaving}
                onClick={() => setPairing({ serverId: linkTarget.id })}>Continue setup</Button>}
          </div>}
          <Field label="LIMS instance" hint={instancesLoading ? "Loading instances..." : linkForm.serverId && availableInstances.length === 0 ? "No confirmed instances on this server. Scan and import one from LIMS Instances." : undefined}>
            <Select value={linkForm.limsInstanceId} onChange={(e) => setLinkForm((f) => ({ ...f, limsInstanceId: e.target.value }))} disabled={!linkForm.serverId || instancesLoading}>
              <option value="">No instance binding</option>
              {availableInstances.map((instance) => (
                <option key={instance.id} value={instance.id}>
                  {instance.name} ({instance.version || "unknown"}, {instance.runtimeKind}, DB {instance.databaseName || "-"})
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Connection">
            <Select value={linkForm.connectionMode} onChange={(e) => setLinkForm((f) => ({ ...f, connectionMode: e.target.value }))}>
              <option value="ssh">SSH</option>
              <option value="agent">Relay agent</option>
            </Select>
          </Field>
          <Field label="Remote path">
            <Input placeholder={linkForm.connectionMode === "agent" ? "Optional for agent mode" : "/opt/myapp"} value={linkForm.remotePath} onChange={(e) => setLinkForm((f) => ({ ...f, remotePath: e.target.value }))} />
          </Field>
          <Field label="Environment">
            <Input placeholder="production" value={linkForm.environment} onChange={(e) => setLinkForm((f) => ({ ...f, environment: e.target.value }))} />
          </Field>
          {linkError && <p className="text-sm text-coral" role="alert">{linkError}</p>}
        </form>
      </Dialog>
      <ConfirmDialog
        open={confirm?.kind === "project"}
        onClose={() => setConfirm(null)}
        title={"Delete " + (projects.find((project) => project.id === confirm?.id)?.name ?? "project") + (projects.find((project) => project.id === confirm?.id)?.ownerUsername ? ` (${projects.find((project) => project.id === confirm?.id)?.ownerUsername})` : "") + "?"}
        description="This removes the project and its associations. This action cannot be undone."
        confirmLabel="Delete project"
        tone="danger"
        onConfirm={confirmDeleteProject}
      />
      <ConfirmDialog
        open={confirm?.kind === "link"}
        onClose={() => setConfirm(null)}
        title={"Unlink server from " + (selected?.name ?? "project") + "?"}
        description="The project will no longer use this server connection."
        confirmLabel="Unlink server"
        tone="danger"
        onConfirm={confirmUnlinkServer}
      />
      <Dialog
        open={Boolean(previewPath)}
        onClose={closePreview}
        title={previewData?.name ?? archiveData?.name ?? previewPath.split(/[\\/]/).pop() ?? "File preview"}
        description={
          previewLoading
            ? `Loading ${previewKindLabel(previewKind).toLowerCase()}…`
            : previewError
              ? "Preview unavailable"
              : filePreviewDetails(
                previewData?.size ?? archiveData?.size ?? previewMeta.size,
                previewData?.modifiedAt ?? archiveData?.modifiedAt ?? previewMeta.modifiedAt,
              ) || `${previewKindLabel(previewKind)} preview`
        }
        wide
        busy={previewLoading}
        className="ui-file-preview-dialog"
        footer={<Button variant="ghost" disabled={previewLoading} onClick={closePreview}>Close</Button>}
      >
        {previewLoading ? (
          <div className="ui-file-preview-state" role="status">
            <span className="ui-spinner" aria-hidden="true" />
            <p>Opening a safe, read-only preview…</p>
          </div>
        ) : previewError ? (
          <div className="ui-file-preview-state ui-file-preview-state-error" role="alert">
            <p>We could not render this item.</p>
            <span>{previewError}</span>
          </div>
        ) : previewKind === "image" && previewImageUrl ? (
          <div className="ui-file-preview-stack">
            <div className="ui-file-preview-toolbar">
              <span className="ui-file-preview-type">{previewIcon(previewKind)}{previewKindLabel(previewKind)}</span>
              <span>Fit to window</span>
            </div>
            <div className="ui-file-preview-image-stage">
              <img src={previewImageUrl} alt={`Preview of ${previewData?.name ?? previewPath.split(/[\\/]/).pop() ?? "image"}`} onError={() => setPreviewError("The image format could not be rendered by this browser.")} />
            </div>
          </div>
        ) : previewKind === "archive" && archiveData ? (
          <div className="ui-file-preview-stack">
            <div className="ui-file-preview-toolbar">
              <span className="ui-file-preview-type">{previewIcon(previewKind)}{previewKindLabel(previewKind)}</span>
              <span>{archiveData.entries.length.toLocaleString()} entries</span>
            </div>
            <div className="ui-archive-list" role="list">
              {archiveData.entries.length === 0 ? <p className="ui-file-preview-empty">This ZIP archive is empty.</p> : archiveData.entries.map((entry) => (
                <div key={`${entry.path}-${entry.type}`} className="ui-archive-entry" role="listitem">
                  <span className="ui-archive-entry-name">
                    {entry.type === "directory" ? <Folder size={14} className="shrink-0 text-mint" aria-hidden="true" /> : <File size={14} className="shrink-0 text-muted" aria-hidden="true" />}
                    <span title={entry.path}>{entry.path}</span>
                  </span>
                  <span className="ui-archive-entry-size">{entry.type === "directory" ? "Folder" : formatBytes(entry.size)}</span>
                </div>
              ))}
            </div>
          </div>
        ) : previewData ? (
          <div className="ui-file-preview-stack">
            <div className="ui-file-preview-toolbar">
              <span className="ui-file-preview-type">{previewIcon(previewKind)}{previewKindLabel(previewKind)}</span>
              {previewData.truncated && <span>Preview truncated</span>}
            </div>
            <pre className="ui-file-preview-code">{previewData.content || "(empty file)"}</pre>
          </div>
        ) : null}
      </Dialog>
      <Dialog
        open={Boolean(renameTarget)}
        onClose={() => { if (!fileBusy) setRenameTarget(null); }}
        title={`Rename ${renameTarget?.name ?? "item"}`} description={selected && renameTarget ? selected.name + " / " + renameTarget.path : undefined}
        busy={fileBusy}
        footer={<><Button type="button" variant="ghost" disabled={fileBusy} onClick={() => setRenameTarget(null)}>Cancel</Button><Button type="submit" form="rename-file-form" loading={fileBusy}>Save name</Button></>}
      >
        <form id="rename-file-form" onSubmit={(event) => { event.preventDefault(); void submitRename(); }} className="space-y-3"><Field label="New name" required><Input autoFocus value={renameName} onChange={(event) => setRenameName(event.target.value)} required /></Field></form>
      </Dialog>
      <ConfirmDialog
        open={Boolean(deleteFileTarget)}
        onClose={() => { if (!fileBusy) setDeleteFileTarget(null); }}
        title={`Delete ${deleteFileTarget?.type === "directory" ? "folder" : "file"}?`}
        description={selected && deleteFileTarget ? "Delete " + selected.name + " / " + deleteFileTarget.path + (deleteFileTarget.type === "directory" ? " and everything inside it?" : "?") : undefined}
        confirmLabel="Delete"
        tone="danger"
        onConfirm={confirmDeleteFile}
      />
      </div>
      </div>
    </AppPageFrame>
  );
}
