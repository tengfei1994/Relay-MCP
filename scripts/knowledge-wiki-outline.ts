import Database from "better-sqlite3";
import { backfillWikiOutline } from "../src/knowledge/knowledge-products.js";
import type { KnowledgeStore } from "../src/knowledge/store.js";
import { wikiCatalog } from "../src/knowledge/wiki-plans.js";

const [file,root,version,flag,...extra]=process.argv.slice(2);
if (!file || !root || !version || (flag && flag!=="--apply") || extra.length)
  throw Error("Usage: npm run knowledge:wiki-outline -- <knowledge.db> <archive or folder> <version> [--apply]");
const apply=flag==="--apply";
const db=new Database(file,{fileMustExist:true,readonly:!apply});
try {
  db.pragma("foreign_keys=ON");
  if (!apply) db.pragma("query_only=ON");
  if (apply && !db.prepare("SELECT 1 FROM schema_migrations WHERE version='065-wiki-source-outline'").get())
    throw Error("Apply knowledge migration 065 before writing the outline");
  const store={db} as KnowledgeStore;
  const result=backfillWikiOutline(store,root,version,apply);
  console.log(JSON.stringify({...result,...(apply ? {generationPlans:wikiCatalog(store,{}).plans.length} : {})}));
  if (!result.matched && !result.unlisted) process.exitCode=1;
} finally {
  db.close();
}
