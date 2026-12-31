import type { FastifyInstance } from "fastify";
import { eq, and, ne, sql, gt, desc } from "drizzle-orm";
import { db } from "../db/index.js";
import { agentPairings, agentTokens, limsInstances, projects, projectServers, servers } from "../db/schema.js";
import { z } from "zod";
import { execFile } from "child_process";
import { promisify } from "util";
import { mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { agentHeartbeatIsFresh, getAgentStore } from "../../shared/agent-store.js";
import { NodeSSH } from "node-ssh";
import { createHash, randomUUID } from "crypto";
import { quotePosix, quotePowerShell } from "../../shared/shell-utils.js";
import { resolveWorkspacePath } from "../../shared/workspace-path.js";
import "dotenv/config";

const execFileAsync = promisify(execFile);
const SSH_KEYS_DIR = process.env.SSH_KEYS_DIR ?? "/workspace/.ssh-keys";

const AddServerSchema = z.object({
  name: z.string().min(1).max(100),
  host: z.string().optional(),
  port: z.number().int().min(1).max(65535).default(22),
  sshUser: z.string().optional(),
  os: z.enum(["linux", "windows"]).default("linux"),
  connectionMode: z.enum(["ssh", "agent"]).default("ssh"),
  agentId: z.string().max(120).optional(),
});

async function generateSshKeyPair(keyPath: string): Promise<string> {
  mkdirSync(join(keyPath, ".."), { recursive: true });
  await execFileAsync("ssh-keygen", [
    "-t", "ed25519",
    "-f", keyPath,
    "-N", "", // no passphrase
    "-C", "remote-ops-mcp",
  ]);
  return readFileSync(`${keyPath}.pub`, "utf8").trim();
}

function encodedPowerShell(script: string): string {
  return `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;
}

async function detectTargetOs(ssh: NodeSSH): Promise<"windows" | "linux"> {
  const probe = await ssh.execCommand(encodedPowerShell("[Console]::Write([Environment]::OSVersion.Platform)"));
  return probe.code === 0 && probe.stdout.trim().toLowerCase() === "win32nt" ? "windows" : "linux";
}

async function installPublicKey(ssh: NodeSSH, os: "windows" | "linux", publicKey: string) {
  if (os === "windows") {
    const keyPath = "C:\\ProgramData\\ssh\\administrators_authorized_keys";
    return ssh.execCommand(encodedPowerShell(`
$ErrorActionPreference = "Stop"
$keyPath = ${quotePowerShell(keyPath)}
$publicKey = ${quotePowerShell(publicKey)}
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $keyPath) | Out-Null
if (-not (Test-Path -LiteralPath $keyPath) -or -not (Select-String -LiteralPath $keyPath -SimpleMatch $publicKey -Quiet)) {
  Add-Content -LiteralPath $keyPath -Value $publicKey
}
& icacls $keyPath /inheritance:r /grant "SYSTEM:(F)" /grant "Administrators:(F)" | Out-Null
[Console]::Write("KEY_ADDED")
`));
  }
  return ssh.execCommand([
    "mkdir -p -- ~/.ssh",
    "chmod 700 ~/.ssh",
    `grep -Fqx -- ${quotePosix(publicKey)} ~/.ssh/authorized_keys 2>/dev/null || printf '%s\\n' ${quotePosix(publicKey)} >> ~/.ssh/authorized_keys`,
    "chmod 600 ~/.ssh/authorized_keys",
    "printf KEY_ADDED",
  ].join(" && "));
}

function agentIdInUse(userId: number, id: string, except?: number) {
  return db.select({ id: servers.id }).from(servers).where(and(
    eq(servers.userId, userId), eq(servers.connectionMode, "agent"), except ? ne(servers.id, except) : undefined,
    sql`lower(${servers.agentId}) = lower(${id})`,
  )).get();
}

function agentStatus(server: typeof servers.$inferSelect, now: number) {
  if ((server.connectionMode ?? "ssh") === "ssh") {
    const endpoint = [server.id, server.userId, server.host, server.port ?? 22, server.sshUser, server.publicKey];
    return { connectionMode: "ssh", port: server.port ?? 22,
      setupRef: "ssh-" + createHash("sha256").update(JSON.stringify(endpoint)).digest("hex") };
  }
  if (server.connectionMode !== "agent" || !server.agentId) return {};
  const state = getAgentStore().getAgentState(server.userId, server.agentId);
  const lastSeenAt = state?.lastSeenAt ?? null;
  const heartbeat = !lastSeenAt ? "never_seen" : agentHeartbeatIsFresh(lastSeenAt, now) ? "online" : "offline";
  const pairing = db.select({ expiresAt: agentPairings.expiresAt, ref: agentPairings.setupRef }).from(agentPairings)
    .where(and(eq(agentPairings.serverId, server.id), gt(agentPairings.expiresAt, now))).get();
  const keys = db.select({ id: agentTokens.id, pending: agentTokens.setupPending, ref: agentTokens.setupRef }).from(agentTokens)
    .where(and(eq(agentTokens.serverId, server.id), eq(agentTokens.agentId, server.agentId), eq(agentTokens.active, true)))
    .orderBy(desc(agentTokens.id)).all();
  const setupState = pairing ? "approved" : keys.some(key => key.pending) ? "waiting" :
    !keys.length ? "unpaired" : heartbeat === "never_seen" ? "waiting" : heartbeat;
  // Pending replacements keep their approval reference until their first heartbeat
  // retires older keys. An active set with multiple credentials has its own identity.
  const setupRef = pairing?.ref ?? keys.find(key => key.pending)?.ref ?? (keys.length === 1 ? keys[0].ref : null) ?? (keys.length
    ? "legacy-" + createHash("sha256").update(JSON.stringify([server.id, server.agentId, keys.map(key => key.id)])).digest("hex")
    : undefined);
  return { heartbeat, lastSeenAt, machine: state?.machine, setupState, pairingExpiresAt: pairing?.expiresAt,
    hasCredentials: keys.length > 0, setupRef };
}

export const setupChanged = "Server connection changed or is offline. Reopen setup to confirm the target.";

// SSH operations outlive the initial lookup. Never apply their result to a replacement host.
function recordSshResult(server: typeof servers.$inferSelect, result: { status?: "connected" | "failed"; os?: string }) {
  return db.update(servers).set(result).where(and(
    eq(servers.id, server.id), eq(servers.userId, server.userId),
    sql`coalesce(${servers.connectionMode}, 'ssh') = 'ssh'`,
    eq(servers.host, server.host), sql`coalesce(${servers.port}, 22) = ${server.port ?? 22}`,
    eq(servers.sshUser, server.sshUser), eq(servers.publicKey, server.publicKey),
    eq(servers.privateKeyPath, server.privateKeyPath),
  )).run().changes === 1;
}

// Older API clients do not provide this precondition. The setup wizard always does.
export function matchesSetup(server: typeof servers.$inferSelect, expected: string | undefined, requireReady = true) {
  if (expected === undefined) return true;
  const state = agentStatus(server, Date.now());
  if (!expected || state.setupRef !== expected) return false;
  if (!requireReady) return true;
  return (server.connectionMode ?? "ssh") === "ssh" ? server.status === "connected" : state.setupState === "online";
}

// Load the console summary in two batched queries, independent of the server count.
function serverOverview(ownerId: number | undefined) {
  const scope = ownerId === undefined ? undefined : eq(servers.userId, ownerId);
  const counts = db.select({ id: servers.id, count: sql<number>`count(*)` })
    .from(servers).innerJoin(limsInstances, and(eq(limsInstances.serverId, servers.id), eq(limsInstances.userId, servers.userId)))
    .where(scope).groupBy(servers.id).all();
  const rows = db.select({
    serverId: servers.id, projectId: projects.id, projectName: projects.name,
    environment: projectServers.environment, instanceName: limsInstances.name,
  }).from(servers)
    .innerJoin(projectServers, eq(servers.id, projectServers.serverId))
    .innerJoin(projects, and(eq(projects.id, projectServers.projectId), eq(projects.userId, servers.userId)))
    .leftJoin(limsInstances, and(eq(limsInstances.id, projectServers.limsInstanceId),
      eq(limsInstances.serverId, servers.id), eq(limsInstances.userId, servers.userId)))
    .where(scope).all();
  const links = new Map<number, typeof rows>();
  for (const row of rows) {
    const group = links.get(row.serverId) ?? [];
    group.push(row);
    links.set(row.serverId, group);
  }
  const instances = new Map(counts.map(row => [row.id, row.count]));
  return (id: number) => ({ instanceCount: instances.get(id) ?? 0, links: links.get(id) ?? [] });
}

export async function serverRoutes(app: FastifyInstance) {
  // List servers
  app.get(
    "/api/servers",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const result = db
        .select()
        .from(servers)
        .where(req.user.isAdmin ? undefined : eq(servers.userId, req.user.id))
        .all();
      // Don't expose private key path
      const now = Date.now();
      const overview = (req.query as { overview?: string }).overview === "1"
        ? serverOverview(req.user.isAdmin ? undefined : req.user.id) : undefined;
      const sanitized = result.map(row => {
        const { privateKeyPath: _path, ...server } = row;
        return { ...server, ...agentStatus(row, now), ...overview?.(row.id) };
      });
      return reply.header("Cache-Control", "no-store").send({ servers: sanitized });
    }
  );

  // Add server (generates SSH key pair)
  app.post(
    "/api/servers",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const body = AddServerSchema.safeParse(req.body);
      if (!body.success) {
        return reply.status(400).send({ error: "Invalid input" });
      }

      const { name, port, os, connectionMode } = body.data;
      const host = body.data.host?.trim() ?? "";
      const sshUser = body.data.sshUser?.trim() ?? "";
      const agentId = body.data.agentId?.trim() || undefined;
      const userId = req.user.id;

      if (connectionMode === "ssh" && (!host || !sshUser)) {
        return reply.status(400).send({ error: "Host and SSH user are required for SSH servers" });
      }
      if (connectionMode === "agent" && (!agentId || /[\r\n]/.test(agentId))) {
        return reply.status(400).send({ error: "Agent ID is required for Agent servers" });
      }
      if (connectionMode === "agent" && agentId && agentIdInUse(userId, agentId)) {
        return reply.status(409).send({ error: "This Agent ID already exists. Continue setup on the existing server." });
      }

      // Generate unique key pair for this server
      const keyPath = resolveWorkspacePath(SSH_KEYS_DIR, `user-${userId}/${randomUUID()}`);

      let publicKey = "";
      if (connectionMode === "ssh") {
        try {
          publicKey = await generateSshKeyPair(keyPath);
        } catch (err) {
          return reply.status(500).send({ error: "Failed to generate SSH key pair" });
        }
      }

      const result = db
        .insert(servers)
        .values({
          userId,
          name,
          host,
          port,
          sshUser,
          connectionMode,
          agentId,
          os,
          privateKeyPath: keyPath,
          publicKey,
          status: "pending",
        })
        .returning()
        .get();

      return reply.status(201).send({
        server: { ...result, privateKeyPath: undefined, ...agentStatus(result, Date.now()) },
        publicKey,
        instructions: connectionMode === "ssh"
          ? `Add this public key to ${sshUser}@${host}:~/.ssh/authorized_keys, then call /api/servers/${result.id}/test`
          : `Install RelayAgent.Client.exe on the server and configure Agent ID '${agentId}'.`,
      });
    }
  );

  // Get server details + public key
  app.get(
    "/api/servers/:id",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const server = db
        .select()
        .from(servers)
        .where(req.user.isAdmin ? eq(servers.id, Number(id)) : and(eq(servers.id, Number(id)), eq(servers.userId, req.user.id)))
        .get();
      if (!server) return reply.status(404).send({ error: "Not found" });
      const { privateKeyPath, ...safe } = server;
      return reply.header("Cache-Control", "no-store").send({ server: { ...safe, ...agentStatus(server, Date.now()) } });
    }
  );

  // Edit server
  app.put(
    "/api/servers/:id",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const EditSchema = z.object({
        name: z.string().min(1).max(100).optional(),
        host: z.string().min(1).optional(),
        port: z.number().int().min(1).max(65535).optional(),
        sshUser: z.string().optional(),
        os: z.enum(["linux", "windows"]).optional(),
        connectionMode: z.enum(["ssh", "agent"]).optional(),
        agentId: z.string().max(120).optional(),
      });
      const body = EditSchema.safeParse(req.body);
      if (!body.success) return reply.status(400).send({ error: "Invalid input" });

      const server = db
        .select()
        .from(servers)
        .where(req.user.isAdmin ? eq(servers.id, Number(id)) : and(eq(servers.id, Number(id)), eq(servers.userId, req.user.id)))
        .get();
      if (!server) return reply.status(404).send({ error: "Not found" });
      const nextConnectionMode = body.data.connectionMode ?? server.connectionMode ?? "ssh";
      if (nextConnectionMode === "ssh" && (!(body.data.host ?? server.host).trim() || !(body.data.sshUser ?? server.sshUser).trim())) {
        return reply.status(400).send({ error: "Host and SSH user are required for SSH servers" });
      }
      if (nextConnectionMode === "agent" && !(body.data.agentId ?? server.agentId)) {
        return reply.status(400).send({ error: "Agent ID is required for Agent servers" });
      }
      const nextId = (body.data.agentId ?? server.agentId)?.trim();
      if (nextConnectionMode === "agent" && (!nextId || /[\r\n]/.test(nextId) || agentIdInUse(server.userId, nextId, server.id))) {
        return reply.status(409).send({ error: "Enter a unique Agent ID." });
      }
      if (body.data.agentId !== undefined) body.data.agentId = nextId;

      // A paired Windows server has no SSH key until it is switched to SSH.
      let keys: { privateKeyPath: string; publicKey: string } | undefined;
      if (nextConnectionMode === "ssh" && !server.publicKey) {
        try {
          const privateKeyPath = resolveWorkspacePath(SSH_KEYS_DIR, `user-${server.userId}/${randomUUID()}`);
          keys = { privateKeyPath, publicKey: await generateSshKeyPair(privateKeyPath) };
        } catch {
          return reply.status(500).send({ error: "Failed to generate SSH key pair" });
        }
      }
      const updated = db.transaction(tx => {
        if (server.connectionMode === "agent" && (nextConnectionMode !== "agent" || nextId !== server.agentId)) {
          tx.delete(agentPairings).where(eq(agentPairings.serverId, server.id)).run();
          tx.update(agentTokens).set({ active: false, setupPending: false })
            .where(and(eq(agentTokens.serverId, server.id), eq(agentTokens.setupPending, true))).run();
        }
        return tx.update(servers).set({ ...body.data, ...keys, status: "pending" })
          .where(eq(servers.id, server.id)).returning().get();
      });

      const { privateKeyPath, ...safe } = updated;
      return reply.send({ server: { ...safe, ...agentStatus(updated, Date.now()) }, publicKey: keys?.publicKey });
    }
  );

  // Test connectivity
  app.post(
    "/api/servers/:id/test",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const server = db
        .select()
        .from(servers)
        .where(req.user.isAdmin ? eq(servers.id, Number(id)) : and(eq(servers.id, Number(id)), eq(servers.userId, req.user.id)))
        .get();
      if (!server) return reply.status(404).send({ error: "Not found" });
      const body = z.object({ expectedSetupRef: z.string().optional() }).safeParse(req.body ?? {});
      if (!body.success || !matchesSetup(server, body.data.expectedSetupRef, false)) {
        return reply.status(409).send({ error: setupChanged });
      }
      if ((server.connectionMode ?? "ssh") === "agent") {
        return reply.send({ ok: true, output: "Agent server saved. Use Relay Agent Client heartbeat to verify runtime connectivity." });
      }

      const ssh = new NodeSSH();
      try {
        await ssh.connect({
          host: server.host,
          port: server.port ?? 22,
          username: server.sshUser,
          privateKeyPath: server.privateKeyPath,
          readyTimeout: 10000,
        });
        const result = await ssh.execCommand("echo ok");
        const detectedOs = await detectTargetOs(ssh);
        ssh.dispose();

        if (!recordSshResult(server, { status: "connected", os: detectedOs })) {
          return reply.status(409).send({ error: setupChanged });
        }

        return reply.send({ ok: true, output: result.stdout });
      } catch (err: any) {
        if (!recordSshResult(server, { status: "failed" })) return reply.status(409).send({ error: setupChanged });
        return reply.status(502).send({ ok: false, error: err.message });
      }
    }
  );

  // Push public key to server (requires password auth for initial setup)
  app.post(
    "/api/servers/:id/push-key",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const { password, expectedSetupRef } = (req.body ?? {}) as { password?: string; expectedSetupRef?: string };
      if (!password) return reply.status(400).send({ error: "Password required for initial key push" });

      const server = db
        .select()
        .from(servers)
        .where(req.user.isAdmin ? eq(servers.id, Number(id)) : and(eq(servers.id, Number(id)), eq(servers.userId, req.user.id)))
        .get();
      if (!server) return reply.status(404).send({ error: "Not found" });
      if ((server.connectionMode ?? "ssh") === "agent") {
        return reply.status(400).send({ error: "SSH key setup is not used for Agent connection mode" });
      }
      if (!matchesSetup(server, expectedSetupRef, false)) return reply.status(409).send({ error: setupChanged });

      const ssh = new NodeSSH();
      try {
        await ssh.connect({
          host: server.host,
          port: server.port ?? 22,
          username: server.sshUser,
          password,
          readyTimeout: 10000,
        });

        const detectedOs = await detectTargetOs(ssh);
        const result = await installPublicKey(ssh, detectedOs, server.publicKey);
        ssh.dispose();
        if (!result.stdout.includes("KEY_ADDED")) {
          throw new Error(result.stderr || "Failed to install public key");
        }
        if (!recordSshResult(server, { os: detectedOs })) return reply.status(409).send({ error: setupChanged });

        return reply.send({ ok: true, message: "Public key added. Run /test to verify." });
      } catch (err: any) {
        return reply.status(502).send({ ok: false, error: err.message });
      }
    }
  );

  // Setup: push key via password + test (SSE streaming)
  app.post(
    "/api/servers/:id/setup",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const { password, expectedSetupRef } = (req.body ?? {}) as { password?: string; expectedSetupRef?: string };
      if (!password) return reply.status(400).send({ error: "Password required" });

      const server = db
        .select()
        .from(servers)
        .where(req.user.isAdmin ? eq(servers.id, Number(id)) : and(eq(servers.id, Number(id)), eq(servers.userId, req.user.id)))
        .get();
      if (!server) return reply.status(404).send({ error: "Not found" });
      if ((server.connectionMode ?? "ssh") === "agent") {
        return reply.status(400).send({ error: "SSH setup is not used for Agent connection mode" });
      }
      if (!matchesSetup(server, expectedSetupRef, false)) return reply.status(409).send({ error: setupChanged });

      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });

      const send = (type: "log" | "success" | "error", message: string) => {
        reply.raw.write(`data: ${JSON.stringify({ type, message })}\n\n`);
      };

      try {
        send("log", `Connecting to ${server.sshUser}@${server.host}:${server.port ?? 22} with password...`);
        const ssh1 = new NodeSSH();
        await ssh1.connect({
          host: server.host,
          port: server.port ?? 22,
          username: server.sshUser,
          password,
          readyTimeout: 15000,
        });
        const detectedOs = await detectTargetOs(ssh1);
        const isWindows = detectedOs === "windows";
        send("log", `Target OS: ${isWindows ? "Windows" : "Linux/Unix"}`);

        send("log", isWindows
          ? "Writing public key to C:\\ProgramData\\ssh\\administrators_authorized_keys..."
          : "Writing public key to ~/.ssh/authorized_keys...");
        const r1 = await installPublicKey(ssh1, detectedOs, server.publicKey);
        if (r1.stdout) send("log", r1.stdout.trim());
        if (r1.stderr) send("log", r1.stderr.trim());
        const keyWritten = r1.stdout.includes("KEY_ADDED");
        ssh1.dispose();

        if (!keyWritten) {
          throw new Error("Failed to write public key");
        }
        send("log", "Public key written. Testing key-based auth...");

        const ssh2 = new NodeSSH();
        await ssh2.connect({
          host: server.host,
          port: server.port ?? 22,
          username: server.sshUser,
          privateKeyPath: server.privateKeyPath,
          readyTimeout: 15000,
        });
        const r2 = await ssh2.execCommand("echo SSH_OK");
        ssh2.dispose();

        if (r2.stdout.includes("SSH_OK")) {
          if (recordSshResult(server, { status: "connected", os: detectedOs })) {
            send("success", "Setup complete — server is now connected!");
          } else send("error", setupChanged);
        } else {
          throw new Error("Key auth test failed");
        }
      } catch (err: any) {
        const applied = recordSshResult(server, { status: "failed" });
        send("error", applied ? `Setup failed: ${err.message}` : setupChanged);
      }

      reply.raw.end();
    }
  );

  // Delete server
  app.delete(
    "/api/servers/:id",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const server = db
        .select()
        .from(servers)
        .where(req.user.isAdmin ? eq(servers.id, Number(id)) : and(eq(servers.id, Number(id)), eq(servers.userId, req.user.id)))
        .get();
      if (!server) return reply.status(404).send({ error: "Not found" });

      db.delete(servers).where(eq(servers.id, Number(id))).run();
      return reply.send({ ok: true });
    }
  );
}
