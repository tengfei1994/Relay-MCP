import { z } from "zod";
import { existsSync, readFileSync } from "fs";
import { startJob, writeAudit, type JobContext } from "../../../shared/job-store.js";
import { convertSampleManagerTables, createEntityDefinition, loadTableLoaderFile, runSampleManagerCommand, runSql } from "../../../shared/samplemanager-tools.js";
import { summarizeJson } from "../../../shared/output.js";
import { resolveWorkspacePath } from "../../../shared/workspace-path.js";
import type { TargetContext } from "./context.js";

export function registerCommands(context: TargetContext): void {
  const { server, user, resolveProjectName, registry, executionForJob, getSampleManagerDatabaseTarget, getSampleManagerTarget, deploymentTarget, withDeploymentStep } = context;

  server.tool(
    "samplemanager_sql_execute_file",
    "Run a SQL file from the relay project workspace against a SampleManager SQL Server database. Mutations require allowMutation=true.",
    {
      project: z.string().optional(),
      database: z.string().optional().describe("Optional when the bound LIMS instance has a configured database."),
      path: z.string().describe("Relative SQL file path within the relay project workspace"),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      allowMutation: z.boolean().optional(),
      maxRows: z.number().optional().describe("Maximum rows returned per result set, capped at 1000. Default 100."),
      offset: z.number().int().nonnegative().optional().describe("Zero-based result row offset for pagination. Use nextOffset from the previous response."),
      includeResultSets: z.boolean().optional().describe("Include full resultSets payload. Default false."),
      parameters: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional().describe("Named SQL parameters without '@', referenced as @name in SQL."),
      identifiers: z.record(z.string()).optional().describe("Identifiers substituted into {{name}} placeholders and escaped with SQL Server brackets."),
    },
    async ({ project: projectName, database, path: relPath, environment, serverId, serverName, allowMutation = false, maxRows, offset, includeResultSets, parameters, identifiers }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const project = registry.getProject(user.id, resolvedProjectName, user.tokenDbId);
      if (!project) throw new Error(`Project '${resolvedProjectName}' not found`);

      const fullPath = resolveWorkspacePath(project.workspacePath, relPath, { mustExist: true });
      if (!existsSync(fullPath)) {
        throw new Error(`SQL file '${relPath}' does not exist in project '${resolvedProjectName}'`);
      }

      const { runner, database: targetDatabase, databaseHost, ps } = getSampleManagerDatabaseTarget(projectName, environment, database, { serverId, serverName });
      const sql = readFileSync(fullPath, "utf8");
      const text = await runSql(runner, targetDatabase, sql, { allowMutation, maxRows, offset, includeResultSets, parameters, identifiers, databaseHost });
      writeAudit({
        userId: user.id,
        username: user.username,
        project: resolvedProjectName,
        tool: "samplemanager_sql_execute_file",
        database: targetDatabase,
        databaseHost,
        serverId: ps.server.id,
        projectServerId: ps.id,
        path: relPath,
        allowMutation,
        maxRows,
        offset,
        includeResultSets,
        parameterNames: Object.keys(parameters ?? {}),
        identifiers,
      });
      return { content: [{ type: "text", text }] };
    }
  );

  server.tool(
    "samplemanager_run_command",
    "Run SampleManagerCommand.exe from the instance Exe folder with structured arguments.",
    {
      project: z.string().optional(),
      instance: z.string().optional().describe("Optional when the project environment is bound to a LIMS instance."),
      username: z.string().describe("SampleManager username used by SampleManagerCommand.exe"),
      task: z.string().describe("SampleManager command task, e.g. VGL"),
      args: z.array(z.string()).optional().describe("Additional arguments, e.g. ['-report', '$table_loader', '-prompts', '(C:\\\\file.csv,overwrite_table)']"),
      environment: z.string().optional(),
      timeoutMs: z.number().optional().describe("Command timeout in milliseconds. Default 120000."),
      async: z.boolean().optional().describe("Run as an async job and return a jobId."),
    },
    async ({
      project: projectName,
      instance,
      username,
      task,
      args = [],
      environment,
      timeoutMs = 120000,
      async = false,
    }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const { runner, instance: target, instanceName } = getSampleManagerTarget(projectName, environment, instance);
      const work = (context?: JobContext) => runSampleManagerCommand(runner, target, {
        username,
        task,
        args,
        timeoutMs,
        execution: executionForJob(context),
      });
      writeAudit({
        userId: user.id,
        username: user.username,
        project: resolvedProjectName,
        tool: "samplemanager_run_command",
        instance: instanceName,
        commandUsername: username,
        task,
        async,
      });
      if (async) {
        const job = startJob(user, resolvedProjectName, "samplemanager_run_command", { instance: instanceName, username, task, args, environment }, work);
        return { content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status }) }] };
      }
      return { content: [{ type: "text", text: await work() }] };
    }
  );

  server.tool(
    "samplemanager_create_entity_definition",
    "Run CreateEntityDefinition.exe for a SampleManager instance after controlled structure source changes.",
    {
      project: z.string().optional(),
      instance: z.string().optional().describe("Optional when the project environment is bound to a LIMS instance."),
      environment: z.string().optional(),
      timeoutMs: z.number().positive().optional().describe("Default 600000"),
      async: z.boolean().optional().describe("Run as an async job; recommended"),
    },
    async ({ project: projectName, instance, environment, timeoutMs = 600000, async = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const { runner, instance: target, instanceName } = getSampleManagerTarget(projectName, environment, instance);
      const work = (context?: JobContext) => createEntityDefinition(
        runner,
        target,
        timeoutMs,
        executionForJob(context)
      );
      writeAudit({ userId: user.id, username: user.username, project: resolvedProjectName, tool: "samplemanager_create_entity_definition", instance: instanceName, async });
      if (async) {
        const job = startJob(user, resolvedProjectName, "samplemanager_create_entity_definition", { instance: instanceName, environment, timeoutMs }, work);
        return { content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status }) }] };
      }
      return { content: [{ type: "text", text: await work() }] };
    }
  );

  server.tool(
    "samplemanager_convert_tables",
    "Run convert_table.exe once per SampleManager table using structured, validated table names.",
    {
      project: z.string().optional(),
      instance: z.string().optional().describe("Optional when the project environment is bound to a LIMS instance."),
      tables: z.array(z.string()).min(1),
      environment: z.string().optional(),
      timeoutMs: z.number().positive().optional().describe("Timeout per table; default 600000"),
      async: z.boolean().optional().describe("Run as an async job; recommended"),
    },
    async ({ project: projectName, instance, tables, environment, timeoutMs = 600000, async = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const { runner, instance: target, instanceName } = getSampleManagerTarget(projectName, environment, instance);
      const work = (context?: JobContext) => convertSampleManagerTables(
        runner,
        target,
        tables,
        timeoutMs,
        executionForJob(context)
      );
      writeAudit({ userId: user.id, username: user.username, project: resolvedProjectName, tool: "samplemanager_convert_tables", instance: instanceName, tables, async });
      if (async) {
        const job = startJob(user, resolvedProjectName, "samplemanager_convert_tables", { instance: instanceName, tables, environment, timeoutMs }, work);
        return { content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status }) }] };
      }
      return { content: [{ type: "text", text: await work() }] };
    }
  );

  server.tool(
    "samplemanager_table_loader",
    "Load a remote table-loader CSV through SampleManagerCommand.exe and the built-in $table_loader VGL report.",
    {
      project: z.string().optional(),
      instance: z.string().optional().describe("Optional when the project environment is bound to a LIMS instance."),
      username: z.string(),
      remoteCsvPath: z.string(),
      mode: z.string().optional().describe("Table-loader mode; default overwrite_table"),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      deploymentId: z.string().optional().describe("Correlate upload, load, verification, and audit evidence."),
      timeoutMs: z.number().positive().optional().describe("Default 300000"),
      async: z.boolean().optional().describe("Run as an async job; recommended"),
    },
    async ({
      project: projectName,
      instance,
      username,
      remoteCsvPath,
      mode = "overwrite_table",
      environment,
      serverId,
      serverName,
      deploymentId,
      timeoutMs = 300000,
      async = true,
    }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const connection = getSampleManagerTarget(projectName, environment, instance, undefined, { serverId, serverName });
      const { runner, instance: target, instanceName } = connection;
      const work = (context?: JobContext) => withDeploymentStep(
        deploymentId,
        resolvedProjectName,
        `table-loader:${remoteCsvPath}`,
        () => loadTableLoaderFile(
          runner,
          target,
          username,
          remoteCsvPath,
          mode,
          timeoutMs,
          executionForJob(context)
        ),
        { connection, instanceName }
      );
      writeAudit({ userId: user.id, username: user.username, project: resolvedProjectName, tool: "samplemanager_table_loader", environment: connection.ps.environment, serverId: connection.ps.server.id, projectServerId: connection.ps.id, instance: instanceName, remoteCsvPath, mode, deploymentId, async, mutationAttempted: true, mutationKind: "data" });
      if (async) {
        const job = startJob(user, resolvedProjectName, "samplemanager_table_loader", { instance: instanceName, username, remoteCsvPath, mode, environment: connection.ps.environment, serverId: connection.ps.server.id, projectServerId: connection.ps.id, deploymentId, timeoutMs }, work);
        return { content: [{ type: "text", text: summarizeJson({ jobId: job.id, deploymentId, status: job.status, target: deploymentTarget(connection) }) }] };
      }
      return { content: [{ type: "text", text: await work() }] };
    }
  );
}
