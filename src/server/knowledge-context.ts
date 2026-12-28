import { join } from "path";
import Database from "better-sqlite3";
import { createKnowledgeStore, type KnowledgeStore } from "../knowledge/store.js";

let store: KnowledgeStore | undefined;

export function getKnowledgeStore(): KnowledgeStore {
  if (store) return store;
  const stateRoot = process.env.RELAY_STATE_ROOT ?? join(process.env.WORKSPACE_ROOT ?? "./data", ".relay-mcp");
  const appDbPath = process.env.DB_PATH ?? "./data/app.db";
  let controlDb: Database.Database | undefined;
  const opened = createKnowledgeStore({
    dbPath: process.env.KNOWLEDGE_DB_PATH ?? join(stateRoot, "knowledge.db"),
    appDbPath,
    casebookRoot: process.env.KNOWLEDGE_CASEBOOK_ROOT,
    evidenceRoot: process.env.KNOWLEDGE_EVIDENCE_ROOT ?? join(stateRoot, "evidence"),
    canReadProjectOverride: (userId, projectId) => {
      const id = Number(projectId);
      if (!Number.isSafeInteger(id) || id < 1) return false;
      try {
        controlDb ??= new Database(appDbPath, { readonly: true, fileMustExist: true });
        return Boolean(controlDb.prepare("SELECT 1 FROM users u CROSS JOIN projects p WHERE u.id=? AND u.is_admin=1 AND u.account_status='active' AND p.id=?").get(userId, id));
      } catch { return false; }
    },
    onClose: () => { controlDb?.close(); controlDb = undefined; },
  });
  // Match migrateKnowledgeDatabase when Web initializes the file itself.
  // A worker's read snapshot must not hold up commits on the Web thread.
  try {
    opened.db.pragma("journal_mode = WAL");
  } catch (error) {
    opened.close();
    throw error;
  }
  store = opened;
  return store;
}

