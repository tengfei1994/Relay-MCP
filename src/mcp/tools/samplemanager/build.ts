import { z } from "zod";
import { basename } from "path";
import { startJob, writeAudit, type JobContext } from "../../../shared/job-store.js";
import { appendDeploymentOperationArtifact, deploymentFailureDisposition, finishDeployment, getDeployment, requireRunningDeployment, startDeployment, updateDeployment } from "../../../shared/deployment-store.js";
import { buildSampleManagerProject, deploySampleManagerFile, inspectSampleManagerDeploymentBaseline, instancePaths, restoreSampleManagerBackup, restartSampleManagerInstance, buildSettingsMetadata, validateBuildEnvironmentVariables, validateBuildMsbuildProperties } from "../../../shared/samplemanager-tools.js";
import { compactText, compactTextWithMetadata, summarizeJson } from "../../../shared/output.js";
import { deploymentBaselineSchema } from "./schemas.js";
import type { TargetContext } from "./context.js";

export function registerBuild(context: TargetContext): void {
  const { server, user, resolveProjectName, getRunner, executionForJob, getSampleManagerTarget, deploymentTarget, withDeploymentStep } = context;

  server.tool(
    "samplemanager_build_dotnet",
    "Build a classic SampleManager .NET project or solution with MSBuild on the linked Windows server.",
    {
      project: z.string().optional(),
      projectOrSolutionPath: z.string(),
      instance: z.string().optional().describe("Optional SampleManager instance used to derive build paths and properties."),
      configuration: z.string().optional().describe("Default Release"),
      msbuildPath: z.string().optional().describe("Optional explicit MSBuild.exe path"),
      msbuildProperties: z.record(z.string()).optional().describe("Additional validated MSBuild properties, passed as /p:name=value."),
      environmentVariables: z.record(z.string()).optional().describe("Nonsecret environment variables applied only to the remote build process. Preconfigure secrets on the target service account."),
      preflightOnly: z.boolean().optional().describe("Validate project, build tool, instance paths, and effective context without running a build."),
      expectedAssemblyPath: z.string().optional().describe("Expected output assembly path reported by preflight."),
      environment: z.string().optional(),
      deploymentId: z.string().optional(),
      timeoutMs: z.number().positive().optional().describe("Default 600000"),
      async: z.boolean().optional().describe("Run as an async job; recommended"),
    },
    async ({
      project: projectName,
      projectOrSolutionPath,
      instance,
      configuration = "Release",
      msbuildPath,
      msbuildProperties,
      environmentVariables,
      preflightOnly = false,
      expectedAssemblyPath,
      environment,
      deploymentId,
      timeoutMs = 600000,
      async: requestedAsync,
    }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const connection = getRunner(projectName, environment);
      const target = instance || connection.ps.limsInstance
        ? getSampleManagerTarget(projectName, environment, instance)
        : undefined;
      const runner = target?.runner ?? connection.runner;
      const buildProfile = target?.configuredInstance?.buildProfile ?? connection.ps.limsInstance?.buildProfile ?? {};
      const instanceTarget = target?.instance;
      const async = requestedAsync ?? !preflightOnly;
      const validatedEnvironmentVariables = validateBuildEnvironmentVariables(environmentVariables);
      const validatedMsbuildProperties = validateBuildMsbuildProperties(msbuildProperties);
      const work = (context?: JobContext) => withDeploymentStep(
        deploymentId,
        resolvedProjectName,
        `${preflightOnly ? "build-preflight" : "build"}:${basename(projectOrSolutionPath)}`,
        () => buildSampleManagerProject(
          runner,
          projectOrSolutionPath,
          configuration,
          msbuildPath,
          buildProfile,
          timeoutMs,
          executionForJob(context),
          { instance: instanceTarget, msbuildProperties: validatedMsbuildProperties, environmentVariables: validatedEnvironmentVariables, preflightOnly, expectedAssemblyPath }
        )
      );
      writeAudit({ userId: user.id, username: user.username, project: resolvedProjectName, tool: "samplemanager_build_dotnet", projectOrSolutionPath, instance: target?.instanceName, configuration, msbuildProperties: buildSettingsMetadata(validatedMsbuildProperties), environmentVariables: buildSettingsMetadata(validatedEnvironmentVariables), preflightOnly, async });
      if (async) {
        const job = startJob(user, resolvedProjectName, "samplemanager_build_dotnet", { projectOrSolutionPath, instance: target?.instanceName, configuration, msbuildPath, msbuildProperties: buildSettingsMetadata(validatedMsbuildProperties), environmentVariables: buildSettingsMetadata(validatedEnvironmentVariables), preflightOnly, expectedAssemblyPath, environment, deploymentId, timeoutMs }, work);
        return { content: [{ type: "text", text: summarizeJson({ jobId: job.id, status: job.status }) }] };
      }
      return { content: [{ type: "text", text: await work() }] };
    }
  );

  server.tool(
    "samplemanager_build_deploy_assembly",
    "Build a .NET project, deploy one assembly with SHA-256 verification and backup, optionally restart the instance, and track every phase under a deploymentId.",
    {
      project: z.string().optional(),
      projectOrSolutionPath: z.string(),
      assemblyPath: z.string().describe("Absolute built DLL path on the linked server"),
      instance: z.string().optional().describe("Optional when the project environment is bound to a LIMS instance."),
      targetRelativePath: z.string().optional().describe("Destination under SolutionAssemblies; defaults to assembly filename"),
      configuration: z.string().optional().describe("Default Release"),
      msbuildPath: z.string().optional(),
      msbuildProperties: z.record(z.string()).optional().describe("Additional validated MSBuild properties, passed as /p:name=value."),
      environmentVariables: z.record(z.string()).optional().describe("Nonsecret environment variables applied only to the remote build process. Preconfigure secrets on the target service account."),
      preflightOnly: z.boolean().optional().describe("Validate build inputs and target context without building, deploying, or restarting."),
      expectedCurrentTargetSha256: z.string().regex(/^[A-Fa-f0-9]{64}$/).optional().describe("Abort before backup/copy unless the currently deployed DLL has this SHA-256."),
      expectedBuiltAssemblySha256: z.string().regex(/^[A-Fa-f0-9]{64}$/).optional().describe("Abort before copy unless the newly built DLL has this SHA-256."),
      expectedProjectSha256: z.string().regex(/^[A-Fa-f0-9]{64}$/).optional().describe("Abort unless the project/solution file matches this source baseline hash."),
      expectedSourceCommit: z.string().regex(/^[A-Fa-f0-9]{7,64}$/).optional().describe("Abort unless the remote source Git HEAD starts with this commit."),
      restart: z.boolean().optional().describe("Restart SampleManager after deploy. Default true."),
      rollbackOnFailure: z.boolean().optional().describe("Restore the timestamped backup if a later phase fails. Default true."),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      deploymentId: z.string().optional().describe("Existing running deploymentId to reuse. If omitted, a new deployment is created."),
      timeoutMs: z.number().positive().optional().describe("Build timeout; default 600000"),
      async: z.boolean().optional().describe("Return jobId and deploymentId immediately. Default true."),
    },
    async ({
      project: projectName,
      projectOrSolutionPath,
      assemblyPath,
      instance,
      targetRelativePath,
      configuration = "Release",
      msbuildPath,
      msbuildProperties,
      environmentVariables,
      preflightOnly = false,
      expectedCurrentTargetSha256,
      expectedBuiltAssemblySha256,
      expectedProjectSha256,
      expectedSourceCommit,
      restart = true,
      rollbackOnFailure = true,
      environment,
      serverId,
      serverName,
      deploymentId: requestedDeploymentId,
      timeoutMs = 600000,
      async = true,
    }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const connection = getSampleManagerTarget(projectName, environment, instance, undefined, { serverId, serverName });
      const { ps, runner, instance: instanceTarget, instanceName, configuredInstance } = connection;
      const resolvedEnvironment = ps.environment;
      const buildProfile = configuredInstance?.buildProfile ?? {};
      const validatedEnvironmentVariables = validateBuildEnvironmentVariables(environmentVariables);
      const validatedMsbuildProperties = validateBuildMsbuildProperties(msbuildProperties);
      const target = targetRelativePath ?? basename(assemblyPath);
      const operationSteps: Array<{
        name: string;
        status: "pending" | "running" | "succeeded" | "failed" | "rolled-back" | "unknown";
        startedAt?: string;
        finishedAt?: string;
        summary?: string;
        error?: string;
      }> = [
        { name: "baseline", status: "pending" },
        { name: "build", status: "pending" },
        { name: "artifact-guard", status: "pending" },
        { name: "deploy", status: "pending" },
        { name: "restart", status: restart ? "pending" : "succeeded", summary: restart ? undefined : "Skipped by request" },
      ];
      const run = requestedDeploymentId
        ? requireRunningDeployment(requestedDeploymentId, {
            userId: user.id,
            project: resolvedProjectName,
            environment: resolvedEnvironment,
            instance: instanceName,
            projectServerId: ps.id,
            serverId: ps.server.id,
            databaseHost: configuredInstance?.databaseHost,
            databaseName: configuredInstance?.databaseName,
          })
        : startDeployment({
            userId: user.id,
          tokenDbId: user.tokenDbId,
            username: user.username,
            project: resolvedProjectName,
            environment: resolvedEnvironment,
            host: ps.server.host || ps.server.agentId || ps.server.name,
            kind: "samplemanager-assembly",
            instance: instanceName,
            target: deploymentTarget(connection),
            steps: operationSteps,
            artifacts: { projectOrSolutionPath, assemblyPath, targetRelativePath: target },
            rollbackRequested: rollbackOnFailure,
          });
      const operationId = `assembly-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const operationStartedAt = new Date().toISOString();
      if (requestedDeploymentId && !Array.isArray(run.artifacts?.operations) && Object.keys(run.artifacts ?? {}).length > 0) {
        appendDeploymentOperationArtifact(run.id, {
          id: `legacy-${run.startedAt}`,
          kind: "legacy-artifacts",
          status: run.status,
          recordedAt: operationStartedAt,
          artifacts: run.artifacts,
          rollback: run.rollback,
        });
      }
      const existingStepCount = requestedDeploymentId ? (run.steps ?? []).length : 0;
      const steps = requestedDeploymentId
        ? [...(run.steps ?? []), ...operationSteps]
        : operationSteps;
      const operationStepIndexes = new Map(
        operationSteps.map((step, index) => [step.name, existingStepCount + index])
      );
      if (requestedDeploymentId) {
        const current = getDeployment(run.id)!;
        updateDeployment(run.id, {
          steps,
          artifacts: {
            projectOrSolutionPath,
            assemblyPath,
            targetRelativePath: target,
          },
          rollback: rollbackOnFailure
            ? { ...current.rollback, requested: true, status: current.rollback.status === "not-requested" ? "not-needed" : current.rollback.status }
            : current.rollback,
        });
      }

      const currentDeployment = () => {
        const current = getDeployment(run.id);
        if (!current) throw new Error(`Deployment '${run.id}' no longer exists`);
        return current;
      };

      const setStep = (
        name: string,
        status: "pending" | "running" | "succeeded" | "failed" | "rolled-back" | "unknown",
        summary?: string,
        error?: string
      ) => {
        const current = currentDeployment();
        const currentSteps = [...(current.steps ?? [])];
        const index = operationStepIndexes.get(name);
        if (index === undefined) throw new Error(`Deployment '${run.id}' has no current '${name}' step`);
        const previous = currentSteps[index];
        if (!previous) throw new Error(`Deployment '${run.id}' is missing its current '${name}' step`);
        currentSteps[index] = {
          ...previous,
          status,
          ...(status === "running" ? { startedAt: new Date().toISOString() } : {}),
          ...(["succeeded", "failed", "rolled-back"].includes(status) ? { finishedAt: new Date().toISOString() } : {}),
          summary,
          error,
        };
        updateDeployment(run.id, { steps: currentSteps });
      };

      const work = async (context?: JobContext) => {
        const output: string[] = [];
        let backupPath: string | undefined;
        let deployEvidence: Record<string, unknown> | undefined;
        let baselineEvidence: Record<string, unknown> | undefined;
        let effectiveCurrentTargetSha256 = expectedCurrentTargetSha256;
        let expectedTargetAbsent = false;
        let effectiveBuiltAssemblySha256 = expectedBuiltAssemblySha256;
        let restartEvidence: unknown;
        const appendOperation = (
          status: "succeeded" | "failed" | "unknown",
          rollback: typeof run.rollback,
          error?: string,
          errorCategory?: string
        ) => {
          const current = currentDeployment();
          const operationStepsSnapshot = [...operationStepIndexes.values()]
            .map((index) => current.steps?.[index])
            .filter(Boolean);
          appendDeploymentOperationArtifact(run.id, {
            id: operationId,
            kind: "samplemanager-assembly",
            status,
            startedAt: operationStartedAt,
            finishedAt: new Date().toISOString(),
            target: { projectOrSolutionPath, assemblyPath, targetRelativePath: target, instance: instanceName },
            steps: operationStepsSnapshot,
            baseline: baselineEvidence,
            deploy: deployEvidence,
            restart: restartEvidence,
            rollback,
            error,
            errorCategory,
          }, deployEvidence ?? {});
        };
        try {
          setStep("baseline", "running");
          const beforeBuildBaseline = await inspectSampleManagerDeploymentBaseline(runner, instanceTarget, {
            projectOrSolutionPath,
            assemblyPath,
            targetRelativePath: target,
            expectedCurrentTargetSha256,
            expectedProjectSha256,
            expectedSourceCommit,
            requireAssembly: false,
            execution: executionForJob(context),
          });
          const parsedBeforeBuild = deploymentBaselineSchema.parse(JSON.parse(beforeBuildBaseline));
          baselineEvidence = { beforeBuild: parsedBeforeBuild };
          expectedTargetAbsent = !parsedBeforeBuild.target.exists;
          effectiveCurrentTargetSha256 ??= parsedBeforeBuild.target.sha256 ?? undefined;
          setStep("baseline", "succeeded", compactText(beforeBuildBaseline, 1500));

          setStep("build", "running");
          const buildOutput = await buildSampleManagerProject(
            runner,
            projectOrSolutionPath,
            configuration,
            msbuildPath,
            buildProfile,
            timeoutMs,
            executionForJob(context),
            {
              instance: instanceTarget,
              msbuildProperties: validatedMsbuildProperties,
              environmentVariables: validatedEnvironmentVariables,
              preflightOnly,
              expectedAssemblyPath: assemblyPath,
            }
          );
          output.push(`build\n${buildOutput}`);
          setStep("build", "succeeded", compactText(buildOutput, 1500));

          setStep("artifact-guard", "running");
          const afterBuildBaseline = await inspectSampleManagerDeploymentBaseline(runner, instanceTarget, {
            projectOrSolutionPath,
            assemblyPath,
            targetRelativePath: target,
            expectedCurrentTargetSha256: effectiveCurrentTargetSha256,
            expectedTargetAbsent,
            expectedSourceSha256: preflightOnly ? undefined : expectedBuiltAssemblySha256,
            expectedProjectSha256,
            expectedSourceCommit,
            requireAssembly: !preflightOnly,
            execution: executionForJob(context),
          });
          const parsedAfterBuild = deploymentBaselineSchema.parse(JSON.parse(afterBuildBaseline));
          baselineEvidence = { ...(baselineEvidence ?? {}), afterBuild: parsedAfterBuild };
          effectiveBuiltAssemblySha256 ??= parsedAfterBuild.assembly.sha256 ?? undefined;
          if (!preflightOnly && !effectiveBuiltAssemblySha256) throw new Error("Built assembly baseline has no SHA-256; deployment stopped");
          updateDeployment(run.id, { artifacts: { ...(currentDeployment().artifacts ?? {}), baseline: baselineEvidence } });
          setStep("artifact-guard", "succeeded", compactText(afterBuildBaseline, 1500));

          if (preflightOnly) {
            setStep("deploy", "succeeded", "Skipped by preflight");
            setStep("restart", "succeeded", "Skipped by preflight");
            const current = currentDeployment();
            const compact = compactTextWithMetadata([current.output, ...output].filter(Boolean).join("\n\n"));
            appendOperation("succeeded", { requested: rollbackOnFailure, attempted: false, status: rollbackOnFailure ? "not-needed" : "not-requested" });
            finishDeployment(run.id, {
              status: "succeeded",
              rollback: current.rollback,
              output: compact.text,
              outputLength: compact.originalLength,
              outputTruncated: compact.truncated,
            });
            return summarizeJson(getDeployment(run.id));
          }

          setStep("deploy", "running");
          const deployOutput = await deploySampleManagerFile(
            runner,
            instanceTarget,
            assemblyPath,
            "solutionAssemblies",
            target,
            true,
            true,
            executionForJob(context),
            { expectedCurrentTargetSha256: effectiveCurrentTargetSha256, expectedSourceSha256: effectiveBuiltAssemblySha256, expectedTargetAbsent }
          );
          output.push(`deploy\n${deployOutput}`);
          try {
            const parsed = JSON.parse(deployOutput) as Record<string, unknown>;
            deployEvidence = parsed;
            backupPath = typeof parsed.backup === "string" ? parsed.backup : undefined;
            updateDeployment(run.id, {
              artifacts: {
                projectOrSolutionPath,
                assemblyPath,
                targetRelativePath: target,
                deployedTarget: parsed.target,
                sha256: parsed.sha256,
                backupPath,
                skipped: parsed.skipped,
              },
            });
          } catch {}
          setStep("deploy", "succeeded", compactText(deployOutput, 1500));

          if (restart) {
            setStep("restart", "running");
            const restartOutput = await restartSampleManagerInstance(runner, instanceTarget, executionForJob(context));
            output.push(`restart\n${restartOutput}`);
            try { restartEvidence = JSON.parse(restartOutput); } catch { restartEvidence = compactText(restartOutput, 1500); }
            setStep("restart", "succeeded", compactText(restartOutput, 1500));
          }

          const current = currentDeployment();
          const compact = compactTextWithMetadata([current.output, ...output].filter(Boolean).join("\n\n"));
          appendOperation("succeeded", { requested: rollbackOnFailure, attempted: false, status: rollbackOnFailure ? "not-needed" : "not-requested" });
          finishDeployment(run.id, {
            status: "succeeded",
            rollback: current.rollback,
            output: compact.text,
            outputLength: compact.originalLength,
            outputTruncated: compact.truncated,
          });
          return summarizeJson(getDeployment(run.id));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const current = currentDeployment();
          const disposition = deploymentFailureDisposition(error, {
            rollbackRequested: rollbackOnFailure,
            backupAvailable: Boolean(backupPath),
          });
          const runningStep = [...operationStepIndexes.entries()]
            .map(([name, index]) => ({ name, step: current.steps?.[index] }))
            .find(({ step }) => step?.status === "running");
          if (runningStep) setStep(runningStep.name, disposition.stepStatus, undefined, message);
          let rollback = currentDeployment().rollback;
          if (disposition.rollbackAllowed && backupPath) {
            rollback = { ...rollback, attempted: true };
            try {
              const targetPath = `${instancePaths(instanceTarget).solutionAssemblies}\\${target}`;
              await restoreSampleManagerBackup(runner, backupPath, targetPath, executionForJob(context));
              if (restart) await restartSampleManagerInstance(runner, instanceTarget, executionForJob(context));
              setStep("deploy", "rolled-back", `Restored ${backupPath}`);
              rollback = { ...rollback, status: "succeeded" };
            } catch (rollbackError) {
              rollback = {
                ...rollback,
                status: "failed",
                error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
              };
            }
          }
          const completed = currentDeployment();
          appendOperation(disposition.status, rollback, message, disposition.category);
          finishDeployment(run.id, {
            status: disposition.status,
            rollback,
            output: compactText([completed.output, ...output].filter(Boolean).join("\n\n")),
            error: message,
            recommendedResumeAction: disposition.status === "unknown"
              ? "Remote completion is unknown. Inspect the job, deployed DLL hash, loaded assembly, and service state before any retry or rollback."
              : completed.recommendedResumeAction,
          });
          throw error;
        }
      };

      writeAudit({
        userId: user.id,
        username: user.username,
        project: resolvedProjectName,
        tool: "samplemanager_build_deploy_assembly",
        deploymentId: run.id,
        requestedDeploymentId,
        instance: instanceName,
        assemblyPath,
        target,
        msbuildProperties: buildSettingsMetadata(validatedMsbuildProperties),
        environmentVariables: buildSettingsMetadata(validatedEnvironmentVariables),
        preflightOnly,
        baselineGuard: {
          expectedCurrentTargetSha256: expectedCurrentTargetSha256 ?? null,
          expectedBuiltAssemblySha256: expectedBuiltAssemblySha256 ?? null,
          expectedProjectSha256: expectedProjectSha256 ?? null,
          expectedSourceCommit: expectedSourceCommit ?? null,
        },
        async,
      });
      if (async) {
        const job = startJob(user, resolvedProjectName, "samplemanager_build_deploy_assembly", {
          deploymentId: run.id,
          projectOrSolutionPath,
          assemblyPath,
          instance: instanceName,
          target,
          configuration,
          msbuildProperties: buildSettingsMetadata(validatedMsbuildProperties),
          environmentVariables: buildSettingsMetadata(validatedEnvironmentVariables),
          preflightOnly,
          expectedCurrentTargetSha256,
          expectedBuiltAssemblySha256,
          expectedProjectSha256,
          expectedSourceCommit,
          environment,
          serverId: ps.server.id,
          projectServerId: ps.id,
          timeoutMs,
        }, work);
        return { content: [{ type: "text", text: summarizeJson({ jobId: job.id, deploymentId: run.id, status: job.status }) }] };
      }
      return { content: [{ type: "text", text: await work() }] };
    }
  );
}
