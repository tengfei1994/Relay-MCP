import { z } from "zod";
import { randomUUID } from "crypto";
import { classifyRemoteError } from "../../../shared/remote-runner.js";
import { startJob, writeAudit, type JobContext } from "../../../shared/job-store.js";
import { persistQueryArtifact } from "../../../shared/query-artifact-store.js";
import { summarizeJson } from "../../../shared/output.js";
import { analyzeSampleManagerSemanticInspection, runSampleManagerSemanticInspection, type SampleManagerInspectionEntryPoint, type SampleManagerInspectionTarget, type SampleManagerPlatePlan } from "../../../shared/samplemanager-semantic-inspection.js";
import { analyzeSampleManagerEntitySchema, runSampleManagerEntitySchema } from "../../../shared/samplemanager-entity-schema.js";
import type { SampleManagerDatabaseTarget } from "../../tool-context.js";
import { sampleManagerInspectionTargetSchema, sampleManagerEntryPointSchema, sampleManagerPlatePlanSchema } from "./schemas.js";
import type { TargetContext } from "./context.js";

export function registerSemantic(context: TargetContext): void {
  const { server, user, resolveProjectName, executionForJob, getSampleManagerDatabaseTarget } = context;

  async function runSemanticCheck(
    toolName: string,
    entryPoint: SampleManagerInspectionEntryPoint,
    target: SampleManagerInspectionTarget,
    databaseTarget: SampleManagerDatabaseTarget,
    plan?: SampleManagerPlatePlan,
    maxRows = 200,
    context?: JobContext,
  ): Promise<string> {
    const queryId = `inspect-${Date.now()}-${randomUUID().slice(0, 8)}`;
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
      entryPoint,
      readOnly: true,
      mutationAttempted: false,
    };
    try {
      context?.phase("inspecting");
      const raw = JSON.parse(await runSampleManagerSemanticInspection(databaseTarget.runner, {
        database: databaseTarget.database,
        databaseHost: databaseTarget.databaseHost,
        entryPoint,
        target,
        maxRows,
        execution: executionForJob(context),
      }));
      const finishedAt = new Date().toISOString();
      const envelope = analyzeSampleManagerSemanticInspection(raw, { entryPoint, queryId, startedAt, finishedAt, plan });
      envelope.target = { ...envelope.target, ...provenance };
      envelope.queryMetadata = { ...envelope.queryMetadata, ...provenance, finishedAt };
      writeAudit({ userId: user.id, username: user.username, tool: toolName, ...provenance, finishedAt, violationCount: envelope.violations.length, unknownCount: envelope.unknowns.length, partial: envelope.partial });
      context?.phase("completed");
      return JSON.stringify({ capability: toolName, ...envelope });
    } catch (error) {
      const finishedAt = new Date().toISOString();
      const classified = classifyRemoteError(error);
      const message = classified.message;
      const category = classified.category;
      const errorKind = classified.category;
      const response = {
        capability: toolName,
        target: { ...provenance },
        facts: [],
        inferences: [],
        unknowns: ["No semantic inspection result was received."],
        violations: [],
        evidence: [],
        recommendedNextChecks: [],
        errors: [{ kind: errorKind, category, message }],
        queryMetadata: { ...provenance, startedAt, finishedAt },
        partial: true,
      };
      writeAudit({ userId: user.id, username: user.username, tool: toolName, ...provenance, startedAt, finishedAt, errorKind, error: message });
      if (context) {
        const jobError = new Error(`Semantic inspection '${queryId}' failed (${errorKind}): ${message}`) as Error & { category?: string };
        jobError.category = category;
        throw jobError;
      }
      return JSON.stringify(response);
    }
  }

  async function runEntitySchemaCheck(
    table: string,
    entity: string | undefined,
    databaseTarget: SampleManagerDatabaseTarget,
    context?: JobContext,
  ): Promise<string> {
    const queryId = `entity-schema-${Date.now()}-${randomUUID().slice(0, 8)}`;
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
      table,
      entity,
      readOnly: true,
      mutationAttempted: false,
      startedAt,
    };
    try {
      context?.phase("inspecting_entity_schema");
      const rawText = await runSampleManagerEntitySchema(databaseTarget.runner, {
        database: databaseTarget.database,
        databaseHost: databaseTarget.databaseHost,
        table,
        entity,
        execution: executionForJob(context),
      });
      const finishedAt = new Date().toISOString();
      const artifact = persistQueryArtifact({ queryId, rawResponse: rawText, provenance: { ...provenance, finishedAt, ownerUserId: user.id } });
      const analyzed = analyzeSampleManagerEntitySchema(JSON.parse(rawText) as Record<string, unknown>, { queryId, startedAt, finishedAt, instanceVersion: databaseTarget.configuredInstance?.version });
      const response = {
        ...analyzed,
        target: { ...analyzed.target, ...provenance },
        queryMetadata: { ...analyzed.queryMetadata, ...provenance, finishedAt, artifact },
      };
      writeAudit({ userId: user.id, username: user.username, tool: "samplemanager_entity_schema", ...provenance, finishedAt, artifactPath: artifact.path, artifactBytes: artifact.bytes, artifactSha256: artifact.sha256, logicalFieldCount: response.logical.rowCount, partial: response.partial });
      context?.phase("completed");
      return JSON.stringify({ capability: "samplemanager_entity_schema", artifact, ...response });
    } catch (error) {
      const finishedAt = new Date().toISOString();
      const classified = classifyRemoteError(error);
      const artifact = persistQueryArtifact({ queryId, rawResponse: JSON.stringify({ ok: false, errorKind: classified.category, error: classified.message }), provenance: { ...provenance, finishedAt, ownerUserId: user.id } });
      writeAudit({ userId: user.id, username: user.username, tool: "samplemanager_entity_schema", ...provenance, finishedAt, errorKind: classified.category, error: classified.message, artifactPath: artifact.path, artifactSha256: artifact.sha256 });
      if (context) {
        const jobError = new Error(`Entity schema '${queryId}' failed (${classified.category}); artifact=${artifact.path}; ${classified.message}`) as Error & { category?: string };
        jobError.category = classified.category;
        throw jobError;
      }
      return JSON.stringify({ capability: "samplemanager_entity_schema", artifact, target: provenance, physical: { columns: [], rowCount: 0 }, logical: { fields: [], rowCount: 0 }, entityDefinitions: [], facts: [], inferences: [], unknowns: ["No entity schema result was received."], evidence: [{ artifact }], errors: [{ kind: classified.category, message: classified.message }], queryMetadata: { ...provenance, finishedAt, artifact }, partial: true });
    }
  }

  server.tool(
    "samplemanager_entity_inspect",
    "Run one bounded, read-only SampleManager semantic inspection for Execution readiness, Plate/Batch integrity, Test/Result lineage, or Lab Method definition.",
    {
      project: z.string().optional(),
      database: z.string().optional().describe("Optional when the selected LIMS instance has a configured database."),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      entryPoint: sampleManagerEntryPointSchema,
      target: sampleManagerInspectionTargetSchema,
      maxRows: z.number().int().min(1).max(500).optional().describe("Maximum rows per discovered table; default 200."),
      async: z.boolean().optional().describe("Run as a tracked job; default true."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ project: projectName, database, environment, serverId, serverName, entryPoint, target, maxRows = 200, async: runAsync = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const databaseTarget = getSampleManagerDatabaseTarget(projectName, environment, database, { serverId, serverName });
      const work = (context?: JobContext) => runSemanticCheck("samplemanager_entity_inspect", entryPoint, target, databaseTarget, undefined, maxRows, context);
      if (runAsync) {
        const job = startJob(user, resolvedProjectName, "samplemanager_entity_inspect", { entryPoint, target, environment: databaseTarget.ps.environment, serverId: databaseTarget.ps.server.id, projectServerId: databaseTarget.ps.id, database: databaseTarget.database, maxRows }, work);
        return { structuredContent: { jobId: job.id, status: job.status, entryPoint, target: { project: resolvedProjectName, environment: databaseTarget.ps.environment, serverId: databaseTarget.ps.server.id, serverName: databaseTarget.ps.server.name, database: databaseTarget.database } }, content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status, entryPoint }) }] };
      }
      const response = JSON.parse(await work()) as Record<string, unknown>;
      return { structuredContent: response, content: [{ type: "text", text: summarizeJson({ capability: response.capability, target: response.target, violations: response.violations, unknowns: response.unknowns, errors: response.errors, queryMetadata: response.queryMetadata }) }] };
    },
  );

  server.tool(
    "samplemanager_lab_method_lint",
    "Lint one SampleManager Lab Method version for identity, reference, formula, type, default, placeholder, and Instruction Blob risks without changing the database.",
    {
      project: z.string().optional(),
      database: z.string().optional().describe("Optional when the selected LIMS instance has a configured database."),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      labMethodId: z.string(),
      labMethodVersion: z.string().optional(),
      maxRows: z.number().int().min(1).max(500).optional(),
      async: z.boolean().optional().describe("Run as a tracked job; default true."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ project: projectName, database, environment, serverId, serverName, labMethodId, labMethodVersion, maxRows = 200, async: runAsync = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const databaseTarget = getSampleManagerDatabaseTarget(projectName, environment, database, { serverId, serverName });
      const target = { labMethodId, labMethodVersion };
      const work = async (context?: JobContext) => {
        const response = JSON.parse(await runSemanticCheck("samplemanager_lab_method_lint", "lab_method_definition", target, databaseTarget, undefined, maxRows, context)) as Record<string, unknown>;
        return JSON.stringify({ ...response, lint: { ruleCount: Array.isArray(response.violations) ? response.violations.length : 0, violations: response.violations ?? [] } });
      };
      if (runAsync) {
        const job = startJob(user, resolvedProjectName, "samplemanager_lab_method_lint", { labMethodId, labMethodVersion, environment: databaseTarget.ps.environment, serverId: databaseTarget.ps.server.id, projectServerId: databaseTarget.ps.id, database: databaseTarget.database, maxRows }, work);
        return { structuredContent: { jobId: job.id, status: job.status, target }, content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status, target }) }] };
      }
      const response = JSON.parse(await work()) as Record<string, unknown>;
      return { structuredContent: response, content: [{ type: "text", text: summarizeJson({ target: response.target, lint: response.lint, unknowns: response.unknowns, errors: response.errors }) }] };
    },
  );

  server.tool(
    "samplemanager_plate_plan_validate",
    "Compare a Plate or Batch state with a bounded declarative layout plan and report wells, counts, Test links, and integrity differences without mutation.",
    {
      project: z.string().optional(),
      database: z.string().optional().describe("Optional when the selected LIMS instance has a configured database."),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      target: sampleManagerInspectionTargetSchema,
      plan: sampleManagerPlatePlanSchema.optional().describe("Expected rows, columns, empty positions, and entry counts."),
      maxRows: z.number().int().min(1).max(500).optional(),
      async: z.boolean().optional().describe("Run as a tracked job; default true."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ project: projectName, database, environment, serverId, serverName, target, plan, maxRows = 200, async: runAsync = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const databaseTarget = getSampleManagerDatabaseTarget(projectName, environment, database, { serverId, serverName });
      const work = (context?: JobContext) => runSemanticCheck("samplemanager_plate_plan_validate", "plate_batch_integrity", target, databaseTarget, plan, maxRows, context);
      if (runAsync) {
        const job = startJob(user, resolvedProjectName, "samplemanager_plate_plan_validate", { target, plan, environment: databaseTarget.ps.environment, serverId: databaseTarget.ps.server.id, projectServerId: databaseTarget.ps.id, database: databaseTarget.database, maxRows }, work);
        return { structuredContent: { jobId: job.id, status: job.status, target }, content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status, target }) }] };
      }
      const response = JSON.parse(await work()) as Record<string, unknown>;
      return { structuredContent: response, content: [{ type: "text", text: summarizeJson({ target: response.target, violations: response.violations, unknowns: response.unknowns, errors: response.errors }) }] };
    },
  );

  server.tool(
    "samplemanager_entity_schema",
    "Return combined SQL physical schema, SampleManager logical field metadata, Entity Definition mapping, and serialization-risk evidence for one table/entity.",
    {
      project: z.string().optional(),
      database: z.string().optional().describe("Optional when the selected LIMS instance has a configured database."),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      table: z.string().min(1).max(256),
      entity: z.string().min(1).max(256).optional(),
      async: z.boolean().optional().describe("Run as a tracked job; default true."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ project: projectName, database, environment, serverId, serverName, table, entity, async: runAsync = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const databaseTarget = getSampleManagerDatabaseTarget(projectName, environment, database, { serverId, serverName });
      const work = (context?: JobContext) => runEntitySchemaCheck(table, entity, databaseTarget, context);
      if (runAsync) {
        const job = startJob(user, resolvedProjectName, "samplemanager_entity_schema", { table, entity, environment: databaseTarget.ps.environment, serverId: databaseTarget.ps.server.id, projectServerId: databaseTarget.ps.id, database: databaseTarget.database }, work);
        return { structuredContent: { jobId: job.id, status: job.status, target: { table, entity: entity ?? null } }, content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status, table, entity: entity ?? null }) }] };
      }
      const response = JSON.parse(await work()) as Record<string, unknown>;
      return { structuredContent: response, content: [{ type: "text", text: summarizeJson({ target: response.target, physical: response.physical, logical: response.logical, unknowns: response.unknowns, errors: response.errors, artifact: response.artifact }) }] };
    },
  );
}
