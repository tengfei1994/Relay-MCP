import { useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { Activity, BookOpen, Boxes, ChevronDown, Inbox, Layers3, LockKeyhole, Menu, Plug, ShieldCheck, Workflow } from "lucide-react";
import { useAuth } from "../../context/AuthContext";
import { knowledgeRouteScope, managePage, managePages } from "../shell/navigation";
import { Dialog } from "../ui";
import { withKnowledgeScope } from "../../knowledge/integrated-search";
import { StandardPage } from "./KnowledgeFrame";
import "./manage.css";

const icons = { capture: Activity, ingest: Inbox, index: Layers3, "wiki-generation": BookOpen,
  gates: ShieldCheck, providers: Plug, models: Boxes, engines: Workflow };

export function useManageLink() {
  const scope = knowledgeRouteScope(new URLSearchParams(useLocation().search));
  return (path: string) => withKnowledgeScope(path, scope);
}

export function ManageFrame({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const { pathname, search, hash } = useLocation();
  const active = managePage(pathname);
  const [open, setOpen] = useState(false);
  const href = useManageLink();
  const menu = <nav aria-label="Knowledge management" className="km-menu">
    {(["Operations", "Configuration"] as const).map(group => {
      const items = managePages.filter(page => page.group === group && (!page.adminOnly || user?.isAdmin));
      return items.length > 0 && <section key={group}>
        <h2>{group}</h2>
        {items.map(({ path, label, id }) => {
          const Icon = icons[id];
          const current = id === active?.id;
          return <Link key={id} to={current ? pathname + search + hash : href(path)} aria-current={current ? "page" : undefined}
            onClick={event => {
              if (current && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) event.preventDefault();
              setOpen(false);
            }}>
            <Icon size={18} aria-hidden="true"/>{label}
          </Link>;
        })}
      </section>;
    })}
  </nav>;

  return <StandardPage className="km-frame">
    <div className="km-layout">
      <aside className="km-nav">
        {menu}
        <p><LockKeyhole size={15} aria-hidden="true"/>{user?.isAdmin ? "Administrator access" : "Read-only access"}</p>
      </aside>
      <button type="button" className="km-trigger" aria-haspopup="dialog" aria-label="Switch management page" aria-expanded={open} onClick={() => setOpen(true)}>
        <Menu size={17}/>{active?.group}<ChevronDown size={16}/>
      </button>
      <Dialog open={open} title="Manage knowledge" className="km-mobile" onClose={() => setOpen(false)}>{menu}</Dialog>
      <div className="km-pane">{children}</div>
    </div>
  </StandardPage>;
}
