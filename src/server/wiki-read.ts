import type Database from "better-sqlite3";
import type { KnowledgeStore } from "../knowledge/store.js";
import { visibleWikiPageIds, wikiAccessSnapshot, wikiReadEpoch, wikiEngineSourceEpoch, type WikiAccessSnapshot, type WikiEngineSnapshot } from "../knowledge/wiki-access.js";
import { assertEngineListSources, type EngineListCheck } from "../knowledge/engine-wiki.js";
import { planWikiDirectoryAssignments, type WikiDirectoryPlan } from "../knowledge/wiki-directory-assignments.js";
import { WikiService, type WikiNavigationQuery, type WikiNavigationResult, type WikiPageListQuery, type WikiPageListResult } from "../knowledge/wiki.js";

export type WikiRead =
  | { kind: "navigation"; input: WikiNavigationQuery; canProduct: boolean }
  | { kind: "engine"; input: WikiPageListQuery; canProduct: boolean; check: EngineListCheck; initial: WikiAccessSnapshot }
  | { kind: "list"; input: WikiPageListQuery; canProduct: boolean; merge: boolean };

export type WikiSnapshot = { access: WikiAccessSnapshot } &
  ({ navigation: WikiNavigationResult } | { plan: WikiDirectoryPlan; directoryEpoch: number }
    | { engine: WikiEngineSnapshot } | { local: WikiPageListResult; visiblePageIds: string[] });

/** Called inside one read transaction. Never construct a migrating store on a reader. */
export function readWikiSnapshot(db: Database.Database, job: WikiRead): WikiSnapshot {
  const store = { db } as KnowledgeStore;
  const wiki = new WikiService(store);
  const access = wikiAccessSnapshot(store, job.input, job.canProduct);
  if (job.kind === "engine") {
    const ids = JSON.stringify(assertEngineListSources(store, job.check, job.canProduct, job.initial));
    return { access, engine: { ids, epoch: wikiEngineSourceEpoch(store, ids) } };
  }
  if (job.kind === "navigation") {
    const { plan } = planWikiDirectoryAssignments(store, job.input);
    // Reconciliation includes global entries even for project-only readers.
    if (plan) return { access, plan, directoryEpoch: wikiReadEpoch(store, job.input, true) };
  }
  const visiblePageIds = visibleWikiPageIds(store, job.canProduct, job.input.projectId);
  if (job.kind === "navigation") {
    const navigation = wiki.listNavigation({ ...job.input, visiblePageIds });
    return { access, navigation };
  }
  const input = { ...job.input, visiblePageIds };
  const local = job.merge ? wiki.listForMerge(input) : wiki.list(input);
  return { access, local, visiblePageIds: job.merge ? visiblePageIds.filter(id => id.startsWith("engine-wiki:")) : [] };
}
