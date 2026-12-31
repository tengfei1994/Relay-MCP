import { BookOpen, X, CircleCheck, CircleAlert, CircleDashed, WifiOff, Menu } from "lucide-react";
import { knowledgeRouteScope, managePage } from "./navigation";
import { Link, useLocation, useMatch } from "react-router-dom";
import { useRelayHealth, healthLabels } from "../../context/RelayHealth";
import { useProjectScope } from "../../context/ProjectScope";
import { Combobox } from "../ui";
import { ProjectPicker } from "./ProjectPicker";
import { CommandPalette } from "./CommandPalette";
import { UserMenu } from "./UserMenu";

export function TopBar({ openNavigation }: { openNavigation: () => void }) {
  const { projects, projectId, setProjectId, loading, error } = useProjectScope();
  const projectsPage = useMatch("/projects");
  const { pathname, search } = useLocation();
  const management = managePage(pathname);
  const wiki = useMatch("/knowledge/wiki");
  const wikiScope = wiki ? knowledgeRouteScope(new URLSearchParams(search)) : undefined;
  const showPicker = !management && !wiki && pathname !== "/servers";
  const health = useRelayHealth();
  const HealthIcon = { healthy: CircleCheck, degraded: CircleAlert, offline: WifiOff, checking: CircleDashed }[health];
  const projectLabel = (project: typeof projects[number]) => projects.filter((other) => other.name === project.name).length > 1
    ? `${project.name} · ${project.ownerUsername ?? `#${project.id}`}` : project.name;

  const wikiProject = projects.find(project => String(project.id) === wikiScope?.projectId);
  const wikiLabel = wikiScope?.projectId
    ? [wikiProject ? projectLabel(wikiProject) : "Project " + wikiScope.projectId, wikiScope.environment].filter(Boolean).join(" · ")
    : "Global Wiki";

  return (
    <header className="shell-topbar" data-projects={Boolean(projectsPage || !showPicker)}>
      <button className="shell-icon-button shell-menu-button" type="button" onClick={openNavigation}
        aria-label="Open navigation" title="Open navigation" aria-haspopup="dialog" aria-controls="shell-mobile-navigation">
        <Menu size={20} aria-hidden="true" />
      </button>
      {wiki && <div className="flex min-w-0 items-center gap-2 text-sm font-medium" title={wikiLabel}>
        <BookOpen className="hidden shrink-0 sm:block" size={17} aria-hidden="true"/>
        <span className="truncate">{wikiLabel}</span>
        {wikiScope?.projectId && <Link to="/knowledge/wiki" className="shell-icon-button shrink-0" aria-label="Open global Wiki" title="Open global Wiki"><X size={16}/></Link>}
      </div>}
      {showPicker && <ProjectPicker />}
      {showPicker && !projectsPage && (projects.length >= 8 ? <div className="shell-project-field shell-project-search">
        <Combobox label="Project" value={String(projectId ?? "")}
          options={projects.map((project) => ({ value: String(project.id), label: projectLabel(project) }))}
          onChange={(value) => setProjectId(Number(value))} />
      </div> : <label className="shell-project-field">
        <span>Project</span>
        <select aria-label="Project" value={projectId ?? ""} disabled={!projects.length}
          onChange={(event) => setProjectId(Number(event.target.value))}>
          {!projects.length && <option value="">{loading ? "Loading…" : error ? "Unavailable" : "No projects"}</option>}
          {projects.map((project) => <option key={project.id} value={project.id}>{projectLabel(project)}</option>)}
        </select>
      </label>)}
      <div className="shell-topbar-right">
        <CommandPalette />
        <span className="shell-connection-state" data-health={health} role="status" title={"Relay API · " + healthLabels[health]}>
          <i aria-hidden="true" /><HealthIcon size={16} aria-hidden="true" /><span>{healthLabels[health]}</span>
        </span>
        <UserMenu />
      </div>
    </header>
  );
}
export default TopBar;
