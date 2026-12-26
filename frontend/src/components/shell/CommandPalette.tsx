import { useEffect, useId, useRef, useState } from "react";
import { ArrowUpRight, Search, Terminal } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { api } from "../../api/client";
import { Dialog } from "../ui";

interface Command {
  name: string;
  description: string;
  access: "mutation" | "read-only";
  category: string;
}

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== "k") return;
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
      event.preventDefault();
      setOpen(true);
    };
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, []);
  return <>
    <button type="button" className="command-trigger" aria-label="Find a tool" aria-haspopup="dialog"
      aria-keyshortcuts="Control+k Meta+k" title="Find a tool (Ctrl or ⌘ + K)" onClick={() => setOpen(true)}>
      <Search size={17} /><span>Find a tool</span><kbd>{/Mac/.test(navigator.platform) ? "⌘" : "Ctrl"} K</kbd>
    </button>
    {open && <CommandSearch close={() => setOpen(false)} />}
  </>;
}

function CommandSearch({ close }: { close: () => void }) {
  const [commands, setCommands] = useState<Command[]>();
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState("all");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const id = useId();
  useEffect(() => {
    let mounted = true;
    api.listTools().then(r => { if (mounted) setCommands(r.tools as Command[]); })
      .catch(() => { if (mounted) setFailed(true); });
    return () => { mounted = false; };
  }, []);
  const needle = query.trim().toLowerCase();
  const matches = (commands ?? []).filter(c => (scope === "all" || c.access === scope) &&
    [c.name, c.category, c.description].join(" ").toLowerCase().includes(needle));
  useEffect(() => {
    document.getElementById(id + active)?.scrollIntoView({ block: "nearest" });
  }, [active, id, query, scope, commands]);
  function inspect(command: Command) {
    const params = new URLSearchParams({ tool: command.name });
    if (query.trim()) params.set("q", query.trim());
    if (scope !== "all") params.set("access", scope);
    close();
    navigate("/tools?" + params);
  }
  return <Dialog open onClose={close} wide className="command-dialog" title="Find a tool"
    description="Open a command to inspect its capabilities. No command will run.">
    <div className="command-search">
      <input ref={input} data-initial-focus="true" type="search" aria-label="Find by command or purpose"
        role="combobox" aria-controls={id} aria-expanded="true" aria-autocomplete="list"
        aria-activedescendant={matches.length ? id + active : undefined} autoComplete="off"
        className="ui-control" placeholder="Command or purpose…" value={query}
        onChange={e => { setQuery(e.target.value); setActive(0); }}
        onKeyDown={e => {
          if (!matches.length || e.nativeEvent.isComposing) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setActive(i => (i + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
          } else if (e.key === "Enter") { e.preventDefault(); inspect(matches[active]); }
        }} />
      <select className="ui-control" aria-label="Command access" value={scope}
        onChange={e => { setScope(e.target.value); setActive(0); input.current?.focus(); }}>
        <option value="all">All access</option><option value="read-only">Read-only</option><option value="mutation">Mutation</option>
      </select>
    </div>
    <div role="listbox" aria-label="Commands" id={id} className="command-options">
      {matches.map((cmd, i) => <div key={cmd.name} id={id+i} role="option" aria-selected={i === active}
        onMouseDown={e => e.preventDefault()} onClick={() => inspect(cmd)}>
        <Terminal size={17} aria-hidden="true"/><div><code>{cmd.name}</code><p>{cmd.description}</p></div>
        <span>{cmd.access}</span><ArrowUpRight size={15} aria-hidden="true" />
      </div>)}
    </div>
    <p role="status" className="text-sm text-muted">{failed ? "Could not load tools. Close and reopen to retry." :
      !commands ? "Loading tools…" : matches.length ? matches.length + " results · ↑ ↓ to move · Enter to inspect" : "No matching commands. Try a different term or access level."}</p>
  </Dialog>;
}
