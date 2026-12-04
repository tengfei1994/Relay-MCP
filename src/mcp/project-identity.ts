import Database from "better-sqlite3";
import { WorkSessionService } from "../knowledge/work-session.js";
import type { KnowledgeStore } from "../knowledge/store.js";
import { getSharedProjectRegistry } from "./project-registry.js";

const DB_PATH = process.env.DB_PATH ?? "./data/app.db";

/** Resolve a current token scope, or conservatively resolve a historical owner's project. */
export function lookupStableProjectId(userId: number, projectName: string, tokenDbId?: number): number | undefined {
  if (tokenDbId) return getSharedProjectRegistry().getProject(userId, projectName, tokenDbId)?.id;
  const db = new Database(DB_PATH, { readonly: true });
  try {
    const id = /^id:(\d+)$/.exec(projectName)?.[1];
    const row = db.prepare(id ? "SELECT id FROM projects WHERE user_id = ? AND id = ?" : "SELECT id FROM projects WHERE user_id = ? AND name = ?").get(userId, id ?? projectName) as { id?: number } | undefined;
    return row?.id;
  } finally { db.close(); }
}

/** Validate session ownership and the live project/token boundary before recording it. */
export function workSessionValidator(store: KnowledgeStore) {
  return (userId: number, projectName: string, sessionId: string, environment?: string, tokenDbId?: number): boolean => {
    try {
      const projectId = lookupStableProjectId(userId, projectName, tokenDbId);
      if (projectId === undefined) return false;
      const scoped = tokenDbId ? new Proxy(store, {
        get(target, property, receiver) {
          if (property === "canRead") return (actorId: number, id: string | undefined) => {
            if (actorId !== userId || id !== String(projectId) || lookupStableProjectId(userId, projectName, tokenDbId) !== projectId) return false;
            return Boolean(getSharedProjectRegistry().getMcpPrincipal(userId, tokenDbId)?.isAdmin || target.canRead(actorId, id));
          };
          return Reflect.get(target, property, receiver);
        },
      }) : store;
      new WorkSessionService(scoped).assertSessionUsable({ actorId: userId, sessionId, projectId: String(projectId), environment });
      return true;
    } catch { return false; }
  };
}
