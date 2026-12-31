import { z } from "zod";
import { randomUUID } from "crypto";
import { classifyRemoteError } from "../../../shared/remote-runner.js";
import { startJob, writeAudit, type JobContext } from "../../../shared/job-store.js";
import { persistQueryArtifact } from "../../../shared/query-artifact-store.js";
import { summarizeJson } from "../../../shared/output.js";
import { analyzeSampleManagerEnhInspection, runSampleManagerEnhInspection, type SampleManagerEnhTarget } from "../../../shared/samplemanager-enh-inspection.js";
import type { SampleManagerDatabaseTarget } from "../../tool-context.js";
import { sampleManagerEnhTargetSchema } from "./schemas.js";
import type { TargetContext } from "./context.js";

export function registerEnh(context: TargetContext): void {
  const { server, user, resolveProjectName, executionForJob, getSampleManagerDatabaseTarget } = context;

  async function runEnhCheck(
    toolName: string,
    mode: "dashboard" | "criteria" | "validate",
    target: SampleManagerEnhTarget,
    databaseTarget: SampleManagerDatabaseTarget,
    maxRows: number,
    context?: JobContext,
  ): Promise<string> {
    const queryId = `enh-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const startedAt = new Date().toISOString();
    const provenance = {
      queryId,
      project: databaseTarget.project.name,
      environment: databaseTarget.ps.environment,
      projectServerId: databaseTarget.ps.id,
      serverId: databaseTarget.ps.server.id,
      serverName: databaseTarget.ps.server.name,
      connectionMode: databaseTarget.ps.connectionMode,
      instance: databaseTarget.configuredInstance?.name,
      instanceVersion: databaseTarget.configuredInstance?.version,
      databaseHost: databaseTarget.databaseHost,
      databaseName: databaseTarget.database,
      mode,
      readOnly: true,
      mutationAttempted: false,
      startedAt,
    };
    try {
      context?.phase("discovering_enh_configuration");
      const rawText = await runSampleManagerEnhInspection(databaseTarget.runner, {
        database: databaseTarget.database,
        databaseHost: databaseTarget.databaseHost,
        target,
        maxRows,
        execution: executionForJob(context),
      });
      const finishedAt = new Date().toISOString();
      const artifact = persistQueryArtifact({ queryId, rawResponse: rawText, provenance: { ...provenance, finishedAt, ownerUserId: user.id } });
      const analyzed = analyzeSampleManagerEnhInspection(JSON.parse(rawText) as Record<string, unknown>, { mode, target, queryId, startedAt, finishedAt, instanceVersion: databaseTarget.configuredInstance?.version });
      const response = {
        ...analyzed,
        target: { ...analyzed.target, ...provenance },
        queryMetadata: { ...analyzed.queryMetadata, ...provenance, finishedAt, artifact },
      };
      writeAudit({ userId: user.id, username: user.username, tool: toolName, ...provenance, target, finishedAt, artifactPath: artifact.path, artifactBytes: artifact.bytes, artifactSha256: artifact.sha256, componentCounts: response.componentCounts, violationCount: response.violations.length, partial: response.partial });
      context?.phase("completed");
      return JSON.stringify({ capability: toolName, artifact, ...response });
    } catch (error) {
      const finishedAt = new Date().toISOString();
      const classified = classifyRemoteError(error);
      const artifact = persistQueryArtifact({ queryId, rawResponse: JSON.stringify({ ok: false, errorKind: classified.category, error: classified.message }), provenance: { ...provenance, finishedAt, ownerUserId: user.id } });
      writeAudit({ userId: user.id, username: user.username, tool: toolName, ...provenance, target, finishedAt, errorKind: classified.category, error: classified.message, artifactPath: artifact.path, artifactSha256: artifact.sha256 });
      if (context) {
        const jobError = new Error(`ENH inspection '${queryId}' failed (${classified.category}); artifact=${artifact.path}; ${classified.message}`) as Error & { category?: string };
        jobError.category = classified.category;
        throw jobError;
      }
      return JSON.stringify({ capability: toolName, artifact, target: { ...target, ...provenance }, components: {}, componentCounts: {}, facts: [], inferences: [], unknowns: ["No ENH configuration result was received."], violations: [], evidence: [{ artifact }], errors: [{ kind: classified.category, message: classified.message }], queryMetadata: { ...provenance, finishedAt, artifact }, partial: true });
    }
  }

  server.tool(
    "samplemanager_enh_inspect",
    "Inspect one ENH dashboard or criteria configuration as a bounded graph of folders, criteria, templates, form configs, grids, columns, grouping, procedures, actions, and navigation.",
    {
      project: z.string().optional(),
      database: z.string().optional().describe("Optional when the selected LIMS instance has a configured database."),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      mode: z.enum(["dashboard", "criteria"]).optional().describe("Inspection focus; default dashboard."),
      target: sampleManagerEnhTargetSchema,
      maxRows: z.number().int().min(1).max(500).optional(),
      async: z.boolean().optional().describe("Run as a tracked job; default true."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ project: projectName, database, environment, serverId, serverName, mode = "dashboard", target, maxRows = 200, async: runAsync = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const databaseTarget = getSampleManagerDatabaseTarget(projectName, environment, database, { serverId, serverName });
      const work = (context?: JobContext) => runEnhCheck("samplemanager_enh_inspect", mode, target, databaseTarget, maxRows, context);
      if (runAsync) {
        const job = startJob(user, resolvedProjectName, "samplemanager_enh_inspect", { mode, target, environment: databaseTarget.ps.environment, serverId: databaseTarget.ps.server.id, projectServerId: databaseTarget.ps.id, database: databaseTarget.database, maxRows }, work);
        return { structuredContent: { jobId: job.id, status: job.status, mode, target }, content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status, mode, target }) }] };
      }
      const response = JSON.parse(await work()) as Record<string, unknown>;
      return { structuredContent: response, content: [{ type: "text", text: summarizeJson({ target: response.target, componentCounts: response.componentCounts, violations: response.violations, unknowns: response.unknowns, errors: response.errors, artifact: response.artifact }) }] };
    },
  );

  server.tool(
    "samplemanager_enh_validate_configuration",
    "Validate one existing or staged ENH configuration for entity keys, field references, grid/template presence, duplicate sequence values, dangling ENH references, and XML/JSON storage formats without mutation.",
    {
      project: z.string().optional(),
      database: z.string().optional().describe("Optional when the selected LIMS instance has a configured database."),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      target: sampleManagerEnhTargetSchema,
      maxRows: z.number().int().min(1).max(500).optional(),
      async: z.boolean().optional().describe("Run as a tracked job; default true."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ project: projectName, database, environment, serverId, serverName, target, maxRows = 200, async: runAsync = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const databaseTarget = getSampleManagerDatabaseTarget(projectName, environment, database, { serverId, serverName });
      const work = (context?: JobContext) => runEnhCheck("samplemanager_enh_validate_configuration", "validate", target, databaseTarget, maxRows, context);
      if (runAsync) {
        const job = startJob(user, resolvedProjectName, "samplemanager_enh_validate_configuration", { target, environment: databaseTarget.ps.environment, serverId: databaseTarget.ps.server.id, projectServerId: databaseTarget.ps.id, database: databaseTarget.database, maxRows }, work);
        return { structuredContent: { jobId: job.id, status: job.status, target }, content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status, target }) }] };
      }
      const response = JSON.parse(await work()) as Record<string, unknown>;
      return { structuredContent: response, content: [{ type: "text", text: summarizeJson({ target: response.target, componentCounts: response.componentCounts, violations: response.violations, unknowns: response.unknowns, errors: response.errors, artifact: response.artifact }) }] };
    },
  );
}
