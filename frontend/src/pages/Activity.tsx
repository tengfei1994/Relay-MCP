import { lazy, useEffect, useMemo, useState } from "react";
import { Activity as ActivityIcon, CheckCircle2, ChevronDown, CircleDot, ListChecks, MessagesSquare } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { activityView } from "../lib/consoleRoute";
import { api } from "../api/client";
import { useProjectScope } from "../context/ProjectScope";
import { AppPageFrame } from "../components/shell/AppPageFrame";
import { EmptyState, ErrorState, PageHeader, Skeleton, StatusPill } from "../components/ui";
import "./activity.css";

type JsonRecord = Record<string, unknown>;
type ActivitySession = {
  id: string;
  projectId: string;
  environment?: string;
  status: string;
  intent: JsonRecord;
  summary?: string;
  unknowns: string[];
  acceptanceResults: Record<string, boolean | string>;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
};

const record = (value: unknown): JsonRecord => typeof value === "object" && value !== null ? value as JsonRecord : {};
const text = (value: unknown, fallback = "—") => typeof value === "string" && value.trim() ? value : fallback;
const list = (value: unknown): JsonRecord[] => Array.isArray(value) ? value.filter((item): item is JsonRecord => typeof item === "object" && item !== null) : [];
const sessionFrom = (value: unknown): ActivitySession | null => {
  const row = record(value);
  if (typeof row.id !== "string" || typeof row.projectId !== "string" || typeof row.status !== "string") return null;
  return {
    id: row.id,
    projectId: row.projectId,
    environment: typeof row.environment === "string" ? row.environment : undefined,
    status: row.status,
    intent: record(row.intent),
    summary: typeof row.summary === "string" ? row.summary : undefined,
    unknowns: Array.isArray(row.unknowns) ? row.unknowns.map(String) : [],
    acceptanceResults: record(row.acceptanceResults) as Record<string, boolean | string>,
    createdAt: text(row.createdAt, ""),
    updatedAt: text(row.updatedAt, ""),
    closedAt: typeof row.closedAt === "string" ? row.closedAt : undefined,
  };
};
const formatDate = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
};
const statusTone = (status: string) => status === "completed" ? "completed" : ["abandoned"].includes(status) ? "abandoned" : "active";
const Jobs = lazy(() => import("./Jobs"));

export default function ActivityPage() {
  const { search } = useLocation();
  const view = activityView(search);
  const jobs = view === "jobs";
  const params = new URLSearchParams(search);
  params.delete("job");
  params.delete("view");
  const jobQuery = params.toString();
  params.set("view", "sessions");

  return (
    <AppPageFrame className="activity-hub">
      <PageHeader title="Activity" actions={<nav className="activity-switch" aria-label="Activity views">
        <Link to={{ pathname: "/activity", search: jobQuery }} aria-current={jobs ? "page" : undefined}><ListChecks size={17} />Jobs</Link>
        <Link to={{ pathname: "/activity", search: params.toString() }} aria-current={!jobs ? "page" : undefined}><MessagesSquare size={17} />Sessions</Link>
      </nav>} />
      <div className="activity-surface">{jobs ? <Jobs /> : <ActivityHistory />}</div>
    </AppPageFrame>
  );
}

function ActivityHistory() {
  const { selectedProject, loading: projectLoading } = useProjectScope();
  const [sessions, setSessions] = useState<ActivitySession[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [filter, setFilter] = useState<"all" | "active" | "completed">("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    api.knowledgeSessions(100)
      .then((result) => {
        if (!active) return;
        setSessions(list(result.sessions).map(sessionFrom).filter((item): item is ActivitySession => Boolean(item)));
      })
      .catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : "Unable to load activity"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [attempt]);

  const scopedSessions = useMemo(() => sessions.filter((session) => !selectedProject || session.projectId === String(selectedProject.id)), [selectedProject, sessions]);
  const visibleSessions = useMemo(() => scopedSessions.filter((session) => filter === "all" || (filter === "completed" ? session.status === "completed" : session.status !== "completed" && session.status !== "abandoned")), [filter, scopedSessions]);

  const projectLabel = selectedProject?.name ?? (projectLoading ? "Loading project…" : "All projects");

  return (
    <div className="activity-page">
      <div className="activity-toolbar">
        <p className="text-sm text-muted">Work objectives, progress and acceptance checks</p>
        <div className="activity-filters" role="group" aria-label="Activity filter">
          {(["all", "active", "completed"] as const).map(value =>
            <button key={value} type="button" onClick={() => setFilter(value)} aria-pressed={filter === value} className={filter === value ? "active" : ""}>
              {value === "all" ? "All sessions" : value === "active" ? "Active" : "Completed"}
            </button>)}
        </div>
      </div>

      {error ? <ErrorState message={error} onRetry={() => setAttempt(n => n + 1)} /> :
        <section aria-label="Work session history">
          {loading || projectLoading ? <div className="activity-skeleton">
            <Skeleton className="h-14 w-full" /><Skeleton className="h-14 w-full" /><Skeleton className="h-14 w-full" />
          </div> : !visibleSessions.length ? <EmptyState
            title={scopedSessions.length ? "No matching sessions" : "No sessions yet"}
            description={scopedSessions.length ? "Choose another filter to see more sessions." : "Work sessions will appear here when a run is opened."}
          /> : <div className="activity-list">{visibleSessions.map((session) => {
            const selected = selectedId === session.id ? session : undefined;
            const intent = record(session.intent);
            const objective = text(intent.objective, "Untitled work session");
            const outcome = text(intent.desiredOutcome, "");
            return <div key={session.id} className="activity-entry">
              <button type="button" aria-expanded={!!selected} className="activity-row" onClick={() => setSelectedId(selected ? undefined : session.id)}>
                <span className={"activity-row-mark " + statusTone(session.status)} aria-hidden="true">
                  {session.status === "completed" ? <CheckCircle2 size={16}/> : session.status === "abandoned" ? <CircleDot size={16}/> : <ActivityIcon size={16}/>}
                </span>
                <span className="activity-row-copy"><strong>{objective}</strong>
                  <span>{[text(intent.phase, "Phase unknown"), session.environment, formatDate(session.updatedAt)].filter(Boolean).join(" · ")}</span>
                </span>
                <StatusPill status={session.status}/><ChevronDown size={16} aria-hidden="true"/>
              </button>
              {selected && <aside className="activity-detail" aria-label="Selected session">
                {outcome && outcome !== objective && <><h3>Desired outcome</h3><p>{outcome}</p></>}
                {selected.summary && selected.summary !== outcome && selected.summary !== objective &&
                  <><h3>Summary</h3><p>{selected.summary}</p></>}
                <dl className="activity-detail-grid">
                  <div><dt>Project</dt><dd>{projectLabel}</dd></div>
                  <div><dt>Phase</dt><dd>{text(intent.phase)}</dd></div>
                  <div><dt>Risk</dt><dd>{text(intent.risk)}</dd></div>
                  <div><dt>Opened</dt><dd>{formatDate(selected.createdAt)}</dd></div>
                </dl>
                {Array.isArray(intent.actions) && intent.actions.length > 0 && <>
                  <h3>Actions</h3><p>{intent.actions.map(String).join(" → ")}</p>
                </>}
                <h3>Acceptance checks</h3>
                {Object.keys(selected.acceptanceResults).length ? <ul>{Object.entries(selected.acceptanceResults).map(([key, value]) =>
                  <li key={key}>
                    {value === true ? <CheckCircle2 aria-label="Passed" size={16} className="text-positive"/> :
                      <CircleDot aria-label={value === false ? "Not passed" : "Result"} size={16}/>}
                    {key}{typeof value === "string" && <strong>{value}</strong>}
                  </li>)}</ul> : <p>No acceptance results recorded.</p>}
              </aside>}
            </div>;
          })}</div>}
        </section>}
    </div>
  );
}
