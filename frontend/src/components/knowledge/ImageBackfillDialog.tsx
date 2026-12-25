import { useEffect, useState } from "react";
import { CheckCircle2, Images, RefreshCw } from "lucide-react";
import { api, type ImageBackfillJob } from "../../api/client";
import { Button, Dialog } from "../ui";

function running(job?: ImageBackfillJob) {
  return job?.status === "queued" || job?.status === "running";
}

function JobSummary({ job }: { job: ImageBackfillJob }) {
  const result = job.result;
  const scan = job.action === "scan";
  if (running(job)) return <div role="status" className="space-y-3">
    <div className="flex items-center gap-2 text-sm font-medium">
      <span className="ui-spinner" aria-hidden="true" />
      {job.status === "queued" ? "Waiting for the import worker…" : scan ? "Scanning source images…" : "Adding verified images…"}
    </div>
    {!!result?.total && <div className="space-y-1">
      <progress aria-label="Pages processed" className="w-full" value={result.processed} max={result.total}/>
      <p className="text-xs text-muted">{result.processed.toLocaleString()} of {result.total.toLocaleString()} pages</p>
    </div>}
    <p className="text-sm text-muted">You can close this window. Open Backfill Images on this import to check progress.</p>
  </div>;

  const linked = result?.linked ?? 0;
  const stats = [
    ["Matched pages", result?.matched], ["Already complete", result?.existing], ["Unmatched pages", result?.unmatched],
    ["Skipped images", result?.skipped], ["Failed pages", result?.failed],
  ] as const;
  return <div className="space-y-3">
    {job.error && <p role="alert" className="ui-field-error">{job.error}</p>}
    {result?.linked !== undefined && <>
      <div className="flex items-center gap-2 font-semibold">
        {scan ? <Images size={18}/> : <CheckCircle2 size={18}/>}
        {linked.toLocaleString()} image {linked === 1 ? "reference" : "references"} {scan ? "available to add" : "added"}
      </div>
      <dl className="divide-y divide-line text-sm">
        {stats.map(([label, count]) => <div className="flex justify-between gap-3 py-1.5" key={label}>
          <dt className="text-muted">{label}</dt><dd className="font-medium tabular-nums">{count?.toLocaleString()}</dd>
        </div>)}
      </dl>
      {job.canApply && <p className="text-sm">Confirm that the original files are suitable for everyone with Product Knowledge access.</p>}
      {scan && !!linked && !job.canApply && <p className="text-sm text-muted">Run your own scan to confirm the images.</p>}
      {scan && !linked && <p className="text-sm text-muted">
        {result.skipped || result.unmatched || result.failed
          ? "No new images matched. Check that the original package contains the referenced images and the same document versions."
          : "No missing image references were found in these pages."}
      </p>}
    </>}
    <p className="text-xs text-muted">Last updated {new Date(job.updatedAt).toLocaleString()}</p>
  </div>;
}

export function ImageBackfillDialog({ importId, onClose }: { importId: string; onClose: () => void }) {
  const [job, setJob] = useState<ImageBackfillJob>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);

  // On first use only, scan automatically. A reopened dialog resumes the
  // durable job or presents its last result. Applying always takes a click.
  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const latest = await api.productImageBackfillStatus(importId);
        if (!active) return;
        const current = latest.job ?? (await api.productImageBackfill(importId, { action: "scan" })).job;
        if (active) setJob(current);
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : "Unable to open this import.");
      } finally { if (active) setLoading(false); }
    }
    void load();
    return () => { active = false; };
  }, [importId, refresh]);

  useEffect(() => {
    if (!running(job) || error || loading) return;
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const next = await api.productImageBackfillStatus(importId);
        if (!next.job) throw new Error("This job is no longer available.");
        if (active) setJob(next.job);
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : "Unable to check job status.");
      }
    }, 1500);
    return () => { active = false; window.clearTimeout(timer); };
  }, [job, error, loading, importId]);

  async function start(scanId?: string) {
    setLoading(true);
    try {
      const response = await api.productImageBackfill(importId, scanId ? { action: "apply", scanId } : { action: "scan" });
      setJob(response.job);
    } catch (err) { setError(err instanceof Error ? err.message : "Unable to start image backfill."); }
    finally { setLoading(false); }
  }
  return <Dialog open title="Backfill Images" description={<span className="break-all">{importId}</span>} onClose={onClose}
    footer={<div className="flex w-full flex-wrap items-center justify-end gap-2">
      <Button type="button" variant="ghost" onClick={onClose}>Close</Button>
      {error ? <Button type="button" onClick={() => { setError(""); setLoading(true); setRefresh(value => value + 1); }}>Refresh status</Button>
        : !loading && job && !running(job) && <>
          <Button type="button" variant={job.canApply ? "ghost" : "primary"} onClick={() => void start()}><RefreshCw size={14}/>Scan again</Button>
          {job.canApply && <Button type="button" onClick={() => void start(job.id)}>Add {job.result?.linked} {job.result?.linked === 1 ? "image" : "images"}</Button>}
        </>}
    </div>}>
    <div className="space-y-4">
      <p className="text-sm text-muted">Only missing images from this import will be added. Existing images, text and search indexes stay unchanged. No images are sent to AI providers.</p>
      {error ? <p className="ui-field-error" role="alert">{error}</p>
        : loading || !job ? <p role="status" className="text-sm text-muted">Checking import…</p> : <JobSummary job={job}/>}
    </div>
  </Dialog>;
}
