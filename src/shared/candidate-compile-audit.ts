import { addDigest } from "./audit-digest.js";

/** Only the audit copy is projected; the compiler still receives the original input. */
export function candidateCompileAuditArguments(toolName: string, input: unknown): Record<string, unknown> | undefined {
  if (toolName !== "knowledge_candidate_insight_compile") return undefined;
  const metadata: Record<string, unknown> = { schemaVersion: 1 };
  if (!input || typeof input !== "object" || Array.isArray(input)) return metadata;
  const args = input as Record<string, unknown>;
  for (const key of ["context", "providerId", "evidenceRefs"] as const) addDigest(metadata, key, args[key]);
  if (typeof args.sessionId === "string" && /^session-[a-f0-9]{32}$/.test(args.sessionId)) metadata.sessionId = args.sessionId;
  else addDigest(metadata, "sessionId", args.sessionId);
  if (Array.isArray(args.evidenceRefs)) metadata.evidenceCount = args.evidenceRefs.length;
  for (const key of ["async", "retry"] as const) if (typeof args[key] === "boolean") metadata[key] = args[key];
  return metadata;
}
