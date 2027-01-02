import { existsSync } from "node:fs";
import { backfillProductContent } from "../src/knowledge/knowledge-products.js";
import { KnowledgeStore } from "../src/knowledge/store.js";

const [dbPath, root, version, flag, ...extra] = process.argv.slice(2);
if (!dbPath || !existsSync(dbPath) || !root || !existsSync(root) || !version?.trim() || (flag && flag !== "--apply") || extra.length) {
  throw new Error("Usage: npm run knowledge:rag-backfill -- <existing migrated knowledge.db> <source directory or archive> <version> [--apply]");
}
const store = new KnowledgeStore({ dbPath, skipMigrations:true });
try {
  if (!store.db.prepare("SELECT 1 FROM schema_migrations WHERE version='067-product-rag'").get())
    throw new Error("Run the Knowledge database migration before backfilling content identities");
  const result = await backfillProductContent(store,root,version,flag === "--apply");
  console.log(JSON.stringify(result));
  if (!result.matched || result.unverified) process.exitCode = 1;
} finally { store.close(); }
