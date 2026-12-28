import type Database from "better-sqlite3";
import type { KnowledgeStore } from "../knowledge/store.js";
import { visibleWikiPageIds } from "../knowledge/wiki-access.js";
import { inspectWikiDirectoryAssignments } from "../knowledge/wiki-directory-assignments.js";
import { WikiService, type WikiNavigationQuery, type WikiNavigationResult, type WikiPageListQuery, type WikiPageListResult } from "../knowledge/wiki.js";

export type WikiRead =
  | { kind: "navigation"; input: WikiNavigationQuery; canProduct: boolean }
  | { kind: "list"; input: WikiPageListQuery; canProduct: boolean; merge: boolean };

export type WikiSnapshot = {
  catalogEpoch: number;
  draftAccess: boolean;
} & ({ navigation: WikiNavigationResult | null } | { local: WikiPageListResult; visiblePageIds: string[] });

/** Called inside one read transaction. Never construct a migrating store on a reader. */
export function readWikiSnapshot(db: Database.Database, job: WikiRead): WikiSnapshot {
  const store = { db } as KnowledgeStore;
  const wiki = new WikiService(store);
  const { actorId, projectId } = job.input;
  const catalogEpoch = Number(db.prepare("SELECT epoch FROM knowledge_wiki_catalog").pluck().get());
  const draftAccess = Boolean(db.prepare("SELECT 1 FROM knowledge_acl WHERE user_id=? AND can_read=1 LIMIT 1").get(actorId));
  if (job.kind === "navigation" && inspectWikiDirectoryAssignments(store, job.input).rows)
    return { catalogEpoch, draftAccess, navigation: null };
  const visiblePageIds = visibleWikiPageIds(store, job.canProduct, projectId);
  if (job.kind === "navigation") {
    const navigation = wiki.listNavigation({ ...job.input, visiblePageIds });
    return { catalogEpoch, draftAccess, navigation };
  }
  const input = { ...job.input, visiblePageIds };
  const local = job.merge ? wiki.listForMerge(input) : wiki.list(input);
  return { catalogEpoch, draftAccess, local, visiblePageIds: job.merge ? visiblePageIds.filter(id => id.startsWith("engine-wiki:")) : [] };
}
