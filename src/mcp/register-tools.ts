import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerDiagnosticTools } from "./tools/diagnostics.js";
import { registerKnowledgeTools } from "./tools/knowledge.js";
import { registerJobTools } from "./tools/jobs.js";
import { registerProjectTools } from "./tools/project.js";
import { registerRemoteTools } from "./tools/remote.js";
import { registerWorkspaceTools } from "./tools/workspace.js";
import { registerPlaywrightTools } from "./tools/playwright.js";
import { registerSampleManagerTools } from "./tools/samplemanager.js";
import { registerDeploymentTools } from "./tools/deployment.js";
import { registerDeploymentLogTools } from "./tools/deployment-logs.js";
import { getSharedProjectRegistry, ProjectRegistry } from "./project-registry.js";
import { RemoteRunner } from "../shared/remote-runner.js";
import { AgentRemoteRunner } from "../shared/agent-remote-runner.js";
import { selectProjectTarget } from "../shared/project-target-selection.js";
import { compactText } from "../shared/output.js";
import { getJob, writeAudit, type JobContext } from "../shared/job-store.js";
import type { JobRecord } from "../shared/job-store.js";
import {
  createToolPermissionDeniedError,
  DEFAULT_MCP_TOKEN_PERMISSION,
  getToolAccess,
  isMcpTokenPermission,
  isToolAllowedForPermission,
  normalizeMcpTokenPermission,
  type McpTokenPermission,
} from "../shared/mcp-permissions.js";
import type { ProjectLinkSummary, ProjectSelector, RunnerConnection, SampleManagerDatabaseTarget } from "./tool-context.js";
import type { ProjectInfo } from "./project-registry.js";
import type { KnowledgeStore } from "../knowledge/store.js";
import { WorkSessionService } from "../knowledge/work-session.js";
import "dotenv/config";

const RELAY_PUBLIC_URL = (process.env.RELAY_PUBLIC_URL ?? `http://localhost:${process.env.PORT ?? 3000}`).replace(/\/$/, "");
export const RELAY_MCP_VERSION = process.env.RELAY_MCP_VERSION ?? "0.6.3";
const MCP_PORT = Number(process.env.MCP_PORT ?? 3001);

export interface McpUser {
  id: number;
  username: string;
  isAdmin?: boolean;
  knowledgeEnabled?: boolean;
  tokenKind?: string;
  tokenId?: string;
  tokenDbId?: number;
  defaultProjectId?: number;
  defaultProject?: string;
  defaultEnvironment?: string;
  projectServerId?: number;
  defaultServerId?: number;
  allowAllProjects?: boolean;
  canCreateProjects?: boolean;
  permission?: McpTokenPermission;
}

export interface ToolRegistrationDependencies {
  registry?: ProjectRegistry;
  server?: McpServer;
  knowledge?: KnowledgeStore;
}

// ─── Domain tool registrars (legacy-compatible implementation) ───────────────
export function registerToolsForUser(user: McpUser, dependencies: ToolRegistrationDependencies = {}) {
  const registry = dependencies.registry ?? getSharedProjectRegistry();
  const server = dependencies.server ?? new McpServer({
    name: "remote-ops",
    version: RELAY_MCP_VERSION,
  }, { instructions: "Before design, changes or resuming work, resolve the project and call memory_search for the business topic. Check versions and scope. Explain which prior decisions, existing work and open questions affect the next step. For SampleManager bids and URS use the samplemanager-bid-urs prompt. Check version-specific knowledge_search and confirmed memory_search separately. With write access, use memory_capture at meaningful milestones or corrections for new decisions, reusable limitations and progress, or record actual reuse. Preserve the user objective and distinguish plans from verified results. Never submit routine logs, transcripts, credentials or private reasoning." });

  const livePrincipal = (): McpUser & { permission: McpTokenPermission } => {
    const fallbackPermission: McpTokenPermission = user.permission === undefined
      ? DEFAULT_MCP_TOKEN_PERMISSION
      : normalizeMcpTokenPermission(user.permission, "read_only");
    if (typeof registry.getMcpPrincipal !== "function") {
      return { ...user, permission: fallbackPermission };
    }
    const current = registry.getMcpPrincipal(user.id, user.tokenDbId);
    if (!current) throw new Error("MCP user or token is unavailable");
    const permission: McpTokenPermission = user.tokenDbId !== undefined
      ? normalizeMcpTokenPermission(current.permission, "read_only")
      : (user.permission !== undefined
        ? normalizeMcpTokenPermission(user.permission, "read_only")
        : (isMcpTokenPermission(current.permission) ? current.permission : DEFAULT_MCP_TOKEN_PERMISSION));
    return {
      ...user,
      ...current,
      permission,
      canCreateProjects: permission === "read_write" && Boolean(current.canCreateProjects ?? user.canCreateProjects),
    };
  };

  const assertToolPermission = (toolName: string): void => {
    const current = livePrincipal();
    if (!isToolAllowedForPermission(toolName, current.permission)) {
      writeAudit({
        event: "tool_permission_denied",
        userId: user.id,
        username: current.username,
        tokenDbId: user.tokenDbId,
        tool: toolName,
        toolAccess: getToolAccess(toolName),
        permission: current.permission,
      });
      throw createToolPermissionDeniedError(toolName, current.permission);
    }
  };

  const relayRoute = (tool: string, extra: Record<string, unknown> = {}) => ({
    route: "relay_mcp",
    tool,
    transport: "mcp",
    ...extra,
  });

  // ── Helper: resolve project + runner ──────────────────────────────────────
  function listAllowedProjects(): ProjectInfo[] {
    const current = livePrincipal();
    const projects = registry.listScopedProjects(user.id, user.tokenDbId, current.allowAllProjects);
    // A token's default project is only a selector, not an additional scope.
    // Never fall back to it when a scoped token has no matching project-scope
    // rows; doing so would turn a stale/malformed token into an access grant.
    if (projects.length === 0 && user.defaultProject && (!user.tokenDbId || current.allowAllProjects)) {
      const defaultProject = registry.getProject(user.id, user.defaultProject, user.tokenDbId);
      return defaultProject ? [defaultProject] : [];
    }
    return projects;
  }

  // A shared Knowledge store cannot infer a particular token's scopes. Wrap
  // its project check per connection and never persist the administrator grant.
  const scopedKnowledge = dependencies.knowledge && new Proxy(dependencies.knowledge, {
    get(target, property, receiver) {
      if (property === "canRead") return (actorId: number, projectId: string | undefined) => {
        if (actorId !== user.id || !projectId || !listAllowedProjects().some((project) => String(project.id) === projectId)) return false;
        return Boolean(livePrincipal().isAdmin || target.canRead(actorId, projectId));
      };
      return Reflect.get(target, property, receiver);
    },
  });

  function listAllowedServerIds() {
    livePrincipal();
    return registry.listScopedServerIds(user.id, user.tokenDbId, false);
  }

  function assertServerAllowed(serverId: number) {
    const allowed = listAllowedServerIds();
    if (!allowed.includes(serverId)) {
      throw new Error(`Server '${serverId}' is not allowed for this MCP token`);
    }
  }

  function resolveProjectName(projectName?: string) {
    const allowedProjects = listAllowedProjects();
    const resolved = projectName || (user.defaultProjectId ? `id:${user.defaultProjectId}` : user.defaultProject) || (allowedProjects.length === 1 ? allowedProjects[0].name : undefined);
    if (!resolved) {
      throw new Error(
        JSON.stringify({
          needsProjectSelection: true,
          message: "No project selected. Ask the user whether to create a new project or use an existing one, then pass the project name.",
          canCreateProjects: Boolean(livePrincipal().canCreateProjects),
          projects: allowedProjects.map((project) => ({
            name: project.name,
            id: project.id,
            serverLinks: projectLinkSummaries(project.id),
          })),
        })
      );
    }
    const id = /^id:(\d+)$/.exec(resolved)?.[1];
    const matches = allowedProjects.filter((project) => id ? String(project.id) === id : project.name === resolved);
    if (!matches.length) throw new Error(`Project '${resolved}' is not allowed for this MCP token`);
    if (matches.length > 1) throw new Error(`Project '${resolved}' is ambiguous; select a project using id:<project id>`);
    return resolved;
  }

  function getRunner(
    projectName?: string,
    environment?: string,
    selector: ProjectSelector = {}
  ): RunnerConnection {
    const resolvedProjectName = resolveProjectName(projectName);
    const project = registry.getProject(user.id, resolvedProjectName, user.tokenDbId);
    if (!project) throw new Error(`Project '${resolvedProjectName}' not found`);

    const allProjectServers = registry.getProjectServers(project.id);
    const allowedServerIds = listAllowedServerIds();
    const ps = selectProjectTarget(resolvedProjectName, allProjectServers, {
      environment,
      defaultEnvironment: user.defaultEnvironment,
      serverId: selector.serverId,
      serverName: selector.serverName,
      projectServerId: user.projectServerId,
      defaultServerId: user.defaultServerId,
      allowedServerIds,
    });

    const runner = ps.connectionMode === "agent"
      ? (() => {
          if (!ps.server.agentId) {
            throw new Error(`Agent link exists for project '${resolvedProjectName}', but server '${ps.server.name}' has no Agent ID`);
          }
          return new AgentRemoteRunner(ps.server.userId ?? project.userId, ps.server.agentId, ps.server.os);
        })()
      : (() => {
          if (ps.server.status !== "connected") {
            throw new Error(`SSH link exists for project '${resolvedProjectName}', but server '${ps.server.name}' status is '${ps.server.status}'`);
          }
          return new RemoteRunner({
            host: ps.server.host,
            port: ps.server.port,
            username: ps.server.sshUser,
            privateKeyPath: ps.server.privateKeyPath,
            os: ps.server.os,
          });
        })();
    return { project, ps, runner };
  }

  function getSampleManagerDatabaseTarget(
    projectName?: string,
    environment?: string,
    requestedDatabase?: string,
    selector: ProjectSelector = {}
  ): SampleManagerDatabaseTarget {
    const connection = getRunner(projectName, environment, selector);
    const configured = connection.ps.limsInstance;
    if (
      configured?.databaseName &&
      requestedDatabase &&
      configured.databaseName.toLowerCase() !== requestedDatabase.toLowerCase()
    ) {
      throw new Error(
        `LIMS instance '${configured.name}' is configured for database '${configured.databaseName}', not '${requestedDatabase}'`
      );
    }
    const database = configured?.databaseName || requestedDatabase;
    if (!database) {
      throw new Error("No database is configured for the bound LIMS instance; configure it in the management UI or pass database");
    }
    return {
      ...connection,
      database,
      databaseHost: configured?.databaseHost || "localhost",
      configuredInstance: configured,
    };
  }

  function executionForJob(context?: JobContext) {
    if (!context) return {};
    return {
      signal: context.signal,
      onStdout: (text: string) => {
        const value = text.trim();
        if (value) context.log(compactText(value, 2000), "stdout");
      },
      onStderr: (text: string) => {
        const value = text.trim();
        if (value) context.log(compactText(value, 2000), "stderr");
      },
      onPhase: (name: string) => context.phase(name),
    };
  }

  async function waitForTrackedJob(jobId: string, waitMs: number): Promise<JobRecord | undefined> {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const current = getJob(jobId);
      if (!current || current.status !== "running") return current;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return getJob(jobId);
  }

  function projectLinkSummaries(projectId: number): ProjectLinkSummary[] {
    const allowedServerIds = listAllowedServerIds();
    return registry.getProjectServers(projectId)
      .filter((link) => allowedServerIds.includes(link.server.id))
      .map((link) => ({
        linkId: link.id,
        serverId: link.server.id,
        serverName: link.server.name,
        displayName: link.server.name,
        environment: link.environment,
        connectionMode: link.connectionMode,
        status: link.server.status,
        host: link.server.host || undefined,
        agentId: link.server.agentId,
        remotePath: link.remotePath,
        limsInstance: link.limsInstance ? {
          id: link.limsInstance.id,
          name: link.limsInstance.name,
          version: link.limsInstance.version,
          runtimeKind: link.limsInstance.runtimeKind,
          databaseHost: link.limsInstance.databaseHost,
          databaseName: link.limsInstance.databaseName,
        } : undefined,
      }));
  }

  registerProjectTools({ server, user, registry, listAllowedProjects, projectLinkSummaries, resolveProjectName, getRunner, assertServerAllowed, canCreateProjects: () => Boolean(livePrincipal().canCreateProjects), allowsAllProjects: () => Boolean(livePrincipal().allowAllProjects), relayRoute, relayMcpVersion: RELAY_MCP_VERSION, mcpPort: MCP_PORT });
  const domainContext = { server, user, resolveProjectName, getRunner, relayRoute };
  registerRemoteTools({
    ...domainContext, executionForJob, waitForTrackedJob, getSampleManagerDatabaseTarget,
    assertWorkSession: ({ workSessionId, projectId, environment }) => {
      if (!scopedKnowledge) throw new Error("Knowledge Plane is unavailable");
      new WorkSessionService(scopedKnowledge).assertSessionUsable({
        actorId: user.id, sessionId: workSessionId, projectId, environment,
      });
    },
  });
  registerWorkspaceTools({ ...domainContext, registry, relayPublicUrl: RELAY_PUBLIC_URL });
  registerPlaywrightTools({ ...domainContext, executionForJob, waitForTrackedJob, relayPublicUrl: RELAY_PUBLIC_URL });
  registerSampleManagerTools({ ...domainContext, registry, executionForJob, getSampleManagerDatabaseTarget });
  registerDeploymentTools(domainContext);
  registerDeploymentLogTools({ server, user, resolveProjectName, getRunner });

  registerJobTools({
    server, user, resolveProjectName, canListAllJobs: () => Boolean(livePrincipal().isAdmin),
    canAccessJob: (job) => {
      const current = livePrincipal();
      if (job.userId !== user.id && !current.isAdmin) return false;
      if (!job.projectIdSnapshot && !job.project) return job.userId === user.id;
      const allowed = listAllowedProjects();
      if (job.projectIdSnapshot) return allowed.some((project) => String(project.id) === String(job.projectIdSnapshot));
      // Legacy jobs without an ID are only attributable by both their owner
      // and name; different users may have projects with the same name.
      const matches = allowed.filter((project) => project.userId === job.userId && (project.name === job.project || `id:${project.id}` === job.project));
      return matches.length === 1;
    },
  });

  registerDiagnosticTools({ server, user, knowledge: scopedKnowledge, resolveProjectName, getRunner, registry, knowledgeAvailable: () => livePrincipal().knowledgeEnabled !== false, currentIsAdmin: () => Boolean(livePrincipal().isAdmin) });
  registerKnowledgeTools({
    server, user, knowledge: scopedKnowledge, resolveProjectName,
    knowledgeAvailable: () => livePrincipal().knowledgeEnabled !== false,
    currentIsAdmin: () => Boolean(livePrincipal().isAdmin),
    resolveProjectNameToId: (name) => {
      const project = registry.getProject(user.id, resolveProjectName(name), user.tokenDbId);
      if (!project) throw new Error("Project is not allowed for this MCP token");
      return String(project.id);
    },
    resolveProjectId: (projectId) => {
      const matches = listAllowedProjects().filter((candidate) => String(candidate.id) === projectId || candidate.name === projectId);
      if (!matches.length) throw new Error("Project is not allowed for this MCP token");
      if (matches.length > 1) throw new Error("Project name is ambiguous; provide the project ID");
      return String(matches[0].id);
    },
  });

  // Enforce MCP token read_only / read_write permissions uniformly on every
  // registered tool handler as well as the tools/call dispatch boundary so
  // write or ambiguous tools are rejected before input validation or side effects.
  const registeredTools = (server as any)._registeredTools as Record<string, {
    handler?: (...args: any[]) => Promise<any>;
  }> | undefined;
  if (registeredTools) {
    for (const [toolName, tool] of Object.entries(registeredTools)) {
      if (typeof tool?.handler !== "function") continue;
      const originalHandler = tool.handler;
      tool.handler = async (...args: any[]) => {
        assertToolPermission(toolName);
        return originalHandler(...args);
      };
    }
  }
  const requestHandlers = (server.server as any)?._requestHandlers as Map<string, (request: any, extra?: any) => Promise<any>> | undefined;
  const originalCallTool = requestHandlers?.get("tools/call");
  if (requestHandlers && originalCallTool) {
    requestHandlers.set("tools/call", async (request: any, extra?: any) => {
      const toolName = typeof request?.params?.name === "string" ? request.params.name : "";
      if (toolName && registeredTools?.[toolName]) {
        try {
          assertToolPermission(toolName);
        } catch (error) {
          return {
            content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
            isError: true,
          };
        }
      }
      return originalCallTool(request, extra);
    });
  }
  return server;
}
