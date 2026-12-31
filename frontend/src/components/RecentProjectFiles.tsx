import { useEffect, useRef, useState } from "react";
import { File } from "lucide-react";
import { api } from "../api/client";
import { Button } from "./ui";

type JsonRecord = Record<string, unknown>;
type ProjectFileActivity = { projectId: number; projectName: string; name: string; path?: string; size?: number; modifiedAt?: string };

const text = (value: unknown, fallback = "—") => typeof value === "string" && value.trim() ? value : fallback;
const list = (value: unknown): JsonRecord[] => Array.isArray(value) ? value.filter((item): item is JsonRecord => typeof item === "object" && item !== null) : [];
const formatDate = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
};
const formatBytes = (value?: number) => {
  if (value === undefined) return "";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`;
};
const directoryLimit = 24;
const directoryConcurrency = 4;
type FileScan = { files: ProjectFileActivity[]; failures: string[]; truncated: boolean; succeeded: number };

async function scanDirectories(project: { id: number; name: string }, roots: string[], discover: boolean, signal: AbortSignal): Promise<FileScan> {
  const queue = roots.map((path) => ({ path, depth: 0 }));
  const result: FileScan = { files: [], failures: [], truncated: false, succeeded: 0 };
  let scanned = 0;
  while (queue.length && scanned < directoryLimit && !signal.aborted) {
    const batch = queue.splice(0, Math.min(directoryConcurrency, directoryLimit - scanned));
    scanned += batch.length;
    await Promise.all(batch.map(async ({ path, depth }) => {
      try {
        const response = await api.listFiles(project.id, path, signal);
        if (signal.aborted) return;
        result.succeeded += 1;
        for (const entry of list(response.entries)) {
          if (typeof entry.name !== "string") continue;
          const child = path ? path + "/" + entry.name : entry.name;
          if (entry.type === "directory" && discover) {
            if (depth < 2 && queue.length + scanned < directoryLimit) queue.push({ path: child, depth: depth + 1 });
            else result.truncated = true;
          } else if (entry.type === "file") {
            result.files.push({ projectId: project.id, projectName: project.name, name: entry.name, path: child,
              size: typeof entry.size === "number" ? entry.size : undefined, modifiedAt: text(entry.modifiedAt, "") });
          }
        }
      } catch { if (!signal.aborted) result.failures.push(path); }
    }));
  }
  return result;
}

export function RecentProjectFiles({ project }: { project: { id: number; name: string } }) {
  const [snapshot, setSnapshot] = useState<FileScan>();
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController>();
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => { window.clearTimeout(timer); request.current?.abort(); };
  }, [project.id]);
  async function load(retry = false) {
    if (!project || loading) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    try {
      const result = await scanDirectories(project, retry ? snapshot?.failures ?? [""] : [""], !retry || snapshot?.succeeded === 0, controller.signal);
      if (!controller.signal.aborted) setSnapshot(retry && snapshot ? {
        files: [...snapshot.files, ...result.files], succeeded: snapshot.succeeded + result.succeeded,
        truncated: snapshot.truncated || result.truncated, failures: result.failures,
      } : result);
    } finally { if (!controller.signal.aborted) setLoading(false); }
  }
  const rows = (snapshot?.files ?? []).slice().sort((a, b) => (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? "")).slice(0, 12);
  return <section className="activity-panel activity-files-panel" aria-label="Recent project file changes">
    <div className="activity-panel-head"><strong className="break-all">{project.name}</strong><Button variant="ghost" onClick={() => void load()} loading={loading} disabled={!project}>Refresh files</Button></div>
    {loading && !snapshot && <p className="activity-file-empty" role="status">Reading project directories...</p>}
    {snapshot && snapshot.failures.length > 0 && <div className="activity-file-empty" role="alert">
      <p>{snapshot.succeeded ? "Some directories could not be read." : "File activity could not be loaded."}</p>
      <Button variant="ghost" disabled={loading} onClick={() => void load(true)}>Retry unread directories</Button>
    </div>}
    {snapshot?.truncated && <p className="activity-file-empty">This scan covers up to {directoryLimit} directories and two levels below the project root.</p>}
    {snapshot?.succeeded && !rows.length ? <p className="activity-file-empty">No files were found in the directories read.</p> : null}
    <div className="activity-file-list">{rows.map((entry) => (
      <div key={entry.path} className="activity-file-row"><span className="activity-file-icon"><File size={15} aria-hidden="true" /></span>
        <span><strong>{entry.path}</strong><small>{entry.modifiedAt ? formatDate(entry.modifiedAt) : "Modified time unavailable"}</small></span>
        <code>{formatBytes(entry.size) || "file"}</code></div>
    ))}</div>
  </section>;
}
