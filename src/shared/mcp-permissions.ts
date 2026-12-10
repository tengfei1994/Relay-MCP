import { TOOL_CATALOG_BY_NAME, type ToolAccessLevel } from "./tool-catalog.js";

export const MCP_TOKEN_PERMISSIONS = ["read_only", "read_write"] as const;
export type McpTokenPermission = typeof MCP_TOKEN_PERMISSIONS[number];

/**
 * Compatibility default for pre-migration tokens and legacy API callers that do
 * not send a permission field. Existing tokens keep read-write access after
 * upgrade so existing MCP clients are not broken unexpectedly.
 */
export const DEFAULT_MCP_TOKEN_PERMISSION: McpTokenPermission = "read_write";

export function isMcpTokenPermission(value: unknown): value is McpTokenPermission {
  return value === "read_only" || value === "read_write";
}

/**
 * Normalize a persisted or supplied token permission. When a stored value is
 * invalid or unexpected, fail closed to "read_only" by default.
 */
export function normalizeMcpTokenPermission(
  value: unknown,
  fallback: McpTokenPermission = "read_only",
): McpTokenPermission {
  return isMcpTokenPermission(value) ? value : fallback;
}

/**
 * Authoritative access level for an MCP tool. Any tool that is not explicitly
 * classified as "read-only" in TOOL_CATALOG defaults to "mutation" (fail closed).
 */
export function getToolAccess(toolName: string): ToolAccessLevel {
  const entry = TOOL_CATALOG_BY_NAME.get(toolName);
  return entry?.access === "read-only" ? "read-only" : "mutation";
}

export function isToolAllowedForPermission(
  toolName: string,
  permission: McpTokenPermission,
): boolean {
  if (permission === "read_write") return true;
  return getToolAccess(toolName) === "read-only";
}

export function createToolPermissionDeniedError(
  toolName: string,
  permission: McpTokenPermission,
): Error {
  return new Error(
    `Permission denied: tool '${toolName}' performs a write or potentially side-effecting operation and requires a 'read_write' MCP Access Token (current token permission: '${permission}').`,
  );
}

export function assertToolAllowedForPermission(
  toolName: string,
  permission: McpTokenPermission,
): void {
  if (!isToolAllowedForPermission(toolName, permission)) {
    throw createToolPermissionDeniedError(toolName, permission);
  }
}
