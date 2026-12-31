import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { McpUser } from "../../register-tools.js";
import { type JobContext } from "../../../shared/job-store.js";
import { deploymentFailureDisposition, getDeployment, requireRunningDeployment, updateDeployment } from "../../../shared/deployment-store.js";
import { compactText } from "../../../shared/output.js";
import type { ProjectRegistry } from "../../project-registry.js";
import type { GetRunner, ProjectSelector, ResolveProjectName, RunnerConnection, SampleManagerDatabaseTarget } from "../../tool-context.js";


export interface SampleManagerToolsContext {
  server: McpServer;
  user: McpUser;
  resolveProjectName: ResolveProjectName;
  getRunner: GetRunner;
  registry: ProjectRegistry;
  executionForJob: (context?: JobContext) => Record<string, unknown>;
  getSampleManagerDatabaseTarget: (project?: string, environment?: string, database?: string, selector?: ProjectSelector) => SampleManagerDatabaseTarget;
}

export function createTargetContext(context: SampleManagerToolsContext) {
  const { user, getRunner } = context;

  function getSampleManagerTarget(
    projectName?: string,
    environment?: string,
    requestedInstance?: string,
    requestedDatabase?: string,
    selector: ProjectSelector = {}
  ) {
    const connection = getRunner(projectName, environment, selector);
    const configured = connection.ps.limsInstance;
    if (configured && requestedInstance && configured.name.toLowerCase() !== requestedInstance.toLowerCase()) {
      throw new Error(
        `Project environment is bound to LIMS instance '${configured.name}', not '${requestedInstance}'`
      );
    }
    if (
      configured?.databaseName &&
      requestedDatabase &&
      configured.databaseName.toLowerCase() !== requestedDatabase.toLowerCase()
    ) {
      throw new Error(
        `LIMS instance '${configured.name}' is configured for database '${configured.databaseName}', not '${requestedDatabase}'`
      );
    }
    const instance = configured ?? requestedInstance;
    if (!instance) {
      throw new Error("No LIMS instance is bound to this project environment; select an instance in the management UI or pass instance");
    }
    return {
      ...connection,
      instance,
      instanceName: typeof instance === "string" ? instance : instance.name,
      database: configured?.databaseName || requestedDatabase,
      configuredInstance: configured,
    };
  }

  function deploymentTarget(connection: RunnerConnection) {
    const configured = connection.ps.limsInstance;
    return {
      projectServerId: connection.ps.id,
      serverId: connection.ps.server.id,
      serverName: connection.ps.server.name,
      connectionMode: connection.ps.connectionMode,
      instanceRoot: configured?.rootPath,
      databaseHost: configured?.databaseHost,
      databaseName: configured?.databaseName,
    };
  }

  async function withDeploymentStep<T>(
    deploymentId: string | undefined,
    projectName: string,
    name: string,
    work: () => Promise<T>,
    target?: { connection: RunnerConnection; instanceName: string }
  ): Promise<T> {
    if (!deploymentId) return work();
    const deployment = target
      ? requireRunningDeployment(deploymentId, {
          userId: user.id,
          project: projectName,
          environment: target.connection.ps.environment,
          instance: target.instanceName,
          projectServerId: target.connection.ps.id,
          serverId: target.connection.ps.server.id,
          databaseHost: target.connection.ps.limsInstance?.databaseHost,
          databaseName: target.connection.ps.limsInstance?.databaseName,
        })
      : getDeployment(deploymentId);
    if (!deployment || deployment.userId !== user.id || deployment.project !== projectName) throw new Error(`Deployment '${deploymentId}' not found for project '${projectName}'`);
    const steps = [...(deployment.steps ?? []), {
      name,
      status: "running" as const,
      startedAt: new Date().toISOString(),
    }];
    updateDeployment(deploymentId, { steps });
    try {
      const result = await work();
      steps[steps.length - 1] = {
        ...steps[steps.length - 1],
        status: "succeeded",
        finishedAt: new Date().toISOString(),
        summary: compactText(typeof result === "string" ? result : JSON.stringify(result), 1500),
      };
      updateDeployment(deploymentId, { steps });
      return result;
    } catch (error) {
      const disposition = deploymentFailureDisposition(error, {
        rollbackRequested: deployment.rollback.requested,
        backupAvailable: false,
      });
      steps[steps.length - 1] = {
        ...steps[steps.length - 1],
        status: disposition.stepStatus,
        finishedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
      };
      updateDeployment(deploymentId, {
        steps,
        status: disposition.status,
        error: steps[steps.length - 1].error,
        recommendedResumeAction: disposition.status === "unknown"
          ? "Remote completion is unknown. Inspect job and target state before retrying; do not roll back automatically."
          : undefined,
      });
      throw error;
    }
  }

  return { ...context, getSampleManagerTarget, deploymentTarget, withDeploymentStep };
}

export type TargetContext = ReturnType<typeof createTargetContext>;
