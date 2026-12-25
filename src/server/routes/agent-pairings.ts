import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, eq, gt, isNull, lte, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/index.js";
import { agentPairings, agentTokens, projects, servers, users } from "../db/schema.js";
import { writeAudit } from "../../shared/job-store.js";
import { issueAgentToken } from "./agent-tokens.js";

const lifetimeMs = 10 * 60_000;
const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const machine = z.string().trim().min(1).max(100).regex(/^[\p{L}\p{N}._-]+$/u);
const code = z.string().max(16).transform(value => value.replace(/[-\s]/g, "").toUpperCase())
  .pipe(z.string().regex(/^[A-HJ-NP-Z2-9]{8}$/));
const device = z.object({ deviceSecret: z.string().regex(/^[\w-]{43}$/) });
const setup = z.object({
  serverId: z.number().int().positive().optional(),
  projectId: z.number().int().positive().optional(),
  name: z.string().trim().min(1).max(100).optional(),
  replace: z.boolean().default(false),
});
const approval = setup.extend({ code, machine });
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Actor = FastifyRequest["user"];

function fail(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode });
}

function activeUser(tx: Tx, id: number) {
  const account = tx.select().from(users).where(eq(users.id, id)).get();
  if (account?.accountStatus !== "active") fail(403, "Account unavailable. Start pairing again.");
  return account;
}

function resolveTarget(tx: Tx, actor: Actor, input: z.infer<typeof setup>) {
  const project = input.projectId ? tx.select().from(projects).where(eq(projects.id, input.projectId)).get() : undefined;
  if (input.projectId && (!project || (!actor.isAdmin && project.userId !== actor.id))) fail(404, "Project not found.");
  const ownerId = project?.userId ?? actor.id;
  if (!input.serverId) {
    if (!input.name) fail(400, "Enter a server name.");
    const agentId = "win-" + randomBytes(10).toString("hex");
    const server = tx.insert(servers).values({
      userId: ownerId, name: input.name, connectionMode: "agent", agentId, os: "windows",
      host: "", sshUser: "", publicKey: "", privateKeyPath: "", status: "pending",
    }).returning().get();
    return { id: server.id, name: server.name, userId: ownerId, agentId };
  }

  const server = tx.select().from(servers).where(eq(servers.id, input.serverId)).get();
  if (!server || (!actor.isAdmin && server.userId !== actor.id) || (project && server.userId !== ownerId)) {
    fail(404, "Server not found for this account or project.");
  }
  if (server.connectionMode !== "agent" || !server.agentId || /[\r\n]/.test(server.agentId)) {
    fail(400, "Select a server configured for a Windows agent.");
  }
  // Jobs and heartbeat state are keyed by owner + case-insensitive Agent ID.
  const duplicate = tx.select({ id: servers.id }).from(servers).where(and(
    eq(servers.userId, server.userId), ne(servers.id, server.id), eq(servers.connectionMode, "agent"),
    sql`lower(${servers.agentId}) = lower(${server.agentId})`,
  )).get();
  if (duplicate) fail(409, "Another server uses this Agent ID. Assign unique IDs before pairing.");
  const hasKey = tx.select({ id: agentTokens.id }).from(agentTokens)
    .where(and(eq(agentTokens.serverId, server.id), eq(agentTokens.agentId, server.agentId), eq(agentTokens.active, true))).get();
  const pending = tx.select({ expiresAt: agentPairings.expiresAt }).from(agentPairings)
    .where(eq(agentPairings.serverId, server.id)).get();
  if ((hasKey || (pending && pending.expiresAt > Date.now())) && !input.replace) {
    fail(409, "Confirm replacement of the current connection before continuing.");
  }
  tx.delete(agentPairings).where(eq(agentPairings.serverId, server.id)).run();
  // Only supersede unactivated setup credentials. The working key remains
  // usable until the replacement Windows service actually checks in.
  tx.update(agentTokens).set({ active: false, setupPending: false })
    .where(and(eq(agentTokens.serverId, server.id), eq(agentTokens.setupPending, true))).run();
  return { id: server.id, name: server.name, userId: server.userId, agentId: server.agentId };
}

function review(tx: Pick<typeof db, "select">, value: string) {
  const row = tx.select().from(agentPairings).where(and(
    eq(agentPairings.codeHash, digest(value)), isNull(agentPairings.serverId), gt(agentPairings.expiresAt, Date.now()),
  )).get();
  if (!row) fail(404, "Code invalid, already used or expired. Get a new code on the Windows agent.");
  return row;
}

export async function agentPairingRoutes(app: FastifyInstance) {
  // Bounded per-process request counters. No codes, URLs or secrets in logs.
  const attempts = new Map<string, number>();
  let resetAt = Date.now() + 60_000;
  function limit(key: string, max: number) {
    if (Date.now() >= resetAt) { attempts.clear(); resetAt = Date.now() + 60_000; }
    if (!attempts.has(key) && attempts.size >= 8192) fail(429, "Too many requests. Retry in one minute.");
    const count = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, count);
    if (count > max) fail(429, "Too many requests. Retry in one minute.");
  }
  app.addHook("onRequest", async (_req, reply) => { reply.header("Cache-Control", "no-store"); });
  app.setErrorHandler((error, req, reply) => {
    if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
      return reply.status(error.statusCode).send({ error: error.message });
    }
    req.log.error({ err: error }, "Agent setup failed");
    return reply.status(500).send({ error: "Could not complete agent setup. Try again." });
  });
  const web = { onRequest: [app.authenticate], bodyLimit: 2048 };

  app.post("/api/agent-pairings/start", { bodyLimit: 1024 }, async (req, reply) => {
    limit("start:" + req.ip, 30);
    const parsed = z.object({ machine }).safeParse(req.body);
    if (!parsed.success) fail(400, "Invalid computer name.");
    const expiresAt = Date.now() + lifetimeMs;
    const deviceSecret = randomBytes(32).toString("base64url");
    const value = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join("");
    db.delete(agentPairings).where(lte(agentPairings.expiresAt, Date.now())).run();
    db.insert(agentPairings).values({
      machine: parsed.data.machine, deviceHash: digest(deviceSecret), codeHash: digest(value), expiresAt,
    }).run();
    return reply.status(201).send({
      code: value.slice(0, 4) + "-" + value.slice(4), deviceSecret, expiresAt, intervalSeconds: 3,
    });
  });

  app.post("/api/agent-pairings/review", web, async req => {
    limit("code:" + req.user.id, 20);
    const parsed = z.object({ code }).safeParse(req.body);
    if (!parsed.success) fail(400, "Enter the eight-character pairing code.");
    const row = review(db, parsed.data.code);
    return { machine: row.machine, expiresAt: row.expiresAt };
  });

  app.post("/api/agent-pairings/approve", web, async req => {
    limit("code:" + req.user.id, 20);
    const parsed = approval.safeParse(req.body);
    if (!parsed.success) fail(400, "Invalid pairing details.");
    return db.transaction(tx => {
      const row = review(tx, parsed.data.code);
      if (row.machine !== parsed.data.machine) fail(409, "The computer changed. Review the code again.");
      const target = resolveTarget(tx, req.user, parsed.data);
      activeUser(tx, target.userId);
      const setupRef = randomUUID();
      tx.update(agentPairings).set({
        serverId: target.id, agentId: target.agentId, ownerId: target.userId, approvedBy: req.user.id, setupRef,
      }).where(eq(agentPairings.deviceHash, row.deviceHash)).run();
      writeAudit({ event: "agent_pairing_approved", userId: req.user.id, targetUserId: target.userId, serverId: target.id });
      return { server: target, expiresAt: row.expiresAt, setupRef };
    }, { behavior: "immediate" });
  });

  app.post("/api/agent-pairings/manual", web, async req => {
    const parsed = setup.safeParse(req.body);
    if (!parsed.success) fail(400, "Invalid server details.");
    return db.transaction(tx => {
      const target = resolveTarget(tx, req.user, parsed.data);
      const owner = activeUser(tx, target.userId);
      const setupRef = randomUUID();
      const { token } = issueAgentToken(app, tx, target, owner.username, req.user.id, target.name, setupRef);
      return { server: target, token, setupRef };
    }, { behavior: "immediate" });
  });

  app.post("/api/agent-pairings/cancel", { bodyLimit: 1024 }, async req => {
    limit("cancel:" + req.ip, 60);
    const parsed = device.safeParse(req.body);
    if (!parsed.success) fail(400, "Invalid pairing session.");
    db.delete(agentPairings).where(eq(agentPairings.deviceHash, digest(parsed.data.deviceSecret))).run();
    return { ok: true };
  });

  app.post("/api/agent-pairings/poll", { bodyLimit: 1024 }, async req => {
    const parsed = device.safeParse(req.body);
    if (!parsed.success) fail(400, "Invalid pairing session.");
    const hash = digest(parsed.data.deviceSecret);
    const row = db.select().from(agentPairings).where(eq(agentPairings.deviceHash, hash)).get();
    if (!row || row.expiresAt <= Date.now()) fail(410, "Pairing expired or cancelled.");
    limit("poll:" + hash, 40);
    if (!row.serverId) return { state: "pending" };
    // Delete and issue in one transaction. Only the initiating device can
    // redeem the approval, even across concurrent requests or app restarts.
    return db.transaction(tx => {
      const grant = tx.delete(agentPairings).where(and(
        eq(agentPairings.deviceHash, hash), gt(agentPairings.expiresAt, Date.now()),
      )).returning().get();
      if (!grant?.approvedBy || !grant.serverId || !grant.ownerId || !grant.setupRef) fail(410, "Pairing no longer available.");
      const actor = activeUser(tx, grant.approvedBy);
      const owner = activeUser(tx, grant.ownerId);
      const server = tx.select().from(servers).where(eq(servers.id, grant.serverId)).get();
      if (!server || server.userId !== owner.id || (!actor.isAdmin && owner.id !== actor.id) ||
          server.connectionMode !== "agent" || !server.agentId || server.agentId !== grant.agentId) {
        fail(403, "Server configuration changed. Start pairing again.");
      }
      const { token } = issueAgentToken(app, tx, { ...server, agentId: server.agentId }, owner.username, actor.id, server.name, grant.setupRef);
      return { state: "approved", agentId: server.agentId, token };
    }, { behavior: "immediate" });
  });
}
