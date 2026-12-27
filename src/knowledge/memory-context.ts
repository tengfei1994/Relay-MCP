import { z } from "zod";

// These fields describe what the client knows. A proposal is never evidence
// that the proposed feature has shipped.
export const memoryStage = z.enum(["proposed", "decided", "implemented", "verified", "open"]);
export const projectContext = z.object({
  topic: z.string().trim().min(1).max(160).optional().describe("Stable business subject, independent of the command or job."),
  module: z.string().trim().min(1).max(100).optional(),
  environment: z.string().trim().min(1).max(100).optional(),
  version: z.string().trim().min(1).max(80).optional().describe("Exact applicable product or tool version, if known."),
  stage: memoryStage.optional().describe("Distinguish decisions, proposals and open questions from implementation or verification."),
  recommendation: z.string().trim().min(1).max(2000).optional(),
  rationale: z.string().trim().min(1).max(2000).optional().describe("Explicit business justification only."),
  relatedMemoryId: z.string().trim().min(1).max(200).optional().describe("A confirmed Memory in this project. A link never authorizes replacement."),
});
export type ProjectContext = z.infer<typeof projectContext>;
