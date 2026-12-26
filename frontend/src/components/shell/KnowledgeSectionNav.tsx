import { useAuth } from "../../App";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { knowledgeNavigation } from "./navigation";

/** Section navigation for Knowledge stays in the content column so the global
 * sidebar remains stable while switching between Knowledge surfaces. */
export function KnowledgeSectionNav() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { user } = useAuth();
  const visible = knowledgeNavigation.filter(item => !item.adminOnly || user?.isAdmin || item.matches(pathname));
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
