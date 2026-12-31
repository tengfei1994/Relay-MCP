/** Only server-created, parameterized read statements may be sent to this worker. */
export interface KnowledgeReadStatement {
  sql: string;
  params?: unknown[];
  mode: "get" | "all";
  fallback?: unknown;
}
