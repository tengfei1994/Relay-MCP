import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getAgentStore } from "../../shared/agent-store.js";
import { agentTokens, users, servers } from "../db/schema.js";
import { and, eq, lt } from "drizzle-orm";
import { db } from "../db/index.js";
import { writeAudit } from "../../shared/job-store.js";

declare module "fastify" {
  interface FastifyRequest {
    pendingAgentCredential: { id: number; serverId: number } | null;
  }
}

const HeartbeatSchema = z.object({
  agentId: z.string().min(1).max(120),
  machine: z.string().max(120).optional(),
  ts: z.string().max(80).optional(),
});

const AgentEventSchema = z.object({
  level: z.string().max(40).optional(),
  message: z.string().max(4000).optional(),
  data: z.unknown().optional(),
});

const AgentResultSchema = z.object({
  status: z.string().max(80),
  message: z.string().max(4000).nullish().transform((value) => value ?? undefined),
  exitCode: z.number().int().optional(),
  stdout: z.string().max(1000000).nullish().transform((value) => value ?? undefined),
  stderr: z.string().max(1000000).nullish().transform((value) => value ?? undefined),
});

export async function agentRoutes(app: FastifyInstance) {
  const store = getAgentStore();
  app.decorateRequest("pendingAgentCredential", null);
  const authenticateAgent = async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      await req.jwtVerify();
      if (req.user.tokenKind !== "agent" || !req.user.tokenId || !req.user.agentId) throw new Error("Agent endpoints require an Agent token");
      const requestedAgentId = (req.params as { agentId?: string })?.agentId;
      if (requestedAgentId && requestedAgentId.toLowerCase() !== String(req.user.agentId ?? "").toLowerCase()) {
        throw new Error("Agent token is not valid for this Agent ID");
      }
      const row = db.select({ id: agentTokens.id, serverId: servers.id, setupPending: agentTokens.setupPending })
        .from(agentTokens)
        .innerJoin(users, eq(users.id, agentTokens.userId))
        .innerJoin(servers, eq(servers.id, agentTokens.serverId))
        .where(and(
          eq(agentTokens.tokenId, req.user.tokenId),
          eq(agentTokens.userId, req.user.id),
          eq(agentTokens.active, true),
          eq(users.accountStatus, "active"),
          eq(servers.userId, req.user.id),
          eq(servers.agentId, req.user.agentId),
          eq(servers.connectionMode, "agent"),
        ))
        .get();
      if (!row) throw new Error("Agent token is revoked or not found");
      if (row.setupPending) {
        if (req.routeOptions.url !== "/api/agents/heartbeat" && req.routeOptions.url !== "/api/agents/:agentId") {
          throw new Error("Check in before requesting jobs");
        }
        req.pendingAgentCredential = { id: row.id, serverId: row.serverId };
      }
      db.update(agentTokens)
        .set({ lastUsedAt: new Date().toISOString() })
        .where(eq(agentTokens.id, row.id))
        .run();
    } catch (error) {
      return reply.status(401).send({ error: error instanceof Error ? error.message : "Invalid Agent token" });
    }
  };

  const agentAuth = { onRequest: [authenticateAgent] };
  app.post("/api/agents/heartbeat", agentAuth, async (req, reply) => {
    const body = HeartbeatSchema.safeParse(req.body);
    if (!body.success) {
      return reply.status(400).send({ error: "Invalid heartbeat", details: body.error.issues });
    }
    if (
      req.user.tokenKind === "agent" &&
      body.data.agentId.toLowerCase() !== String(req.user.agentId ?? "").toLowerCase()
    ) {
      return reply.status(401).send({ error: "Agent token is not valid for this Agent ID" });
    }

    // Never rotate on a status check, a failed authentication or another
    // agent's heartbeat. Only retire credentials older than the new one.
    const pending = req.pendingAgentCredential;
    const state = store.heartbeat({
      agentId: body.data.agentId,
      userId: req.user.id,
      username: req.user.username,
      machine: body.data.machine,
      lastClientTimestamp: body.data.ts,
    });
    if (pending) {
      const serverId = pending.serverId;
      db.transaction(tx => {
        const activated = tx.update(agentTokens).set({ setupPending: false }).where(and(
          eq(agentTokens.id, pending.id), eq(agentTokens.active, true), eq(agentTokens.setupPending, true),
        )).run();
        if (!activated.changes) return;
        const retired = tx.update(agentTokens).set({ active: false }).where(and(eq(agentTokens.serverId, serverId),
          eq(agentTokens.active, true), lt(agentTokens.id, pending.id))).run();
        writeAudit({ event: "agent_setup_connected", serverId, userId: req.user.id, tokenDbId: pending.id, retired: retired.changes });
      });
    }
    return reply.send({ ok: true, agent: state });
  });

  app.get("/api/agents/:agentId", agentAuth, async (req, reply) => {
    const { agentId } = req.params as { agentId: string };
    // During replacement, a heartbeat from the old credential belongs to the previous connection.
    const state = req.pendingAgentCredential ? undefined : store.getAgentState(req.user.id, agentId);
    if (!state) {
      return reply.status(404).send({ error: "Agent has not checked in" });
    }
    return reply.send({ agent: state });
  });

  app.get("/api/agents/:agentId/jobs/next", agentAuth, async (req, reply) => {
    const { agentId } = req.params as { agentId: string };
    const job = store.claimNextJob(req.user.id, agentId);
    if (!job) return reply.status(204).send();
    return reply.send({
      jobId: job.id,
      kind: job.kind,
      payload: job.payload,
      timeoutMs: job.timeoutMs,
    });
  });

  app.post("/api/agents/:agentId/jobs/:jobId/events", agentAuth, async (req, reply) => {
    const body = AgentEventSchema.safeParse(req.body);
    if (!body.success) {
      return reply.status(400).send({ error: "Invalid event", details: body.error.issues });
    }
    const { agentId, jobId } = req.params as { agentId: string; jobId: string };
    store.appendEvent(req.user.id, agentId, jobId, body.data);
    req.log.info({ agentId, jobId, event: body.data }, "Relay agent job event");
    return reply.send({ ok: true });
  });

  app.post("/api/agents/:agentId/jobs/:jobId/result", agentAuth, async (req, reply) => {
    const body = AgentResultSchema.safeParse(req.body);
    if (!body.success) {
      return reply.status(400).send({ error: "Invalid result", details: body.error.issues });
    }
    const { agentId, jobId } = req.params as { agentId: string; jobId: string };
    store.completeJob(req.user.id, agentId, jobId, body.data);
    req.log.info({ agentId, jobId, result: body.data }, "Relay agent job result");
    return reply.send({ ok: true });
  });
}
