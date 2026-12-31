import { withKnowledgeScope, type KnowledgeScope } from "../../knowledge/integrated-search";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../../context/AuthContext";
import { pageTabNavigation, matchesPath } from "./navigation";

export type PageTabSection = keyof typeof pageTabNavigation;
export interface PageTab {
  label: string;
  path: string;
  end?: boolean;
  adminOnly?: boolean;
  matches?: (pathname: string) => boolean;
}

export interface PageTabsProps {
  section?: PageTabSection;
  scope?: KnowledgeScope;
  items?: readonly PageTab[];
  className?: string;
}

export function PageTabs({ section, scope, items, className = "" }: PageTabsProps) {
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const tabs: readonly PageTab[] = items ?? (section ? pageTabNavigation[section] : []);
  const visibleTabs = tabs.filter((tab) => !tab.adminOnly || Boolean(user?.isAdmin));
  if (visibleTabs.length === 0) return null;
  const selected = visibleTabs.find(tab => matchesPath(location.pathname, tab.path, true));
  const destination = (path: string) => scope ? withKnowledgeScope(path, scope) : path;
  return (
    <nav className={`shell-page-tabs ${className}`.trim()} aria-label="Page navigation">
      <select className="compact-nav" aria-label="Current page" value={selected?.path ?? ""}
        onChange={event => navigate(destination(event.target.value))}>
        {!selected && <option value="" disabled>Historical records</option>}
        {visibleTabs.map(tab => <option key={tab.path} value={tab.path}>{tab.label}</option>)}
      </select>
      {visibleTabs.map((tab) => {
        const active = tab.matches?.(location.pathname)
          ?? matchesPath(location.pathname, tab.path, tab.end);
        return (
          <NavLink
            key={tab.path}
            to={destination(tab.path)}
            end={tab.end}
            className={`shell-page-tab${active ? " active" : ""}`}
            aria-current={active ? "page" : undefined}
          >
            {tab.label}
          </NavLink>
        );
      })}
    </nav>
  );
}
export default PageTabs;
