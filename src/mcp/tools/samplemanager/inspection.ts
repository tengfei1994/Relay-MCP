import { z } from "zod";
import { randomUUID } from "crypto";
import { classifyRemoteError } from "../../../shared/remote-runner.js";
import { startJob, writeAudit, type JobContext } from "../../../shared/job-store.js";
import { inspectSampleManagerAssemblyType, validateSampleManagerFormTaskContract } from "../../../shared/samplemanager-inspection-tools.js";
import { persistQueryArtifact } from "../../../shared/query-artifact-store.js";
import { summarizeJson } from "../../../shared/output.js";
import { analyzeSampleManagerVglSource, readSampleManagerVglSource } from "../../../shared/samplemanager-vgl-inspection.js";
import type { RunnerConnection } from "../../tool-context.js";
import type { TargetContext } from "./context.js";

export function registerInspection(context: TargetContext): void {
  const { server, user, resolveProjectName, getRunner, executionForJob } = context;

  async function runVglCheck(
    connection: RunnerConnection,
    sourcePath: string,
    entrypoint: string,
    maxCallDepth: number,
    context?: JobContext,
  ): Promise<string> {
    const queryId = `vgl-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const startedAt = new Date().toISOString();
    const provenance = {
      queryId,
      project: connection.project.name,
      environment: connection.ps.environment,
      projectServerId: connection.ps.id,
      serverId: connection.ps.server.id,
      serverName: connection.ps.server.name,
      connectionMode: connection.ps.connectionMode,
      instance: connection.ps.limsInstance?.name,
      instanceVersion: connection.ps.limsInstance?.version,
      sourcePath,
      entrypoint,
      readOnly: true,
      mutationAttempted: false,
      startedAt,
    };
    try {
      context?.phase("reading_vgl_source");
      const rawText = await readSampleManagerVglSource(connection.runner, { sourcePath, execution: executionForJob(context) });
      const finishedAt = new Date().toISOString();
      const response = analyzeSampleManagerVglSource(JSON.parse(rawText) as Record<string, unknown>, { sourcePath, entrypoint, maxCallDepth, queryId, startedAt, finishedAt });
      const persisted = JSON.stringify({ capability: "samplemanager_vgl_inspect_entrypoint", ...response, target: { ...response.target, ...provenance }, queryMetadata: { ...response.queryMetadata, ...provenance, finishedAt } });
      const artifact = persistQueryArtifact({ queryId, rawResponse: persisted, provenance: { ...provenance, finishedAt, ownerUserId: user.id } });
      const result = { capability: "samplemanager_vgl_inspect_entrypoint", artifact, ...response, target: { ...response.target, ...provenance }, queryMetadata: { ...response.queryMetadata, ...provenance, finishedAt, artifact } };
      writeAudit({ userId: user.id, username: user.username, tool: "samplemanager_vgl_inspect_entrypoint", ...provenance, finishedAt, artifactPath: artifact.path, artifactBytes: artifact.bytes, artifactSha256: artifact.sha256, routineCount: response.routines.length, callCount: response.callChain.length, partial: response.partial });
      context?.phase("completed");
      return JSON.stringify(result);
    } catch (error) {
      const finishedAt = new Date().toISOString();
      const classified = classifyRemoteError(error);
      const artifact = persistQueryArtifact({ queryId, rawResponse: JSON.stringify({ ok: false, errorKind: classified.category, error: classified.message }), provenance: { ...provenance, finishedAt, ownerUserId: user.id } });
      writeAudit({ userId: user.id, username: user.username, tool: "samplemanager_vgl_inspect_entrypoint", ...provenance, finishedAt, errorKind: classified.category, error: classified.message, artifactPath: artifact.path, artifactSha256: artifact.sha256 });
      if (context) {
        const jobError = new Error(`VGL inspection '${queryId}' failed (${classified.category}); artifact=${artifact.path}; ${classified.message}`) as Error & { category?: string };
        jobError.category = classified.category;
        throw jobError;
      }
      return JSON.stringify({ capability: "samplemanager_vgl_inspect_entrypoint", artifact, target: provenance, entrypoint: null, routines: [], constants: [], joins: [], callChain: [], facts: [], inferences: [], unknowns: ["No VGL source analysis was received."], evidence: [{ artifact }], errors: [{ kind: classified.category, message: classified.message }], queryMetadata: { ...provenance, finishedAt, artifact }, partial: true });
    }
  }

  // ── SampleManager high-level tools ────────────────────────────────────────
  server.tool(
    "samplemanager_vgl_inspect_entrypoint",
    "Statically inspect one bounded VGL source entrypoint, including parameters and VALUE/reference passing, constants, JOINs, CALL_ROUTINE edges, and source line evidence.",
    {
      project: z.string().optional(),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      sourcePath: z.string().min(1).max(4096).describe("Exact remote .rpf/.sxf source path."),
      entrypoint: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/),
      maxCallDepth: z.number().int().min(1).max(10).optional().describe("Maximum in-file static call depth; default 6."),
      async: z.boolean().optional().describe("Run as a tracked job; default true."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ project: projectName, environment, serverId, serverName, sourcePath, entrypoint, maxCallDepth = 6, async: runAsync = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const connection = getRunner(projectName, environment, { serverId, serverName });
      const work = (context?: JobContext) => runVglCheck(connection, sourcePath, entrypoint, maxCallDepth, context);
      if (runAsync) {
        const job = startJob(user, resolvedProjectName, "samplemanager_vgl_inspect_entrypoint", { sourcePath, entrypoint, maxCallDepth, environment: connection.ps.environment, serverId: connection.ps.server.id, projectServerId: connection.ps.id }, work);
        return { structuredContent: { jobId: job.id, status: job.status, sourcePath, entrypoint }, content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status, sourcePath, entrypoint }) }] };
      }
      const response = JSON.parse(await work()) as Record<string, unknown>;
      return { structuredContent: response, content: [{ type: "text", text: summarizeJson({ target: response.target, entrypoint: response.entrypoint, callChain: response.callChain, unknowns: response.unknowns, errors: response.errors, artifact: response.artifact }) }] };
    },
  );

  server.tool(
    "samplemanager_inspect_assembly_type",
    "Inspect one .NET assembly type with bounded metadata reflection. Returns only flattened type, property, method, event, version, dependency, and SHA-256 evidence.",
    {
      project: z.string().optional(),
      environment: z.string().optional(),
      serverId: z.number().int().optional(),
      serverName: z.string().optional(),
      assemblyPath: z.string(),
      typeName: z.string(),
      memberFilter: z.string().optional(),
      includeInherited: z.boolean().optional(),
      includeNonPublic: z.boolean().optional(),
      maxMembers: z.number().int().min(1).max(500).optional(),
      async: z.boolean().optional().describe("Run as a tracked job. Default false."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ project: projectName, environment, serverId, serverName, assemblyPath, typeName, memberFilter, includeInherited = true, includeNonPublic = false, maxMembers = 100, async = false }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const { runner, ps } = getRunner(projectName, environment, { serverId, serverName });
      const work = (context?: JobContext) => inspectSampleManagerAssemblyType(runner, { assemblyPath, typeName, memberFilter, includeInherited, includeNonPublic, maxMembers, execution: executionForJob(context) });
      writeAudit({ userId: user.id, username: user.username, project: resolvedProjectName, tool: "samplemanager_inspect_assembly_type", environment: ps.environment, serverId: ps.server.id, assemblyPath, typeName, memberFilter, maxMembers, readOnly: true, mutationAttempted: false });
      if (async) {
        const job = startJob(user, resolvedProjectName, "samplemanager_inspect_assembly_type", { environment: ps.environment, serverId: ps.server.id, assemblyPath, typeName, memberFilter, includeInherited, includeNonPublic, maxMembers }, work);
        return { structuredContent: { jobId: job.id, status: job.status }, content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status }) }] };
      }
      const raw = await work();
      const response = JSON.parse(raw);
      return { structuredContent: response, content: [{ type: "text", text: summarizeJson(response) }] };
    },
  );

  server.tool(
    "samplemanager_validate_form_task_contract",
    "Read-only Form Task preflight across FORM/TASK/MASTER_MENU, the exact form XML, requested controls, compiled cache, and an optional assembly type contract.",
    {
      project: z.string().optional(),
      environment: z.string().optional(),
      serverId: z.number().int().optional(),
      serverName: z.string().optional(),
      instance: z.string().optional(),
      database: z.string().optional(),
      formName: z.string(),
      taskName: z.string(),
      assemblyPath: z.string().optional(),
      typeName: z.string().optional(),
      controlNames: z.array(z.string()).max(100).optional(),
      maxMembers: z.number().int().min(1).max(500).optional(),
      async: z.boolean().optional().describe("Run as a tracked job. Default true."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ project: projectName, environment, serverId, serverName, instance, database, formName, taskName, assemblyPath, typeName, controlNames, maxMembers = 100, async = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const connection = getRunner(projectName, environment, { serverId, serverName });
      const configured = connection.ps.limsInstance;
      if (configured && instance && configured.name.toLowerCase() !== instance.toLowerCase()) throw new Error(`Project link is bound to LIMS instance '${configured.name}', not '${instance}'`);
      if (configured?.databaseName && database && configured.databaseName.toLowerCase() !== database.toLowerCase()) throw new Error(`LIMS instance '${configured.name}' is configured for database '${configured.databaseName}', not '${database}'`);
      const instanceTarget = configured ?? instance;
      if (!instanceTarget) throw new Error("No LIMS instance is bound; select one in the management UI or pass instance");
      const databaseName = configured?.databaseName ?? database;
      if (!databaseName) throw new Error("No database is configured for the selected LIMS instance");
      const databaseHost = configured?.databaseHost ?? "localhost";
      const work = (context?: JobContext) => validateSampleManagerFormTaskContract(connection.runner, { instance: instanceTarget, databaseHost, databaseName, formName, taskName, assemblyPath, typeName, controlNames, maxMembers, execution: executionForJob(context) });
      writeAudit({ userId: user.id, username: user.username, project: resolvedProjectName, tool: "samplemanager_validate_form_task_contract", environment: connection.ps.environment, serverId: connection.ps.server.id, instance: typeof instanceTarget === "string" ? instanceTarget : instanceTarget.name, databaseHost, databaseName, formName, taskName, assemblyPath, typeName, controlNames, readOnly: true, mutationAttempted: false });
      if (async) {
        const job = startJob(user, resolvedProjectName, "samplemanager_validate_form_task_contract", { environment: connection.ps.environment, serverId: connection.ps.server.id, instance: typeof instanceTarget === "string" ? instanceTarget : instanceTarget.name, databaseName, formName, taskName, assemblyPath, typeName, controlNames, maxMembers }, work);
        return { structuredContent: { jobId: job.id, status: job.status }, content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status }) }] };
      }
      const response = JSON.parse(await work());
      return { structuredContent: response, content: [{ type: "text", text: summarizeJson(response) }] };
    },
  );
}
