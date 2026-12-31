import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, ChevronRight, History, RefreshCw, Search, Settings2 } from "lucide-react";
import { Link } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { api } from "../api/client";
import type { MemoryItem, MemoryTopic, ProjectMemory, TopicHistory } from "../api/project-memory";
import { StandardPage } from "../components/knowledge/KnowledgeFrame";
import { PageTabs } from "../components/shell/PageTabs";
import { Badge, Button, Drawer, EmptyState, ErrorState, Input, PageHeader, Select, Skeleton } from "../components/ui";
import { useProjectScope } from "../context/ProjectScope";
import { ChangePanel, Conclusions, Sources } from "./ProjectMemoryReview";
import "./project-memory.css";

const reviewPath = "/knowledge/memory-submissions";
const date = (value: string) => new Date(value).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

function HistoryDrawer({ project, topic, onClose }: { project: number; topic: MemoryTopic; onClose: () => void }) {
  const [history, setHistory] = useState<TopicHistory>();
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    api.topicHistory(project, topic.id).then(value => { if (current) setHistory(value); })
      .catch(reason => { if (current) setError(reason.message); });
    return () => { current = false; };
  }, [project, topic.id]);
  return <Drawer open title={topic.name} description="Published versions" onClose={onClose} presentation="responsive">
    <div className="pm-content">
      {error ? <ErrorState message={error}/> : !history ? <Skeleton height={120}/> : <>
        {history.versions.map(version => <section key={version.revision} className="pm-section">
          <div className="pm-meta"><Badge>Revision {version.revision}</Badge>{date(version.createdAt)}</div>
          <p>{version.summary}</p>
          {version.reason && <p className="pm-note">Review note · {version.reason}</p>}
          <Conclusions items={version.items}/>
        </section>)}
        <Sources sources={history.sources}/>
      </>}
    </div>
  </Drawer>;
}

function matchesItem(item: MemoryItem, query: string) {
  return [item.title, item.statement, item.stage, item.environment, item.version, item.objective,
    item.rationale, item.applicability, item.recommendation, ...item.unknowns]
    .some(value => value?.toLowerCase().includes(query));
}

function Topics({ project, topics }: { project: number; topics: MemoryTopic[] }) {
  const [history, setHistory] = useState<MemoryTopic>();
  const [search, setSearch] = useState("");
  const [module, setModule] = useState("");
  const modules = [...new Set(topics.map(t => t.module).filter(Boolean))].sort();
  const query = search.trim().toLowerCase();
  const results = topics.filter(t => (!module || t.module === module) && (
    !query || [t.name, t.module, t.summary, ...t.aliases].some(v => v.toLowerCase().includes(query)) ||
    t.items.some(item => matchesItem(item, query))));
  if (!topics.length) return <EmptyState title="No confirmed topics yet"
    description="Ask your agent to record a project decision, a limitation or an open question with memory_capture. Approved topics will appear here."/>;
  return <>
    <div className="pm-filters">
      <label><Search size={16} aria-hidden="true"/>
        <Input type="search" aria-label="Search project memory" placeholder="Search topics, decisions and next steps"
          value={search} onChange={e => setSearch(e.target.value)}/>
      </label>
      {!!modules.length && <Select aria-label="Filter by module" value={module} onChange={e => setModule(e.target.value)}>
        <option value="">All modules</option>
        {modules.map(name => <option key={name}>{name}</option>)}
      </Select>}
    </div>
    {!results.length && <EmptyState title="No matching topics" description="Try a different phrase or module."/>}
    {!!results.length && <div className="pm-list">{results.map(t => {
      const open = new Set(t.items.flatMap(i => i.unknowns)).size;
      return <details key={t.id} className="pm-topic">
        <summary>
          <ChevronRight size={17} aria-hidden="true"/>
          <div>
            <div className="pm-meta">{t.module && <Badge tone="iris">{t.module}</Badge>}
              <span>Rev {t.revision} · {date(t.updatedAt)}</span>
              {!!open && <Badge tone="sun">{open} open {open === 1 ? "question" : "questions"}</Badge>}
            </div>
            <h2>{t.name}</h2>
            <p>{t.summary}</p>
          </div>
        </summary>
        <div className="pm-detail">
          <Conclusions items={t.items}/>
          <div className="pm-row"><span className="pm-note">{t.aliases.join(" · ")}</span>
            <Button variant="ghost" size="sm" onClick={() => setHistory(t)}><History size={15}/>History &amp; sources</Button>
          </div>
        </div>
      </details>;
    })}</div>}
    {history && <HistoryDrawer project={project} topic={history} onClose={() => setHistory(undefined)}/>}
  </>;
}

function Settings({ project, name, data, onClose, refresh }: {
  project: number; name: string; data: ProjectMemory; onClose: () => void; refresh: () => void;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function configure(enabled: boolean) {
    setBusy(true);
    setError("");
    try {
      await api.projectConsolidation(project, enabled);
      refresh();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to change project settings.");
      setBusy(false);
    }
  }
  return <Drawer open title="Memory consolidation" description={name} onClose={onClose} busy={busy} presentation="responsive">
    <div className="pm-content">
      <div className="pm-row"><strong>{data.model || "No model assigned"}</strong>
        <Link to="/knowledge/integrated/engines">Engine assignments</Link></div>
      {data.stale && <p>The model binding changed. Test and enable again to resume this project.</p>}
      {!data.ready && <p>Assign and test a Memory model before enabling this project.</p>}
      <p>Enabling runs a synthetic test, then sends new agent submissions and related confirmed conclusions to the assigned provider. Usage charges may apply.</p>
      <p>Each topic needs approval before publication. Existing drafts and automatic job extraction settings stay unchanged.</p>
      <p>When paused, confirmed topics stay available. New submissions go to individual review. Pending work is retained.</p>
      {error && <ErrorState message={error}/>}
      <div className="pm-meta">
        {(!data.enabled || data.stale) && <Button disabled={!data.ready} loading={busy} onClick={() => void configure(true)}>Test &amp; enable for this project</Button>}
        {data.enabled && <Button variant="ghost" disabled={busy} onClick={() => void configure(false)}>Pause consolidation</Button>}
      </div>
    </div>
  </Drawer>;
}

function Workspace({ project, name, review }: { project: number; name: string; review: boolean }) {
  const { user } = useAuth();
  const [data, setData] = useState<ProjectMemory>();
  const [error, setError] = useState("");
  const [settings, showSettings] = useState(false);
  const active = useRef<AbortController>();
  const refresh = useCallback(() => {
    active.current?.abort();
    const request = active.current = new AbortController();
    api.projectMemory(project, review, request.signal).then(value => {
      if (!request.signal.aborted) { setData(value); setError(""); }
    }).catch(reason => {
      if (!request.signal.aborted) { setData(undefined); setError(reason.message); }
    });
  }, [project, review]);
  useEffect(() => {
    refresh();
    return () => active.current?.abort();
  }, [refresh]);
  const changes = data?.changes ?? [];
  const enabled = !!(data?.enabled && data.ready && !data.stale);
  const pending = data?.progress?.pending ?? 0;
  const processing = enabled && data?.progress?.processing;
  useEffect(() => {
    if (!processing) return;
    const timer = window.setTimeout(refresh, 5000);
    return () => window.clearTimeout(timer);
  }, [refresh, data, processing]);
  if (error) return <ErrorState message={error} onRetry={refresh}/>;
  if (!data) return <Skeleton height={160}/>;
  const questions = new Set(data.topics.flatMap(t => t.items.flatMap(i => i.unknowns))).size;
  const goals = [...new Set(data.topics.flatMap(t => t.items.map(i => i.objective)).filter(Boolean))].slice(0, 3);
  return <>
    <PageHeader title={name} description={review ? "Check proposed changes against the current project decisions." :
      <>{data.topics.length} confirmed {data.topics.length === 1 ? "topic" : "topics"} · {questions} open {questions === 1 ? "question" : "questions"}</>}
      actions={<>
        {!review && !!data.progress?.total && <Link to={reviewPath} className="pm-link">{pending ? pending + " to review" : "View progress"} <ArrowRight size={15}/></Link>}
        <Button size="sm" variant="ghost" onClick={refresh} aria-label="Refresh memory"><RefreshCw size={15}/></Button>
        {user?.isAdmin && <Button size="sm" variant="ghost" onClick={() => showSettings(true)}><Settings2 size={15}/>Settings</Button>}
      </>}/>
    {user?.isAdmin && !enabled && <div className="pm-row pm-banner">
      <span>{data.enabled ? "Consolidation paused. Check the assigned model and project settings." :
        "Topic consolidation is off. New submissions go to individual review."}</span>
      <button onClick={() => showSettings(true)}>Configure</button>
    </div>}
    {!review && !!goals.length && <section className="pm-brief" aria-label="Recent project goals">
      <strong>Recent project goals</strong>
      {goals.map(goal => <p key={goal}>{goal}</p>)}
    </section>}
    {!review ? <Topics project={project} topics={data.topics}/> : !changes.length ?
      <EmptyState title={user?.isAdmin ? "No topic changes to review" : "An administrator reviews topic changes"}
        description={user?.isAdmin ? "New suggestions appear here, grouped by topic." : "You can browse confirmed topics and check your individual submissions."}/> :
      changes.map(change => <ChangePanel key={change.proposal ? change.changeId : change.topicId} change={change} project={project}
        current={data.topics.find(t => t.id === change.topicId)} enabled={enabled} refresh={refresh}/>)}
    {settings && user?.isAdmin && <Settings project={project} name={name} data={data} onClose={() => showSettings(false)} refresh={refresh}/>}
  </>;
}

export default function ProjectMemoryPage({ review }: { review: boolean }) {
  const { user } = useAuth();
  const { selectedProject, loading, error, refresh } = useProjectScope();
  return <StandardPage className="pm-content">
    <PageTabs section="memory" className="knowledge-local-tabs mb-6"/>
    {loading ? <Skeleton height={140}/> : error ? <ErrorState message={error} onRetry={refresh}/> :
      selectedProject ? <Workspace key={selectedProject.id + "-" + review} project={selectedProject.id} name={selectedProject.name} review={review}/> :
      <EmptyState title="No project selected" description="Choose a project to see its memory."/>}
    <footer className="pm-meta pm-footer">
      <Link to={"/knowledge/confirmed-memory" + (selectedProject ? "?projectId=" + selectedProject.id : "")}>All confirmed memories</Link>
      <Link to={reviewPath + "?source=submissions&status=pending"}>{user?.isAdmin ? "Individual review · all projects" : "My pending submissions"}</Link>
      {user?.isAdmin && <Link to="/knowledge/memory?view=activity">Processing &amp; records</Link>}
    </footer>
  </StandardPage>;
}
