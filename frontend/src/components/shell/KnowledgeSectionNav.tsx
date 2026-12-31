import { useAuth } from "../../context/AuthContext";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useEffect } from "react";
import { withKnowledgeScope } from "../../knowledge/integrated-search";
import { knowledgeNavigation, knowledgeRouteScope, manageHome, managePage } from "./navigation";

/** Section navigation for Knowledge stays in the content column so the global
 * sidebar remains stable while switching between Knowledge surfaces. */
export function KnowledgeSectionNav() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const { user } = useAuth();
  const current = managePage(pathname);
  const storageKey = "relay.knowledge.manage." + user?.id;
  const admin = Boolean(user?.isAdmin);
  let last: string | null = null;
  try { last = sessionStorage.getItem(storageKey); } catch { /* private session */ }
  useEffect(() => {
    if (current && (admin || !current.adminOnly)) {
      try { sessionStorage.setItem(storageKey, current.path); } catch { /* optional */ }
    }
  }, [admin, storageKey, current]);
  const params = new URLSearchParams(search);
  const scope = knowledgeRouteScope(params);
  const home = current && (admin || !current.adminOnly) ? pathname + search : withKnowledgeScope(manageHome(admin, last), scope);
  const visible = knowledgeNavigation.map(item => {
    if (item.label === "Manage") return { ...item, path: home };
    if (item.path === "/knowledge/wiki") return { ...item, path: withKnowledgeScope(item.path, scope) };
    return item;
  });
  return (
    <nav className="knowledge-section-nav" aria-label="Knowledge sections">
      <div className="knowledge-section-nav-inner">
        <span className="knowledge-section-nav-label">Knowledge</span>
        <select className="compact-nav" aria-label="Knowledge section"
          value={visible.find(item => item.matches(pathname))?.path ?? ""}
          onChange={e => navigate(e.target.value)}>
          {visible.map(item => <option key={item.path} value={item.path}>{item.label}</option>)}
        </select>
        <div className="knowledge-section-nav-links">
          {visible.map(({ label, path, matches }) => {
            const active = matches(pathname);
            return (
              <Link key={path} to={path} aria-current={active ? "page" : undefined}>
                {label}
              </Link>
            );
          })}
        </div>
      </div>
    </nav>
  );
}

export default KnowledgeSectionNav;
