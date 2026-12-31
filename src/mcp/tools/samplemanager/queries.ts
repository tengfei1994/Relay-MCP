import { z } from "zod";
import { randomUUID } from "crypto";
import { classifyRemoteError } from "../../../shared/remote-runner.js";
import { startJob, writeAudit, type JobContext } from "../../../shared/job-store.js";
import { runSql, sqlContainsMutation, sampleManagerTableSchema } from "../../../shared/samplemanager-tools.js";
import { persistQueryArtifact, readQueryArtifact } from "../../../shared/query-artifact-store.js";
import { summarizeJson } from "../../../shared/output.js";
import type { TargetContext } from "./context.js";

export function registerQueries(context: TargetContext): void {
  const { server, user, resolveProjectName, getSampleManagerDatabaseTarget } = context;

  server.tool(
    "samplemanager_table_schema",
    "Return SQL Server column, type, primary key, identity, computed, default, and physical mapping metadata for a SampleManager table.",
    {
      project: z.string().optional(),
      database: z.string().optional().describe("Optional when the bound LIMS instance has a configured database."),
      table: z.string().describe("Table name, optionally schema-qualified, e.g. dbo.TEST_INSTRUMENT_USAGE_RECORD"),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
    },
    async ({ project: projectName, database, table, environment, serverId, serverName }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const target = getSampleManagerDatabaseTarget(projectName, environment, database, { serverId, serverName });
      const { runner, database: targetDatabase, databaseHost, ps } = target;
      const queryId = `schema-${Date.now()}-${randomUUID().slice(0, 8)}`;
      const startedAt = new Date().toISOString();
      const baseProvenance = {
        queryId,
        project: resolvedProjectName,
        environment: ps.environment,
        projectServerId: ps.id,
        serverId: ps.server.id,
        serverName: ps.server.name,
        connectionMode: ps.connectionMode,
        agentId: ps.server.agentId,
        instance: target.configuredInstance?.name,
        instanceVersion: target.configuredInstance?.version,
        databaseHost,
        databaseName: targetDatabase,
        table,
        readOnly: true,
        mutationAttempted: false,
        startedAt,
      };
      try {
        const text = await sampleManagerTableSchema(runner, targetDatabase, table, databaseHost);
        const finishedAt = new Date().toISOString();
        const artifact = persistQueryArtifact({ queryId, rawResponse: text, provenance: { ...baseProvenance, finishedAt, ownerUserId: user.id } });
        let raw: Record<string, unknown>;
        try {
          const parsed = JSON.parse(text) as unknown;
          raw = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
        } catch {
          raw = {};
        }
        const schemaRows = Array.isArray(raw.columns) ? raw.columns : [];
        const schemaColumns = schemaRows.length && typeof schemaRows[0] === "object" && schemaRows[0] !== null
          ? Object.keys(schemaRows[0] as Record<string, unknown>)
          : [];
        const response = {
          queryId,
          provenance: { ...baseProvenance, finishedAt, connection: raw.connection ?? null },
          queryMetadata: { ...baseProvenance, finishedAt, connection: raw.connection ?? null },
          page: { offset: 0, maxRows: schemaRows.length, rowCount: schemaRows.length, rowsReturned: schemaRows.length, nextOffset: null, hasMore: false, truncated: false, resultSetCount: 1 },
          artifact,
          result: {
            ok: Boolean(raw.qualifiedTable),
            errorKind: raw.qualifiedTable ? null : "result_parse",
            connection: raw.connection ?? null,
            columns: schemaColumns,
            rows: schemaRows,
            rowCount: schemaRows.length,
            rowsReturned: schemaRows.length,
            hasMore: false,
            continuationToken: undefined,
            resultSetCount: 1,
            resultSets: [{ name: "schema", columns: schemaColumns, rows: schemaRows, rowCount: schemaRows.length, rowsReturned: schemaRows.length, hasMore: false, nextOffset: null }],
            schema: { requestedTable: raw.requestedTable ?? table, qualifiedTable: raw.qualifiedTable ?? null, objectId: raw.objectId ?? null, mapping: raw.mapping ?? null },
            error: raw.qualifiedTable ? null : "Schema response did not contain a qualifiedTable",
            sqlErrors: [],
            transportError: null,
          },
        };
        writeAudit({ userId: user.id, username: user.username, tool: "samplemanager_table_schema", ...baseProvenance, finishedAt, artifactPath: artifact.path, artifactBytes: artifact.bytes, artifactSha256: artifact.sha256, connection: raw.connection ?? null, rowCount: schemaRows.length });
        return { structuredContent: response, content: [{ type: "text", text: summarizeJson({ queryId, provenance: response.provenance, page: response.page, result: { ...response.result, rows: undefined }, artifact }) }] };
      } catch (error) {
        const finishedAt = new Date().toISOString();
        const classified = classifyRemoteError(error);
        const message = classified.message;
        const errorKind = classified.category;
        const rawResponse = JSON.stringify({ ok: false, errorKind, error: message });
        const artifact = persistQueryArtifact({ queryId, rawResponse, provenance: { ...baseProvenance, finishedAt, ownerUserId: user.id } });
        const response = {
          queryId,
          provenance: { ...baseProvenance, finishedAt },
          queryMetadata: { ...baseProvenance, finishedAt },
          page: { offset: 0, maxRows: 0, rowCount: 0, rowsReturned: 0, nextOffset: null, hasMore: false, truncated: false, resultSetCount: 0 },
          artifact,
          result: { ok: false, errorKind, columns: [], rows: [], rowCount: 0, rowsReturned: 0, hasMore: false, continuationToken: undefined, resultSetCount: 0, resultSets: [], schema: null, error: message, sqlErrors: [], transportError: { message } },
        };
        writeAudit({ userId: user.id, username: user.username, tool: "samplemanager_table_schema", ...baseProvenance, finishedAt, errorKind, error: message, artifactPath: artifact.path, artifactBytes: artifact.bytes, artifactSha256: artifact.sha256 });
        return { structuredContent: response, content: [{ type: "text", text: summarizeJson({ queryId, provenance: response.provenance, result: response.result, artifact }) }] };
      }
    }
  );

  server.tool(
    "samplemanager_read_query_artifact",
    "Read a bounded page of a persisted SampleManager SQL response without re-running the query.",
    {
      queryId: z.string().describe("queryId returned by samplemanager_sql_query"),
      offset: z.number().int().nonnegative().optional().describe("Character offset; use page.nextOffset for the next page."),
      maxCharacters: z.number().int().min(1000).max(1000000).optional().describe("Maximum response characters; default 100000."),
    },
    async ({ queryId, offset, maxCharacters }) => {
      const artifact = readQueryArtifact(queryId, { offset, maxCharacters });
      if (Number(artifact.provenance.ownerUserId) !== user.id) {
        throw new Error(`Query artifact '${queryId}' not found`);
      }
      const response = {
        queryId: artifact.queryId,
        artifact: {
          path: artifact.path,
          bytes: artifact.bytes,
          sha256: artifact.sha256,
          createdAt: artifact.createdAt,
          rawResponseSha256: artifact.rawResponseSha256,
        },
        provenance: Object.fromEntries(Object.entries(artifact.provenance).filter(([key]) => key !== "ownerUserId")),
        rawResponse: artifact.rawResponse,
        rawResponseLength: artifact.rawResponseLength,
        page: artifact.page,
      };
      writeAudit({ userId: user.id, username: user.username, tool: "samplemanager_read_query_artifact", queryId, offset: artifact.page.offset, maxCharacters: artifact.page.maxCharacters, artifactPath: artifact.path, artifactSha256: artifact.sha256, readOnly: true, mutationAttempted: false });
      return { structuredContent: response, content: [{ type: "text", text: summarizeJson({ ...response, rawResponse: undefined }) }] };
    },
  );

  server.tool(
    "samplemanager_sql_query",
    "Run a compact SQL query against a SampleManager SQL Server database. Read-only by default.",
    {
      project: z.string().optional(),
      database: z.string().optional().describe("Optional when the bound LIMS instance has a configured database."),
      sql: z.string(),
      environment: z.string().optional(),
      serverId: z.number().int().optional().describe("Exact linked server ID."),
      serverName: z.string().optional().describe("Exact linked server display name."),
      allowMutation: z.boolean().optional(),
      maxRows: z.number().optional().describe("Maximum rows returned per result set, capped at 1000. Default 100."),
      offset: z.number().int().nonnegative().optional().describe("Zero-based result row offset for pagination. Use nextOffset from the previous response."),
      includeResultSets: z.boolean().optional().describe("Include full resultSets payload. Default false."),
      resultSet: z.union([z.string(), z.number().int().nonnegative()]).optional().describe("Return only one named result set or zero-based result-set index."),
      parameters: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional().describe("Named SQL parameters without '@', referenced as @name in SQL."),
      identifiers: z.record(z.string()).optional().describe("Identifiers substituted into {{name}} placeholders and escaped with SQL Server brackets."),
      async: z.boolean().optional().describe("Run as a tracked job; recommended for long-running queries. Default false."),
    },
    async ({ project: projectName, database, sql, environment, serverId, serverName, allowMutation = false, maxRows, offset, includeResultSets, resultSet, parameters, identifiers, async: runAsync = false }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const target = getSampleManagerDatabaseTarget(projectName, environment, database, { serverId, serverName });
      const { runner, database: targetDatabase, databaseHost, configuredInstance, ps } = target;
      const queryId = `query-${Date.now()}-${randomUUID().slice(0, 8)}`;
      const mutationAttempted = allowMutation && sqlContainsMutation(sql);
      const baseProvenance = {
        queryId,
        project: resolvedProjectName,
        environment: ps.environment,
        serverId: ps.server.id,
        serverName: ps.server.name,
        connectionMode: ps.connectionMode,
        agentId: ps.server.agentId,
        instance: configuredInstance?.name,
        instanceVersion: configuredInstance?.version,
        databaseHost,
        databaseName: targetDatabase,
        readOnly: !allowMutation,
        mutationAttempted,
      };
      const execute = async (context?: JobContext): Promise<string> => {
        const startedAt = new Date().toISOString();
        const provenance = { ...baseProvenance, startedAt };
        try {
          context?.phase("querying");
          // Full result sets are collected only when the caller requests them or
          // needs a named result set. The default path keeps the remote payload small.
          const text = await runSql(runner, targetDatabase, sql, {
            allowMutation,
            maxRows,
            offset,
            includeResultSets: Boolean(includeResultSets || resultSet !== undefined),
            preserveFullResponse: true,
            parameters,
            identifiers,
            databaseHost,
          });
          const finishedAt = new Date().toISOString();
          const artifact = persistQueryArtifact({
            queryId,
            rawResponse: text,
            provenance: { ...provenance, finishedAt, ownerUserId: user.id },
          });
          let raw: Record<string, unknown>;
          let parseError: string | undefined;
          try {
            const parsed = JSON.parse(text) as unknown;
            raw = parsed && typeof parsed === "object" && !Array.isArray(parsed)
              ? parsed as Record<string, unknown>
              : { rawResponse: text };
            if (raw.ok === undefined) parseError = "SQL response JSON did not contain an ok field";
          } catch {
            raw = { rawResponse: text };
            parseError = "SQL response was not valid JSON";
          }
          const page = {
            offset: Number(offset ?? 0),
            maxRows: Number(maxRows ?? 100),
            rowCount: raw.rowCount ?? 0,
            rowsReturned: raw.rowsReturned ?? 0,
            nextOffset: raw.nextOffset ?? null,
            hasMore: Boolean(raw.hasMore),
            truncated: Boolean(raw.truncated),
            resultSetCount: Number(raw.resultSetCount ?? 0),
          };
          const allResultSets = Array.isArray(raw.resultSets) ? raw.resultSets : [];
          let selectedResultSets = includeResultSets ? allResultSets : allResultSets.slice(0, 1);
          if (resultSet !== undefined) {
            const labelOf = (item: any) => String(item?.name ?? item?.label ?? item?.rows?.[0]?.__relay_phase ?? "");
            const selected = typeof resultSet === "number"
              ? allResultSets[resultSet]
              : allResultSets.find((item: any) => labelOf(item).toLowerCase() === String(resultSet).toLowerCase());
            if (!selected) {
              throw new Error(`Result set '${String(resultSet)}' was not found; available indexes: ${allResultSets.map((_item: unknown, index: number) => index).join(", ")}; available labels: ${allResultSets.map((item: any, index: number) => `${index}:${labelOf(item) || "unnamed"}`).join(", ")}`);
            }
            selectedResultSets = [selected];
          }
          const selectedResult = selectedResultSets.length > 0
            ? selectedResultSets
            : (Array.isArray(raw.rows) ? [{ columns: raw.rows[0] && typeof raw.rows[0] === "object" ? Object.keys(raw.rows[0] as Record<string, unknown>) : [], rows: raw.rows, rowCount: raw.rowCount, rowsReturned: raw.rowsReturned, offset: raw.offset, hasMore: raw.hasMore, nextOffset: raw.nextOffset, truncated: raw.truncated }] : []);
          const continuationToken = selectedResult.some((item: any) => item?.hasMore)
            ? Buffer.from(JSON.stringify({ queryId, resultSet: resultSet ?? null, offset: selectedResult[0]?.nextOffset ?? null }), "utf8").toString("base64url")
            : undefined;
          const response = {
            queryId,
            provenance: { ...provenance, finishedAt },
            queryMetadata: { ...provenance, finishedAt, connection: raw.connection ?? null },
            page,
            artifact,
            result: {
              ok: raw.ok === true,
              errorKind: parseError ? "result_parse" : raw.ok === false ? "sql" : null,
              connection: raw.connection ?? null,
              columns: selectedResult[0]?.columns ?? [],
              rows: selectedResult[0]?.rows ?? [],
              rowCount: selectedResult[0]?.rowCount ?? 0,
              rowsReturned: selectedResult[0]?.rowsReturned ?? 0,
              hasMore: Boolean(selectedResult.some((item: any) => item?.hasMore)),
              continuationToken,
              resultSetCount: page.resultSetCount || allResultSets.length,
              resultSets: (includeResultSets || resultSet !== undefined) ? selectedResult : undefined,
              recordsAffected: raw.recordsAffected,
              error: raw.error ?? parseError ?? null,
              sqlErrors: Array.isArray(raw.sqlErrors) ? raw.sqlErrors : [],
              transportError: null,
            },
          };
          writeAudit({
            userId: user.id,
            username: user.username,
            project: resolvedProjectName,
            tool: "samplemanager_sql_query",
            database: targetDatabase,
            databaseHost,
            allowMutation,
            maxRows,
            offset,
            includeResultSets: Boolean(includeResultSets),
            resultSet,
            parameterNames: Object.keys(parameters ?? {}),
            identifiers,
            queryId,
            startedAt,
            finishedAt,
            artifactPath: artifact.path,
            artifactBytes: artifact.bytes,
            artifactSha256: artifact.sha256,
            mutationAttempted,
            errorKind: response.result.errorKind,
          });
          context?.phase("completed");
          return JSON.stringify(response);
        } catch (error) {
          const finishedAt = new Date().toISOString();
          const classified = classifyRemoteError(error);
          const message = classified.message;
          const category = classified.category;
          const errorKind = classified.category;
          const artifact = persistQueryArtifact({
            queryId,
            rawResponse: JSON.stringify({ ok: false, errorKind, transportError: { category, message } }),
            provenance: { ...provenance, finishedAt, ownerUserId: user.id },
          });
          const response = {
            queryId,
            provenance: { ...provenance, finishedAt },
            queryMetadata: { ...provenance, finishedAt },
            page: { offset: Number(offset ?? 0), maxRows: Number(maxRows ?? 100), rowCount: 0, rowsReturned: 0, nextOffset: null, hasMore: false, truncated: false, resultSetCount: 0 },
            artifact,
            result: {
              ok: false,
              errorKind,
              columns: [],
              rows: [],
              rowCount: 0,
              rowsReturned: 0,
              hasMore: false,
              continuationToken: undefined,
              resultSetCount: 0,
              sqlErrors: [],
              transportError: { category, message },
              error: message,
            },
          };
          writeAudit({ userId: user.id, username: user.username, project: resolvedProjectName, tool: "samplemanager_sql_query", database: targetDatabase, databaseHost, queryId, startedAt, finishedAt, errorKind, error: message, artifactPath: artifact.path, artifactBytes: artifact.bytes, artifactSha256: artifact.sha256, mutationAttempted });
          if (context) {
            const jobError = new Error(`SQL query '${queryId}' failed (${errorKind}); artifact=${artifact.path}; ${message}`) as Error & { category?: string };
            jobError.category = category;
            throw jobError;
          }
          return JSON.stringify(response);
        }
      };
      if (runAsync) {
        const job = startJob(user, resolvedProjectName, "samplemanager_sql_query", { ...baseProvenance, sqlLength: sql.length, maxRows, offset, includeResultSets, resultSet }, execute);
        return { structuredContent: { jobId: job.id, queryId, status: job.status, target: baseProvenance }, content: [{ type: "text", text: summarizeJson({ jobId: job.id, queryId, status: job.status, target: baseProvenance }) }] };
      }
      const response = JSON.parse(await execute()) as Record<string, unknown>;
      return { structuredContent: response, content: [{ type: "text", text: summarizeJson({ queryId, provenance: response.provenance, page: response.page, result: response.result, artifact: response.artifact }) }] };
    }
  );
}
