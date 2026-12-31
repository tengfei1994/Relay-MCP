import { relayEventSpoolHealth } from "../../../knowledge/event-sink.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { safeRows } from "./http.js";
import { knowledgeRead } from "./reads.js";
import { type FastifyReply } from "fastify";

export function captureHealth(store: ReturnType<typeof getKnowledgeStore>) {
  const { spoolPath:_spoolPath,drainingPath:_drainingPath,lastError:_lastError,lastDeadLetterError:_lastDeadLetterError,...spool } = relayEventSpoolHealth();
  const heartbeat = safeRows(() => store.db.prepare("SELECT last_seen_at,active_until FROM knowledge_consumer_registry WHERE consumer_name = ?").get("knowledge-capture") as { last_seen_at?: string; active_until?: string } | undefined, undefined);
  const workerStatus = heartbeat?.active_until && Date.parse(heartbeat.active_until) > Date.now() ? "running" : "stale_or_not_seen";
  return {
    database: { status: "available", checkedAt: new Date().toISOString() },
    captureWorker: { status: workerStatus, owner: "remote-ops-mcp", lastSeenAt: heartbeat?.last_seen_at, activeUntil: heartbeat?.active_until },
    spool,
  };
}

export function fullHealth(store: ReturnType<typeof getKnowledgeStore>, fts: number, vectors: number) {
  return { ...captureHealth(store), fts: { status: fts > 0 ? "ready" : "empty", indexedRows: fts }, vectors: { status: vectors > 0 ? "ready" : "disabled_or_empty", indexedRows: vectors } };
}

export async function knowledgeHealth(reply: FastifyReply, store: ReturnType<typeof getKnowledgeStore>) {
  const [fts, vectors] = await knowledgeRead(reply, store, [
    { sql: "SELECT COUNT(*) AS count FROM knowledge_fts", mode: "get", fallback: { count: 0 } },
    { sql: "SELECT COUNT(*) AS count FROM knowledge_embeddings", mode: "get", fallback: { count: 0 } },
  ]) as Array<{ count: number }>;
  return fullHealth(store, Number(fts.count ?? 0), Number(vectors.count ?? 0));
}
