import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { randomUUID } from "crypto";
import { z } from "zod";
import { agentTokens, servers, users } from "../db/schema.js";
import { db } from "../db/index.js";
import { writeAudit } from "../../shared/job-store.js";

const CreateAgentTokenSchema = z.object({
  name: z.string().min(1).max(100),
  serverId: z.number().int(),
});

// Both the legacy endpoint and the pairing exchange issue the same scoped
// credential. Only a setup credential rotates older keys on first heartbeat.
export function issueAgentToken(
  app: FastifyInstance, store: Pick<typeof db, "insert">,
  server: { id: number; userId: number; agentId: string }, username: string,
  actorId: number, name: string, setupRef?: string,
) {
  const tokenId = randomUUID();
  const token = app.jwt.sign({
    id: server.userId, username, isAdmin: false, tokenKind: "agent", tokenId, agentId: server.agentId,
  });
  const row = store.insert(agentTokens).values({
    userId: server.userId, tokenId, name, agentId: server.agentId, serverId: server.id,
    active: true, setupPending: !!setupRef, setupRef,
  }).returning().get();
  writeAudit({ event: "agent_token_created", userId: actorId, targetUserId: server.userId, tokenDbId: row.id, serverId: server.id });
  const { tokenId: _tokenId, ...profile } = row;
  return { token, profile };
}

export async function agentTokenRoutes(app: FastifyInstance) {
  app.get("/api/agent-tokens", { onRequest: [app.authenticate] }, async (req, reply) => {
    const rows = db
      .select({
        id: agentTokens.id,
        userId: agentTokens.userId,
        username: users.username,
        name: agentTokens.name,
        agentId: agentTokens.agentId,
        serverId: agentTokens.serverId,
        serverName: servers.name,
        active: agentTokens.active,
        setupPending: agentTokens.setupPending,
        createdAt: agentTokens.createdAt,
        lastUsedAt: agentTokens.lastUsedAt,
      })
      .from(agentTokens)
      .leftJoin(servers, eq(agentTokens.serverId, servers.id))
      .leftJoin(users, eq(agentTokens.userId, users.id))
      .where(req.user.isAdmin ? undefined : eq(agentTokens.userId, req.user.id))
      .all();
    return reply.send({ tokens: rows });
  });

  app.post("/api/agent-tokens", { onRequest: [app.authenticate] }, async (req, reply) => {
    const body = CreateAgentTokenSchema.safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid input" });

    const server = db
      .select({ id: servers.id, userId: servers.userId, name: servers.name, agentId: servers.agentId, connectionMode: servers.connectionMode })
      .from(servers)
      .where(req.user.isAdmin ? eq(servers.id, body.data.serverId) : and(eq(servers.id, body.data.serverId), eq(servers.userId, req.user.id)))
      .get();
    if (!server) return reply.status(404).send({ error: "Server not found" });
    if (server.connectionMode !== "agent" || !server.agentId) {
      return reply.status(400).send({ error: "Selected server is not configured for Agent mode" });
    }
    const owner = db.select({ username: users.username, status: users.accountStatus }).from(users).where(eq(users.id, server.userId)).get();
    if (!owner || owner.status !== "active") return reply.status(400).send({ error: "Server owner account is unavailable" });

    return reply.header("Cache-Control", "no-store").status(201).send(
      issueAgentToken(app, db, { ...server, agentId: server.agentId }, owner.username, req.user.id, body.data.name),
    );
  });

  app.delete("/api/agent-tokens/:id", { onRequest: [app.authenticate] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = db.select({ userId: agentTokens.userId }).from(agentTokens)
      .where(req.user.isAdmin ? eq(agentTokens.id, Number(id)) : and(eq(agentTokens.id, Number(id)), eq(agentTokens.userId, req.user.id))).get();
    if (!existing) return reply.status(404).send({ error: "Relay Agent Token not found" });
    const removed = db.delete(agentTokens)
      .where(and(eq(agentTokens.id, Number(id)), eq(agentTokens.userId, existing.userId)))
      .run();
    if (!removed.changes) return reply.status(404).send({ error: "Relay Agent Token not found" });
    writeAudit({ event: "agent_token_deleted", userId: req.user.id, targetUserId: existing.userId, tokenDbId: Number(id) });
    return reply.send({ ok: true });
  });
}
