import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import type { KnowledgeStore } from "./store.js";

interface Batch {
  drafts: string[];
  revisions: {page_id:string;revision:number}[];
  jobs: string[];
}

// Archive only the rows being retired. A full DB backup per batch would
// repeatedly copy all original documents, vector indexes and image blobs.
export function archiveWikiRows(store: KnowledgeStore, batch: Batch) {
  const db = store.db;
  if (!db.inTransaction || !db.name || db.memory) throw Error("Wiki archive needs a file-backed database snapshot");
  const pages = "SELECT value FROM json_each(@pages)";
  const revisions = `page_id IN (${pages}) OR (page_id,revision) IN
    (SELECT json_extract(value,'$.page_id'),json_extract(value,'$.revision') FROM json_each(@revisions))`;
  const tables = [
    ["knowledge_wiki_pages", `id IN (${pages})`],
    ["knowledge_wiki_page_revisions", revisions],
    ["knowledge_wiki_article_revisions", revisions],
    ["knowledge_wiki_revision_sources", revisions],
    ["knowledge_wiki_sections", `page_id IN (${pages})`],
    ["knowledge_wiki_section_citations", `section_id IN (SELECT id FROM knowledge_wiki_sections WHERE page_id IN (${pages}))`],
    ["knowledge_wiki_directory_assignments", `page_id IN (${pages})`],
    ["knowledge_wiki_generation_state", `generated_page_id IN (${pages})`],
    ["knowledge_ingest_jobs", "id IN (SELECT value FROM json_each(@jobs))"],
  ];
  const args = {pages:JSON.stringify(batch.drafts),revisions:JSON.stringify(batch.revisions),jobs:JSON.stringify(batch.jobs)};
  const counts = new Map<string,number>();
  const dir = db.name+".wiki-archives";
  mkdirSync(dir,{recursive:true,mode:0o700});
  const info = lstatSync(dir);
  if (!info.isDirectory() || (process.platform!=="win32" && (info.mode & 0o077))) throw Error("Unsafe Wiki archive directory");
  const name = randomUUID()+".json.gz";
  const file = join(dir,name);
  const discard = () => unlinkSync(file);
  const fd = openSync(file,"wx+",0o600);
  try {
    try {
      // A single job can include thousands of topics. Use concatenated
      // gzip members so memory is bounded by a block or the largest row.
      let pending = '{"format":1,"rows":{';
      let offset = 0;
      const flush = () => {
        const raw = Buffer.from(pending);
        const compressed = gzipSync(raw);
        writeFileSync(fd,compressed);
        const check = Buffer.alloc(compressed.length);
        if (readSync(fd,check,0,check.length,offset)!==check.length || !gunzipSync(check).equals(raw))
          throw Error("Wiki archive verification failed");
        offset += compressed.length;
        pending = "";
      };
      for (const [table,where] of tables) {
        pending += (counts.size ? "," : "") + JSON.stringify(table) + ":[";
        let count = 0;
        for (const row of db.prepare(`SELECT * FROM ${table} WHERE ${where}`).iterate(args)) {
          pending += (count++ ? "," : "") + JSON.stringify(row);
          if (pending.length >= 512*1024) flush();
        }
        pending += "]";
        counts.set(table,count);
      }
      pending += "}}";
      flush();
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (process.platform!=="win32") {
      const directory = openSync(dir,"r");
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
  } catch (error) {
    discard();
    throw error;
  }
  return {name,discard,removeRows() {
    // Reverse dependency order. Read refs and navigation epochs are maintained
    // by the same triggers as normal edits, and are never restored from a file.
    for (const [table,where] of tables.reverse()) {
      if (!counts.get(table)) continue;
      const deleted = db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(args);
      if (deleted.changes !== counts.get(table)) throw Error("Wiki archive does not match the deletion");
    }
  }};
}
