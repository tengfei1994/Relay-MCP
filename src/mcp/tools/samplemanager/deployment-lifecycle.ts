import { z } from "zod";
import { startJob, writeAudit, type JobContext } from "../../../shared/job-store.js";
import { startDeployment } from "../../../shared/deployment-store.js";
import { clearFormCache, recentErrors, restartSampleManagerInstance } from "../../../shared/samplemanager-tools.js";
import { summarizeJson } from "../../../shared/output.js";
import type { TargetContext } from "./context.js";

export function registerDeploymentLifecycle(context: TargetContext): void {
  const { server, user, resolveProjectName, executionForJob, getSampleManagerTarget, deploymentTarget, withDeploymentStep } = context;

  server.tool(
    "samplemanager_deployment_start",
    "Create a SampleManager deploymentId that correlates SQL, build, deploy, restart, hashes, backups, logs, and rollback evidence.",
    {
      project: z.string().optional(),
      instance: z.string().optional().describe("Optional when the project environment is bound to a LIMS instance."),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      label: z.string().optional(),
    },
    async ({ project: projectName, instance, environment, serverId, serverName, label }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const target = getSampleManagerTarget(projectName, environment, instance, undefined, { serverId, serverName });
      const { ps, instanceName } = target;
      const run = startDeployment({
        userId: user.id,
          tokenDbId: user.tokenDbId,
        username: user.username,
        project: resolvedProjectName,
        environment: ps.environment,
        host: ps.server.host || ps.server.agentId || ps.server.name,
        kind: "samplemanager-assembly",
        instance: instanceName,
        target: deploymentTarget(target),
        steps: [],
        artifacts: label ? { label } : {},
        rollbackRequested: false,
      });
      return { structuredContent: { ...run }, content: [{ type: "text", text: summarizeJson({ deploymentId: run.id, status: run.status, target: run.target }) }] };
    }
  );

  server.tool(
    "samplemanager_restart_instance",
    "Restart a SampleManager instance on a linked Windows server and stop stuck client task hosts",
    {
      project: z.string().optional(),
      instance: z.string().optional().describe("Optional when the project environment is bound to a LIMS instance."),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      deploymentId: z.string().optional(),
      async: z.boolean().optional().describe("Run as an async job and return a jobId; default true."),
    },
    async ({ project: projectName, instance, environment, serverId, serverName, deploymentId, async = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const connection = getSampleManagerTarget(projectName, environment, instance, undefined, { serverId, serverName });
      const { runner, instance: target, instanceName } = connection;
      const work = (context?: JobContext) => withDeploymentStep(
        deploymentId,
        resolvedProjectName,
        "restart",
        () => restartSampleManagerInstance(runner, target, executionForJob(context)),
        { connection, instanceName }
      );
      if (async) {
        const job = startJob(user, resolvedProjectName, "samplemanager_restart_instance", { instance: instanceName, environment: connection.ps.environment, serverId: connection.ps.server.id, projectServerId: connection.ps.id, deploymentId }, work);
        return { content: [{ type: "text", text: summarizeJson({ jobId: job.id, deploymentId, status: job.status, target: deploymentTarget(connection) }) }] };
      }
      return { content: [{ type: "text", text: await work() }] };
    }
  );

  server.tool(
    "samplemanager_clear_form_cache",
    "Recursively clear and verify compiled FormsBin cache entries for one exact SampleManager form identity, including Translation subdirectories.",
    {
      project: z.string().optional(),
      instance: z.string().optional().describe("Optional when the project environment is bound to a LIMS instance."),
      formName: z.string(),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      deploymentId: z.string().optional().describe("Correlate cache cleanup with a running deployment."),
      async: z.boolean().optional().describe("Run as an async tracked job and return a jobId; default true."),
    },
    {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ project: projectName, instance, formName, environment, serverId, serverName, deploymentId, async = true }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const connection = getSampleManagerTarget(projectName, environment, instance, undefined, { serverId, serverName });
      const { runner, instance: target, instanceName } = connection;
      const work = (context?: JobContext) => withDeploymentStep(
        deploymentId,
        resolvedProjectName,
        `clear-form-cache:${formName}`,
        () => clearFormCache(runner, target, formName, executionForJob(context)),
        { connection, instanceName }
      );
      writeAudit({
        userId: user.id,
        username: user.username,
        project: resolvedProjectName,
        tool: "samplemanager_clear_form_cache",
        instance: instanceName,
        formName,
        environment: connection.ps.environment,
        serverId: connection.ps.server.id,
        projectServerId: connection.ps.id,
        deploymentId,
        async,
      });
      if (async) {
        const job = startJob(user, resolvedProjectName, "samplemanager_clear_form_cache", {
          instance: instanceName,
          formName,
          environment: connection.ps.environment,
          serverId: connection.ps.server.id,
          projectServerId: connection.ps.id,
          deploymentId,
        }, work);
        return { content: [{ type: "text", text: summarizeJson({ jobId: job.id, deploymentId, status: job.status, target: deploymentTarget(connection) }) }] };
      }
      return { content: [{ type: "text", text: await work() }] };
    }
  );

  server.tool(
    "samplemanager_recent_errors",
    "Search recent SampleManager logs and return a compact error-focused result",
    {
      project: z.string().optional(),
      instance: z.string().optional().describe("Optional when the project environment is bound to a LIMS instance."),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      minutes: z.number().optional(),
      keywords: z.array(z.string()).optional(),
    },
    async ({ project: projectName, instance, environment, serverId, serverName, minutes = 30, keywords }) => {
      const { runner, instance: target } = getSampleManagerTarget(projectName, environment, instance, undefined, { serverId, serverName });
      return { content: [{ type: "text", text: await recentErrors(runner, target, minutes, keywords) }] };
    }
  );
}
