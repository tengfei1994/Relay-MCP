export const RELAY_DOMAIN_EVENT_TYPES = [
  "job.started",
  "job.retry",
  "job.finished",
  "job.failed",
  "job.unknown",
  "job.cancelled",
  "job.interrupted",
  "deployment.started",
  "deployment.finished",
  "deployment.failed",
  "deployment.unknown",
  "deployment.rolled_back",
  "deployment.interrupted",
  "deployment.needs_review",
  "deployment.pending_validation",
] as const;

export interface RelayDomainEvent {
  id: string;
  type: typeof RELAY_DOMAIN_EVENT_TYPES[number];
  occurredAt: string;
  projectId?: string;
  projectNameSnapshot?: string;
  jobId?: string;
  deploymentId?: string;
  payload: Record<string, unknown>;
  eventKey: string;
  actorId?: number;
}

export type RelayDomainEventInput = Omit<RelayDomainEvent, "eventKey"> & { eventKey?: string };

export class EventKeyConflictError extends Error {
  readonly code = "event_key_conflict";
  constructor(readonly eventKey: string, readonly existingId: string) {
    super(`Event key '${eventKey}' conflicts with existing event '${existingId}'`);
    this.name = "EventKeyConflictError";
  }
}

export function relayEventKey(event: Pick<RelayDomainEventInput, "eventKey" | "jobId" | "deploymentId" | "type">): string | undefined {
  return typeof event.eventKey === "string" && event.eventKey.trim()
    ? event.eventKey.trim()
    : event.jobId ? `job:${event.jobId}:${event.type.slice("job.".length)}`
      : event.deploymentId ? `deployment:${event.deploymentId}:${event.type.slice("deployment.".length)}`
        : undefined;
}
