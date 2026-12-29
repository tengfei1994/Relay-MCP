import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Loader2, Pause, Play, RefreshCw, Workflow } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { useAuth } from "../App";
import { api } from "../api/client";
import { Badge, formatDate, StatePanel, StatusBadge } from "../components/KnowledgePrimitives";
import { PageTabs } from "../components/shell/PageTabs";
import { StandardPage } from "../components/knowledge/KnowledgeFrame";
import { withKnowledgeScope } from "../knowledge/integrated-search";
import { WikiCleanup } from "../components/knowledge/WikiCleanup";

interface Article {
  topicGroupId: string;
  title: string;
  pageId?: string;
  failure?: string;
  canRetry?: boolean;
}
interface Job {
  id: string;
  status: string;
  controlState: string;
  triggerKind: string;
  processed: number;
  total: number;
  skipped: number;
  generated: number;
  failures: number;
  percent: number;
  updatedAt?: string;
  startedAt?: string;
  article?: Article;
}
interface JobView {
  jobs: Job[];
  activeJobs: Job[];
  focusedJob?: Job;
  jobsPage: { total: number };
}
interface Topic {
  topicGroupId: string;
  title: string;
  generatedPageId?: string;
  memberCount: number;
  outlinePath?: string[];
  sourceCount: number;
  imageCount: number;
  solution?: string;
  module?: string;
  generationStatus: string;
  protected: boolean;
  needsUpdate: boolean;
  migrationPending: boolean;
  attemptCount: number;
  lastError?: string;
  updatedAt?: string;
}
interface TopicView {
  topicsPage: { total: number };
  topics: Topic[];
  summary: { generated: number; changed: number; protected: number };
}

const JOB_LIMIT = 20;
const TOPIC_LIMIT = 25;
const errorText = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;
const pending = (job: Job) => job.status === "queued" || job.status === "running";
const statusOf = (job: Job) => pending(job) && job.controlState !== "active" ? job.controlState
  : job.status === "succeeded" && job.skipped === job.total ? "unchanged" : job.status;

function ArticleStatus({ job }: { job: Job }) {
  const state = statusOf(job);
  if (state === "running") {
    const seconds = job.startedAt ? Math.floor((Date.now() - Date.parse(job.startedAt)) / 1000) : 0;
    return <span className="inline-flex items-center gap-2 text-sm text-muted">
      <Loader2 size={15} className="animate-spin" /> Generating{seconds && seconds > 0 ? ` · ${seconds}s` : ""}
    </span>;
  }
  return <StatusBadge value={state} />;
}

function Pagination({ offset, count, total, limit, label, change }: {
  offset: number; count: number; total: number; limit: number; label: string; change: (offset: number) => void;
}) {
  return <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4 text-xs text-muted">
    <span>{count ? (offset + 1).toLocaleString() : 0}–{(offset + count).toLocaleString()} of {total.toLocaleString()} {label}</span>
    <div className="flex gap-2">
      <button type="button" className="ui-button ui-button-ghost ui-button-sm" disabled={offset <= 0} onClick={() => change(Math.max(0, offset - limit))}>Previous</button>
      <button type="button" className="ui-button ui-button-ghost ui-button-sm" disabled={offset + count >= total} onClick={() => change(offset + limit)}>Next</button>
    </div>
  </div>;
}

export default function KnowledgeWikiGeneration() {
  const [params, setParams] = useSearchParams();
  const { user } = useAuth();
  const isAdmin = Boolean(user?.isAdmin);
  const projectId = params.get("projectId") || undefined, environment = params.get("environment") || undefined;
  const jobId = params.get("jobId") || undefined;
  const scope = useMemo(() => ({ projectId, environment }), [projectId, environment]);
  const [generation, setGeneration] = useState<JobView>();
  const [preview, setPreview] = useState<TopicView>();
  const [busy, setBusy] = useState<string>();
  const [controlBusy, setControlBusy] = useState<Record<string, boolean>>({});
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");
  const [notice, setNotice] = useState("");
  const [jobOffset, setJobOffset] = useState(0);
  const [topicOffset, setTopicOffset] = useState<number>();
  const [refreshKey, setRefreshKey] = useState(0);
  const [previewKey, setPreviewKey] = useState(0);
  const [loadingTopics, setLoadingTopics] = useState(false);
  const feedback = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setGeneration(undefined); setPreview(undefined); setTopicOffset(undefined);
    setJobOffset(0); setError(""); setNotice(""); setPollError("");
  }, [scope]);

  // Keep live job polling independent of the full, on-demand source inventory.
  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const value = await api.knowledgeWikiGeneration({ ...scope, jobId, limit: JOB_LIMIT, offset: jobOffset, view: "jobs" }) as JobView;
        if (cancelled) return;
        setGeneration(value); setPollError("");
        if (jobId && value.focusedJob?.id === jobId) setNotice(current => current.startsWith("Queued “") ? "" : current);
        if (value.activeJobs.some(job => job.controlState !== "paused")) timer = window.setTimeout(poll, 2_500);
      } catch (err) {
        if (!cancelled) { setPollError(errorText(err, "Unable to refresh Wiki generation jobs")); timer = window.setTimeout(poll, 5_000); }
      }
    };
    void poll();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [isAdmin, scope, jobId, jobOffset, refreshKey]);

  const activeJobs = generation?.activeJobs ?? [];
  const running = activeJobs.filter(job => job.controlState !== "paused");
  const paused = activeJobs.length - running.length;
  const focused = generation?.focusedJob;
  const article = focused?.article;
  const jobs = generation?.jobs ?? [];
  const lastRunning = useRef(new Set<string>());
  useEffect(() => {
    const active = new Set((generation?.activeJobs ?? []).filter(job => job.controlState !== "paused").map(job => job.id));
    if ([...lastRunning.current].some(id => !active.has(id))) setPreviewKey(key => key + 1);
    lastRunning.current = active;
  }, [generation]);

  useEffect(() => {
    if (!isAdmin || topicOffset === undefined) return;
    let cancelled = false;
    setLoadingTopics(true);
    api.knowledgeWikiGeneration({ ...scope, view: "topics", topicLimit: TOPIC_LIMIT, topicOffset })
      .then(value => { if (!cancelled) setPreview(value as TopicView); })
      .catch(err => { if (!cancelled) setError(errorText(err, "Unable to load topics")); })
      .finally(() => { if (!cancelled) setLoadingTopics(false); });
    return () => { cancelled = true; };
  }, [isAdmin, scope, topicOffset, previewKey]);

  const refresh = () => { setError(""); setRefreshKey(key => key + 1); setPreviewKey(key => key + 1); };
  const selectJob = (id: string) => {
    const next = new URLSearchParams(params);
    next.set("jobId", id);
    setParams(next, { replace: true });
    feedback.current?.scrollIntoView({ block: "start" });
  };
  const start = async (selected?: Article) => {
    if (busy || (selected && !selected.topicGroupId.trim())) return;
    setBusy(selected?.topicGroupId ?? "bulk"); setError(""); setNotice("");
    if (selected) {
      setNotice(`Queueing “${selected.title}”…`);
      feedback.current?.scrollIntoView({ block: "start" });
    }
    try {
      const response = await api.knowledgeWikiGenerationStart({
        ...scope, retryFailed: true, ...(selected ? { topicGroupIds: [selected.topicGroupId] } : {}),
      }) as { job?: Job; queued: number; skipped: number; total: number };
      setJobOffset(0);
      if (selected && response.job && response.queued) {
        lastRunning.current.add(response.job.id);
        selectJob(response.job.id);
        setNotice(`Queued “${selected.title}”.`);
        return;
      } else if (selected) {
        setError(`“${selected.title}” was not queued. Check whether the article is up to date, protected or no longer available.`);
        setNotice(""); setPreviewKey(key => key + 1);
      } else {
        setNotice(`Queued ${response.queued.toLocaleString()} of ${response.total.toLocaleString()} Wiki topics. Skipped ${response.skipped.toLocaleString()}.`);
      }
      setRefreshKey(key => key + 1);
    } catch (err) {
      setNotice(""); setError((selected ? `“${selected.title}” · ` : "") + errorText(err, "Unable to start Wiki generation"));
      setRefreshKey(key => key + 1);
    } finally { setBusy(undefined); }
  };

  const control = async (job: Job) => {
    const { id, controlState } = job;
    const action = controlState === "paused" ? "resume" : "pause";
    if (!id || controlBusy[id] || (controlState !== "active" && controlState !== "paused")) return;
    setControlBusy(current => ({ ...current, [id]: true })); setError("");
    try { await api.knowledgeWikiGenerationControl(id, action); setRefreshKey(key => key + 1); }
    catch (err) { setError(errorText(err, `Unable to ${action} Wiki generation`)); }
    finally { setControlBusy(current => ({ ...current, [id]: false })); }
  };
  const pageLink = (id: string) => withKnowledgeScope("/knowledge/wiki?wikiPage=" + encodeURIComponent(id), scope);
  if (!isAdmin || !generation) return <StandardPage className="knowledge-operations-page">
    <PageTabs section="operations" className="knowledge-local-tabs mb-6" />
    {!isAdmin ? <StatePanel state="error" message="Administrator permission is required." />
      : pollError ? <StatePanel state="error" message={pollError} onRetry={refresh} />
      : <StatePanel state="loading" message="Loading Wiki generation jobs…" />}
  </StandardPage>;

  return <StandardPage className="knowledge-operations-page">
    <div className="app-page-toolbar">
      <PageTabs section="operations" className="knowledge-local-tabs" />
      <div className="flex flex-wrap gap-2">
        <button type="button" className="ui-button ui-button-ghost ui-button-sm" onClick={refresh}><RefreshCw size={14} /> Refresh</button>
        <button type="button" className="ui-button ui-button-primary ui-button-sm" disabled={!!busy} onClick={() => void start()}>
          <Workflow size={14} /> {busy === "bulk" ? "Queueing…" : "Generate new and changed topics"}
        </button>
      </div>
    </div>
    <div ref={feedback} className="scroll-mt-20" aria-live="polite">
      {(error || pollError) && <p role="alert" className="mb-5 rounded-field border border-coral/40 bg-coral/10 p-3 text-sm text-coral">{error || pollError}</p>}
      {notice && <p className="mb-5 rounded-field border border-mint/40 bg-mint/10 p-3 text-sm text-fg">{notice}</p>}
      {focused && article && <section className="glass mb-5 flex flex-wrap items-center justify-between gap-4 p-5" aria-label="Article update">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-sm text-muted">{jobId ? "Selected article update" : "Latest article update"}</span>
            <ArticleStatus job={focused} />
          </div>
          <h2 className="break-words font-display text-xl font-semibold text-fg">{article.title}</h2>
          {article.failure && <p className="text-sm text-coral">{article.failure}</p>}
          <p className="text-xs text-muted">Job …{focused.id.slice(-10)} · {formatDate(focused.updatedAt)}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {article.pageId && <Link className="ui-button ui-button-ghost ui-button-sm" to={pageLink(article.pageId)}>
            {focused.status === "succeeded" ? "Open article" : "Open current article"} <ArrowUpRight size={14} />
          </Link>}
          {article.canRetry && !activeJobs.some(job => job.article?.topicGroupId === article.topicGroupId) &&
            <button type="button" className="ui-button ui-button-primary ui-button-sm" disabled={!!busy} onClick={() => void start(article)}>
              <RefreshCw size={14} /> Retry this article
            </button>}
        </div>
      </section>}
    </div>
    <section className="glass grid grid-cols-2 divide-x divide-y divide-white/10 md:grid-cols-4 md:divide-y-0" aria-label="Wiki generation summary">
      {[{ label: "Active jobs", value: running.length }, { label: "Paused jobs", value: paused },
        { label: "Generated articles", value: preview?.summary.generated }, { label: "Article plans", value: preview?.topicsPage.total }].map(item =>
        <div key={item.label} className="min-w-0 px-5 py-4">
          <p className="text-[13px] text-muted">{item.label}</p>
          <p className="mt-2 font-display text-2xl font-semibold text-fg">{item.value?.toLocaleString() ?? "—"}</p>
        </div>)}
    </section>
    <WikiCleanup key={JSON.stringify(scope)} scope={scope} />
    <section className="glass mt-6 min-w-0 p-5" aria-label="Wiki topic generation markers">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="font-display text-[22px] font-semibold text-fg">Topic generation markers</h2>
          <p className="mt-1 max-w-[75ch] text-sm text-muted">Preview the sources and images for each article. Update one article here or use the toolbar to run all new, changed and failed topics.</p>
        </div>
        {!preview ? <button type="button" disabled={loadingTopics} className="ui-button ui-button-ghost ui-button-sm" onClick={() => { setTopicOffset(0); setPreviewKey(key => key + 1); }}>
          {loadingTopics ? "Loading topics…" : "Preview topics"}
        </button> : <Badge tone="blue">{loadingTopics ? "Refreshing…" : `${preview.summary.changed.toLocaleString()} changed · ${preview.summary.protected.toLocaleString()} protected`}</Badge>}
      </div>
      {preview && (preview.topics.length === 0 ? <p className="mt-5 text-sm text-muted">No topics are available in this scope.</p> :
        <div className="mt-5 overflow-x-auto" aria-busy={loadingTopics}><table className="w-full min-w-[760px] text-left text-sm">
          <thead className="border-b border-line text-xs uppercase tracking-[0.12em] text-muted"><tr>
            {["Topic", "Classification", "Status", "Attempts", "Updated", "Action"].map(label => <th key={label} className="px-3 py-3">{label}</th>)}
          </tr></thead>
          <tbody className="divide-y divide-line">{preview.topics.map(topic => {
            const { topicGroupId, generatedPageId } = topic;
            const title = topic.title?.trim() || topicGroupId;
            const active = activeJobs.find(job => job.article?.topicGroupId === topicGroupId);
            const status = active ? statusOf(active) : topic.generationStatus;
            const canStart = !topic.protected && (status === "not_started" || status === "failed" || (status === "succeeded" && topic.needsUpdate));
            return <tr key={topicGroupId}>
              <td className="max-w-[360px] px-3 py-3">
                <div className="break-words font-medium text-fg">{generatedPageId
                  ? <Link className="hover:underline" to={pageLink(generatedPageId)}>{title} <ArrowUpRight size={13} className="inline" /></Link>
                  : title}</div>
                {topic.outlinePath?.length ? <div className="mt-1 break-words text-xs text-muted">{topic.outlinePath.join(" › ")}</div> : null}
                <div className="mt-1 text-xs text-muted">{topic.memberCount} groups · {topic.sourceCount} sources · {topic.imageCount} images</div>
              </td>
              <td className="px-3 py-3 text-muted">{[topic.solution, topic.module].filter(Boolean).join(" / ") || "Unassigned"}</td>
              <td className="px-3 py-3">
                {topic.protected ? <Badge tone="blue">Protected</Badge>
                  : topic.needsUpdate && status === "succeeded" ? <Badge tone="amber">Update available</Badge>
                  : topic.migrationPending && status === "not_started" ? <Badge tone="amber">Ready to merge</Badge> : <StatusBadge value={status} />}
                {status === "failed" && <div className="mt-1 max-w-xs text-xs text-muted">{topic.lastError}</div>}
              </td>
              <td className="px-3 py-3 text-muted">{topic.attemptCount.toLocaleString()}</td>
              <td className="whitespace-nowrap px-3 py-3 text-muted">{formatDate(topic.updatedAt)}</td>
              <td className="px-3 py-3">{canStart && <button className="ui-button ui-button-ghost ui-button-sm" type="button"
                disabled={!!busy || loadingTopics} onClick={() => void start({ topicGroupId, title })}>
                {busy === topicGroupId ? "Queueing…" : status === "failed" ? "Retry" : topic.needsUpdate ? "Update" : "Generate"}
              </button>}</td>
            </tr>;
          })}</tbody>
        </table></div>)}
      {preview && <Pagination offset={topicOffset ?? 0} count={preview.topics.length} total={preview.topicsPage.total} label="topics" limit={TOPIC_LIMIT} change={setTopicOffset} />}
    </section>
    <section className="glass mt-6 p-5" aria-label="Wiki generation jobs">
      <h2 className="font-display text-[22px] font-semibold text-fg">Generation jobs</h2>
      <p className="mt-1 text-sm text-muted">Active jobs appear first. Select an article to see its update details. Edited, published and deprecated pages are protected.</p>
      {!jobs.length && <p className="mt-6 text-sm text-muted">No recent Wiki generation jobs.</p>}
      <div className="mt-4 divide-y divide-line">{jobs.map(job => {
        const { id, article: entry, controlState } = job;
        const manual = job.triggerKind === "manual", isPaused = controlState === "paused";
        return <article key={id} className="py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Badge tone={manual ? "purple" : "blue"}>{manual ? "Manual" : "Automatic"}</Badge>
              {entry ? <button type="button" className="break-words text-left font-medium text-fg hover:underline" onClick={() => selectJob(id)}>{entry.title}</button>
                : <span className="font-medium text-fg">{job.total.toLocaleString()} {job.total === 1 ? "topic" : "topics"}</span>}
              <span className="font-mono text-xs text-muted" title={id}>…{id.slice(-10)}</span>
            </div>
            <div className="flex items-center gap-3">
              <ArticleStatus job={job} />
              {pending(job) && (isPaused || controlState === "active") &&
                <button type="button" className="ui-button ui-button-ghost ui-button-sm" disabled={controlBusy[id]} onClick={() => void control(job)}>
                  {isPaused ? <Play size={13} /> : <Pause size={13} />}{controlBusy[id] ? "Saving…" : isPaused ? "Resume" : "Pause"}
                </button>}
            </div>
          </div>
          {!entry && pending(job) && <div className="mt-3 h-2 overflow-hidden rounded-full bg-white/10" role="progressbar" aria-label="Wiki generation" aria-valuemin={0} aria-valuemax={100} aria-valuenow={job.percent}>
            <div className="h-full rounded-full bg-iris transition-[width] duration-300" style={{ width: `${job.percent}%` }} />
          </div>}
          <div className="mt-2 text-xs text-muted">
            {!entry && <span>{job.processed.toLocaleString()} / {job.total.toLocaleString()} processed ({job.percent}%) · {job.generated.toLocaleString()} generated · {job.skipped.toLocaleString()} skipped · {job.failures.toLocaleString()} failed · </span>}
            {entry?.failure && <span className="text-coral">{entry.failure} </span>} {formatDate(job.updatedAt)}
          </div>
          {controlState === "pause_requested" && <p className="mt-2 text-xs text-sun">The current batch will finish before pausing.</p>}
        </article>;
      })}</div>
      <Pagination offset={jobOffset} count={jobs.length} total={generation.jobsPage.total} limit={JOB_LIMIT} label="jobs" change={setJobOffset} />
    </section>
  </StandardPage>;
}
