import { z } from "zod";
import { startJob, writeAudit, type JobContext } from "../../../shared/job-store.js";
import { finishDeployment, getDeployment } from "../../../shared/deployment-store.js";
import { deploySampleManagerFile, restoreSampleManagerBackup } from "../../../shared/samplemanager-tools.js";
import { summarizeJson } from "../../../shared/output.js";
import type { TargetContext } from "./context.js";

export function registerDeploymentFiles(context: TargetContext): void {
  const { server, user, resolveProjectName, getRunner, executionForJob, getSampleManagerTarget, deploymentTarget, withDeploymentStep } = context;

  server.tool(
    "samplemanager_deployment_status",
    "Return the current SampleManager deployment record, phase results, artifacts, hashes, backup, and rollback status.",
    {
      project: z.string().optional(),
      deploymentId: z.string(),
    },
    async ({ project: projectName, deploymentId }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const deployment = getDeployment(deploymentId);
      if (!deployment || deployment.userId !== user.id || deployment.project !== resolvedProjectName) {
        throw new Error(`Deployment '${deploymentId}' not found`);
      }
      return { content: [{ type: "text", text: summarizeJson(deployment) }] };
    }
  );

  server.tool(
    "samplemanager_deployment_finish",
    "Mark a manually orchestrated SampleManager deploymentId succeeded or failed after all linked operations complete.",
    {
      project: z.string().optional(),
      deploymentId: z.string(),
      status: z.enum(["succeeded", "failed"]),
      error: z.string().optional(),
    },
    async ({ project: projectName, deploymentId, status, error }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const deployment = getDeployment(deploymentId);
      if (!deployment || deployment.userId !== user.id || deployment.project !== resolvedProjectName) {
        throw new Error(`Deployment '${deploymentId}' not found`);
      }
      const finished = finishDeployment(deploymentId, {
        status,
        rollback: deployment.rollback,
        steps: deployment.steps,
        artifacts: deployment.artifacts,
        output: deployment.output,
        outputLength: deployment.outputLength,
        outputTruncated: deployment.outputTruncated,
        error,
      });
      return { content: [{ type: "text", text: summarizeJson(finished) }] };
    }
  );

  server.tool(
    "samplemanager_deploy_file",
    "Copy a staged remote file into a SampleManager instance area and create a timestamped backup of the replaced file.",
    {
      project: z.string().optional(),
      instance: z.string().optional().describe("Optional when the project environment is bound to a LIMS instance."),
      sourcePath: z.string().describe("Absolute source file path already present on the remote server"),
      area: z.enum(["exe", "solutionAssemblies", "forms", "resourceIcon", "data"]),
      targetRelativePath: z.string(),
      backup: z.boolean().optional().describe("Create backup before replacement; default true"),
      skipIfUnchanged: z.boolean().optional().describe("Skip the copy when source and target SHA-256 already match; default true"),
      expectedCurrentTargetSha256: z.string().regex(/^[A-Fa-f0-9]{64}$/).optional().describe("Abort before backup/copy unless the current target has this SHA-256."),
      expectedSourceSha256: z.string().regex(/^[A-Fa-f0-9]{64}$/).optional().describe("Abort before backup/copy unless the staged source has this SHA-256."),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      deploymentId: z.string().optional(),
      async: z.boolean().optional().describe("Run as an async job; default true."),
    },
    async ({ project: projectName, instance, sourcePath, area, targetRelativePath, backup = true, skipIfUnchanged = true, expectedCurrentTargetSha256, expectedSourceSha256, environment, serverId, serverName, deploymentId, async = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const connection = getSampleManagerTarget(projectName, environment, instance, undefined, { serverId, serverName });
      const { runner, instance: target, instanceName } = connection;
      const work = (context?: JobContext) => withDeploymentStep(
        deploymentId,
        resolvedProjectName,
        `deploy:${targetRelativePath}`,
        () => deploySampleManagerFile(
          runner,
          target,
          sourcePath,
          area,
          targetRelativePath,
          backup,
          skipIfUnchanged,
          executionForJob(context),
          { expectedCurrentTargetSha256, expectedSourceSha256 }
        ),
        { connection, instanceName }
      );
      writeAudit({ userId: user.id, username: user.username, project: resolvedProjectName, tool: "samplemanager_deploy_file", environment: connection.ps.environment, serverId: connection.ps.server.id, projectServerId: connection.ps.id, deploymentId, instance: instanceName, sourcePath, area, targetRelativePath, backup, skipIfUnchanged, expectedCurrentTargetSha256, expectedSourceSha256, async });
      if (async) {
        const job = startJob(user, resolvedProjectName, "samplemanager_deploy_file", { instance: instanceName, sourcePath, area, targetRelativePath, backup, skipIfUnchanged, expectedCurrentTargetSha256, expectedSourceSha256, environment: connection.ps.environment, serverId: connection.ps.server.id, projectServerId: connection.ps.id, deploymentId }, work);
        return { content: [{ type: "text", text: summarizeJson({ jobId: job.id, deploymentId, status: job.status, target: deploymentTarget(connection) }) }] };
      }
      return { content: [{ type: "text", text: await work() }] };
    }
  );

  server.tool(
    "samplemanager_restore_backup",
    "Restore a specific timestamped SampleManager backup file to an explicit remote target path.",
    {
      project: z.string().optional(),
      backupPath: z.string(),
      targetPath: z.string(),
      environment: z.string().optional(),
      async: z.boolean().optional(),
    },
    async ({ project: projectName, backupPath, targetPath, environment, async = false }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const { runner } = getRunner(projectName, environment);
      const work = (context?: JobContext) => restoreSampleManagerBackup(
        runner,
        backupPath,
        targetPath,
        executionForJob(context)
      );
      writeAudit({ userId: user.id, username: user.username, project: resolvedProjectName, tool: "samplemanager_restore_backup", backupPath, targetPath, async });
      if (async) {
        const job = startJob(user, resolvedProjectName, "samplemanager_restore_backup", { backupPath, targetPath, environment }, work);
        return { content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status }) }] };
      }
      return { content: [{ type: "text", text: await work() }] };
    }
  );
}
