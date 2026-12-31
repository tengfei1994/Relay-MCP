import { z } from "zod";
import { writeAudit } from "../../../shared/job-store.js";
import { createDeploymentManifest } from "../../../shared/deployment-manifest.js";
import { summarizeJson } from "../../../shared/output.js";
import { createSampleManagerInspectionEnvelope } from "../../../shared/samplemanager-capabilities.js";
import { sampleManagerCapabilityRegistry } from "./schemas.js";
import type { TargetContext } from "./context.js";

export function registerCapabilities(context: TargetContext): void {
  const { server, user, resolveProjectName, getRunner } = context;

  server.tool(
    "samplemanager_create_deployment_manifest",
    "Create a read-only deployment manifest in the Relay workspace with SHA-256 metadata for selected source files and explicit target provenance. Does not build or deploy.",
    {
      project: z.string().optional(),
      environment: z.string().optional(),
      serverId: z.number().int().optional(),
      serverName: z.string().optional(),
      instance: z.string().optional(),
      deploymentId: z.string().optional(),
      outputPath: z.string().describe("Relative workspace path, e.g. manifests/deploy-123.json"),
      sourceFiles: z.array(z.string()).max(500),
      label: z.string().optional(),
      notes: z.array(z.string()).max(100).optional(),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async ({ project: projectName, environment, serverId, serverName, instance, deploymentId, outputPath, sourceFiles, label, notes }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const { project, ps } = getRunner(projectName, environment, { serverId, serverName });
      const boundInstance = ps.limsInstance?.name;
      if (boundInstance && instance && boundInstance.toLowerCase() !== instance.toLowerCase()) throw new Error(`Project link is bound to LIMS instance '${boundInstance}', not '${instance}'`);
      const result = createDeploymentManifest({
        workspaceRoot: project.workspacePath, outputPath, deploymentId, label, sourceFiles, notes,
        target: { project: resolvedProjectName, environment: ps.environment, serverId: ps.server.id, serverName: ps.server.name, connectionMode: ps.connectionMode, agentId: ps.server.agentId, instance: boundInstance ?? instance ?? null, databaseHost: ps.limsInstance?.databaseHost ?? null, databaseName: ps.limsInstance?.databaseName ?? null },
      });
      writeAudit({ userId: user.id, username: user.username, project: resolvedProjectName, tool: "samplemanager_create_deployment_manifest", environment: ps.environment, serverId: ps.server.id, deploymentId, outputPath, sourceFiles, label, mutationAttempted: false });
      return { structuredContent: result.manifest, content: [{ type: "text", text: summarizeJson({ path: result.path, manifest: result.manifest }) }] };
    },
  );

  server.tool(
    "samplemanager_capabilities",
    "Resolve the versioned SampleManager Capability Pack for a bound instance and list ready, planned, and unavailable semantic inspectors.",
    {
      project: z.string().optional(),
      environment: z.string().optional(),
      serverId: z.number().int().optional(),
      serverName: z.string().optional(),
      includeAdapters: z.boolean().optional().describe("Include every built-in version adapter. Default false."),
    },
    async ({ project: projectName, environment, serverId, serverName, includeAdapters = false }) => {
      const resolvedProjectName = resolveProjectName(projectName);
      const { ps } = getRunner(projectName, environment, { serverId, serverName });
      const instance = ps.limsInstance;
      if (!instance) {
        throw new Error(`No SampleManager instance is bound to project '${resolvedProjectName}' environment '${ps.environment}'`);
      }
      const pack = sampleManagerCapabilityRegistry.resolve({
        id: instance.id,
        name: instance.name,
        version: instance.version,
        runtimeKind: instance.runtimeKind,
        rootPath: instance.rootPath,
        databaseHost: instance.databaseHost,
        databaseName: instance.databaseName,
      });
      const provenance = {
        project: resolvedProjectName,
        environment: ps.environment,
        serverId: ps.server.id,
        serverName: ps.server.name,
        connectionMode: ps.connectionMode,
        agentId: ps.server.agentId,
        instance: instance.name,
        instanceVersion: instance.version,
        runtimeKind: instance.runtimeKind,
        databaseHost: instance.databaseHost,
        databaseName: instance.databaseName,
        adapterId: pack.adapterId,
        instanceFingerprint: pack.instanceFingerprint,
      };
      const envelope = createSampleManagerInspectionEnvelope({
        capability: "instance.inspect",
        provenance,
        facts: [
          { path: "instance.name", value: instance.name, source: "project_server_link" },
          { path: "instance.version", value: instance.version, source: "lims_instance_metadata" },
          { path: "instance.runtimeKind", value: instance.runtimeKind, source: "lims_instance_metadata" },
          { path: "instance.database", value: `${instance.databaseHost}/${instance.databaseName}`, source: "lims_instance_metadata" },
        ],
        unknowns: pack.adapterId === "samplemanager-generic"
          ? ["No version-specific semantic adapter is available for this SampleManager version."]
          : [],
        evidence: [{ type: "capability_pack", packId: pack.packId, schemaProfile: pack.schemaProfile }],
      });
      const response = {
        ...envelope,
        capabilityPack: pack,
        adapters: includeAdapters ? sampleManagerCapabilityRegistry.listAdapters() : undefined,
      };
      writeAudit({
        userId: user.id,
        username: user.username,
        project: resolvedProjectName,
        tool: "samplemanager_capabilities",
        environment: ps.environment,
        serverId: ps.server.id,
        instance: instance.name,
        instanceVersion: instance.version,
        adapterId: pack.adapterId,
        readOnly: true,
        mutationAttempted: false,
      });
      return {
        structuredContent: response,
        content: [{ type: "text", text: summarizeJson({
          provenance,
          packId: pack.packId,
          adapterId: pack.adapterId,
          cache: pack.cache,
          ready: pack.capabilities.filter((item) => item.status === "ready").map((item) => item.id),
          planned: pack.capabilities.filter((item) => item.status === "planned").map((item) => item.id),
          unavailable: pack.capabilities.filter((item) => item.status === "unavailable").map((item) => item.id),
        }) }],
      };
    }
  );
}
