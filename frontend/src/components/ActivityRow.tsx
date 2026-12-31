import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { StatusPill } from "./ui";

export function ActivityColumns({ view }: { view: "jobs" | "sessions" }) {
  const jobs = view === "jobs";
  return <div className="activity-columns">
    <span>{jobs ? "Tool" : "Objective"}</span>
    <span>{jobs ? "Project" : "Phase"}</span>
    <span>Environment</span>
    <span>{jobs ? "Started" : "Updated"}</span>
    <span>Status</span>
  </div>;
}

interface ActivityRowProps {
  icon: ReactNode;
  title: string;
  context: string;
  environment?: string;
  timestamp: string;
  status: string;
  expanded: boolean;
  onToggle: () => void;
}

export function ActivityRow({ icon, title, context, environment, timestamp, status, expanded, onToggle }: ActivityRowProps) {
  return <button type="button" className="activity-row" aria-expanded={expanded} onClick={onToggle}>
    <span className="activity-row-mark" aria-hidden="true">{icon}</span>
    <span className="activity-row-copy">
      <strong>{title}</strong>
      <span className="activity-row-meta">
        <span>{context}</span>
        <span>{environment}</span>
        <span>{timestamp}</span>
      </span>
    </span>
    <StatusPill status={status} />
    <ChevronDown size={16} aria-hidden="true" />
  </button>;
}
