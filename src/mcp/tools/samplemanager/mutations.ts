import { z } from "zod";
import { writeAudit } from "../../../shared/job-store.js";
import { finishDeployment, getDeployment, requireRunningDeployment, startDeployment, updateDeployment } from "../../../shared/deployment-store.js";
import { runSqlChangeSet, runSqlMutation } from "../../../shared/samplemanager-tools.js";
import { summarizeJson } from "../../../shared/output.js";
import type { TargetContext } from "./context.js";

export function registerMutations(context: TargetContext): void {
  const { server, user, resolveProjectName, getSampleManagerDatabaseTarget, deploymentTarget, withDeploymentStep } = context;

  server.tool(
    "samplemanager_sql_mutation",
    "Run a structured parameterized SQL mutation with before/after result sets, dry-run rollback, and optional backup table.",
    {
      project: z.string().optional(),
      database: z.string().optional().describe("Optional when the bound LIMS instance has a configured database."),
      operation: z.enum(["insert", "update", "delete"]),
      table: z.string().describe("Schema-qualified table name when possible"),
      values: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
      where: z.string().optional().describe("Single SQL predicate without WHERE keyword; required for update/delete"),
      parameters: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
      dryRun: z.boolean().optional().describe("Execute inside a transaction and roll back. Default true."),
      createBackup: z.boolean().optional().describe("Create a timestamped RELAY_BACKUP table before update/delete. Default true."),
      maxRows: z.number().int().positive().max(1000).optional(),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      deploymentId: z.string().optional(),
    },
    async ({
      project: projectName,
      database,
      operation,
      table,
      values,
      where,
      parameters,
      dryRun = true,
      createBackup = true,
      maxRows,
      environment,
      serverId,
      serverName,
      deploymentId,
    }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const target = getSampleManagerDatabaseTarget(projectName, environment, database, { serverId, serverName });
      const { runner, database: targetDatabase, databaseHost, ps, configuredInstance } = target;
      const text = await withDeploymentStep(
        deploymentId,
        resolvedProjectName,
        `sql:${operation}:${table}`,
        () => runSqlMutation(runner, targetDatabase, {
          operation,
          table,
          values,
          where,
          parameters,
          dryRun,
          createBackup,
          maxRows,
          databaseHost,
        })
        ,
        configuredInstance ? { connection: target, instanceName: configuredInstance.name } : undefined
      );
      writeAudit({
        userId: user.id,
        username: user.username,
        project: resolvedProjectName,
        tool: "samplemanager_sql_mutation",
        database: targetDatabase,
        databaseHost,
        serverId: ps.server.id,
        projectServerId: ps.id,
        operation,
        table,
        where,
        valueColumns: Object.keys(values ?? {}),
        parameterNames: Object.keys(parameters ?? {}),
        dryRun,
        createBackup,
        deploymentId,
        mutationAttempted: true,
        mutationKind: dryRun ? "transactional-data" : "data",
      });
      return { content: [{ type: "text", text }] };
    }
  );

  server.tool(
    "samplemanager_apply_change_set",
    "Apply multiple SQL changes atomically with dry-run, rollback, verification, idempotency, and deployment recovery state.",
    {
      project: z.string().optional(),
      database: z.string().optional(),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      deploymentId: z.string().optional(),
      expectedInstance: z.string().min(1).max(256).optional().describe("Abort unless the selected LIMS instance has this exact name."),
      expectedDatabaseHost: z.string().min(1).max(512).optional().describe("Abort unless the resolved database host matches exactly."),
      expectedDatabase: z.string().min(1).max(256).optional().describe("Abort unless the resolved database name matches exactly."),
      expectedLabMethodId: z.string().min(1).max(512).optional().describe("Assert that dbo.LAB_METHOD contains this identity before changes."),
      expectedLabMethodVersion: z.string().min(1).max(512).optional().describe("Optional Lab Method version paired with expectedLabMethodId."),
      dryRun: z.boolean().optional().describe("Execute and roll back by default. Set false to commit."),
      createBackup: z.boolean().optional(),
      maxRows: z.number().int().positive().max(1000).optional(),
      verifySql: z.string().optional().describe("Read-only verification SQL executed in the same transaction."),
      changes: z.array(z.object({
        idempotencyKey: z.string().min(1).max(200),
        operation: z.enum(["insert", "update", "delete"]),
        table: z.string().min(1),
        values: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
        where: z.string().optional(),
        parameters: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
        readbackKey: z.record(z.union([z.string(), z.number(), z.boolean()])).optional().describe("Stable post-mutation primary/composite key for one row. Unlike where, this must describe the row after the change."),
        expectedAffectedRows: z.number().int().nonnegative().max(1_000_000).optional().describe("Abort the transaction unless this mutation changes exactly this many rows."),
      })).min(1).max(50),
    },
    async ({ project: projectName, database, environment, serverId, serverName, deploymentId: requestedDeploymentId, expectedInstance, expectedDatabaseHost, expectedDatabase, expectedLabMethodId, expectedLabMethodVersion, dryRun = true, createBackup = true, maxRows, verifySql, changes }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const target = getSampleManagerDatabaseTarget(projectName, environment, database, { serverId, serverName });
      const actualInstance = target.configuredInstance?.name;
      const assertTarget = (label: string, expected: string | undefined, actual: string | undefined) => {
        if (expected !== undefined && (!actual || actual.localeCompare(expected, undefined, { sensitivity: "accent" }) !== 0)) {
          throw new Error(`Change-set target assertion failed for ${label}: expected '${expected}', resolved '${actual ?? "unspecified"}'`);
        }
      };
      assertTarget("instance", expectedInstance, actualInstance);
      assertTarget("database host", expectedDatabaseHost, target.databaseHost);
      assertTarget("database", expectedDatabase, target.database);
      if (expectedLabMethodVersion !== undefined && expectedLabMethodId === undefined) {
        throw new Error("expectedLabMethodVersion requires expectedLabMethodId");
      }
      const duplicateKeys = changes.map((change) => change.idempotencyKey).filter((key, index, all) => all.indexOf(key) !== index);
      if (duplicateKeys.length) throw new Error(`Duplicate idempotency key(s): ${[...new Set(duplicateKeys)].join(", ")}`);
      let deploymentId = requestedDeploymentId;
      let run = deploymentId ? getDeployment(deploymentId) : undefined;
      if (deploymentId && (!run || run.userId !== user.id || run.project !== resolvedProjectName)) {
        throw new Error(`Deployment '${deploymentId}' not found for project '${resolvedProjectName}'`);
      }
      if (run?.status === "unknown") {
        throw new Error(`Deployment '${run.id}' has unknown execution state. Verify the database and call samplemanager_deployment_status before retrying.`);
      }
      if (run?.status === "running" && target.configuredInstance) {
        run = requireRunningDeployment(run.id, {
          userId: user.id,
          project: resolvedProjectName,
          environment: target.ps.environment,
          instance: target.configuredInstance.name,
          projectServerId: target.ps.id,
          serverId: target.ps.server.id,
          databaseHost: target.databaseHost,
          databaseName: target.database,
        });
      }
      if (!run) {
        run = startDeployment({
          userId: user.id,
          tokenDbId: user.tokenDbId,
          username: user.username,
          project: resolvedProjectName,
          environment: target.ps.environment,
          host: target.ps.server.host || target.ps.server.agentId || target.ps.server.name,
          kind: "samplemanager-change-set",
          instance: target.configuredInstance?.name,
          target: deploymentTarget(target),
          steps: [{ name: "change-set", status: "pending" }, { name: "verify", status: verifySql ? "pending" : "succeeded" }],
          artifacts: { database: target.database, databaseHost: target.databaseHost },
          rollbackRequested: true,
        });
        deploymentId = run.id;
      }

      const existingKeys = run.idempotencyKeys ?? {};
      const runnable = changes.filter((change) => {
        const previous = existingKeys[change.idempotencyKey];
        if (!previous) return true;
        if (previous.status === "succeeded") return false;
        if (previous.status === "unknown" || previous.status === "running") {
          throw new Error(`Idempotency key '${change.idempotencyKey}' has status '${previous.status}'. Verify deployment '${run!.id}' before retrying.`);
        }
        return true;
      });
      const nextKeys = { ...existingKeys };
      for (const change of runnable) nextKeys[change.idempotencyKey] = { status: "running", at: new Date().toISOString() };
      updateDeployment(run.id, {
        status: "running",
        idempotencyKeys: nextKeys,
        pendingPhases: ["change-set", ...(verifySql ? ["verify"] : [])],
        recommendedResumeAction: "Do not retry while execution state is unknown; inspect deployment status and database evidence first.",
      });

      try {
        const resultText = runnable.length === 0
          ? JSON.stringify({ ok: true, skipped: changes.map((change) => change.idempotencyKey), reason: "already_succeeded" })
          : await runSqlChangeSet(target.runner, target.database, runnable, {
            dryRun,
            createBackup,
            maxRows,
            databaseHost: target.databaseHost,
            verifySql,
            assertions: {
              instance: expectedInstance,
              databaseHost: expectedDatabaseHost,
              database: expectedDatabase,
              labMethodId: expectedLabMethodId,
              labMethodVersion: expectedLabMethodVersion,
            },
          });
        const completedAt = new Date().toISOString();
        for (const change of runnable) nextKeys[change.idempotencyKey] = { status: dryRun ? "dry_run" : "succeeded", at: completedAt, result: { dryRun } };
        const committed = dryRun ? (run.committedMutations ?? []) : [...(run.committedMutations ?? []), ...runnable.map((change) => change.idempotencyKey)];
        const dryOnly = dryRun ? [...new Set([...(run.dryRunOnlyMutations ?? []), ...runnable.map((change) => change.idempotencyKey)])] : (run.dryRunOnlyMutations ?? []);
        let changeSetSummary: Record<string, unknown> = { changeCount: runnable.length };
        try {
          const parsed = JSON.parse(resultText) as Record<string, unknown>;
          changeSetSummary = {
            changeCount: parsed.changeCount ?? runnable.length,
            changes: parsed.changes ?? [],
            backupTables: parsed.backupTables ?? [],
            rollback: parsed.rollback ?? null,
            transaction: parsed.transaction ?? (dryRun ? "rolled_back" : "committed"),
            verification: parsed.verification ?? null,
          };
        } catch {
          // Keep the deployment record usable even if a legacy runner returned plain text.
        }
        const verificationFailed = !dryRun
          && typeof changeSetSummary.verification === "object"
          && changeSetSummary.verification !== null
          && (changeSetSummary.verification as Record<string, unknown>).status === "failed";
        const updated = finishDeployment(run.id, {
          status: verificationFailed ? "pending-validation" : "succeeded",
          rollback: { ...run.rollback, status: dryRun ? "not-needed" : "not-needed" },
          idempotencyKeys: nextKeys,
          committedMutations: committed,
          dryRunOnlyMutations: dryOnly,
          lastCompletedPhase: "verify",
          pendingPhases: [],
          failedMutation: undefined,
          recommendedResumeAction: dryRun
            ? "Review dry-run evidence; rerun with the same idempotency keys and dryRun=false to commit."
            : verificationFailed
              ? "The transaction committed, but stable-key readback failed. Inspect the recorded readback evidence; do not repeat the mutation."
              : "No resume required.",
          output: resultText,
          artifacts: { ...(run.artifacts ?? {}), changeCount: changes.length, skipped: changes.length - runnable.length, changeSet: changeSetSummary },
        });
        writeAudit({ userId: user.id, username: user.username, project: resolvedProjectName, tool: "samplemanager_apply_change_set", deploymentId: run.id, database: target.database, databaseHost: target.databaseHost, dryRun, createBackup, expectedInstance, expectedDatabaseHost, expectedDatabase, expectedLabMethodId, expectedLabMethodVersion, changeCount: changes.length, skipped: changes.length - runnable.length, expectedAffectedRows: runnable.map((change) => ({ idempotencyKey: change.idempotencyKey, expected: change.expectedAffectedRows })), changeSetSummary, mutationAttempted: true });
        return { structuredContent: { ...updated }, content: [{ type: "text", text: summarizeJson({ deploymentId: updated.id, status: updated.status, dryRun, skipped: changes.length - runnable.length, idempotencyKeys: Object.keys(nextKeys) }) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        for (const change of runnable) nextKeys[change.idempotencyKey] = { status: "unknown", at: new Date().toISOString() };
        const failed = finishDeployment(run.id, {
          status: "unknown",
          rollback: { ...run.rollback, status: "failed", error: message },
          idempotencyKeys: nextKeys,
          failedMutation: runnable[0]?.idempotencyKey,
          pendingPhases: ["change-set", ...(verifySql ? ["verify"] : [])],
          recommendedResumeAction: "Inspect database state and deployment evidence before retrying any change.",
          error: message,
        });
        writeAudit({ userId: user.id, username: user.username, project: resolvedProjectName, tool: "samplemanager_apply_change_set", deploymentId: run.id, status: "unknown", error: message });
        throw new Error(`${message} Deployment '${failed.id}' is unknown; inspect it before retrying.`);
      }
    }
  );
}
