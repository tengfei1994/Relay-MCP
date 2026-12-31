import { z } from "zod";
import { randomUUID } from "crypto";
import { classifyRemoteError } from "../../../shared/remote-runner.js";
import { startJob, writeAudit, type JobContext } from "../../../shared/job-store.js";
import { getDeployment } from "../../../shared/deployment-store.js";
import { inspectSampleManagerInstance, instancePaths, type SampleManagerInstanceRef } from "../../../shared/samplemanager-tools.js";
import { persistQueryArtifact } from "../../../shared/query-artifact-store.js";
import { summarizeJson } from "../../../shared/output.js";
import { inspectSampleManagerDeploymentRuntime, type SampleManagerRuntimeInspectionOptions } from "../../../shared/samplemanager-runtime-inspection.js";
import type { RunnerConnection } from "../../tool-context.js";
import type { TargetContext } from "./context.js";

export function registerRuntime(context: TargetContext): void {
  const { server, user, resolveProjectName, executionForJob, getSampleManagerTarget } = context;

  async function runRuntimeCheck(
    toolName: string,
    connection: RunnerConnection,
    instance: SampleManagerInstanceRef,
    options: Omit<SampleManagerRuntimeInspectionOptions, "instance" | "execution">,
    deploymentId?: string,
    context?: JobContext,
  ): Promise<string> {
    const queryId = `runtime-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const startedAt = new Date().toISOString();
    const provenance = {
      queryId,
      project: connection.project.name,
      environment: connection.ps.environment,
      projectServerId: connection.ps.id,
      serverId: connection.ps.server.id,
      serverName: connection.ps.server.name,
      connectionMode: connection.ps.connectionMode,
      agentId: connection.ps.server.agentId,
      instance: typeof instance === "string" ? instance : instance.name,
      instanceVersion: connection.ps.limsInstance?.version,
      instanceRoot: typeof instance === "string" ? undefined : instance.rootPath,
      deploymentId,
      readOnly: true,
      mutationAttempted: false,
      startedAt,
    };
    try {
      context?.phase("inspecting_runtime");
      const rawText = await inspectSampleManagerDeploymentRuntime(connection.runner, { ...options, instance, execution: executionForJob(context) });
      const raw = JSON.parse(rawText) as Record<string, unknown>;
      const finishedAt = new Date().toISOString();
      const artifact = persistQueryArtifact({ queryId, rawResponse: rawText, provenance: { ...provenance, finishedAt, ownerUserId: user.id } });
      const rawSummary = raw.summary && typeof raw.summary === "object" ? raw.summary : {};
      const runtime = {
        ...raw,
        summary: rawSummary,
        artifact,
      };
      const response = {
        capability: toolName,
        deploymentId: deploymentId ?? null,
        provenance: { ...provenance, finishedAt },
        facts: [
          { type: "file_state", files: raw.files ?? [], assemblies: raw.assemblies ?? [] },
          { type: "service_state", services: raw.services ?? [] },
          { type: "process_state", processes: raw.processes ?? [] },
          { type: "loaded_modules", loadedModules: raw.loadedModules ?? [] },
          { type: "log_summary", logs: raw.logs ?? {} },
        ],
        inferences: [],
        unknowns: Array.isArray(raw.moduleErrors) && raw.moduleErrors.length > 0
          ? ["One or more process module lists could not be inspected; loaded-assembly evidence is incomplete."]
          : [],
        evidence: [{ artifact, summary: rawSummary }],
        errors: [],
        runtime,
        queryMetadata: { ...provenance, finishedAt, artifact },
        partial: Array.isArray(raw.moduleErrors) && raw.moduleErrors.length > 0,
      };
      writeAudit({ userId: user.id, username: user.username, tool: toolName, ...provenance, finishedAt, artifactPath: artifact.path, artifactBytes: artifact.bytes, artifactSha256: artifact.sha256, summary: rawSummary, partial: response.partial });
      context?.phase("completed");
      return JSON.stringify(response);
    } catch (error) {
      const finishedAt = new Date().toISOString();
      const classified = classifyRemoteError(error);
      const message = classified.message;
      const category = classified.category;
      const errorKind = classified.category;
      const artifact = persistQueryArtifact({ queryId, rawResponse: JSON.stringify({ ok: false, errorKind, error: message }), provenance: { ...provenance, finishedAt, ownerUserId: user.id } });
      writeAudit({ userId: user.id, username: user.username, tool: toolName, ...provenance, finishedAt, errorKind, error: message, artifactPath: artifact.path, artifactBytes: artifact.bytes, artifactSha256: artifact.sha256 });
      if (context) {
        const jobError = new Error(`SampleManager runtime inspection '${queryId}' failed (${errorKind}); artifact=${artifact.path}; ${message}`) as Error & { category?: string };
        jobError.category = category;
        throw jobError;
      }
      return JSON.stringify({
        capability: toolName,
        deploymentId: deploymentId ?? null,
        provenance: { ...provenance, finishedAt },
        facts: [],
        inferences: [],
        unknowns: ["No runtime inspection result was received."],
        evidence: [{ artifact }],
        errors: [{ kind: errorKind, category, message }],
        runtime: null,
        queryMetadata: { ...provenance, finishedAt, artifact },
        partial: true,
      });
    }
  }

  server.tool(
    "samplemanager_instance_preflight",
    "Run one bounded, read-only instance preflight for paths, selected files, XML validity, FormsBin entries, services, processes, and recent error summaries.",
    {
      project: z.string().optional(),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      instance: z.string().optional().describe("Optional when the project environment is bound to a LIMS instance."),
      filePaths: z.array(z.string()).max(200).optional().describe("Exact remote files to check for existence, SHA-256, version, and XML validity."),
      formNames: z.array(z.string()).max(100).optional().describe("Exact form identities whose recursive FormsBin entries should be listed."),
      logMinutes: z.number().int().min(1).max(1440).optional().describe("Recent log window in minutes; default 30."),
      maxErrors: z.number().int().min(1).max(200).optional().describe("Maximum compact error lines; default 20."),
      async: z.boolean().optional().describe("Run as a tracked job; default true."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ project: projectName, environment, serverId, serverName, instance, filePaths, formNames, logMinutes, maxErrors, async = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const target = getSampleManagerTarget(projectName, environment, instance, undefined, { serverId, serverName });
      const provenance = {
        project: resolvedProjectName,
        environment: target.ps.environment,
        projectServerId: target.ps.id,
        serverId: target.ps.server.id,
        serverName: target.ps.server.name,
        connectionMode: target.ps.connectionMode,
        instance: target.instanceName,
        instanceRoot: instancePaths(target.instance).root,
        databaseHost: target.configuredInstance?.databaseHost,
        databaseName: target.configuredInstance?.databaseName,
      };
      const work = async (context?: JobContext) => inspectSampleManagerInstance(target.runner, target.instance, {
        filePaths,
        formNames,
        logMinutes,
        maxErrors,
        execution: executionForJob(context),
      });
      writeAudit({
        userId: user.id,
        username: user.username,
        tool: "samplemanager_instance_preflight",
        ...provenance,
        fileCount: filePaths?.length ?? 0,
        formCount: formNames?.length ?? 0,
        logMinutes: logMinutes ?? 30,
        readOnly: true,
        mutationAttempted: false,
      });
      if (async) {
        const job = startJob(user, resolvedProjectName, "samplemanager_instance_preflight", { ...provenance, filePaths, formNames, logMinutes, maxErrors }, work);
        return { structuredContent: { jobId: job.id, status: job.status, target: provenance }, content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status, target: provenance }) }] };
      }
      const evidence = JSON.parse(await work()) as Record<string, unknown>;
      const response = { provenance, evidence };
      return { structuredContent: response, content: [{ type: "text", text: summarizeJson(response) }] };
    }
  );

  server.tool(
    "samplemanager_inspect_deployment_runtime",
    "Run a bounded, read-only post-deployment runtime inspection for exact files, assembly versions, loaded modules, instance services, processes, and recent errors.",
    {
      project: z.string().optional(),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      instance: z.string().optional().describe("Optional when the selected project environment is bound to a LIMS instance."),
      filePaths: z.array(z.string().max(4096)).max(100).optional().describe("Exact remote files to hash and inspect."),
      assemblyPaths: z.array(z.string().max(4096)).max(50).optional().describe("Exact DLL/EXE paths whose disk and loaded-module state should be checked."),
      logMinutes: z.number().int().min(1).max(1440).optional().describe("Log timestamp window in minutes; default 30."),
      maxErrors: z.number().int().min(1).max(200).optional().describe("Maximum compact error entries; default 20."),
      deploymentId: z.string().optional().describe("Optional deployment ID used to correlate the runtime evidence."),
      async: z.boolean().optional().describe("Run as a tracked job; default true."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ project: projectName, environment, serverId, serverName, instance, filePaths, assemblyPaths, logMinutes, maxErrors, deploymentId, async: runAsync = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const target = getSampleManagerTarget(projectName, environment, instance, undefined, { serverId, serverName });
      if (deploymentId) {
        const deployment = getDeployment(deploymentId);
        if (!deployment || deployment.userId !== user.id || deployment.project !== resolvedProjectName) throw new Error(`Deployment '${deploymentId}' not found for project '${resolvedProjectName}'`);
      }
      const runtimeOptions = { filePaths, assemblyPaths, logMinutes, maxErrors };
      const work = (context?: JobContext) => runRuntimeCheck("samplemanager_inspect_deployment_runtime", target, target.instance, runtimeOptions, deploymentId, context);
      const targetSummary = { project: resolvedProjectName, environment: target.ps.environment, projectServerId: target.ps.id, serverId: target.ps.server.id, serverName: target.ps.server.name, instance: target.instanceName, deploymentId: deploymentId ?? null };
      if (runAsync) {
        const job = startJob(user, resolvedProjectName, "samplemanager_inspect_deployment_runtime", { ...targetSummary, filePaths, assemblyPaths, logMinutes, maxErrors }, work);
        return { structuredContent: { jobId: job.id, status: job.status, target: targetSummary }, content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status, target: targetSummary }) }] };
      }
      const response = JSON.parse(await work()) as Record<string, unknown>;
      return { structuredContent: response, content: [{ type: "text", text: summarizeJson({ capability: response.capability, provenance: response.provenance, runtime: response.runtime && typeof response.runtime === "object" ? { summary: (response.runtime as Record<string, unknown>).summary } : null, unknowns: response.unknowns, errors: response.errors }) }] };
    },
  );
}
