import { and, eq } from "drizzle-orm";
import { db } from "./db/index.js";
import { mcpTokenProjectScopes, mcpTokens, projects, users } from "./db/schema.js";
import { normalizeMcpTokenPermission } from "../shared/mcp-permissions.js";

/** Product reads do not grant or require access to a Project workspace. */
export function authorizeProductImageTransfer(userId: number, tokenId: number): void {
  const user = db.select({ status: users.accountStatus, knowledge: users.knowledgeEnabled, admin: users.isAdmin })
    .from(users).where(eq(users.id, userId)).get();
  const token = db.select({ active: mcpTokens.active }).from(mcpTokens)
    .where(and(eq(mcpTokens.id, tokenId), eq(mcpTokens.userId, userId))).get();
  if (user?.status !== "active" || !(user.knowledge || user.admin) || !token?.active)
    throw new Error("Product image access denied");
}

/** Recheck the live role, project and any originating MCP token on each transfer. */
export function authorizeTransfer(
  userId: number,
  projectId: number,
  mcpTokenDbId?: number,
  origin?: "web" | "mcp",
  access: "read" | "write" = "read",
) {
  // Old short-lived capabilities have no provenance and must be recreated.
  if (!origin || (origin === "mcp" && mcpTokenDbId === undefined) || (origin === "web" && mcpTokenDbId !== undefined)) {
    throw new Error("Transfer access is no longer available");
  }
  const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
  const user = db.select({ accountStatus: users.accountStatus, isAdmin: users.isAdmin }).from(users).where(eq(users.id, userId)).get();
  if (!project || user?.accountStatus !== "active" || (!user.isAdmin && project.userId !== userId)) throw new Error("Transfer access is no longer available");
  if (mcpTokenDbId !== undefined) {
    const token = db
      .select({ active: mcpTokens.active, allowAllProjects: mcpTokens.allowAllProjects, permission: mcpTokens.permission })
      .from(mcpTokens)
      .where(and(eq(mcpTokens.id, mcpTokenDbId), eq(mcpTokens.userId, userId)))
      .get();
    if (!token?.active) throw new Error("Transfer access is no longer available");
    if (access === "write" && normalizeMcpTokenPermission(token.permission, "read_only") !== "read_write") {
      throw new Error("Permission denied: read-only MCP Access Token cannot perform upload transfers");
    }
    if (!token.allowAllProjects && !db.select({ id: mcpTokenProjectScopes.id }).from(mcpTokenProjectScopes)
      .where(and(eq(mcpTokenProjectScopes.tokenId, mcpTokenDbId), eq(mcpTokenProjectScopes.projectId, projectId))).get()) {
      throw new Error("Transfer access is no longer available");
    }
  }
  return project;
}
