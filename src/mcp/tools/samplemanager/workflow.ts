import { z } from "zod";
import { randomUUID } from "crypto";
import { classifyRemoteError } from "../../../shared/remote-runner.js";
import { startJob, writeAudit, type JobContext } from "../../../shared/job-store.js";
import { persistQueryArtifact } from "../../../shared/query-artifact-store.js";
import { summarizeJson } from "../../../shared/output.js";
import { analyzeSampleManagerWorkflowSnapshot, runSampleManagerWorkflowSnapshot, type SampleManagerWorkflowBaseline, type SampleManagerWorkflowTarget } from "../../../shared/samplemanager-workflow-inspection.js";
import type { SampleManagerDatabaseTarget } from "../../tool-context.js";
import { sampleManagerWorkflowTargetSchema, sampleManagerWorkflowBaselineSchema } from "./schemas.js";
import type { TargetContext } from "./context.js";

export function registerWorkflow(context: TargetContext): void {
  const { server, user, resolveProjectName, executionForJob, getSampleManagerDatabaseTarget } = context;

  async function runWorkflowCheck(
    toolName: string,
    action: "export" | "validate" | "compare",
    target: SampleManagerWorkflowTarget,
    databaseTarget: SampleManagerDatabaseTarget,
    maxRows: number,
    baseline?: SampleManagerWorkflowBaseline,
    context?: JobContext,
  ): Promise<string> {
    const queryId = `workflow-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const startedAt = new Date().toISOString();
    const provenance = {
      queryId,
      project: databaseTarget.project.name,
      environment: databaseTarget.ps.environment,
      projectServerId: databaseTarget.ps.id,
      serverId: databaseTarget.ps.server.id,
      serverName: databaseTarget.ps.server.name,
      connectionMode: databaseTarget.ps.connectionMode,
      agentId: databaseTarget.ps.server.agentId,
      instance: databaseTarget.configuredInstance?.name,
      instanceVersion: databaseTarget.configuredInstance?.version,
      databaseHost: databaseTarget.databaseHost,
      databaseName: databaseTarget.database,
      workflowTarget: target,
      action,
      readOnly: true,
      mutationAttempted: false,
      startedAt,
    };
    try {
      context?.phase("exporting_workflow");
      const rawText = await runSampleManagerWorkflowSnapshot(databaseTarget.runner, {
        database: databaseTarget.database,
        databaseHost: databaseTarget.databaseHost,
        target,
        maxRows,
        execution: executionForJob(context),
      });
      const raw = JSON.parse(rawText) as Record<string, unknown>;
      const finishedAt = new Date().toISOString();
      const artifact = persistQueryArtifact({
        queryId,
        rawResponse: rawText,
        provenance: { ...provenance, finishedAt, ownerUserId: user.id },
      });
      const response = analyzeSampleManagerWorkflowSnapshot(raw, {
        action,
        target,
        baseline,
        queryId,
        startedAt,
        finishedAt,
      });
      response.target = { ...response.target, ...provenance };
      response.queryMetadata = { ...response.queryMetadata, ...provenance, finishedAt, artifact };
      writeAudit({
        userId: user.id,
        username: user.username,
        tool: toolName,
        ...provenance,
        finishedAt,
        artifactPath: artifact.path,
        artifactBytes: artifact.bytes,
        artifactSha256: artifact.sha256,
        violationCount: response.violations.length,
        unknownCount: response.unknowns.length,
        partial: response.partial,
      });
      context?.phase("completed");
      return JSON.stringify({ capability: toolName, artifact, ...response });
    } catch (error) {
      const finishedAt = new Date().toISOString();
      const classified = classifyRemoteError(error);
      const message = classified.message;
      const category = classified.category;
      const errorKind = classified.category;
      const artifact = persistQueryArtifact({
        queryId,
        rawResponse: JSON.stringify({ ok: false, errorKind, error: message }),
        provenance: { ...provenance, finishedAt, ownerUserId: user.id },
      });
      writeAudit({ userId: user.id, username: user.username, tool: toolName, ...provenance, finishedAt, errorKind, error: message, artifactPath: artifact.path, artifactBytes: artifact.bytes, artifactSha256: artifact.sha256 });
      if (context) {
        const jobError = new Error(`Workflow ${action} '${queryId}' failed (${errorKind}); artifact=${artifact.path}; ${message}`) as Error & { category?: string };
        jobError.category = category;
        throw jobError;
      }
      return JSON.stringify({
        capability: toolName,
        artifact,
        target: { ...provenance, finishedAt },
        snapshot: { workflow: null, nodes: [], links: [], parameters: [] },
        topology: { nodeCount: 0, linkCount: 0, graphComplete: false },
        facts: [],
        inferences: [],
        unknowns: ["No Workflow snapshot was received."],
        violations: [],
        evidence: [],
        errors: [{ kind: errorKind, category, message }],
        queryMetadata: { ...provenance, finishedAt, artifact },
        partial: true,
      });
    }
  }

  server.tool(
    "samplemanager_workflow_export",
    "Export one bounded, version-aware SampleManager Workflow snapshot with normalized nodes, links, parameters, topology, provenance, and a complete query artifact.",
    {
      project: z.string().optional(),
      database: z.string().optional().describe("Optional when the bound LIMS instance has a configured database."),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      target: sampleManagerWorkflowTargetSchema,
      maxRows: z.number().int().min(1).max(500).optional().describe("Maximum rows per discovered Workflow table; default 200."),
      async: z.boolean().optional().describe("Run as a tracked job; default true."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ project: projectName, database, environment, serverId, serverName, target, maxRows = 200, async: runAsync = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const databaseTarget = getSampleManagerDatabaseTarget(projectName, environment, database, { serverId, serverName });
      const work = (context?: JobContext) => runWorkflowCheck("samplemanager_workflow_export", "export", target, databaseTarget, maxRows, undefined, context);
      if (runAsync) {
        const job = startJob(user, resolvedProjectName, "samplemanager_workflow_export", { target, environment: databaseTarget.ps.environment, serverId: databaseTarget.ps.server.id, projectServerId: databaseTarget.ps.id, database: databaseTarget.database, maxRows }, work);
        return { structuredContent: { jobId: job.id, status: job.status, target: { ...target, project: resolvedProjectName, environment: databaseTarget.ps.environment, serverId: databaseTarget.ps.server.id, database: databaseTarget.database } }, content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status, target }) }] };
      }
      const response = JSON.parse(await work()) as Record<string, unknown>;
      return { structuredContent: response, content: [{ type: "text", text: summarizeJson({ capability: response.capability, queryMetadata: response.queryMetadata, topology: response.topology, unknowns: response.unknowns, errors: response.errors }) }] };
    },
  );

  server.tool(
    "samplemanager_workflow_validate",
    "Validate one SampleManager Workflow snapshot for node contracts, unresolved links, unreachable nodes, cycles, callbacks, return properties, and evidence gaps.",
    {
      project: z.string().optional(),
      database: z.string().optional().describe("Optional when the bound LIMS instance has a configured database."),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      target: sampleManagerWorkflowTargetSchema,
      maxRows: z.number().int().min(1).max(500).optional().describe("Maximum rows per discovered Workflow table; default 200."),
      async: z.boolean().optional().describe("Run as a tracked job; default true."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ project: projectName, database, environment, serverId, serverName, target, maxRows = 200, async: runAsync = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const databaseTarget = getSampleManagerDatabaseTarget(projectName, environment, database, { serverId, serverName });
      const work = (context?: JobContext) => runWorkflowCheck("samplemanager_workflow_validate", "validate", target, databaseTarget, maxRows, undefined, context);
      if (runAsync) {
        const job = startJob(user, resolvedProjectName, "samplemanager_workflow_validate", { target, environment: databaseTarget.ps.environment, serverId: databaseTarget.ps.server.id, projectServerId: databaseTarget.ps.id, database: databaseTarget.database, maxRows }, work);
        return { structuredContent: { jobId: job.id, status: job.status, target: { ...target, project: resolvedProjectName, environment: databaseTarget.ps.environment, serverId: databaseTarget.ps.server.id, database: databaseTarget.database } }, content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status, target }) }] };
      }
      const response = JSON.parse(await work()) as Record<string, unknown>;
      return { structuredContent: response, content: [{ type: "text", text: summarizeJson({ capability: response.capability, topology: response.topology, violations: response.violations, unknowns: response.unknowns, errors: response.errors }) }] };
    },
  );

  server.tool(
    "samplemanager_workflow_compare",
    "Compare the current bounded SampleManager Workflow snapshot with a caller-provided export baseline and return normalized node, link, contract, and metadata differences.",
    {
      project: z.string().optional(),
      database: z.string().optional().describe("Optional when the bound LIMS instance has a configured database."),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      target: sampleManagerWorkflowTargetSchema,
      baseline: sampleManagerWorkflowBaselineSchema.describe("Snapshot object returned by samplemanager_workflow_export, or its workflow/nodes/links/parameters subset."),
      maxRows: z.number().int().min(1).max(500).optional().describe("Maximum rows per discovered Workflow table; default 200."),
      async: z.boolean().optional().describe("Run as a tracked job; default true."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ project: projectName, database, environment, serverId, serverName, target, baseline, maxRows = 200, async: runAsync = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const databaseTarget = getSampleManagerDatabaseTarget(projectName, environment, database, { serverId, serverName });
      const workflowBaseline = baseline as SampleManagerWorkflowBaseline;
      const work = (context?: JobContext) => runWorkflowCheck("samplemanager_workflow_compare", "compare", target, databaseTarget, maxRows, workflowBaseline, context);
      if (runAsync) {
        const job = startJob(user, resolvedProjectName, "samplemanager_workflow_compare", { target, baseline, environment: databaseTarget.ps.environment, serverId: databaseTarget.ps.server.id, projectServerId: databaseTarget.ps.id, database: databaseTarget.database, maxRows }, work);
        return { structuredContent: { jobId: job.id, status: job.status, target: { ...target, project: resolvedProjectName, environment: databaseTarget.ps.environment, serverId: databaseTarget.ps.server.id, database: databaseTarget.database } }, content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status, target }) }] };
      }
      const response = JSON.parse(await work()) as Record<string, unknown>;
      return { structuredContent: response, content: [{ type: "text", text: summarizeJson({ capability: response.capability, diff: response.diff, violations: response.violations, unknowns: response.unknowns, errors: response.errors }) }] };
    },
  );
}
