import { z } from "zod";
import { createHash } from "crypto";
import { createReadStream, readFileSync, statSync } from "fs";
import { basename } from "path";
import { ensureRemoteSuccess } from "../../../shared/remote-runner.js";
import { startJob, writeAudit, type JobContext } from "../../../shared/job-store.js";
import { deploymentFailureDisposition, finishDeployment, requireRunningDeployment, startDeployment, updateDeployment } from "../../../shared/deployment-store.js";
import { discoverBuildTools, loadTableLoaderFile, runSampleManagerUtility, runSql } from "../../../shared/samplemanager-tools.js";
import { summarizeJson } from "../../../shared/output.js";
import { resolveWorkspacePath } from "../../../shared/workspace-path.js";
import { quotePosix, quotePowerShell } from "../../../shared/shell-utils.js";
import type { TargetContext } from "./context.js";

export function registerUtilities(context: TargetContext): void {
  const { server, user, resolveProjectName, getRunner, executionForJob, getSampleManagerDatabaseTarget, getSampleManagerTarget, deploymentTarget, withDeploymentStep } = context;

  server.tool(
    "samplemanager_deploy_table_loader_package",
    "Upload, hash-verify, preflight, optionally back up, and sequentially load table-loader CSV files under one deploymentId.",
    {
      project: z.string().optional(),
      instance: z.string().optional(),
      username: z.string(),
      files: z.array(z.object({
        workspacePath: z.string().describe("Relative file path in the Relay workspace"),
        remotePath: z.string().optional().describe("Optional remote path; defaults to the stable Relay staging directory"),
        mode: z.string().optional().describe("Table-loader mode; default overwrite_table"),
      })).min(1),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      deploymentId: z.string().optional().describe("Existing deploymentId. If omitted, one is created."),
      backupSql: z.string().optional().describe("Optional explicit backup SQL supplied by the caller; executed as a mutation and recorded."),
      verifySql: z.string().optional().describe("Optional verification SQL executed after all loads."),
      timeoutMs: z.number().positive().optional().describe("Timeout per upload/load step; default 300000"),
      async: z.boolean().optional().describe("Return a jobId immediately; default true"),
    },
    async ({
      project: projectName,
      instance,
      username,
      files,
      environment,
      serverId,
      serverName,
      deploymentId: requestedDeploymentId,
      backupSql,
      verifySql,
      timeoutMs = 300000,
      async = true,
    }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const connection = getSampleManagerTarget(projectName, environment, instance, undefined, { serverId, serverName });
      const { project, ps, runner, instance: target, instanceName } = connection;
      const run = requestedDeploymentId
        ? requireRunningDeployment(requestedDeploymentId, {
            userId: user.id,
            project: resolvedProjectName,
            environment: ps.environment,
            instance: instanceName,
            projectServerId: ps.id,
            serverId: ps.server.id,
            databaseHost: connection.configuredInstance?.databaseHost,
            databaseName: connection.configuredInstance?.databaseName,
          })
        : startDeployment({
            userId: user.id,
          tokenDbId: user.tokenDbId,
            username: user.username,
            project: resolvedProjectName,
            environment: ps.environment,
            host: ps.server.host || ps.server.agentId || ps.server.name,
            kind: "samplemanager-assembly",
            instance: instanceName,
            target: deploymentTarget(connection),
            rollbackRequested: false,
          });
      if (!run || run.userId !== user.id || run.project !== resolvedProjectName) {
        throw new Error(`Deployment '${requestedDeploymentId}' was not found for project '${resolvedProjectName}'`);
      }
      const work = async (context?: JobContext) => {
        try {
          const results: Array<Record<string, unknown>> = [];
        const stagingRoot = ps.server.os === "windows"
          ? `C:\\ProgramData\\RelayMcpAgent\\staging\\${run.id}`
          : `/var/lib/relay-mcp/staging/${run.id}`;
        const stage = async (file: typeof files[number], index: number) => {
          const fullLocal = resolveWorkspacePath(project.workspacePath, file.workspacePath, { mustExist: true });
          const localStat = statSync(fullLocal);
          if (!localStat.isFile()) throw new Error(`Workspace path is not a file: ${file.workspacePath}`);
          const localHash = createHash("sha256");
          for await (const chunk of createReadStream(fullLocal)) localHash.update(chunk);
          const localSha256 = localHash.digest("hex");
          const remotePath = file.remotePath ?? `${stagingRoot}${ps.server.os === "windows" ? "\\" : "/"}${index.toString().padStart(3, "0")}-${basename(fullLocal)}`;
          if (basename(fullLocal).toLowerCase().endsWith(".csv")) {
            const sample = readFileSync(fullLocal).subarray(0, Math.min(localStat.size, 64 * 1024));
            if (sample.includes(0)) throw new Error(`CSV preflight failed: ${file.workspacePath} contains NUL bytes`);
          }
          await withDeploymentStep(run.id, resolvedProjectName, `stage:${file.workspacePath}`, async () => {
            await runner.uploadFile(fullLocal, remotePath);
            const hashResult = ps.server.os === "windows"
              ? await runner.execPowerShell(`[Console]::Write((Get-FileHash -LiteralPath ${quotePowerShell(remotePath)} -Algorithm SHA256).Hash.ToLowerInvariant())`, 60000, executionForJob(context))
              : await runner.exec(`sha256sum -- ${quotePosix(remotePath)} | awk '{print $1}'`, 60000, executionForJob(context));
            ensureRemoteSuccess(hashResult);
            const remoteSha256 = hashResult.stdout.trim().toLowerCase();
            if (remoteSha256 !== localSha256) throw new Error(`SHA-256 mismatch for ${file.workspacePath}: local=${localSha256}, remote=${remoteSha256}`);
          }, { connection, instanceName });
          return { workspacePath: file.workspacePath, remotePath, bytes: localStat.size, localSha256 };
        };
        if (backupSql) {
          await withDeploymentStep(run.id, resolvedProjectName, "backup", async () => {
            const databaseTarget = getSampleManagerDatabaseTarget(projectName, environment, undefined, { serverId: ps.server.id });
            const result = await runSql(runner, databaseTarget.database, backupSql, { allowMutation: true, includeResultSets: false, databaseHost: databaseTarget.databaseHost });
            writeAudit({ userId: user.id, username: user.username, project: resolvedProjectName, tool: "samplemanager_deploy_table_loader_package", deploymentId: run.id, mutationAttempted: true, mutationKind: "schema-or-data", phase: "backup" });
            return result;
          }, { connection, instanceName });
        }
        for (let index = 0; index < files.length; index++) {
          const staged = await stage(files[index], index);
          const loaded = await withDeploymentStep(run.id, resolvedProjectName, `load:${files[index].workspacePath}`, () => loadTableLoaderFile(runner, target, username, staged.remotePath, files[index].mode ?? "overwrite_table", timeoutMs, executionForJob(context)), { connection, instanceName });
          results.push({ ...staged, mode: files[index].mode ?? "overwrite_table", load: loaded });
        }
        let verification: unknown;
        if (verifySql) {
          const dbTarget = getSampleManagerDatabaseTarget(projectName, environment, undefined, { serverId: ps.server.id });
          verification = await withDeploymentStep(run.id, resolvedProjectName, "verify", () => runSql(dbTarget.runner, dbTarget.database, verifySql, { allowMutation: false, includeResultSets: true, databaseHost: dbTarget.databaseHost }), { connection, instanceName });
        }
        updateDeployment(run.id, { artifacts: { files: results, stagingRoot, verification, backupSqlProvided: Boolean(backupSql) } });
        finishDeployment(run.id, { status: "succeeded", rollback: run.rollback, artifacts: { files: results, stagingRoot, verification, backupSqlProvided: Boolean(backupSql) } });
          return summarizeJson({ deploymentId: run.id, stagingRoot, files: results, verification });
        } catch (error) {
          const disposition = deploymentFailureDisposition(error, {
            rollbackRequested: false,
            backupAvailable: false,
          });
          updateDeployment(run.id, {
            status: disposition.status,
            error: error instanceof Error ? error.message : String(error),
            recommendedResumeAction: disposition.status === "unknown"
              ? "Remote completion is unknown. Inspect the current deployment step and target state before retrying."
              : undefined,
          });
          throw error;
        }
      };
      if (async) {
        const job = startJob(user, resolvedProjectName, "samplemanager_deploy_table_loader_package", { instance: instanceName, username, files, environment: ps.environment, serverId: ps.server.id, projectServerId: ps.id, deploymentId: run.id, timeoutMs }, work);
        return { content: [{ type: "text", text: summarizeJson({ jobId: job.id, deploymentId: run.id, status: job.status, target: deploymentTarget(connection) }) }] };
      }
      return { content: [{ type: "text", text: await work() }] };
    }
  );

  server.tool(
    "samplemanager_run_utility",
    "Run an allowlisted SampleManager utility with structured arguments. Use dedicated tools for CreateEntityDefinition and convert_table.",
    {
      project: z.string().optional(),
      instance: z.string().optional().describe("Optional when the project environment is bound to a LIMS instance."),
      utility: z.enum(["FormImport.exe", "BuildFormDefinition.exe", "DeployPackageTask.exe"]),
      args: z.array(z.string()).optional(),
      environment: z.string().optional(),
      timeoutMs: z.number().positive().optional().describe("Default 300000"),
      async: z.boolean().optional().describe("Run as an async job"),
    },
    async ({ project: projectName, instance, utility, args = [], environment, timeoutMs = 300000, async = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const { runner, instance: target, instanceName } = getSampleManagerTarget(projectName, environment, instance);
      const work = (context?: JobContext) => runSampleManagerUtility(runner, target, utility, {
        args,
        timeoutMs,
        execution: executionForJob(context),
      });
      writeAudit({ userId: user.id, username: user.username, project: resolvedProjectName, tool: "samplemanager_run_utility", instance: instanceName, utility, args, async });
      if (async) {
        const job = startJob(user, resolvedProjectName, "samplemanager_run_utility", { instance: instanceName, utility, args, environment, timeoutMs }, work);
        return { content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status }) }] };
      }
      return { content: [{ type: "text", text: await work() }] };
    }
  );

  server.tool(
    "samplemanager_discover_build_tools",
    "Discover compatible MSBuild installations in VS2022, VS2019, .NET Framework, then PATH priority order.",
    {
      project: z.string().optional(),
      environment: z.string().optional(),
    },
    async ({ project: projectName, environment }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const { runner } = getRunner(projectName, environment);
      const text = await discoverBuildTools(runner);
      writeAudit({
        userId: user.id,
        username: user.username,
        project: resolvedProjectName,
        tool: "samplemanager_discover_build_tools",
      });
      return { content: [{ type: "text", text }] };
    }
  );
}
