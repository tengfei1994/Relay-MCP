import type Database from "better-sqlite3";
import type { KnowledgeStore } from "../knowledge/store.js";
import { visibleWikiPageIds, wikiAccessSnapshot, wikiReadEpoch, wikiEngineSourceEpoch, type WikiAccessSnapshot, type WikiEngineSnapshot } from "../knowledge/wiki-access.js";
import { authorizedEngineEntries, type EngineListCheck } from "../knowledge/engine-wiki.js";
import { applyWikiDirectoryPlan, planWikiDirectoryAssignments, wikiDirectoryNeedsRepair, type WikiDirectoryScope } from "../knowledge/wiki-directory-assignments.js";
import { WikiService, type WikiNavigationQuery, type WikiNavigationResult, type WikiOutlineIndex, type WikiOutlineLevel, type WikiPageListQuery, type WikiPageListResult } from "../knowledge/wiki.js";

export interface WikiOutlineHint {
  access: WikiAccessSnapshot;
  level: WikiOutlineLevel;
}

export type WikiRead =
  | { kind: "navigation"; input: WikiNavigationQuery; canProduct: boolean; cached?: WikiOutlineHint; buildIndex?: boolean }
  | { kind: "engine"; input: WikiPageListQuery; canProduct: boolean; check: EngineListCheck; initial: WikiAccessSnapshot; rejected: WikiEngineSnapshot[] }
  | { kind: "list"; input: WikiPageListQuery; canProduct: boolean; merge: boolean };

export type WikiSnapshot = { access: WikiAccessSnapshot } &
  ({ navigation: WikiNavigationResult; index?: WikiOutlineIndex } | { directoryEpoch: number }
    | { allowed: number[]; engine: WikiEngineSnapshot } | { local: WikiPageListResult; visiblePageIds: string[] });

export type WikiRepair = { kind: "directoryRepair"; scope: WikiDirectoryScope; directoryEpoch: number };

/** The only writer job. The shared plan is scoped to a directory, independent
 * of any reader. Each request rechecks its own permissions on the next read. */
export function prepareWikiDirectoryRepair(db: Database.Database, job: WikiRepair, check: () => void): () => boolean {
  const store = { db } as KnowledgeStore;
  check();
  const plan = db.transaction(() => {
    if (wikiReadEpoch(store, job.scope, true) !== job.directoryEpoch) return;
    const state = planWikiDirectoryAssignments(store, job.scope);
    return "plan" in state ? state.plan : undefined;
  })();
  check();
  return () => !!plan && Boolean(applyWikiDirectoryPlan(store, job.scope, plan, job.directoryEpoch, check));
}

/** Called inside one read transaction. Never construct a migrating store on a reader. */
export function readWikiSnapshot(db: Database.Database, job: WikiRead): WikiSnapshot {
  const store = { db } as KnowledgeStore;
  const wiki = new WikiService(store);
  const access = wikiAccessSnapshot(store, job.input, job.canProduct, job.kind === "engine" || (job.kind === "list" && job.merge));
  if (job.kind === "engine") {
    const refs = new Set(job.check.items.flatMap(item => item.sourceRefs));
    for (const window of job.rejected) {
      if (wikiEngineSourceEpoch(store, window.ids) !== window.epoch) throw new Error("Wiki source access changed");
      for (const id of JSON.parse(window.ids)) refs.add(id);
    }
    const ids = JSON.stringify([...refs]);
    const allowed = authorizedEngineEntries(store, job.check, job.canProduct, job.initial);
    // Check only reviewer grants that contributed to the merged catalog,
    // including drafts outside this page of results.
    const drafts = allowed.map(index => job.check.items[index]).filter(item => item.status !== "published");
    return { access, allowed, engine: { ids, epoch: wikiEngineSourceEpoch(store, ids),
      globalDrafts: drafts.some(item => !item.projectId), projectDrafts: drafts.some(item => !!item.projectId) } };
  }
  if (job.kind === "navigation" && job.cached) {
    // Validate inside this worker's read transaction. A queued request can
    // outlive a grant, an article revision or a change to any cited source.
    const { access: prior, level } = job.cached;
    if (prior.epoch === access.epoch && prior.drafts === access.drafts &&
        prior.projectReview === access.projectReview && prior.globalReview === access.globalReview)
      return { access, navigation: wiki.navigationWindow(job.input, level) };
  }
  if (job.kind === "navigation" && wikiDirectoryNeedsRepair(store, job.input)) {
    // Reconciliation includes global entries even for project-only readers.
    return { access, directoryEpoch: wikiReadEpoch(store, job.input, true) };
  }
  const visiblePageIds = visibleWikiPageIds(store, job.canProduct, job.input.projectId);
  if (job.kind === "navigation") {
    const index = wiki.navigationIndex({ ...job.input, visiblePageIds },job.buildIndex === true);
    const path = (job.input.path ?? "").split(/[\\/]+/).map(part => part.trim()).filter(Boolean).join("/");
    const navigation = wiki.navigationWindow(job.input, index.get(path)!);
    // Keep oversized outlines in the worker. Transferring a discarded index
    // would still deserialize every branch on the Web event loop.
    const cacheable = job.buildIndex && index.size <= 10_000 &&
      (index.get("")?.descendantTotal ?? Infinity) <= 100_000;
    return { access, navigation, ...(cacheable ? {index} : {}) };
  }
  const input = { ...job.input, visiblePageIds };
  const local = job.merge ? wiki.listForMerge(input) : wiki.list(input);
  return { access, local, visiblePageIds: job.merge ? visiblePageIds.filter(id => id.startsWith("engine-wiki:")) : [] };
}
