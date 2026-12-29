import Database from "better-sqlite3";
import { createKnowledgeStore, type KnowledgeStore } from "./store.js";
import { previewWikiRetention, runWikiRetention } from "./wiki-retention.js";
import type { RetentionRequest } from "./wiki-retention-dispatch.js";

// Only the internal dispatcher can issue work. The write path takes no
// selection from callers: it reloads the persisted due policy itself.
process.once("message", (request: RetentionRequest) => {
  try {
    if (request.mode === "preview") {
      const db = new Database(request.file,{readonly:true,fileMustExist:true,timeout:1500});
      try {
        const result = previewWikiRetention({db} as KnowledgeStore, request.scope, request.rules);
        process.send?.({result});
      } finally { db.close(); }
    } else if (request.mode === "run") {
      const store = createKnowledgeStore({dbPath:request.file,skipMigrations:true});
      try {
        runWikiRetention(store,request.scope,new Date(),request);
        process.send?.({result:true});
      } catch (error) {
        // A second server may have committed a run or changed the policy.
        // Only reschedule the exact attempt that failed, outside the Web process.
        store.db.prepare(`UPDATE knowledge_wiki_retention SET last_result_json=?,last_run_at=?,next_run_at=?
          WHERE project_id=? AND environment=? AND enabled=1 AND version=? AND next_run_at=?`)
          .run(JSON.stringify({status:"failed",drafts:0,revisions:0,jobs:0}),new Date().toISOString(),
            new Date(Date.now()+900_000).toISOString(),request.scope.projectId??"",request.scope.environment??"",
            request.version,request.nextRun);
        throw error;
      } finally { store.close(); }
    }
  } catch {
    process.exitCode = 1;
  } finally { process.disconnect?.(); }
});
