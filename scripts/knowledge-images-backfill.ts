import { existsSync } from "node:fs";
import { backfillProductImages } from "../src/knowledge/knowledge-products.js";
import { KnowledgeStore } from "../src/knowledge/store.js";

const [dbPath, root, version, flag, ...extra] = process.argv.slice(2);
if (!dbPath || !existsSync(dbPath) || !root || !existsSync(root) || !version?.trim() || (flag && flag !== "--apply") || extra.length) {
  throw new Error("Usage: npm run knowledge:images -- <existing migrated knowledge.db> <source directory or archive> <version> [--apply]");
}
const store = new KnowledgeStore({ dbPath, skipMigrations: true });
try {
  const migrated = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge_product_images'").get();
  if (!migrated) throw new Error("Run the Knowledge database migration before backfilling product images");
  const report = await backfillProductImages(store, { root, version, apply: flag === "--apply" });
  console.log(JSON.stringify(report));
  if (report.failed || (!report.matched && !report.existing)) process.exitCode = 1;
} finally {
  store.close();
}
