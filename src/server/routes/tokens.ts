import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { randomUUID } from "crypto";
import { db } from "../db/index.js";
import { mcpTokenProjectScopes, mcpTokenServerScopes, mcpTokens, projects, projectServers, servers, users } from "../db/schema.js";
import { z } from "zod";
import { writeAudit } from "../../shared/job-store.js";
import {
  DEFAULT_MCP_TOKEN_PERMISSION,
  MCP_TOKEN_PERMISSIONS,
  normalizeMcpTokenPermission,
} from "../../shared/mcp-permissions.js";

const CreateTokenSchema = z.object({
  name: z.string().min(1).max(100),
  projectId: z.number().int().optional(),
  projectIds: z.array(z.number().int()).optional(),
  projectServerId: z.number().int().optional(),
  defaultServerId: z.number().int().optional(),
  serverIds: z.array(z.number().int()).default([]),
  environment: z.string().min(1).max(50).default("production"),
  allowAllProjects: z.boolean().default(false),
  canCreateProjects: z.boolean().default(false),
  permission: z.enum(MCP_TOKEN_PERMISSIONS).optional(),
});

export async function tokenRoutes(app: FastifyInstance) {
  app.get("/api/tokens", { onRequest: [app.authenticate] }, async (req, reply) => {
    const rows = db
      .select({
        id: mcpTokens.id,
        userId: mcpTokens.userId,
        username: users.username,
        ownerIsAdmin: users.isAdmin,
        name: mcpTokens.name,
        projectId: mcpTokens.projectId,
        projectName: projects.name,
        projectServerId: mcpTokens.projectServerId,
        defaultServerId: mcpTokens.defaultServerId,
        environment: mcpTokens.environment,
        allowAllProjects: mcpTokens.allowAllProjects,
        canCreateProjects: mcpTokens.canCreateProjects,
        permission: mcpTokens.permission,
        active: mcpTokens.active,
        createdAt: mcpTokens.createdAt,
        lastUsedAt: mcpTokens.lastUsedAt,
      })
      .from(mcpTokens)
      .leftJoin(projects, eq(mcpTokens.projectId, projects.id))
      .leftJoin(users, eq(mcpTokens.userId, users.id))
      .where(req.user.isAdmin ? undefined : eq(mcpTokens.userId, req.user.id))
      .all();

    const scopes = db
      .select({
        tokenDbId: mcpTokenProjectScopes.tokenId,
        projectId: mcpTokenProjectScopes.projectId,
        projectName: projects.name,
      })
      .from(mcpTokenProjectScopes)
      .innerJoin(projects, eq(mcpTokenProjectScopes.projectId, projects.id))
      .innerJoin(mcpTokens, eq(mcpTokenProjectScopes.tokenId, mcpTokens.id))
      .where(req.user.isAdmin ? undefined : eq(mcpTokens.userId, req.user.id))
      .all();

    const serverScopes = db
      .select({
        tokenDbId: mcpTokenServerScopes.tokenId,
        serverId: mcpTokenServerScopes.serverId,
        serverName: servers.name,
        serverHost: servers.host,
      })
      .from(mcpTokenServerScopes)
      .innerJoin(servers, eq(mcpTokenServerScopes.serverId, servers.id))
      .innerJoin(mcpTokens, eq(mcpTokenServerScopes.tokenId, mcpTokens.id))
      .where(req.user.isAdmin ? undefined : eq(mcpTokens.userId, req.user.id))
      .all();

    return reply.send({
      tokens: rows.map((row) => ({
        ...row,
        permission: normalizeMcpTokenPermission(row.permission, "read_only"),
        projectScopes: scopes.filter((scope) => scope.tokenDbId === row.id),
        serverScopes: serverScopes.filter((scope) => scope.tokenDbId === row.id),
      })),
    });
  });

  app.post("/api/tokens", { onRequest: [app.authenticate] }, async (req, reply) => {
    const body = CreateTokenSchema.safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid input" });

    let projectName: string | undefined;
    let environment = body.data.environment;
    const scopedProjectIds = Array.from(new Set([...(body.data.projectIds ?? []), ...(body.data.projectId ? [body.data.projectId] : [])]));
    const scopedServerIds = Array.from(new Set(body.data.serverIds));

    if (body.data.defaultServerId && !scopedServerIds.includes(body.data.defaultServerId)) {
      return reply.status(400).send({ error: "Default server must be included in allowed servers" });
    }

    if (body.data.projectId) {
      const project = db
        .select()
        .from(projects)
        .where(req.user.isAdmin ? eq(projects.id, body.data.projectId) : and(eq(projects.id, body.data.projectId), eq(projects.userId, req.user.id)))
        .get();
      if (!project) return reply.status(404).send({ error: "Project not found" });
      projectName = project.name;
    }

    if (scopedProjectIds.length > 0) {
      const ownedProjects = db
        .select({ id: projects.id })
        .from(projects)
        .where(req.user.isAdmin ? undefined : eq(projects.userId, req.user.id))
        .all();
      const ownedIds = new Set(ownedProjects.map((project) => project.id));
      const invalid = scopedProjectIds.filter((projectId) => !ownedIds.has(projectId));
      if (invalid.length > 0) {
        return reply.status(404).send({ error: `Project scope not found: ${invalid.join(", ")}` });
      }
    }

    const ownedServers = db
      .select({ id: servers.id })
      .from(servers)
      .where(req.user.isAdmin ? undefined : eq(servers.userId, req.user.id))
      .all();
    const ownedServerIds = new Set(ownedServers.map((server) => server.id));
    const invalidServers = scopedServerIds.filter((serverId) => !ownedServerIds.has(serverId));
    if (invalidServers.length > 0) {
      return reply.status(404).send({ error: `Server scope not found: ${invalidServers.join(", ")}` });
    }

    if (body.data.projectServerId) {
      const link = db
        .select({
          id: projectServers.id,
          projectId: projectServers.projectId,
          serverId: projectServers.serverId,
          environment: projectServers.environment,
          projectName: projects.name,
          projectUserId: projects.userId,
          serverUserId: servers.userId,
        })
        .from(projectServers)
        .innerJoin(projects, eq(projectServers.projectId, projects.id))
        .innerJoin(servers, eq(projectServers.serverId, servers.id))
        .where(eq(projectServers.id, body.data.projectServerId))
        .get();
      if (!link || link.serverUserId !== link.projectUserId || (!req.user.isAdmin && link.projectUserId !== req.user.id)) {
        return reply.status(404).send({ error: "Project server link not found" });
      }
      if (body.data.projectId && link.projectId !== body.data.projectId) {
        return reply.status(400).send({ error: "Project server link does not belong to the selected project" });
      }
      projectName = link.projectName;
      environment = link.environment ?? environment;
      if (!scopedProjectIds.includes(link.projectId)) scopedProjectIds.push(link.projectId);
      if (!scopedServerIds.includes(link.serverId)) scopedServerIds.push(link.serverId);
    }

    const permission = body.data.permission ?? DEFAULT_MCP_TOKEN_PERMISSION;
    if (permission === "read_only" && body.data.canCreateProjects) {
      return reply.status(400).send({ error: "Read-only tokens cannot be granted project creation permission" });
    }
    if (body.data.canCreateProjects && !body.data.allowAllProjects && scopedProjectIds.length === 0) {
      return reply.status(400).send({ error: "Project creation requires a project scope" });
    }

    const tokenId = randomUUID();
    const row = db
      .insert(mcpTokens)
      .values({
        userId: req.user.id,
        tokenId,
        name: body.data.name,
        projectId: body.data.projectId,
        projectServerId: body.data.projectServerId,
        defaultServerId: body.data.defaultServerId,
        environment,
        allowAllProjects: body.data.allowAllProjects,
        canCreateProjects: body.data.canCreateProjects,
        permission,
        active: true,
      })
      .returning()
      .get();

    if (!body.data.allowAllProjects && scopedProjectIds.length > 0) {
      db.insert(mcpTokenProjectScopes)
        .values(scopedProjectIds.map((projectId) => ({ tokenId: row.id, projectId })))
        .run();
    }
    if (scopedServerIds.length) db.insert(mcpTokenServerScopes)
      .values(scopedServerIds.map((serverId) => ({ tokenId: row.id, serverId })))
      .run();

    const token = app.jwt.sign({
      id: req.user.id,
      username: req.user.username,
      isAdmin: req.user.isAdmin ?? false,
      tokenKind: "mcp",
      tokenId,
      defaultProject: projectName,
      defaultEnvironment: environment,
      projectServerId: body.data.projectServerId,
      defaultServerId: body.data.defaultServerId,
    });

    writeAudit({ event: "mcp_token_created", userId: req.user.id, tokenDbId: row.id, permission });
    const { tokenId: _tokenId, ...profile } = row;
    return reply.status(201).send({ token, profile });
  });

  app.delete("/api/tokens/:id", { onRequest: [app.authenticate] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tokenDbId = Number(id);
    const existing = db.select({ id: mcpTokens.id, userId: mcpTokens.userId })
      .from(mcpTokens)
      .where(req.user.isAdmin ? eq(mcpTokens.id, tokenDbId) : and(eq(mcpTokens.id, tokenDbId), eq(mcpTokens.userId, req.user.id)))
      .get();
    if (!existing) return reply.status(404).send({ error: "MCP Access Token not found" });

    db.transaction((tx) => {
      tx.delete(mcpTokenProjectScopes).where(eq(mcpTokenProjectScopes.tokenId, tokenDbId)).run();
      tx.delete(mcpTokenServerScopes).where(eq(mcpTokenServerScopes.tokenId, tokenDbId)).run();
      tx.delete(mcpTokens)
        .where(and(eq(mcpTokens.id, tokenDbId), eq(mcpTokens.userId, existing.userId)))
        .run();
    });
    writeAudit({ event: "mcp_token_deleted", userId: req.user.id, targetUserId: existing.userId, tokenDbId });
    return reply.send({ ok: true });
  });

  app.put("/api/tokens/:id", { onRequest: [app.authenticate] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tokenDbId = Number(id);
    const body = CreateTokenSchema.safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid input" });

    const existing = db.select()
      .from(mcpTokens)
      .where(req.user.isAdmin ? eq(mcpTokens.id, tokenDbId) : and(eq(mcpTokens.id, tokenDbId), eq(mcpTokens.userId, req.user.id)))
      .get();
    if (!existing) return reply.status(404).send({ error: "MCP Access Token not found" });
    const tokenOwner = db.select({ isAdmin: users.isAdmin }).from(users).where(eq(users.id, existing.userId)).get();
    if (!tokenOwner) return reply.status(404).send({ error: "Token owner not found" });

    let environment = body.data.environment;
    const scopedProjectIds = Array.from(new Set([
      ...(body.data.projectIds ?? []),
      ...(body.data.projectId ? [body.data.projectId] : []),
    ]));
    const scopedServerIds = Array.from(new Set(body.data.serverIds));

    if (body.data.defaultServerId && !scopedServerIds.includes(body.data.defaultServerId)) {
      return reply.status(400).send({ error: "Default server must be included in allowed servers" });
    }

    const ownedProjects = db.select({ id: projects.id })
      .from(projects)
      .where(tokenOwner.isAdmin ? undefined : eq(projects.userId, existing.userId))
      .all();
    const ownedProjectIds = new Set(ownedProjects.map((project) => project.id));
    const invalidProjects = scopedProjectIds.filter((projectId) => !ownedProjectIds.has(projectId));
    if (invalidProjects.length > 0) {
      return reply.status(404).send({ error: `Project scope not found: ${invalidProjects.join(", ")}` });
    }

    const ownedServers = db.select({ id: servers.id })
      .from(servers)
      .where(tokenOwner.isAdmin ? undefined : eq(servers.userId, existing.userId))
      .all();
    const ownedServerIds = new Set(ownedServers.map((server) => server.id));
    const invalidServers = scopedServerIds.filter((serverId) => !ownedServerIds.has(serverId));
    if (invalidServers.length > 0) {
      return reply.status(404).send({ error: `Server scope not found: ${invalidServers.join(", ")}` });
    }

    if (body.data.projectServerId) {
      const link = db.select({
        id: projectServers.id,
        projectId: projectServers.projectId,
        serverId: projectServers.serverId,
        environment: projectServers.environment,
        projectUserId: projects.userId,
        serverUserId: servers.userId,
      })
        .from(projectServers)
        .innerJoin(projects, eq(projectServers.projectId, projects.id))
        .innerJoin(servers, eq(projectServers.serverId, servers.id))
        .where(eq(projectServers.id, body.data.projectServerId))
        .get();
      if (!link || link.serverUserId !== link.projectUserId || (!tokenOwner.isAdmin && link.projectUserId !== existing.userId)) {
        return reply.status(404).send({ error: "Project server link not found" });
      }
      if (body.data.projectId && link.projectId !== body.data.projectId) {
        return reply.status(400).send({ error: "Project server link does not belong to the selected project" });
      }
      environment = link.environment ?? environment;
      if (!scopedProjectIds.includes(link.projectId)) scopedProjectIds.push(link.projectId);
      if (!scopedServerIds.includes(link.serverId)) scopedServerIds.push(link.serverId);
    }

    const previousPermission = normalizeMcpTokenPermission(existing.permission, "read_only");
    const permission = body.data.permission ?? previousPermission;
    if (permission === "read_only" && body.data.canCreateProjects) {
      return reply.status(400).send({ error: "Read-only tokens cannot be granted project creation permission" });
    }
    if (body.data.canCreateProjects && !body.data.allowAllProjects && scopedProjectIds.length === 0) {
      return reply.status(400).send({ error: "Project creation requires a project scope" });
    }

    const row = db.transaction((tx) => {
      const updated = tx.update(mcpTokens)
        .set({
          name: body.data.name,
          projectId: body.data.projectId ?? null,
          projectServerId: body.data.projectServerId ?? null,
          defaultServerId: body.data.defaultServerId ?? null,
          environment,
          allowAllProjects: body.data.allowAllProjects,
          canCreateProjects: body.data.canCreateProjects,
          permission,
        })
        .where(eq(mcpTokens.id, tokenDbId))
        .returning()
        .get();

      tx.delete(mcpTokenProjectScopes).where(eq(mcpTokenProjectScopes.tokenId, tokenDbId)).run();
      tx.delete(mcpTokenServerScopes).where(eq(mcpTokenServerScopes.tokenId, tokenDbId)).run();
      if (!body.data.allowAllProjects && scopedProjectIds.length > 0) {
        tx.insert(mcpTokenProjectScopes)
          .values(scopedProjectIds.map((projectId) => ({ tokenId: tokenDbId, projectId })))
          .run();
      }
      if (scopedServerIds.length > 0) {
        tx.insert(mcpTokenServerScopes)
          .values(scopedServerIds.map((serverId) => ({ tokenId: tokenDbId, serverId })))
          .run();
      }
      return updated;
    });

    writeAudit({ event: "mcp_token_scope_changed", userId: req.user.id, targetUserId: existing.userId, tokenDbId, previousPermission, permission });
    const { tokenId: _tokenId, ...profile } = row;
    return reply.send({ profile });
  });
}
