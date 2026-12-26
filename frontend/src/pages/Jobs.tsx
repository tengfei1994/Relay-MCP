import "./console-controls.css";
import { useEffect, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { ArrowRight, RefreshCw, TriangleAlert } from "lucide-react";
import { api, type RelayJob, type RelayJobLog } from "../api/client";
import { AppPageFrame } from "../components/shell/AppPageFrame";
import { Button, Drawer, EmptyState, ErrorState, Field, Input, PageHeader, Select, Skeleton, StatusPill } from "../components/ui";
import { jobTimeline, sameJobProject } from "../lib/job-timeline";
import { useProjectScope } from "../context/ProjectScope";

const states = [
  ["all", "All statuses"], ["running", "Running"], ["succeeded", "Succeeded"], ["failed", "Failed"],
  ["cancelled", "Cancelled"], ["interrupted", "Interrupted"], ["unknown", "Unknown"],
] as const;

type JobDetails = RelayJob & { logs: RelayJobLog[]; target?: { server: string; instance?: string | null } };

function formatDate(value?: string) {
  return value ? new Date(value).toLocaleString() : "—";
}

function JobDetail({ jobId, onClose }: { jobId: string; onClose: () => void }) {
  const { selectedProject, loading: projectLoading } = useProjectScope();
  const [range, setRange] = useState<number | null>(null);
  const [job, setJob] = useState<JobDetails>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [level, setLevel] = useState("all");
  const [copyStatus, setCopyStatus] = useState("");

  useEffect(() => {
    let active = true;
    let next: number | undefined;
    async function load() {
      try {
        const result = await api.job(jobId);
        if (!active) return;
        setJob(result.job);
        setError(false);
        if (result.job.status === "running") next = window.setTimeout(load, 5000);
      } catch {
        if (active) { setError(true); next = window.setTimeout(load, 15000); }
      }
    }
    void load();
    return () => { active = false; window.clearTimeout(next); };
  }, [jobId, attempt]);

  const timeline = job ? jobTimeline(job) : [];
  const peak = Math.max(1, ...timeline.map(part => part.logs.length));
  const interval = range === null ? undefined : timeline[range];
  const seconds = (ms: number) => ms < 1000 ? Math.round(ms) + "ms" : (ms / 1000).toFixed(1) + "s";
  const mismatch = job && !sameJobProject(job, selectedProject);
  const logs = (interval?.logs ?? job?.logs)?.filter((entry) => level === "all" || entry.level === level) ?? [];
  return (
    <Drawer open presentation="responsive" onClose={onClose} title={job && !mismatch && !projectLoading ? job.kind.replaceAll("_", " ") : "Job details"} description={mismatch || projectLoading ? undefined : job?.description}>
      {error && <ErrorState message="Could not load job details" onRetry={() => { setError(false); setAttempt((value) => value + 1); }} />}
      {!job && !error && <Skeleton className="h-24 w-full" aria-label="Loading job details" />}
      {job && !projectLoading && mismatch && <div className="space-y-3">
        <p role="status">This job belongs to <strong>{job.project}</strong>. The current project is <strong>{selectedProject?.name}</strong>. Select the matching project to inspect its jobs.</p>
        <Button variant="ghost" onClick={onClose}>Back to jobs</Button>
      </div>}
      {job && !projectLoading && !mismatch && (
        <div className="space-y-5">
          <dl className="grid grid-cols-2 gap-4 text-sm [overflow-wrap:anywhere]">
            <div className="col-span-2"><dt className="text-muted">Job ID</dt><dd className="break-all font-mono">{job.id}</dd></div>
            <div><dt className="text-muted">Status</dt><dd><StatusPill status={job.status} /></dd></div>
            <div><dt className="text-muted">Project</dt><dd>{job.project || "—"}</dd></div>
            {job.username && <div><dt className="text-muted">Owner</dt><dd>{job.username}</dd></div>}
            <div><dt className="text-muted">Target</dt><dd>{job.target ? [job.target.server, job.target.instance].filter(Boolean).join(" · ") : "Not recorded"}</dd></div>
            <div><dt className="text-muted">Environment</dt><dd>{job.environment ?? "Not recorded"}</dd></div>
            <div><dt className="text-muted">Started</dt><dd>{formatDate(job.startedAt)}</dd></div>
            <div><dt className="text-muted">Finished</dt><dd>{formatDate(job.finishedAt)}</dd></div>
            {job.phase && <div><dt className="text-muted">Phase</dt><dd>{job.phase.replaceAll("_", " ")}</dd></div>}
            {job.errorCategory && <div><dt className="text-muted">Error category</dt><dd>{job.errorCategory}</dd></div>}
            {job.retryOf && <div className="col-span-2"><dt className="text-muted">Retried job</dt><dd className="break-all">{job.retryOf}</dd></div>}
          </dl>
          {job.status === "failed" && <p className="text-sm text-muted">{job.retrySafe
            ? "This job was marked safe to retry. Run the original operation again in your MCP client."
            : "Check the logs and verify the result on the target before running the operation again."}</p>}
          {timeline.length > 0 && <section className="job-timeline" aria-label="Job timeline">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3>Log timeline</h3>
              <span className="text-sm text-muted">{seconds(timeline[timeline.length - 1].end)} {job.finishedAt ? "total" : "recorded"}</span>
            </div>
            <div className="job-intervals">
              {timeline.map((part, index) => {
                const errors = part.logs.filter(l => l.level === "stderr").length;
                const caption = seconds(part.start) + " – " + seconds(part.end) + " · " + part.logs.length + " logs · " + errors + " stderr";
                return <button type="button" key={index} title={caption} aria-label={caption} aria-pressed={range === index}
                  data-tone={errors ? "error" : part.logs.length ? "event" : "empty"}
                  onClick={() => { setRange(range === index ? null : index); setCopyStatus(""); }}>
                  <span>{errors > 0 && <TriangleAlert size={13} aria-hidden="true" />}{part.logs.length}</span>
                  <i style={{ height: 22 * part.logs.length / peak }} aria-hidden="true" />
                </button>;
              })}
            </div>
            <div className="flex items-center flex-wrap justify-between gap-2 text-sm">
              <span aria-live="polite">{interval ? seconds(interval.start) + " – " + seconds(interval.end) : "All times"} · {logs.length} visible</span>
              {interval && <button type="button" className="underline min-h-9" onClick={() => { setRange(null); setCopyStatus(""); }}>Show all times</button>}
            </div>
            <p className="text-sm text-muted">Bars count all log levels. <TriangleAlert size={14} className="inline" aria-hidden="true" /> marks stderr.</p>
          </section>}
          <section aria-labelledby="job-log-heading">
            <div className="mb-2 flex flex-wrap items-end justify-between gap-3">
              <h3 id="job-log-heading" className="font-medium">Recent logs</h3>
              <Field label="Log level"><Select value={level} onChange={(event) => { setLevel(event.target.value); setCopyStatus(""); }}>
                <option value="all">All levels</option><option value="info">Info</option><option value="stdout">Output</option><option value="stderr">Errors</option>
              </Select></Field>
            </div>
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <Button variant="ghost" disabled={!logs.length} onClick={async () => {
                try { await navigator.clipboard.writeText(logs.map((entry) => entry.at + " " + entry.level + " " + entry.message).join("\n")); setCopyStatus("Visible logs copied."); }
                catch { setCopyStatus("Copy failed. Select and copy the visible logs."); }
              }}>Copy visible logs</Button><span role="status" className="text-sm text-muted">{copyStatus}</span>
            </div>
            {logs.length ? <ol className="max-h-72 divide-y divide-line overflow-y-auto rounded-field border border-line bg-[var(--bg-0)]">
              {logs.map((entry, index) => <li key={entry.at + index} className="px-3 py-2">
                <p className="text-xs text-muted">{formatDate(entry.at)} · {entry.level}</p>
                <pre className="whitespace-pre-wrap break-all text-xs">{entry.message}</pre>
              </li>)}
            </ol> : <p className="text-sm text-muted">{interval ? "No matching logs in this time range." : level === "all" ? "No logs recorded." : "No logs match this level."}</p>}
          </section>
        </div>
      )}
    </Drawer>
  );
}

export default function JobsPage({ embedded = false }: { embedded?: boolean }) {
  const { projectId } = useProjectScope();
  return <ScopedJobs key={projectId ?? "account"} embedded={embedded} />;
}

function ScopedJobs({ embedded }: { embedded: boolean }) {
  const { selectedProject, loading: projectLoading } = useProjectScope();
  const [jobs, setJobs] = useState<RelayJob[]>();
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const status = searchParams.get("status") ?? "all";
  const query = searchParams.get("q") ?? "";
  const sort = searchParams.get("sort") === "oldest" ? "oldest" : "newest";
  const selectedId = searchParams.get("job");
  function setFilter(key: string, value: string) {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      if (value) next.set(key, value); else next.delete(key);
      return next;
    }, { replace: true, state: location.state });
  }
  function showJob(id?: string) {
    if (!id && location.state?.fromJobList) { navigate(-1); return; }
    const next = new URLSearchParams(searchParams);
    if (id) next.set("job", id); else next.delete("job");
    setSearchParams(next, { replace: !id || !!selectedId, state: id ? { fromJobList: !selectedId || !!location.state?.fromJobList } : undefined });
  }
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState(false);
  const [refreshing, setRefreshing] = useState(true);
  const [lastSuccess, setLastSuccess] = useState<string>();

  useEffect(() => {
    if (projectLoading) return;
    let active = true;
    let next: number | undefined;
    let failures = 0;
    let pending = false;
    async function load() {
      if (pending) return;
      pending = true;
      let interval = 30000;
      try {
        const result = await api.listJobs(100, selectedProject?.name);
        if (!active) return;
        setJobs(result.jobs);
        setLastSuccess(new Date().toISOString());
        setError(false);
        failures = 0;
        if (result.jobs.some((job) => job.status === "running")) interval = 5000;
      } catch {
        if (!active) return;
        failures += 1;
        setError(true);
        interval = Math.min(60000, 5000 * 2 ** Math.min(4, failures - 1));
      } finally {
        pending = false;
        if (active) {
          setRefreshing(false);
          next = window.setTimeout(load, interval);
        }
      }
    }
    const reconnect = () => { window.clearTimeout(next); void load(); };
    window.addEventListener("online", reconnect);
    void load();
    return () => { active = false; window.clearTimeout(next); window.removeEventListener("online", reconnect); };
  }, [attempt, selectedProject?.id, selectedProject?.name, projectLoading]);

  function refresh() {
    setRefreshing(true);
    setAttempt((value) => value + 1);
  }

  const visible = jobs?.filter((job) =>
    (status === "all" || job.status === status) &&
    (job.id + " " + job.kind).toLowerCase().includes(query.trim().toLowerCase()) &&
    sameJobProject(job, selectedProject),
  ).sort((a, b) => (sort === "oldest" ? 1 : -1) * a.startedAt.localeCompare(b.startedAt));
  const content = (
    <>
      <PageHeader
        title="Jobs"
        description={selectedProject?.name ?? "All projects"}
        actions={<div className="flex flex-wrap items-end gap-2">
          <Field label="Job ID or tool"><Input value={query} onChange={(event) => setFilter("q", event.target.value)} /></Field>
          <Field label="Order"><Select value={sort} onChange={(event) => setFilter("sort", event.target.value)}><option value="newest">Newest first</option><option value="oldest">Oldest first</option></Select></Field>
          <Field label="Status"><Select value={status} onChange={(event) => setFilter("status", event.target.value)}>
            {states.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Select></Field>
          <Button variant="ghost" onClick={refresh} loading={refreshing}><RefreshCw size={16} aria-hidden="true" />Refresh</Button>
        </div>}
      />
      <p className="mb-3 text-sm text-muted">Latest 100 jobs {selectedProject ? "in this project" : "across projects"}. Filters apply to these results.
        {lastSuccess && <> Last refreshed <time dateTime={lastSuccess}>{formatDate(lastSuccess)}</time>.</>}</p>
      {error && <ErrorState role="alert" className="mb-3" message="Could not refresh jobs" description={jobs ? "Retrying automatically. Previously loaded jobs are still shown." : "Retrying automatically."} onRetry={refresh} />}
      <div className="ui-detail-layout"><div className="min-w-0">
      {!jobs && !error && <div role="status" aria-label="Loading jobs"><Skeleton className="h-24 w-full" /></div>}
      {visible && !visible.length && !error && <EmptyState title={status === "all" && !query ? "No jobs found" : "No jobs match these filters"}
        description={status === "all" && !query ? "Jobs appear here after an asynchronous operation in an MCP client." : "Try another job ID, tool or status."}
        action={status === "all" && !query ? undefined : <Button variant="ghost" onClick={() => setSearchParams((current) => {
          const next = new URLSearchParams(current); next.delete("status"); next.delete("q"); return next;
        }, { replace: true })}>Clear filters</Button>} />}
      {visible && visible.length > 0 && (
        <ul className="divide-y divide-line rounded-panel border border-line bg-white">
          {visible.map((job) => <li key={job.id}>
            <button type="button" className="grid min-h-16 w-full grid-cols-[minmax(0,1fr)_auto_18px] items-center gap-3 px-4 py-2 text-left hover:bg-[var(--hover)]" aria-current={selectedId === job.id ? "true" : undefined} onClick={() => showJob(job.id)}>
              <span className="min-w-0"><strong className="block break-words font-medium">{job.kind.replaceAll("_", " ")}</strong>
                                {job.description && <span className="block text-sm text-muted">{job.description}</span>}
                <code className="block break-all text-xs text-muted">{job.id}</code>
                <span className="block text-sm text-muted">{formatDate(job.startedAt)}{job.environment && " · " + job.environment}</span></span>
              <StatusPill status={job.status} /><ArrowRight size={16} aria-hidden="true" />
            </button>
          </li>)}
        </ul>
      )}
      </div>
      {selectedId && <JobDetail key={selectedId} jobId={selectedId} onClose={() => showJob()} />}
      </div>
    </>
  );
  return embedded ? content : <AppPageFrame>{content}</AppPageFrame>;
}
