import Database from "better-sqlite3";
import { createKnowledgeStore, type KnowledgeStore } from "./store.js";
import { indexRetentionLinks, previewWikiRetention, runWikiRetention } from "./wiki-retention.js";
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
        if (indexRetentionLinks(store,request.scope,request)) runWikiRetention(store,request.scope,new Date(),request);
        process.send?.({result:true});
      } finally { store.close(); }
    }
  } catch {
    process.exitCode = 1;
  } finally { process.disconnect?.(); }
});
