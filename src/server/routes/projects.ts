import type { FastifyInstance, FastifyReply } from "fastify";
import { eq, and, or, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { limsInstances, projectFileTargets, projectServers, projects, servers, users } from "../db/schema.js";
import { z } from "zod";
import { unzipSync } from "fflate";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "fs";
import { join, relative, sep } from "path";
import "dotenv/config";
import { createProjectWorkspace, resolveWorkspacePath } from "../../shared/workspace-path.js";
import { writeAudit } from "../../shared/job-store.js";

const WORKSPACE_ROOT = process.env.WORKSPACE_ROOT ?? "/workspace";
const MAX_FILE_PREVIEW_BYTES = 1_000_000;
const MAX_BINARY_PREVIEW_BYTES = 16 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 5_000;
const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;

function workspaceKey(root: string, absolute: string): string {
  return relative(root, absolute).split(sep).join("/");
}

function workspaceSize(root: string): number {
  let total = 0;
  const pending = [root];
  while (pending.length) {
    const current = pending.pop()!;
    let entries;
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      try {
        if (entry.isDirectory()) pending.push(fullPath);
        else if (entry.isFile()) total += statSync(fullPath).size;
      } catch { /* Ignore files that disappear or cannot be read while measuring. */ }
    }
  }
  return total;
}

function targetSubtree(projectId: number, path: string) {
  const prefix = path + "/";
  return and(eq(projectFileTargets.projectId, projectId), or(
    eq(projectFileTargets.path, path),
    sql`substr(${projectFileTargets.path}, 1, length(${prefix})) = ${prefix}`,
  ));
}

const CreateProjectSchema = z.object({
  name: z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/),
  description: z.string().max(500).optional(),
});

function sendFileError(reply: FastifyReply, error: unknown, fallback: string, defaultStatus = 500) {
  const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : undefined;
  const status = code === "EACCES" || code === "EPERM" ? 403 : code === "ENOENT" ? 404 : defaultStatus;
  return reply.status(status).send({ error: fallback });
}

function sendPathError(reply: FastifyReply, error: unknown) {
  if (typeof error === "object" && error !== null && "code" in error) return sendFileError(reply, error, "Unable to access project path");
  return reply.status(400).send({ error: error instanceof Error ? error.message : "Invalid project path" });
}

function projectForUser(id: number, userId: number, isAdmin: boolean) {
  return db
    .select()
    .from(projects)
    .where(isAdmin ? eq(projects.id, id) : and(eq(projects.id, id), eq(projects.userId, userId)))
    .get();
}

function mimeTypeForPath(path: string): string {
  const extension = path.split(".").pop()?.toLowerCase();
  return ({
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon", avif: "image/avif",
  } as Record<string, string>)[extension ?? ""] ?? "application/octet-stream";
}

function zipEntries(filePath: string): Array<{ path: string; size: number; type: "file" | "directory" }> {
  const archive = readFileSync(filePath);
  if (archive.byteLength > MAX_ARCHIVE_BYTES) throw new Error(`Archive preview is limited to ${MAX_ARCHIVE_BYTES} bytes`);
  let entryCount = 0;
  let declaredBytes = 0;
  const files = unzipSync(archive, {
    filter: (entry) => {
      entryCount += 1;
      if (entryCount > MAX_ARCHIVE_ENTRIES) throw new Error(`Archive contains more than ${MAX_ARCHIVE_ENTRIES} entries`);
      if (entry.originalSize !== undefined) {
        declaredBytes += entry.originalSize;
        if (declaredBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) throw new Error(`Archive expands beyond the ${MAX_ARCHIVE_UNCOMPRESSED_BYTES} byte preview limit`);
      }
      return true;
    },
  });
  const names = Object.keys(files);
  if (names.length > MAX_ARCHIVE_ENTRIES) throw new Error(`Archive contains more than ${MAX_ARCHIVE_ENTRIES} entries`);
  let totalBytes = 0;
  const entries = names.map((path) => {
    const bytes = files[path];
    totalBytes += bytes.byteLength;
    return { path, size: bytes.byteLength, type: path.endsWith("/") ? "directory" as const : "file" as const };
  });
  if (totalBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) throw new Error(`Archive expands beyond the ${MAX_ARCHIVE_UNCOMPRESSED_BYTES} byte preview limit`);
  return entries.sort((left, right) => left.path.localeCompare(right.path));
}

export async function projectRoutes(app: FastifyInstance) {
  // List projects for current user
  app.get(
    "/api/projects",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const userId = req.user.id;
      const result = db
        .select({ id: projects.id, userId: projects.userId, ownerUsername: users.username, name: projects.name, description: projects.description, createdAt: projects.createdAt })
        .from(projects)
        .leftJoin(users, eq(projects.userId, users.id))
        .where(req.user.isAdmin ? undefined : eq(projects.userId, userId))
        .all();
      return reply.send({ projects: result });
    }
  );

  // Create project
  app.post(
    "/api/projects",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const body = CreateProjectSchema.safeParse(req.body);
      if (!body.success) {
        return reply.status(400).send({ error: "Invalid input", details: body.error.issues });
      }

      const userId = req.user.id;
      const { name, description } = body.data;

      // Check name uniqueness for user
      const existing = db
        .select()
        .from(projects)
        .where(and(eq(projects.userId, userId), eq(projects.name, name)))
        .get();
      if (existing) {
        return reply.status(409).send({ error: "Project name already exists" });
      }

      const workspacePath = createProjectWorkspace(WORKSPACE_ROOT);

      const result = db
        .insert(projects)
        .values({ userId, name, description: description ?? "", workspacePath })
        .returning()
        .get();

      const { workspacePath: _workspacePath, ...publicProject } = result;
      writeAudit({ event: "project_created", userId, projectId: result.id });
      return reply.status(201).send({ project: publicProject });
    }
  );

  // Get project details
  app.get(
    "/api/projects/:id",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const userId = req.user.id;

      const project = projectForUser(Number(id), userId, req.user.isAdmin);

      if (!project) {
        return reply.status(404).send({ error: "Project not found" });
      }
      const { workspacePath: _workspacePath, ...publicProject } = project;
      return reply.send({ project: publicProject });
    }
  );

  // Delete project
  app.delete(
    "/api/projects/:id",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const userId = req.user.id;

      const project = projectForUser(Number(id), userId, req.user.isAdmin);

      if (!project) {
        return reply.status(404).send({ error: "Project not found" });
      }

      db.delete(projects).where(eq(projects.id, Number(id))).run();
      writeAudit({ event: "project_deleted", userId, projectId: project.id });
      // Note: workspace directory is NOT deleted — manual cleanup required
      return reply.send({ ok: true });
    }
  );

  // List files in project workspace
  app.get(
    "/api/projects/:id/files",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const { path: relPath = "" } = req.query as { path?: string };
      const userId = req.user.id;

      const project = projectForUser(Number(id), userId, req.user.isAdmin);

      if (!project) {
        return reply.status(404).send({ error: "Project not found" });
      }

      let targetDir: string;
      try {
        targetDir = resolveWorkspacePath(project.workspacePath, relPath, { allowRoot: true });
      } catch (error) { return sendPathError(reply, error); }

      if (!existsSync(targetDir)) {
        return reply.status(404).send({ error: "Directory not found" });
      }

      let names: string[];
      try { names = readdirSync(targetDir); }
      catch (error) { return sendFileError(reply, error, "Unable to read directory"); }
      const directory = workspaceKey(project.workspacePath, targetDir);
      const targets = new Map(db.select({
        path: projectFileTargets.path,
        linkId: projectServers.id,
        server: servers.name,
        instance: limsInstances.name,
        environment: projectServers.environment,
      }).from(projectFileTargets)
        .innerJoin(projectServers, and(eq(projectFileTargets.projectServerId, projectServers.id), eq(projectServers.projectId, project.id)))
        .innerJoin(servers, and(eq(projectServers.serverId, servers.id), eq(servers.userId, project.userId)))
        .leftJoin(limsInstances, and(eq(projectServers.limsInstanceId, limsInstances.id), eq(limsInstances.serverId, servers.id)))
        .where(eq(projectFileTargets.projectId, project.id)).all().map((target) => [target.path, target]));
      let inherited: ReturnType<typeof targets.get>;
      for (let ancestor = directory; ancestor; ancestor = ancestor.slice(0, Math.max(0, ancestor.lastIndexOf("/")))) {
        inherited = targets.get(ancestor);
        if (inherited) break;
      }

      const entries = names.flatMap((name) => {
        try {
          const fullPath = resolveWorkspacePath(project.workspacePath, relPath ? join(relPath, name) : name, { mustExist: true });
          const stat = statSync(fullPath);
          const explicit = targets.get(workspaceKey(project.workspacePath, fullPath));
          const target = explicit ?? inherited;
          return [{ name, target, targetInherited: !!target && !explicit, type: stat.isDirectory() ? "directory" : "file", size: stat.isDirectory() ? null : stat.size, modifiedAt: stat.mtime.toISOString() }];
        } catch {
          // Do not expose metadata for broken links or links outside this project.
          return [];
        }
      });

      writeAudit({ event: "project_files_listed", userId, projectId: project.id, path: relPath });
      entries.sort((left, right) => (left.type === right.type ? left.name.localeCompare(right.name) : left.type === "directory" ? -1 : 1));
      return reply.send({ path: relPath, entries });
    }
  );

  app.get(
    "/api/projects/:id/size",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const projectId = Number((req.params as { id: string }).id);
      const project = projectForUser(projectId, req.user.id, req.user.isAdmin);
      if (!project) return reply.status(404).send({ error: "Project not found" });
      return reply.send({ bytes: workspaceSize(project.workspacePath) });
    }
  );

  app.get(
    "/api/projects/:id/files/content",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const projectId = Number((req.params as { id: string }).id);
      const query = z.object({ path: z.string().min(1) }).safeParse(req.query);
      if (!query.success) return reply.status(400).send({ error: "A file path is required" });
      const project = projectForUser(projectId, req.user.id, req.user.isAdmin);
      if (!project) return reply.status(404).send({ error: "Project not found" });
      let filePath: string;
      try { filePath = resolveWorkspacePath(project.workspacePath, query.data.path, { mustExist: true }); }
      catch (error) { return sendPathError(reply, error); }
      try {
        const info = statSync(filePath);
        if (info.isDirectory()) return reply.status(400).send({ error: "Directories cannot be previewed" });
        if (info.size > MAX_FILE_PREVIEW_BYTES) return reply.status(413).send({ error: `File preview is limited to ${MAX_FILE_PREVIEW_BYTES} bytes`, size: info.size });
        const bytes = readFileSync(filePath);
        if (bytes.includes(0)) return reply.status(415).send({ error: "Binary files cannot be previewed as text", size: info.size });
        writeAudit({ event: "project_file_previewed", userId: req.user.id, projectId, path: query.data.path });
        return reply.send({ path: query.data.path, name: query.data.path.split(/[\\/]/).pop(), content: bytes.toString("utf8"), size: info.size, modifiedAt: info.mtime.toISOString(), truncated: false });
      } catch (error) { return sendFileError(reply, error, "Unable to read file"); }
    }
  );

  app.get(
    "/api/projects/:id/files/raw",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const projectId = Number((req.params as { id: string }).id);
      const query = z.object({ path: z.string().min(1) }).safeParse(req.query);
      if (!query.success) return reply.status(400).send({ error: "A file path is required" });
      const project = projectForUser(projectId, req.user.id, req.user.isAdmin);
      if (!project) return reply.status(404).send({ error: "Project not found" });
      let filePath: string;
      try { filePath = resolveWorkspacePath(project.workspacePath, query.data.path, { mustExist: true }); }
      catch (error) { return sendPathError(reply, error); }
      try {
        const info = statSync(filePath);
        if (info.isDirectory()) return reply.status(400).send({ error: "Directories cannot be previewed" });
        if (info.size > MAX_BINARY_PREVIEW_BYTES) return reply.status(413).send({ error: `Binary preview is limited to ${MAX_BINARY_PREVIEW_BYTES} bytes`, size: info.size });
        const bytes = readFileSync(filePath);
        writeAudit({ event: "project_file_previewed", userId: req.user.id, projectId, path: query.data.path });
        return reply.header("Cache-Control", "no-store").type(mimeTypeForPath(query.data.path)).send(bytes);
      } catch (error) { return sendFileError(reply, error, "Unable to read file"); }
    }
  );

  app.get(
    "/api/projects/:id/files/archive",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const projectId = Number((req.params as { id: string }).id);
      const query = z.object({ path: z.string().min(1) }).safeParse(req.query);
      if (!query.success) return reply.status(400).send({ error: "An archive path is required" });
      const project = projectForUser(projectId, req.user.id, req.user.isAdmin);
      if (!project) return reply.status(404).send({ error: "Project not found" });
      let archivePath: string;
      try { archivePath = resolveWorkspacePath(project.workspacePath, query.data.path, { mustExist: true }); }
      catch (error) { return sendPathError(reply, error); }
      try {
        const info = statSync(archivePath);
        if (info.isDirectory()) return reply.status(400).send({ error: "Directories cannot be previewed as archives" });
        const entries = zipEntries(archivePath);
        writeAudit({ event: "project_archive_previewed", userId: req.user.id, projectId, path: query.data.path });
        return reply.send({ path: query.data.path, name: query.data.path.split(/[\\/]/).pop(), size: info.size, modifiedAt: info.mtime.toISOString(), entries });
      }
      catch (error) { return sendFileError(reply, error, "Unable to read ZIP archive", 415); }
    }
  );

  app.put(
    "/api/projects/:id/file-target",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const project = projectForUser(Number((req.params as { id: string }).id), req.user.id, req.user.isAdmin);
      if (!project) return reply.status(404).send({ error: "Project not found" });
      const body = z.object({ path: z.string().min(1).max(4096), linkId: z.number().int().positive().nullable() }).safeParse(req.body);
      if (!body.success) return reply.status(400).send({ error: "Invalid file target" });
      const { path, linkId } = body.data;
      let key: string;
      try {
        key = workspaceKey(project.workspacePath, resolveWorkspacePath(project.workspacePath, path, { mustExist: true }));
      } catch (error) { return sendPathError(reply, error); }
      const changed = db.transaction((tx) => {
        if (linkId === null) {
          tx.delete(projectFileTargets).where(and(eq(projectFileTargets.projectId, project.id), eq(projectFileTargets.path, key))).run();
          return true;
        }
        const link = tx.select({ id: projectServers.id }).from(projectServers)
          .innerJoin(servers, and(eq(servers.id, projectServers.serverId), eq(servers.userId, project.userId)))
          .where(and(eq(projectServers.projectId, project.id), eq(projectServers.id, linkId))).get();
        if (!link) return false;
        tx.insert(projectFileTargets).values({ projectId: project.id, path: key, projectServerId: link.id })
          .onConflictDoUpdate({ target: [projectFileTargets.projectId, projectFileTargets.path], set: { projectServerId: link.id } }).run();
        return true;
      });
      if (!changed) return reply.status(404).send({ error: "Target is not linked to this project" });
      writeAudit({ event: "project_file_target_changed", userId: req.user.id, projectId: project.id, path: key, linkId });
      return reply.send({ ok: true });
    }
  );

  app.patch(
    "/api/projects/:id/files",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const projectId = Number((req.params as { id: string }).id);
      const body = z.object({ path: z.string().min(1), name: z.string().trim().min(1).max(255).regex(/^[^\\/]+$/).refine((value) => value !== "." && value !== "..", "Invalid file name") }).safeParse(req.body);
      if (!body.success) return reply.status(400).send({ error: "A valid file name is required", details: body.error.issues });
      const project = projectForUser(projectId, req.user.id, req.user.isAdmin);
      if (!project) return reply.status(404).send({ error: "Project not found" });
      let sourcePath: string, destinationPath: string;
      try {
        sourcePath = resolveWorkspacePath(project.workspacePath, body.data.path, { mustExist: true });
        const parentPath = body.data.path.replaceAll("\\", "/").split("/").slice(0, -1).filter(Boolean).join("/");
        destinationPath = resolveWorkspacePath(project.workspacePath, parentPath ? `${parentPath}/${body.data.name}` : body.data.name);
      } catch (error) { return sendPathError(reply, error); }
      if (existsSync(destinationPath)) return reply.status(409).send({ error: "A file or directory with that name already exists" });
      try {
        const from = workspaceKey(project.workspacePath, sourcePath);
        const to = workspaceKey(project.workspacePath, destinationPath);
        db.transaction((tx) => {
          tx.delete(projectFileTargets).where(targetSubtree(projectId, to)).run();
          tx.update(projectFileTargets).set({ path: sql`${to} || substr(${projectFileTargets.path}, length(${from}) + 1)` })
            .where(targetSubtree(projectId, from)).run();
          renameSync(sourcePath, destinationPath);
        });
      }
      catch (error) { return sendFileError(reply, error, "Unable to rename file"); }
      const parentPath = body.data.path.replaceAll("\\", "/").split("/").slice(0, -1).filter(Boolean).join("/");
      const nextPath = parentPath ? `${parentPath}/${body.data.name}` : body.data.name;
      writeAudit({ event: "project_file_renamed", userId: req.user.id, projectId, path: body.data.path, destination: nextPath });
      return reply.send({ ok: true, path: nextPath, name: body.data.name });
    }
  );

  app.delete(
    "/api/projects/:id/files",
    { onRequest: [app.authenticate] },
    async (req, reply) => {
      const projectId = Number((req.params as { id: string }).id);
      const query = z.object({ path: z.string().min(1) }).safeParse(req.query);
      if (!query.success) return reply.status(400).send({ error: "A file path is required" });
      const project = projectForUser(projectId, req.user.id, req.user.isAdmin);
      if (!project) return reply.status(404).send({ error: "Project not found" });
      let targetPath: string;
      try { targetPath = resolveWorkspacePath(project.workspacePath, query.data.path, { mustExist: true }); }
      catch (error) { return sendPathError(reply, error); }
      try {
        db.transaction((tx) => {
          tx.delete(projectFileTargets).where(targetSubtree(projectId, workspaceKey(project.workspacePath, targetPath))).run();
          rmSync(targetPath, { recursive: true, force: false });
        });
      }
      catch (error) { return sendFileError(reply, error, "Unable to delete file"); }
      writeAudit({ event: "project_file_deleted", userId: req.user.id, projectId, path: query.data.path });
      return reply.send({ ok: true, path: query.data.path });
    }
  );
}
