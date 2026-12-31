import { type MemoryAccess } from "../../../knowledge/memory-v2.js";
import { wikiPageVisible, wikiSourcesVisible } from "../../../knowledge/wiki-access.js";
import { db } from "../../db/index.js";
import { users, projects } from "../../db/schema.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { type KnowledgeRow } from "./http.js";
import { eq } from "drizzle-orm";
import { z } from "zod";

const projectIdSchema = z.coerce.number().int().positive();

export function resolveProject(userId: number, raw: unknown) {
  const parsed = projectIdSchema.safeParse(raw);
  if (!parsed.success) throw new Error("projectId is required");
  const actor = db.select({ isAdmin: users.isAdmin, status: users.accountStatus }).from(users).where(eq(users.id, userId)).get();
  const project = db.select().from(projects).where(eq(projects.id, parsed.data)).get();
  if (actor?.status !== "active" || (project && project.userId !== userId && !actor.isAdmin)) throw new Error("Project not found");
  if (!project) throw new Error("Project not found");
  const store = getKnowledgeStore();
  // Mirror ownership only. Administrator access is live and must not leave a
  // permanent grant behind if the role is later revoked.
  if (project.userId === userId) store.grantAcl(String(project.id), userId, false);
  return { project, store, projectId: String(project.id) };
}

export function canReadProject(userId: number, projectId: string): boolean {
  try { resolveProject(userId, projectId); return true; } catch { return false; }
}

export function assertCurrentWikiAccess(userId: number, pageId: string, projectId?: string, returned?: {sourceRefs?:string[]; citations?:Array<{documentId:string}>}): void {
  if (projectId && !canReadProject(userId,projectId)) throw new Error("Project access denied");
  const store=getKnowledgeStore(), row=store.db.prepare("SELECT id,project_id,source_refs_json FROM knowledge_wiki_pages WHERE id=?").get(pageId) as KnowledgeRow|undefined;
  const canProduct=knowledgeUserEnabled(userId);
  if (!row || !wikiPageVisible(store,row,canProduct,projectId)) throw new Error("Wiki page is unavailable in this scope");
  if (returned && !wikiSourcesVisible(store,[...(returned.sourceRefs ?? []),...(returned.citations ?? []).map(item => item.documentId)],row.project_id ? String(row.project_id) : undefined,canProduct)) throw new Error("Wiki source access changed");
}

export function userProjectIds(userId: number): string[] {
  const actor = db.select({ isAdmin: users.isAdmin, status: users.accountStatus }).from(users).where(eq(users.id, userId)).get();
  if (actor?.status !== "active") return [];
  const query = db.select({ id: projects.id }).from(projects);
  return (actor.isAdmin ? query.all() : query.where(eq(projects.userId, userId)).all()).map(row => String(row.id));
}

export function knowledgeReviewAllowed(store: ReturnType<typeof getKnowledgeStore>, userId: number): boolean {
  return store.db.prepare("SELECT 1 FROM knowledge_acl WHERE user_id = ? AND can_review = 1 LIMIT 1").get(userId) !== undefined;
}

export function knowledgeUserEnabled(userId: number): boolean {
  const row = db.select({ enabled: users.knowledgeEnabled, isAdmin: users.isAdmin, status: users.accountStatus }).from(users).where(eq(users.id, userId)).get();
  return row?.status === "active" && Boolean(row.enabled || row.isAdmin);
}

export function webMemoryAccess(user: { id: number; isAdmin?: boolean }): MemoryAccess {
  return { actorId: user.id, isAdmin: Boolean(user.isAdmin), canReadGeneral: () => knowledgeUserEnabled(user.id),
    assertProject: projectId => { resolveProject(user.id, projectId); } };
}

export function knowledgeReadAllowed(store: ReturnType<typeof getKnowledgeStore>, userId: number): boolean {
  void store;
  return knowledgeUserEnabled(userId);
}
