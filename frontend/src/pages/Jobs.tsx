import "./console-controls.css";
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { ChevronDown, Terminal, RefreshCw, TriangleAlert } from "lucide-react";
import { api, type RelayJob, type RelayJobLog } from "../api/client";
import { Button, EmptyState, ErrorState, Field, Input, Select, Skeleton, StatusPill } from "../components/ui";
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

function JobDetail({ jobId, listReady, onClose }: { jobId: string; listReady: boolean; onClose: () => void }) {
  const { selectedProject, loading: projectLoading } = useProjectScope();
  const [range, setRange] = useState<number | null>(null);
  const [job, setJob] = useState<JobDetails>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [level, setLevel] = useState("all");
  const [copyStatus, setCopyStatus] = useState("");
  const panel = useRef<HTMLElement>(null);

  useEffect(() => {
    const bounds = panel.current?.getBoundingClientRect();
    if (bounds && (bounds.top < 72 || bounds.top > window.innerHeight - 80)) {
      panel.current?.closest("li")?.scrollIntoView({ block: "start" });
    }
  }, [jobId, listReady]);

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
    <section ref={panel} className="activity-job-detail" aria-label="Job details">
      {!job && <Button variant="ghost" size="sm" className="justify-self-end" onClick={onClose}>Close details</Button>}
      {error && <ErrorState message="Could not load job details" onRetry={() => { setError(false); setAttempt((value) => value + 1); }} />}
      {!job && !error && <Skeleton className="h-24 w-full" aria-label="Loading job details" />}
      {job && !projectLoading && mismatch && <div className="space-y-3">
        <p role="status">This job belongs to <strong>{job.project}</strong>. The current project is <strong>{selectedProject?.name}</strong>. Select the matching project to inspect its jobs.</p>
        <Button variant="ghost" onClick={onClose}>Back to jobs</Button>
      </div>}
      {job && !projectLoading && !mismatch && (
        <div className="space-y-4">
          <div className="job-facts">
            <span>Target<strong>{job.target ? [job.target.server, job.target.instance].filter(Boolean).join(" · ") : "Not recorded"}</strong></span>
            <span>Tool<strong>{job.kind}</strong></span>
            {job.phase && <span>Phase<strong>{job.phase.replaceAll("_", " ")}</strong></span>}
            <Button variant="ghost" size="sm" onClick={onClose}>Close details</Button>
          </div>
          <details className="job-technical"><summary>Job details and timeline</summary>
          {job.description && <p className="text-sm text-muted">{job.description}</p>}
          <dl className="grid grid-cols-2 lg:grid-cols-4 gap-4 text-sm [overflow-wrap:anywhere]">
            <div className="col-span-2"><dt className="text-muted">Job ID</dt><dd className="break-all font-mono">{job.id}</dd></div>
            <div><dt className="text-muted">Status</dt><dd><StatusPill status={job.status} /></dd></div>
            <div><dt className="text-muted">Project</dt><dd>{job.project || "—"}</dd></div>
            {job.username && <div><dt className="text-muted">Owner</dt><dd>{job.username}</dd></div>}
            <div><dt className="text-muted">Environment</dt><dd>{job.environment ?? "Not recorded"}</dd></div>
            <div><dt className="text-muted">Started</dt><dd>{formatDate(job.startedAt)}</dd></div>
            <div><dt className="text-muted">Finished</dt><dd>{formatDate(job.finishedAt)}</dd></div>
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
            </div>
            <p className="text-sm text-muted">Bars count all log levels. <TriangleAlert size={14} className="inline" aria-hidden="true" /> marks stderr.</p>
          </section>}
          </details>
          <section aria-labelledby="job-log-heading">
            <div className="mb-2 flex flex-wrap items-end justify-between gap-3">
              <h3 id="job-log-heading" className="font-medium mr-auto">Recent logs</h3>
              {interval && <Button variant="ghost" size="sm" onClick={() => { setRange(null); setCopyStatus(""); }}>Show all times</Button>}
              <Select aria-label="Log level" value={level} onChange={(event) => { setLevel(event.target.value); setCopyStatus(""); }}>
                <option value="all">All levels</option><option value="info">Info</option><option value="stdout">Output</option><option value="stderr">Errors</option>
              </Select>
              <Button variant="ghost" disabled={!logs.length} onClick={async () => {
                try { await navigator.clipboard.writeText(logs.map((entry) => entry.at + " " + entry.level + " " + entry.message).join("\n")); setCopyStatus("Visible logs copied."); }
                catch { setCopyStatus("Copy failed. Select and copy the visible logs."); }
              }}>Copy visible logs</Button>
            </div>
            {copyStatus && <span role="status" className="text-sm text-muted">{copyStatus}</span>}
            {logs.length ? <ol className="activity-log">
              {logs.map((entry, index) => <li key={entry.at + index} className="px-3 py-2" data-level={entry.level}>
                <p className="text-xs">{formatDate(entry.at)} · {entry.level}</p>
                <pre className="whitespace-pre-wrap break-all text-xs">{entry.message}</pre>
              </li>)}
            </ol> : <p className="text-sm text-muted">{interval ? "No matching logs in this time range." : level === "all" ? "No logs recorded." : "No logs match this level."}</p>}
          </section>
        </div>
      )}
    </section>
  );
}

export default function JobsPage() {
  const { projectId } = useProjectScope();
  return <ScopedJobs key={projectId ?? "account"} />;
}

function ScopedJobs() {
  const { selectedProject, loading: projectLoading } = useProjectScope();
  const [jobs, setJobs] = useState<RelayJob[]>();
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const status = states.find(([value]) => value === searchParams.get("status"))?.[0] ?? "all";
  const query = searchParams.get("q") ?? "";
  const sort = searchParams.get("sort") === "oldest" ? "oldest" : "newest";
  const selectedId = searchParams.get("job");
  function setFilter(key: string, value: string) {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.delete("job");
      next.delete("view");
      if (value) next.set(key, value); else next.delete(key);
      return next;
    }, { replace: true });
  }
  function showJob(id?: string) {
    if (!id && location.state?.fromJobList) { navigate(-1); return; }
    const next = new URLSearchParams(searchParams);
    next.delete("view");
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
    (job.id + " " + job.kind + " " + job.kind.replaceAll("_", " ")).toLowerCase().includes(query.trim().toLowerCase()) &&
    sameJobProject(job, selectedProject),
  ).sort((a, b) => (sort === "oldest" ? 1 : -1) * a.startedAt.localeCompare(b.startedAt));
  // Keep one keyed row mounted while a running job leaves the filter or latest 100.
  const rows: { id: string; job?: RelayJob }[] = (visible ?? []).map(job => ({ id: job.id, job }));
  const position = useRef<{ id: string; index: number }>();
  const index = rows.findIndex(row => row.id === selectedId);
  useEffect(() => {
    if (!selectedId) position.current = undefined;
    else if (index >= 0) position.current = { id: selectedId, index };
  }, [selectedId, index]);
  if (selectedId && index < 0) {
    const slot = position.current?.id === selectedId ? position.current.index : 0;
    rows.splice(slot, 0, { id: selectedId, job: jobs?.find(job => job.id === selectedId && sameJobProject(job, selectedProject)) });
  }
  return (
    <section aria-label="Jobs">
      <div className="job-filters">
          <Field label="Job ID or tool"><Input value={query} onChange={(event) => setFilter("q", event.target.value)} /></Field>
          <Field label="Order"><Select value={sort} onChange={(event) => setFilter("sort", event.target.value)}><option value="newest">Newest first</option><option value="oldest">Oldest first</option></Select></Field>
          <Field label="Status"><Select value={status} onChange={(event) => setFilter("status", event.target.value)}>
            {states.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Select></Field>
          <Button variant="ghost" onClick={refresh} loading={refreshing}><RefreshCw size={16} aria-hidden="true" />Refresh</Button>
      </div>
      <p className="mb-3 text-sm text-muted">Latest 100 executions {selectedProject ? "in this project" : "across projects"}. Filters apply to these results.
        {lastSuccess && <> Last refreshed <time dateTime={lastSuccess}>{formatDate(lastSuccess)}</time>.</>}</p>
      {error && <ErrorState role="alert" className="mb-3" message="Could not refresh jobs" description={jobs ? "Retrying automatically. Previously loaded jobs are still shown." : "Retrying automatically."} onRetry={refresh} />}
      {!jobs && !error && <div role="status" aria-label="Loading jobs"><Skeleton className="h-24 w-full" /></div>}
      {visible && !rows.length && !error && <EmptyState title={status === "all" && !query ? "No jobs found" : "No jobs match these filters"}
        description={status === "all" && !query ? "Jobs appear here after an asynchronous operation in an MCP client." : "Try another job ID, tool or status."}
        action={status === "all" && !query ? undefined : <Button variant="ghost" onClick={() => setSearchParams((current) => {
          const next = new URLSearchParams(current); next.delete("status"); next.delete("q"); next.delete("view"); return next;
        }, { replace: true })}>Clear filters</Button>} />}
      {rows.length > 0 && (
        <ul className="activity-list">
          {rows.map(({ id, job }) => <li key={id} className="activity-entry">
            {job && <button type="button" className="activity-row" aria-expanded={selectedId === job.id}
              onClick={() => showJob(selectedId === job.id ? undefined : job.id)}>
              <span className="activity-row-mark"><Terminal size={17} aria-hidden="true" /></span>
              <span className="activity-row-copy"><strong>{job.kind.replaceAll("_", " ")}</strong>
                <span>{[job.project, job.environment, formatDate(job.startedAt)].filter(Boolean).join(" · ")}</span>
              </span>
              <StatusPill status={job.status} /><ChevronDown size={16} aria-hidden="true" />
            </button>}
            {selectedId === id && <JobDetail jobId={id} listReady={!!jobs} onClose={() => showJob()} />}
          </li>)}
        </ul>
      )}
    </section>
  );
}
