import { useState } from "react";
import { Images, ScanSearch } from "lucide-react";
import { api } from "../../api/client";
import { Button, Dialog } from "../ui";
import { ImagePreview, type Figure } from "./ProductImages";

function size(bytes: number) {
  return bytes >= 1048576 ? (bytes / 1048576).toFixed(2) + " MiB"
    : bytes >= 1024 ? (bytes / 1024).toFixed(1) + " KiB" : bytes + " B";
}

export function ImageUsage({ value, compact = false }: { value: unknown; compact?: boolean }) {
  if (!value || typeof value !== "object") return null;
  const stats = value as Record<string, number>;
  if (!stats.newFiles && !stats.reusedFiles) return null;
  if (compact) return <p className="mt-1 text-xs text-muted">{stats.newFiles} new images · {stats.reusedFiles} reused · {size(stats.savedBytes)} saved</p>;
  return <section className="space-y-2">
    <h3 className="flex items-center gap-2 text-sm font-semibold"><Images size={16}/>Image storage</h3>
    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
      {Object.entries({ "New files": stats.newFiles, "Reused files": stats.reusedFiles, "Replaced references": stats.changedReferences,
        "New data": size(stats.storedBytes), "Reused references": stats.reusedReferences, "Storage saved": size(stats.savedBytes) })
        .map(([name, metric]) => <div className="ui-glass p-3" key={name}>
          <dt className="text-xs text-muted">{name}</dt><dd className="mt-1 font-semibold tabular-nums">{metric}</dd></div>)}
    </dl>
    <p className="text-xs text-muted">Storage saved counts all references that reused existing bytes. Replacements compare matching captions and sections with the preceding import or version.</p>
  </section>;
}

export function ImageCleanup() {
  const [open, setOpen] = useState(false);
  const [scan, setScan] = useState<Awaited<ReturnType<typeof api.productImageCleanup>>>();
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(token?: string) {
    setOpen(true); setBusy(true); setDone(false); setError(""); setScan(undefined);
    try { setScan(await api.productImageCleanup(token)); setDone(!!token); }
    catch (e) { setError(e instanceof Error ? e.message : "Scan again before removing images."); }
    finally { setBusy(false); }
  }
  const close = () => { if (!busy) setOpen(false); };
  return <>
    <Button type="button" variant="ghost" disabled={busy} onClick={() => void run()}><ScanSearch size={15}/>Scan unused images</Button>
    {open && <Dialog open title="Unused images" onClose={close} footer={<div className="flex flex-wrap justify-end gap-2">
      <Button type="button" variant="ghost" disabled={busy} onClick={close}>Close</Button>
      {error && <Button type="button" onClick={() => void run()}>Scan again</Button>}
      {scan && scan.files > 0 && !done && <Button type="button" onClick={() => void run(scan.scan)}>Delete {scan.files} unused {scan.files === 1 ? "image" : "images"}</Button>}
    </div>}>
      <div className="space-y-3 text-sm">
        {busy && <p role="status">Checking image references…</p>}
        {error && <p role="alert" className="ui-field-error">{error}</p>}
        {scan && <p className="font-semibold" role="status">{done ? "Removed" : "Found"} {scan.files} unused {scan.files === 1 ? "image" : "images"} · {size(scan.bytes)}</p>}
        {scan && !!scan.files && !done && <p>This permanently deletes unused originals and their cached descriptions. Every document reference protects its image, including older versions.</p>}
        <p className="text-xs text-muted">SQLite can reuse the space after deletion. The database file may retain its current size.</p>
      </div>
    </Dialog>}
  </>;
}

export interface ImageChange {
  status: "added" | "removed" | "unchanged" | "moved" | "modified" | "similar";
  left?: Figure; right?: Figure; changedRegions?: number[];
}
const regions = ["top left", "top centre", "top right", "middle left", "centre", "middle right", "bottom left", "bottom centre", "bottom right"];
export function ImageChanges({ left, right, changes }: { left: string; right: string; changes: ImageChange[] }) {
  const [expanded, setExpanded] = useState<number>();
  const [showAll, setShowAll] = useState(false);
  if (!changes.length) return null;
  const unchanged = changes.filter(c => c.status === "unchanged").length;
  return <section className="space-y-3 border-t border-line pt-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">Screenshot comparison</h3>
      {!!unchanged && <button type="button" className="ui-button ui-button-ghost ui-button-sm" onClick={() => setShowAll(!showAll)}>
        {showAll ? "Hide" : "Show"} {unchanged} unchanged
      </button>}
    </div>
    <div className="flex flex-wrap gap-2">{["added", "removed", "modified", "similar", "moved"].map(status =>
      <span key={status} className="ui-badge ui-badge-neutral">{changes.filter(c => c.status === status).length} {status}</span>)}</div>
    <p className="text-xs text-muted">Compare base and target originals below. Highlighted regions estimate visual differences. Check the controls in both previews before drawing conclusions.</p>
    {changes.map((change, index) => !showAll && change.status === "unchanged" ? null :
      <div className="ui-glass p-3 text-sm" key={index}>
        <button type="button" className="w-full break-words text-left" aria-expanded={expanded === index}
          onClick={() => setExpanded(expanded === index ? undefined : index)}>
          <span className="font-semibold">{change.status}</span> · {change.right?.caption || change.left?.caption || change.right?.sectionPath || change.left?.sectionPath || "Screenshot " + (index + 1)}
        </button>
        {expanded === index && <>
          {!!change.changedRegions?.length && <p className="mt-2 text-xs text-muted">Changes near {change.changedRegions.map(i => regions[i]).join(", ")}</p>}
          <div className="mt-3 grid gap-3 sm:grid-cols-2">{(["left", "right"] as const).map(key => <div key={key} className="min-w-0">
            <h4 className="text-xs font-semibold">{key === "left" ? "Base" : "Target"}</h4>
            {change[key] ? <ImagePreview id={key === "left" ? left : right} image={change[key]} admin={false} onDescribed={() => {}} /> : <span className="text-muted">No image</span>}
          </div>)}</div>
        </>}
      </div>)}
  </section>;
}
