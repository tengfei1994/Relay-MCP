import type { RelayJob, RelayJobLog } from "../api/client";

export function sameJobProject(job: RelayJob, project?: { id: number; name: string }) {
  return !project || (job.projectId ? String(job.projectId) === String(project.id) : job.project === project.name);
}

// Backend log records have timestamps, not per-phase durations. Partition elapsed time
// into equal, selectable ranges without implying any unrecorded lifecycle events.
export function jobTimeline(job: RelayJob & { logs: RelayJobLog[] }) {
  const start = Date.parse(job.startedAt);
  const entries = job.logs.map(entry => ({ entry, time: Date.parse(entry.at) })).filter(item => Number.isFinite(item.time));
  const end = job.finishedAt ? Date.parse(job.finishedAt) :
    entries.reduce((max, item) => Math.max(max, item.time), Date.parse(job.lastHeartbeatAt ?? "") || start);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];
  const count = Math.min(6, Math.max(1, Math.ceil((end - start) / 1000)));
  const step = (end - start) / count;
  const ranges = Array.from({ length: count }, (_, index) => ({
    start: step * index, end: step * (index + 1), logs: [] as RelayJobLog[],
  }));
  for (const { time, entry } of entries) {
    if (time < start || time > end) continue;
    ranges[Math.min(count - 1, Math.floor((time - start) / step))].logs.push(entry);
  }
  return ranges;
}
