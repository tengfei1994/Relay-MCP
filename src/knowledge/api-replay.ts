import type { KnowledgeStore } from "./store.js";
import { createHash } from "node:crypto";

function replayScope(value: unknown): string {
  if (value === undefined) return "";
  const canonical = JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
  });
  return createHash("sha256").update(canonical ?? "", "utf8").digest("hex").slice(0, 24);
}

export function replayOrRun<T>(store: KnowledgeStore, userId: number, operation: string, key: string | undefined, work: () => T, scope?: unknown): T {
  if (!key) return work();
  const scopedOperation = `${operation}:${replayScope(scope)}`;
  const previous = store.db.prepare("SELECT response_json FROM knowledge_api_idempotency WHERE user_id = ? AND operation = ? AND idempotency_key = ?").get(userId, scopedOperation, key) as { response_json?: string } | undefined;
  if (previous?.response_json) return JSON.parse(previous.response_json) as T;
  const result = work();
  try {
    store.db.prepare("INSERT INTO knowledge_api_idempotency(user_id,operation,idempotency_key,response_json,created_at) VALUES (?,?,?,?,?)")
      .run(userId, scopedOperation, key, JSON.stringify(result), new Date().toISOString());
  } catch (error) {
    // A concurrent identical request may have won the unique race. Return its
    // durable response instead of executing a mutation twice.
    const concurrent = store.db.prepare("SELECT response_json FROM knowledge_api_idempotency WHERE user_id = ? AND operation = ? AND idempotency_key = ?").get(userId, scopedOperation, key) as { response_json?: string } | undefined;
    if (concurrent?.response_json) return JSON.parse(concurrent.response_json) as T;
    throw error;
  }
  return result;
}
