import { z } from "zod";
import { SampleManagerCapabilityRegistry } from "../../../shared/samplemanager-capabilities.js";


export const sampleManagerCapabilityRegistry = new SampleManagerCapabilityRegistry();
export const deploymentFileBaselineSchema = z.object({
  exists: z.boolean(),
  sha256: z.string().regex(/^[A-Fa-f0-9]{64}$/).nullable(),
}).refine((file) => file.exists === (file.sha256 !== null), "File baseline must include a SHA-256 exactly when the file exists");
export const deploymentBaselineSchema = z.object({
  target: deploymentFileBaselineSchema,
  assembly: deploymentFileBaselineSchema,
}).passthrough();
export const sampleManagerInspectionTargetSchema = z.object({
  executionId: z.string().optional(),
  labMethodId: z.string().optional(),
  labMethodVersion: z.string().optional(),
  plateId: z.string().optional(),
  batchId: z.string().optional(),
  batchTemplateId: z.string().optional(),
  testNumber: z.string().optional(),
  sampleNumber: z.string().optional(),
}).strict().refine((target) => Object.values(target).some((value) => Boolean(value?.trim())), "At least one target identity is required");
export const sampleManagerEntryPointSchema = z.enum([
  "execution_readiness",
  "plate_batch_integrity",
  "test_result_lineage",
  "lab_method_definition",
]);
export const sampleManagerPlatePlanSchema = z.object({
  rows: z.number().int().min(1).max(64),
  columns: z.number().int().min(1).max(384),
  startPosition: z.string().max(32).optional(),
  fillDirection: z.enum(["row-major", "column-major"]).optional(),
  expectedEmptyPositions: z.array(z.string().max(32)).max(500).optional(),
  expectedEntries: z.array(z.object({
    name: z.string().max(128).optional(),
    entryType: z.string().max(128).optional(),
    count: z.number().int().nonnegative().max(100000).optional(),
    positions: z.array(z.string().max(32)).max(500).optional(),
  }).strict()).max(100).optional(),
}).strict();
export const sampleManagerWorkflowTargetSchema = z.object({
  workflowId: z.string().max(256).optional(),
  workflowName: z.string().max(256).optional(),
  workflowVersion: z.string().max(256).optional(),
  nodeType: z.string().max(256).optional(),
}).strict().refine((target) => Object.values(target).some((value) => Boolean(value?.trim())), "At least one workflow target identity is required");
export const sampleManagerWorkflowBaselineSchema = z.record(z.unknown()).superRefine((baseline, ctx) => {
  if (JSON.stringify(baseline).length > 200_000) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Workflow baseline must be at most 200000 JSON characters" });
});
export const sampleManagerEnhTargetSchema = z.object({
  dashboardId: z.string().max(256).optional(),
  folderId: z.string().max(256).optional(),
  criteriaId: z.string().max(256).optional(),
  formConfigId: z.string().max(256).optional(),
  entity: z.string().max(256).optional(),
  name: z.string().max(256).optional(),
}).strict().refine((target) => Object.values(target).some((value) => Boolean(value?.trim())), "At least one ENH target identity is required");
