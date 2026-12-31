import { describeCandidate } from "../../../knowledge/candidate-narrative.js";
import { lifecycleHumanStatus, evidenceDisplayTitle, evidenceDisplaySummary } from "../../../knowledge/display-projection.js";
import { publicSourceLocation } from "../../../knowledge/source-display.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { type KnowledgeRow, safeRows } from "./http.js";

function safeMetadata(value: unknown, depth = 0): unknown {
  if (depth > 12) return undefined;
  if (Array.isArray(value)) return value.map(item=>safeMetadata(item,depth+1));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key,item]) => {
    if (/(?:storage.?path|source.?root|absolute.?path)/i.test(key)) return [];
    if (typeof item === "string" && /(?:source|file).*path|locator/i.test(key)) return [[key,publicSourceLocation(item)]];
    return [[key,safeMetadata(item,depth+1)]];
  }));
}

export function safeDocument(row: KnowledgeRow, includeBody = true, card?: ReturnType<ReturnType<typeof getKnowledgeStore>["getCandidateCard"]>, scope?: ReturnType<ReturnType<typeof getKnowledgeStore>["getScopeBinding"]>): Record<string, unknown> {
  const parseList = (value: unknown): unknown[] => {
    if (Array.isArray(value)) return value;
    try { const parsed = JSON.parse(String(value ?? "[]")); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
  };
  const recordType = String(row.record_type ?? row.kind ?? "");
  const businessContext = row.business_context_json ? safeRows(() => JSON.parse(String(row.business_context_json)), undefined) : card?.businessContext;
  // Derive from the original source on every read, including historical cards.
  const narrative = String(row.kind) === "candidate" ? describeCandidate(String(row.body ?? ""), { environment: row.environment, occurredAt: row.created_at }) : undefined;
  return {
    id: String(row.id),
    kind: String(row.kind),
    title: String(row.title ?? ""),
    ...(includeBody ? { body: String(row.body ?? "") } : { summary: card?.summary ?? String(row.body ?? "").slice(0, 500) }),
    lifecycle: String(row.lifecycle),
    projectId: row.project_id === null || row.project_id === undefined ? undefined : String(row.project_id),
    projectNameSnapshot: row.project_name_snapshot ? String(row.project_name_snapshot) : undefined,
    sampleManagerVersion: row.samplemanager_version ? String(row.samplemanager_version) : undefined,
    solution: row.solution ? String(row.solution) : undefined,
    module: row.module ? String(row.module) : undefined,
    environment: row.environment ? String(row.environment) : undefined,
    candidateType: row.candidate_type ? String(row.candidate_type) : undefined,
    documentFamilyId: row.document_family_id ? String(row.document_family_id) : undefined,
    documentType: row.document_type ? String(row.document_type) : undefined,
    language: row.language ? String(row.language) : undefined,
    authority: row.authority ? String(row.authority) : undefined,
    sourcePath: publicSourceLocation(row.source_path),
    topicGroupId: row.topic_group_id ? String(row.topic_group_id) : undefined,
    ...(row.engine_status ? { engine: {
      status: String(row.engine_status), externalDocumentId: row.engine_external_document_id ? String(row.engine_external_document_id) : undefined,
      chunkIds: parseList(row.engine_chunk_ids_json).map(String),
      parseStatus: row.engine_parse_status ? String(row.engine_parse_status) : undefined, verifiedAt: row.engine_verified_at ? String(row.engine_verified_at) : undefined,
      modelProvenance: row.engine_model_provenance_json ? safeRows(() => JSON.parse(String(row.engine_model_provenance_json)), {}) : {},
      failureCode: row.engine_failure_code ? String(row.engine_failure_code) : undefined, failureMessage: row.engine_failure_message ? "Knowledge engine operation failed" : undefined,
      attemptCount: Number(row.engine_attempt_count ?? 0), publishedAt: row.engine_published_at ? String(row.engine_published_at) : undefined,
      deprecatedAt: row.engine_deprecated_at ? String(row.engine_deprecated_at) : undefined, updatedAt: row.engine_updated_at ? String(row.engine_updated_at) : undefined,
    } } : {}),
    metadata: row.metadata_json ? safeMetadata(safeRows(() => JSON.parse(String(row.metadata_json)), undefined)) : undefined,
    diffReviewStatus: row.diff_review_status ? String(row.diff_review_status) : undefined,
    diffReviewedAt: row.diff_reviewed_at ? String(row.diff_reviewed_at) : undefined,
    eventId: row.event_id ? String(row.event_id) : undefined,
    sourceCandidateId: row.source_candidate_id ? String(row.source_candidate_id) : undefined,
    jobId: row.job_id ? String(row.job_id) : undefined,
    deploymentId: row.deployment_id ? String(row.deployment_id) : undefined,
    evidenceCount: row.evidence_count === undefined ? undefined : Number(row.evidence_count),
    evidenceRefs: row.evidence_refs_json === undefined ? undefined : parseList(row.evidence_refs_json),
    caseRefs: row.case_refs_json === undefined ? undefined : parseList(row.case_refs_json),
    steps: row.steps_json === undefined ? undefined : parseList(row.steps_json),
    rollback: row.rollback ? String(row.rollback) : undefined,
    skillDiff: row.skill_diff ? String(row.skill_diff) : undefined,
    applicability: row.applicability ? String(row.applicability) : undefined,
    confidence: row.confidence === null || row.confidence === undefined ? undefined : Number(row.confidence),
    recordType: recordType || undefined,
    displayTitle: narrative?.title ?? (row.display_title ? String(row.display_title) : card?.displayTitle ?? card?.summary),
    displaySummary: narrative?.summary ?? (row.display_summary ? String(row.display_summary) : card?.displaySummary ?? card?.problemStatement),
    ...(narrative ? { narrative } : {}),
    ...(businessContext ? { businessContext } : {}),
    unknowns: row.unknowns_json === undefined ? card?.unknowns : parseList(row.unknowns_json),
    nextAction: row.next_action ? String(row.next_action) : card?.nextAction,
    captureReasonText: row.capture_reason_text ? String(row.capture_reason_text) : card?.captureReasonText ?? card?.captureReason,
    humanStatus: row.human_status ? String(row.human_status) : card?.humanStatus ?? lifecycleHumanStatus(row.lifecycle ? String(row.lifecycle) : undefined, recordType),
    provenance: row.provenance_json ? safeMetadata(safeRows(() => JSON.parse(String(row.provenance_json)), undefined)) : safeMetadata(card?.provenance),
    sourceLocator: publicSourceLocation(row.source_locator) ?? "",
    sourceCommit: row.source_commit ? String(row.source_commit) : undefined,
    sourceSha256: row.source_sha256 ? String(row.source_sha256) : undefined,
    createdAt: String(row.created_at ?? ""),
    updatedAt: String(row.updated_at ?? ""),
    ...(card ? { card } : {}),
    ...(scope ? { scope } : {}),
  };
}

export function enrichDocumentRow(store: ReturnType<typeof getKnowledgeStore>, row: KnowledgeRow): KnowledgeRow {
  const kind = String(row.kind);
  if (kind === "candidate") {
    const candidate = store.db.prepare(`SELECT candidate_type,event_id,job_id,deployment_id,
      (SELECT COUNT(*) FROM knowledge_entity_evidence e WHERE e.entity_type = 'candidate' AND e.entity_id = knowledge_candidates.id) AS evidence_count
      FROM knowledge_candidates WHERE id = ?`).get(String(row.id)) as KnowledgeRow | undefined;
    return { ...row, ...(candidate ?? {}) };
  }
  if (kind === "case") {
    const source = store.db.prepare("SELECT event_id,job_id,deployment_id,source_candidate_id,evidence_refs_json,business_context_json FROM knowledge_cases WHERE id = ?").get(String(row.id)) as KnowledgeRow | undefined;
    if (!source) return row;
    let evidenceCount: number | undefined;
    try {
      const refs = JSON.parse(String(source.evidence_refs_json ?? "[]"));
      evidenceCount = Array.isArray(refs) ? refs.length : undefined;
    } catch { /* malformed legacy metadata remains readable */ }
    return { ...row, ...source, ...(evidenceCount === undefined ? {} : { evidence_count: evidenceCount }) };
  }
  if (kind === "pattern") {
    const source = store.db.prepare("SELECT applicability,case_refs_json,evidence_refs_json,confidence,reviewed_by,verified_at FROM knowledge_patterns WHERE id = ?").get(String(row.id)) as KnowledgeRow | undefined;
    return { ...row, ...(source ?? {}) };
  }
  if (kind === "playbook") {
    const source = store.db.prepare("SELECT steps_json,rollback,skill_diff,evidence_refs_json,confidence,reviewed_by,verified_at FROM knowledge_playbooks WHERE id = ?").get(String(row.id)) as KnowledgeRow | undefined;
    return { ...row, ...(source ?? {}) };
  }
  return row;
}

export function safeEvidence(value: Record<string, unknown>): Record<string, unknown> {
  // storagePath is an implementation detail and must never be sent to a web client.
  return {
    id: value.id,
    sha256: value.sha256,
    mimeType: value.mimeType,
    sizeBytes: value.sizeBytes,
    sourceKind: value.sourceKind,
    projectId: value.projectId,
    environment: value.environment,
    displayTitle: evidenceDisplayTitle({ locator: String(value.locator ?? ""), sourceKind: value.sourceKind as any, mimeType: String(value.mimeType ?? "") }),
    displaySummary: evidenceDisplaySummary({ locator: String(value.locator ?? ""), sourceKind: value.sourceKind as any }),
    retention: value.retention,
    linkedCount: value.linkedCount === undefined ? undefined : Number(value.linkedCount),
    createdAt: value.createdAt,
    deletedAt: value.deletedAt,
  };
}

export const OBSERVATION_WITH_REVIEW = `SELECT o.*, r.outcome AS review_outcome, r.reason AS review_reason,
  r.rule_version AS review_rule_version, r.reviewed_at, r.next_review_at, r.review_count,
  r.candidate_id AS review_candidate_id FROM knowledge_observations o
  LEFT JOIN knowledge_observation_reviews r ON r.observation_id=o.id`;

export function safeObservation(row: KnowledgeRow): Record<string, unknown> {
  const parse = (value: unknown): unknown[] => {
    try {
      const parsed = JSON.parse(String(value ?? "[]"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  return {
    id: String(row.id),
    recordType: "observation",
    eventId: String(row.event_id),
    projectId: row.project_id ? String(row.project_id) : undefined,
    eventClass: String(row.event_class),
    displayTitle: String(row.display_title ?? row.event_class),
    displaySummary: String(row.display_summary ?? row.problem_statement ?? row.capture_reason),
    problemStatement: row.problem_statement ? String(row.problem_statement) : undefined,
    facts: parse(row.facts_json),
    unknowns: parse(row.unknowns_json),
    nextAction: row.next_action ? String(row.next_action) : undefined,
    captureReasonText: String(row.capture_reason),
    humanStatus: String(row.human_status ?? "captured"),
    review: row.review_outcome ? {
      outcome: String(row.review_outcome), reason: String(row.review_reason),
      ruleVersion: String(row.review_rule_version), reviewedAt: String(row.reviewed_at),
      nextReviewAt: row.next_review_at ? String(row.next_review_at) : undefined,
      count: Number(row.review_count), candidateId: row.review_candidate_id ? String(row.review_candidate_id) : undefined,
    } : undefined,
    evidenceRefs: parse(row.evidence_refs_json),
    sourceLocator: String(row.source_locator),
    sourceSha256: row.source_sha256 ? String(row.source_sha256) : undefined,
    provenance: row.provenance_json ? safeRows(() => JSON.parse(String(row.provenance_json)), undefined) : { eventId: row.event_id, sourceLocator: row.source_locator },
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
