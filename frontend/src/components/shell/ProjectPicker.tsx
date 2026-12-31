import { useEffect, useState } from "react";
import { Check, ChevronDown, Folder } from "lucide-react";
import { useProjectScope } from "../../context/ProjectScope";
import { useAuth } from "../../context/AuthContext";
import { Dialog } from "../ui";

// Let the prefix shrink with the available width. Always keep the identifier or extension.
export function CompactName({ name, tail = 6 }: { name: string; tail?: number }) {
  const characters = Array.from(name);
  return <span className="compact-name" title={name}>
    <span>{characters.slice(0, -tail).join("")}</span><span>{characters.slice(-tail).join("")}</span>
  </span>;
}

export function ProjectPicker() {
  const { projects, selectedProject, setProjectId, loading, error } = useProjectScope();
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [recent, setRecent] = useState<number[]>([]);
  const key = "relay.recentProjects." + user?.id;
  useEffect(() => {
    if (!selectedProject) return;
    const previous = (localStorage.getItem(key) ?? "").split(",").map(Number);
    const ids = [selectedProject.id, ...previous.filter(id => id && id !== selectedProject.id)].slice(0, 5);
    setRecent(ids);
    localStorage.setItem(key, ids.join(","));
  }, [selectedProject?.id, key]);

  const rank = (id: number) => recent.includes(id) ? recent.indexOf(id) : recent.length;
  const matches = projects.filter(p => [p.name, p.ownerUsername, p.id].join(" ").toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a,b) => rank(a.id) - rank(b.id));
  function choose(id: number) { setOpen(false); setProjectId(id); }
  return <>
    <button className="mobile-project" type="button" disabled={!projects.length} aria-haspopup="dialog"
      aria-label={"Switch project" + (selectedProject ? ", current " + selectedProject.name : "")}
      onClick={() => { setQuery(""); setOpen(true); }}>
      {selectedProject ? <CompactName name={selectedProject.name} /> : loading ? "Loading…" : error ? "Unavailable" : "No projects"}
      <ChevronDown size={14} />
    </button>
    <Dialog open={open} onClose={() => setOpen(false)} title="Switch project" description="Recent projects appear first.">
      <input type="search" data-initial-focus="true" value={query} className="ui-control" placeholder="Name, owner or ID"
        aria-label="Find a project" onChange={e => setQuery(e.target.value)}
        onKeyDown={e => { if (!e.nativeEvent.isComposing && e.key === "Enter" && matches.length === 1) {
          e.preventDefault();
          choose(matches[0].id);
        } }} />
      <div className="project-options">
        {matches.map(p => <button type="button" key={p.id} aria-current={selectedProject?.id === p.id ? "true" : undefined} onClick={() => choose(p.id)}>
          <Folder size={17} /><span>{p.name}<small>{p.ownerUsername && p.ownerUsername + " · "}#{p.id}</small></span>
          {selectedProject?.id === p.id && <Check size={18} />}
        </button>)}
        {!matches.length && <p role="status">No matching projects.</p>}
      </div>
    </Dialog>
  </>;
}
