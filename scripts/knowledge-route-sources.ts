import { readdirSync } from "node:fs";

// Keep the HTTP adapter and its extracted queries in acceptance report hashes.
const routes = "src/server/routes/knowledge";
export const knowledgeRouteSources = [
  routes + ".ts",
  ...readdirSync(routes).filter(name => name.endsWith(".ts")).sort().map(name => routes + "/" + name),
  ...readdirSync("src/knowledge").filter(name => name.endsWith("-queries.ts")).sort().map(name => "src/knowledge/" + name),
  "src/knowledge/api-replay.ts",
  "src/knowledge/import-history.ts",
  "src/knowledge/index-maintenance.ts",
  "src/knowledge/intake-settings.ts",
  "src/knowledge/product-image-maintenance.ts",
];
