import Database from "better-sqlite3";
import { createKnowledgeStore, type KnowledgeStore } from "./store.js";
import { indexRetentionLinks, prepareRetentionLinks, previewWikiRetention, runWikiRetention, WikiLinkIndexRequired } from "./wiki-retention.js";
import type { RetentionRequest } from "./wiki-retention-dispatch.js";
import { WikiArchiveError } from "./wiki-retention-archive.js";

// Only the internal dispatcher can issue work. The write path takes no
// selection from callers: it reloads the persisted due policy itself.
process.once("message", (request: RetentionRequest) => {
  try {
    if (request.mode === "preview") {
      const db = new Database(request.file,{readonly:true,fileMustExist:true,timeout:1500});
      try {
        const result = previewWikiRetention({db} as KnowledgeStore, request.scope, request.rules);
        process.send?.({result});
      } catch (error) {
        if (!(error instanceof WikiLinkIndexRequired)) throw error;
        process.send?.({result:{needsIndex:true}});
      } finally { db.close(); }
    } else if (request.mode === "run" || request.mode === "index") {
      const store = createKnowledgeStore({dbPath:request.file,skipMigrations:true});
      try {
        if (request.mode === "index") {
          process.send?.({result:prepareRetentionLinks(store)});
        } else {
          if (indexRetentionLinks(store,request.scope,request)) runWikiRetention(store,request.scope,new Date(),request);
          process.send?.({result:true});
        }
      } finally { store.close(); }
    }
  } catch (error) {
    process.exitCode = 1;
    const failure = error instanceof WikiArchiveError ? "archive"
      : String((error as NodeJS.ErrnoException)?.code).startsWith("SQLITE_") ? "database" : "processing";
    process.send?.({failure});
  } finally {
    // Node 20 still accesses the IPC channel after delivering a message
    // queued during module startup. Let that delivery finish before closing.
    setImmediate(() => { if (process.connected) process.disconnect?.(); });
  }
});
