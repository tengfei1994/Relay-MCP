import { relayEventKey, EventKeyConflictError, type RelayDomainEvent, type RelayDomainEventInput } from "../shared/relay-events.js";
import Database from "better-sqlite3";
import { dirname } from "path";
import { mkdirSync } from "fs";
import { assertKnowledgeDbIsolated, canonicalPath } from "../shared/canonical-path.js";
import { parseBoundedNumber } from "../shared/runtime-config.js";
import { INITIAL_KNOWLEDGE_SCHEMA } from "./migrations/001-initial.js";
import { KNOWLEDGE_DOMAIN_MIGRATION } from "./migrations/002-domain.js";
import { EVENT_PROJECT_IDENTITY_MIGRATION } from "./migrations/003-event-project-identity.js";
import { KNOWLEDGE_GOVERNANCE_AUDIT_MIGRATION } from "./migrations/004-governance-audit.js";
import { EVENT_RELIABILITY_MIGRATION } from "./migrations/005-event-reliability.js";
import { EVENT_ACTOR_MIGRATION } from "./migrations/006-event-actor.js";
import { EVENT_KEY_BACKFILL_MIGRATION } from "./migrations/007-event-key-backfill.js";
import { CONSUMER_HEARTBEAT_MIGRATION } from "./migrations/008-consumer-heartbeats.js";
import { KNOWLEDGE_SEARCH_MIGRATION } from "./migrations/009-search.js";
import { KNOWLEDGE_FACTS_SEARCH_MIGRATION } from "./migrations/010-facts-search.js";
import { KNOWLEDGE_API_GOVERNANCE_MIGRATION } from "./migrations/011-api-governance.js";
import { KNOWLEDGE_HYBRID_RETRIEVAL_MIGRATION } from "./migrations/011-hybrid-retrieval.js";
import { KNOWLEDGE_CANDIDATE_CARD_MIGRATION } from "./migrations/012-candidate-card.js";
import { KNOWLEDGE_SCOPE_MIGRATION } from "./migrations/013-knowledge-scope.js";
import { DETERMINISTIC_COMPILER_MIGRATION } from "./migrations/014-deterministic-compiler.js";
import { PRODUCT_DOCUMENTS_MIGRATION } from "./migrations/015-product-documents.js";
import { PRODUCT_DOCUMENT_GOVERNANCE_MIGRATION } from "./migrations/016-product-document-governance.js";
import { PRODUCT_DOCUMENT_OPERATIONS_MIGRATION } from "./migrations/017-product-document-operations.js";
import { EVIDENCE_METADATA_MIGRATION } from "./migrations/018-evidence-metadata.js";
import { HUMAN_DISPLAY_PROJECTION_MIGRATION } from "./migrations/019-human-display-projection.js";
import { OBSERVATION_CANDIDATE_MIGRATION } from "./migrations/020-observation-candidate.js";
import { OBSERVATION_REVIEW_MIGRATION } from "./migrations/021-observation-review.js";
import { CHUNK_FTS_OWNERSHIP_MIGRATION } from "./migrations/022-chunk-fts-ownership.js";
import { BUSINESS_CONTEXT_MIGRATION } from "./migrations/023-business-context.js";
import { PRODUCT_TOPICS_MIGRATION } from "./migrations/024-product-topics.js";
import { ARTIFACT_BASELINES_MIGRATION } from "./migrations/025-artifact-baselines.js";
import { SOURCE_INDEX_MIGRATION } from "./migrations/026-source-index.js";
import { INGEST_JOBS_MIGRATION } from "./migrations/027-ingest-jobs.js";
import { PRODUCT_REVISIONS_MIGRATION } from "./migrations/028-product-revisions.js";
import { PROVIDER_CONFIG_MIGRATION } from "./migrations/030-provider-configs.js";
import { MANAGED_ENGINE_MIGRATION } from "./migrations/040-managed-engine.js";
import { CANDIDATE_SCOPE_MIGRATION } from "./migrations/041-candidate-scope.js";
import { CANDIDATE_WORKER_LEASE_MIGRATION } from "./migrations/042-candidate-worker-lease.js";
import { MIGRATION_WITHDRAWAL_MIGRATION } from "./migrations/043-migration-withdrawal.js";
import { PROVIDER_ADMISSION_MIGRATION } from "./migrations/044-provider-admission.js";
import { INGEST_OWNERSHIP_MIGRATION } from "./migrations/045-ingest-ownership.js";
import { PRODUCT_REVISION_PARSER_IDENTITY_MIGRATION, PARSER_SCOPED_PRODUCT_REVISIONS_SCHEMA } from "./migrations/046-product-revision-parser-identity.js";
import { CONFIRMED_MEMORY_MIGRATION } from "./migrations/047-confirmed-memory.js";
import { PRODUCT_TOPIC_QUERY_INDEXES_MIGRATION } from "./migrations/048-product-topic-query-indexes.js";
import { PRODUCT_GRAPH_MIGRATION } from "./migrations/049-product-graph.js";
import { PRODUCT_GRAPH_QUERY_INDEXES_MIGRATION } from "./migrations/050-product-graph-query-indexes.js";
import { KNOWLEDGE_ENTITY_EVIDENCE_INDEX_MIGRATION } from "./migrations/051-knowledge-entity-evidence-index.js";
import { UNIFIED_PRODUCT_WIKI_MIGRATION } from "./migrations/052-unified-product-wiki.js";
import { WIKI_GENERATION_CONTROLS_MIGRATION } from "./migrations/053-wiki-generation-controls.js";
import { WIKI_DIRECTORY_ASSIGNMENTS_MIGRATION } from "./migrations/054-wiki-directory-assignments.js";
import { KNOWLEDGE_ACCESS_MIGRATION } from "./migrations/055-knowledge-access.js";
import { KNOWLEDGE_OVERVIEW_INDEXES_MIGRATION } from "./migrations/056-knowledge-overview-indexes.js";
import { PRODUCT_IMAGES_MIGRATION } from "./migrations/057-product-images.js";
import { VISION_PROVIDER_MIGRATION } from "./migrations/058-vision-provider.js";
import { MEMORY_INTAKE_MIGRATION } from "./migrations/059-memory-intake.js";
import { PROVIDER_MODELS_MIGRATION } from "./migrations/061-provider-models.js";
import { PROJECT_MEMORY_MIGRATION } from "./migrations/062-project-memory.js";
import { WIKI_ARTICLES_MIGRATION } from "./migrations/063-wiki-articles.js";
import { WIKI_READ_VISIBILITY_MIGRATION } from "./migrations/064-wiki-read-visibility.js";
import { WIKI_SOURCE_OUTLINE_MIGRATION } from "./migrations/065-wiki-source-outline.js";
import { WIKI_RETENTION_MIGRATION } from "./migrations/066-wiki-retention.js";
import { PRODUCT_RAG_MIGRATION } from "./migrations/067-product-rag.js";
import { PROVIDER_CONNECTIONS_MIGRATION } from "./migrations/060-provider-connections.js";
import { localChunkRanges } from "./product-chunks.js";
import { PROVIDER_SECRETS_MIGRATION } from "./migrations/039-provider-secrets.js";
import { WEKNORA_DOCUMENT_MIGRATION } from "./migrations/031-weknora-documents.js";
import { WORK_SESSION_MIGRATION } from "./migrations/029-work-sessions.js";
import { CANDIDATE_INSIGHT_MIGRATION } from "./migrations/032-candidate-insights.js";
import { CANDIDATE_INSIGHT_REVIEW_MIGRATION } from "./migrations/036-candidate-insight-review.js";
import { WIKI_MIGRATION } from "./migrations/037-wiki.js";
import { INTEGRATION_ROUTING_MIGRATION } from "./migrations/038-integration-routing.js";
import { WEKNORA_INGEST_IDENTITY_MIGRATION } from "./migrations/035-weknora-ingest-identity.js";
import { PROVIDER_RUNTIME_MIGRATION, PROVIDER_RUNTIME_MIGRATION_RECOVERY_SQL } from "./migrations/034-provider-runtime.js";
import { WORK_SESSION_OPS_MIGRATION } from "./migrations/033-work-session-ops.js";
import { randomUUID } from "crypto";
import { createHash } from "crypto";
import { assertLifecycleTransition, KNOWLEDGE_LIFECYCLE, type CandidateCard, type KnowledgeDocument, type KnowledgeLifecycle, type KnowledgeRedactionStatus, type KnowledgeScopeBinding, type KnowledgeScopeType, type KnowledgeVisibility } from "./domain.js";
import { sanitizeAuditArguments } from "../shared/audit-sanitizer.js";
import { generateDeterministicCandidateCardFromLegacy } from "./candidate-card.js";
import type { Observation } from "./domain.js";
import { candidateDisplayProjection, eventClassLabel, lifecycleHumanStatus } from "./display-projection.js";

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
}

const KNOWLEDGE_MIGRATIONS: Array<{ version: string; sql: string; requiresForeignKeysOff?: boolean }> = [
  { version: "001-initial", sql: INITIAL_KNOWLEDGE_SCHEMA },
  KNOWLEDGE_DOMAIN_MIGRATION,
  EVENT_PROJECT_IDENTITY_MIGRATION,
  KNOWLEDGE_GOVERNANCE_AUDIT_MIGRATION,
  EVENT_RELIABILITY_MIGRATION,
  EVENT_ACTOR_MIGRATION,
  EVENT_KEY_BACKFILL_MIGRATION,
  CONSUMER_HEARTBEAT_MIGRATION,
  KNOWLEDGE_SEARCH_MIGRATION,
  KNOWLEDGE_FACTS_SEARCH_MIGRATION,
  KNOWLEDGE_API_GOVERNANCE_MIGRATION,
  KNOWLEDGE_HYBRID_RETRIEVAL_MIGRATION,
  KNOWLEDGE_CANDIDATE_CARD_MIGRATION,
  KNOWLEDGE_SCOPE_MIGRATION,
  DETERMINISTIC_COMPILER_MIGRATION,
  PRODUCT_DOCUMENTS_MIGRATION,
  PRODUCT_DOCUMENT_GOVERNANCE_MIGRATION,
  PRODUCT_DOCUMENT_OPERATIONS_MIGRATION,
  EVIDENCE_METADATA_MIGRATION,
  HUMAN_DISPLAY_PROJECTION_MIGRATION,
  OBSERVATION_CANDIDATE_MIGRATION,
  OBSERVATION_REVIEW_MIGRATION,
  CHUNK_FTS_OWNERSHIP_MIGRATION,
  BUSINESS_CONTEXT_MIGRATION,
  PRODUCT_TOPICS_MIGRATION,
  ARTIFACT_BASELINES_MIGRATION,
  SOURCE_INDEX_MIGRATION,
  INGEST_JOBS_MIGRATION,
    PRODUCT_REVISIONS_MIGRATION,
    WORK_SESSION_MIGRATION,
    PROVIDER_CONFIG_MIGRATION,
    WEKNORA_DOCUMENT_MIGRATION,
    CANDIDATE_INSIGHT_MIGRATION,
    WORK_SESSION_OPS_MIGRATION,
    PROVIDER_RUNTIME_MIGRATION,
    WEKNORA_INGEST_IDENTITY_MIGRATION,
    CANDIDATE_INSIGHT_REVIEW_MIGRATION,
    WIKI_MIGRATION,
    INTEGRATION_ROUTING_MIGRATION,
    PROVIDER_SECRETS_MIGRATION,
    MANAGED_ENGINE_MIGRATION,
    CANDIDATE_SCOPE_MIGRATION,
    CANDIDATE_WORKER_LEASE_MIGRATION,
    MIGRATION_WITHDRAWAL_MIGRATION,
    PROVIDER_ADMISSION_MIGRATION,
    INGEST_OWNERSHIP_MIGRATION,
    PRODUCT_REVISION_PARSER_IDENTITY_MIGRATION,
    CONFIRMED_MEMORY_MIGRATION,
  PRODUCT_TOPIC_QUERY_INDEXES_MIGRATION,
  PRODUCT_GRAPH_MIGRATION,
  PRODUCT_GRAPH_QUERY_INDEXES_MIGRATION,
  KNOWLEDGE_ENTITY_EVIDENCE_INDEX_MIGRATION,
  UNIFIED_PRODUCT_WIKI_MIGRATION,
  WIKI_GENERATION_CONTROLS_MIGRATION,
  WIKI_DIRECTORY_ASSIGNMENTS_MIGRATION,
  KNOWLEDGE_ACCESS_MIGRATION,
  KNOWLEDGE_OVERVIEW_INDEXES_MIGRATION,
  PRODUCT_IMAGES_MIGRATION,
  VISION_PROVIDER_MIGRATION,
  MEMORY_INTAKE_MIGRATION,
  PROVIDER_CONNECTIONS_MIGRATION,
  PROVIDER_MODELS_MIGRATION,
  PROJECT_MEMORY_MIGRATION,
  WIKI_ARTICLES_MIGRATION,
  WIKI_READ_VISIBILITY_MIGRATION,
  WIKI_SOURCE_OUTLINE_MIGRATION,
  WIKI_RETENTION_MIGRATION,
  PRODUCT_RAG_MIGRATION,
];

const KNOWLEDGE_BUSY_TIMEOUT_MS = parseBoundedNumber(
  process.env.KNOWLEDGE_BUSY_TIMEOUT_MS,
  5_000,
  250,
  30_000,
);
const KNOWLEDGE_MIGRATION_RETRY_LIMIT = parseBoundedNumber(
  process.env.KNOWLEDGE_MIGRATION_RETRY_LIMIT,
  8,
  1,
  20,
);
const KNOWLEDGE_POST_REPAIR_MARKER = "knowledge-post-repair-backfill-v2";
const KNOWLEDGE_MIGRATION_RETRY_BASE_MS = parseBoundedNumber(
  process.env.KNOWLEDGE_MIGRATION_RETRY_BASE_MS,
  100,
  10,
  2_000,
);
const migrationWaitBuffer = new Int32Array(new SharedArrayBuffer(4));

function isSqliteLockError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return (typeof code === "string" && (code === "SQLITE_BUSY" || code.startsWith("SQLITE_BUSY_") || code === "SQLITE_LOCKED" || code.startsWith("SQLITE_LOCKED_")))
    || /(?:database|table) is locked|sqlite_busy|sqlite_locked/i.test(error instanceof Error ? error.message : String(error));
}

function migrationRetryDelay(attempt: number): number {
  return Math.min(2_000, KNOWLEDGE_MIGRATION_RETRY_BASE_MS * (2 ** attempt));
}

function waitForMigrationRetry(attempt: number): void {
  Atomics.wait(migrationWaitBuffer, 0, 0, migrationRetryDelay(attempt));
}

/** Web can also open a migrated rollback-journal file while another process
 * is reading it. Defer the mode change instead of blocking Web on that reader. */
export function enableWebKnowledgeWal(db: Database.Database): void {
  const attempt = (index: number) => {
    if (!db.open || db.memory) return;
    try {
      const timeout = Number(db.pragma("busy_timeout", { simple: true }));
      db.pragma("busy_timeout = 0");
      try {
        if (db.pragma("journal_mode = WAL", { simple: true }) === "wal") return;
      } finally {
        db.pragma(`busy_timeout = ${timeout}`);
      }
    } catch (error) {
      if (!isSqliteLockError(error)) {
        console.warn("Knowledge database could not enable WAL. Continuing in the current journal mode.");
        return;
      }
    }
    if (index + 1 < KNOWLEDGE_MIGRATION_RETRY_LIMIT)
      setTimeout(() => attempt(index + 1), migrationRetryDelay(index)).unref();
    else console.warn("Knowledge database remains in its original journal mode after WAL retries.");
  };
  attempt(0);
}

function withMigrationRetry<T>(operation: () => T): T {
  let attempt = 0;
  for (;;) {
    try { return operation(); }
    catch (error) {
      if (!isSqliteLockError(error) || attempt >= KNOWLEDGE_MIGRATION_RETRY_LIMIT - 1) throw error;
      waitForMigrationRetry(attempt);
      attempt += 1;
    }
  }
}

const DEFAULT_CONSUMER_HEARTBEAT_MS = parseBoundedNumber(
  process.env.KNOWLEDGE_CONSUMER_HEARTBEAT_MS,
  7 * 24 * 60 * 60 * 1000,
  1_000,
  90 * 24 * 60 * 60 * 1000,
);

export { RELAY_DOMAIN_EVENT_TYPES, EventKeyConflictError, type RelayDomainEvent, type RelayDomainEventInput } from "../shared/relay-events.js";

export interface KnowledgeStoreOptions {
  dbPath: string;
  /** Optional explicit app.db path; defaults to DB_PATH or ./data/app.db. */
  appDbPath?: string;
  casebookRoot?: string;
  evidenceRoot?: string;
  clock?: () => Date;
  /** Optional live control-plane grant, evaluated without persisting an ACL. */
  canReadProjectOverride?: (userId: number, projectId: string) => boolean;
  onClose?: () => void;
  /** Open without running schema migrations; used by the offline migrator. */
  skipMigrations?: boolean;
}

export interface KnowledgeOutboxEvent extends RelayDomainEvent { attempts: number; availableAt: string; claimToken: string; }


/**
 * Isolated Knowledge Plane persistence. It deliberately does not open or alter app.db.
 * Consumers use event id checkpoints, making replay safe even after a worker crash.
 */
export class KnowledgeStore {
  readonly db!: Database.Database;
  readonly casebookRoot?: string;
  readonly evidenceRoot?: string;
  private readonly now: () => Date;
  private readonly canReadProjectOverride?: (userId: number, projectId: string) => boolean;
  private readonly onClose?: () => void;

  constructor(options: KnowledgeStoreOptions) {
    const appDbPath = options.appDbPath ?? process.env.DB_PATH ?? "./data/app.db";
    const dbPath = canonicalPath(options.dbPath);
    assertKnowledgeDbIsolated(dbPath, appDbPath);

    let opened: Database.Database | undefined;
    try {
      mkdirSync(dirname(dbPath), { recursive: true });
      opened = new Database(dbPath, { timeout: KNOWLEDGE_BUSY_TIMEOUT_MS });
      opened.pragma(`busy_timeout = ${KNOWLEDGE_BUSY_TIMEOUT_MS}`);
      this.db = opened;
      this.db.pragma("foreign_keys = ON");
      // SQLite otherwise skips DELETE triggers for rows displaced by REPLACE.
      // Wiki snapshots must also invalidate the displaced identity and scope.
      this.db.pragma("recursive_triggers = ON");
      this.casebookRoot = options.casebookRoot;
      this.evidenceRoot = options.evidenceRoot;
      this.now = options.clock ?? (() => new Date());
      this.canReadProjectOverride = options.canReadProjectOverride;
      this.onClose = options.onClose;
      if (!options.skipMigrations) this.migrate();
    } catch (error) {
      // A constructor that throws cannot be closed by its caller. Release the
      // native handle here so migration failures do not leave a Windows file
      // lock that prevents the next recovery attempt.
      try {
        if (opened?.open) opened.close();
      } catch {
        // Preserve the migration/open error as the useful failure.
      }
      throw error;
    }
  }

  private needsLegacyDocumentCheckRepair(): boolean {
    const row = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='knowledge_documents'").get() as { sql?: string } | undefined;
    return /\bCHECK\s*\(\s*kind\s+IN\s*\(\s*"/i.test(String(row?.sql ?? ""));
  }
  private migrationsComplete(): boolean {
    try {
      const hasMigrationTable = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
      if (!hasMigrationTable) return false;
      const applied = new Set((this.db.prepare("SELECT version FROM schema_migrations").all() as Array<{ version: string }>).map((row) => row.version));
      if (![...KNOWLEDGE_MIGRATIONS.map((migration) => migration.version), KNOWLEDGE_POST_REPAIR_MARKER].every((version) => applied.has(version))) return false;
      const pendingScopes = this.db.prepare("SELECT 1 FROM knowledge_documents d WHERE NOT EXISTS (SELECT 1 FROM knowledge_scope_bindings s WHERE s.document_id=d.id) LIMIT 1").get();
      if (pendingScopes) return false;
      const pendingTopics = this.db.prepare("SELECT p.document_family_id,p.version FROM knowledge_documents d JOIN knowledge_product_documents p ON p.id=d.id WHERE d.kind='product_document' AND NOT EXISTS (SELECT 1 FROM knowledge_product_document_bindings b WHERE b.document_id=d.id)").all() as Array<{ document_family_id?: string; version?: string }>;
      for (const row of pendingTopics) {
        const canonicalKey = `product:${String(row.document_family_id ?? "")}`;
        const topic = this.db.prepare("SELECT id FROM knowledge_topics WHERE canonical_key=?").get(canonicalKey) as { id?: string } | undefined;
        if (!topic?.id || !this.db.prepare("SELECT 1 FROM knowledge_product_document_bindings WHERE topic_id=? AND product_version=?").get(topic.id, String(row.version ?? ""))) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  migrate(): void {
    withMigrationRetry(() => {
      if (this.needsLegacyDocumentCheckRepair()) this.repairLegacyDocumentCheckSchema();
      if (this.migrationsComplete()) return;
      this.migrateOnce();
    });
  }

  private migrateOnce(): void {
    // Bootstrap before querying it: migration must work on a brand-new database.
    this.db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
    // Run the legacy table rebuild only when the schema actually needs it.
    if (this.needsLegacyDocumentCheckRepair()) this.repairLegacyDocumentCheckSchema();
    const applied = this.db.prepare("SELECT version FROM schema_migrations WHERE version = ?");
    const insert = this.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)");
    const rebuildsReferencedTable = KNOWLEDGE_MIGRATIONS.some((migration) => migration.requiresForeignKeysOff && !applied.get(migration.version));
    // SQLite ignores foreign_keys changes inside a transaction. A referenced
    // parent-table rebuild must run at top level, with validation before commit.
    if (rebuildsReferencedTable && this.db.inTransaction) throw new Error("Knowledge parent-table migrations require a top-level transaction");
    const foreignKeysEnabled = this.db.pragma("foreign_keys", { simple: true }) === 1;
    const run = this.db.transaction(() => {
      for (const migration of KNOWLEDGE_MIGRATIONS) {
        if (applied.get(migration.version)) continue;
        try { this.db.exec(migration.sql); }
        catch (error) {
          // SQLite has no ADD COLUMN IF NOT EXISTS; tolerate a column that was
          // applied before a crash but whose migration marker was not written.
          if (migration.version === "003-event-project-identity" && /duplicate column name/i.test(String(error))) {
            // already applied before the marker was committed
          } else if (migration.version === "005-event-reliability" && /duplicate column name/i.test(String(error))) {
            // 005 may have crashed after adding event_key but before its other
            // DDL completed. Do not recreate the unique index here: 007 first
            // normalizes and dead-letters historical duplicate keys.
            this.db.exec("CREATE TABLE IF NOT EXISTS knowledge_outbox_claims (event_id TEXT NOT NULL REFERENCES relay_domain_events(id), consumer_name TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, available_at TEXT NOT NULL, claimed_until TEXT, claimed_by TEXT, last_error TEXT, consumed_at TEXT, PRIMARY KEY(event_id, consumer_name)); CREATE INDEX IF NOT EXISTS idx_knowledge_outbox_claims_ready ON knowledge_outbox_claims(consumer_name, available_at, claimed_until);");
          } else if (migration.version === "006-event-actor" && /duplicate column name/i.test(String(error))) {
            // column was applied before migration marker commit
          } else if (migration.version === "014-deterministic-compiler" && /duplicate column name/i.test(String(error))) {
            // A crash after one ALTER TABLE statement is safe to resume; the
            // additive repair below ensures the remaining columns/tables exist.
          } else if (migration.version === "016-product-document-governance" && /duplicate column name/i.test(String(error))) {
            // Product document governance is additive; the repair pass below
            // completes columns left behind by an interrupted migration.
          } else if (migration.version === "017-product-document-operations" && /duplicate column name/i.test(String(error))) {
            // Product operation metadata is additive; the repair pass below
            // completes columns/tables left behind by an interrupted migration.
          } else if (migration.version === "018-evidence-metadata" && /duplicate column name/i.test(String(error))) {
            // Evidence scope metadata is additive; the repair pass below
            // completes the index when a process stopped after the ALTER.
          } else if (migration.version === "019-human-display-projection" && /duplicate column name/i.test(String(error))) {
            // Display projections are additive; the repair pass below fills
            // columns left behind by an interrupted migration.
          } else if (migration.version === "023-business-context" && /duplicate column name/i.test(String(error))) {
            // One or both additive context columns may have been applied before
            // a process stopped and the migration marker was written.
          } else if (migration.version === "028-product-revisions" && /duplicate column name/i.test(String(error))) {
            // The revision_id column may have been added before a crash; the
            // repair pass below completes the table and index.
          } else if (migration.version === "034-provider-runtime" && /duplicate column name/i.test(String(error))) {
            // Runtime policy columns may have been added before a crash; the
            // repair below completes the reindex jobs table and index.
            this.db.exec(PROVIDER_RUNTIME_MIGRATION_RECOVERY_SQL);
          } else if (migration.version === "035-weknora-ingest-identity" && /no such column/i.test(String(error))) {
            // The identity_hash column is ensured by the additive repair pass
            // below; the 035 indexes are (re)applied after it runs.
          } else if (migration.version === "036-candidate-insight-review" && /duplicate column name/i.test(String(error))) {
            // Candidate Insight review columns are additive; the repair pass
            // below completes columns and tables left behind by a crash.
          } else throw error;
        }
        insert.run(migration.version, this.now().toISOString());
      }
      if (rebuildsReferencedTable) {
        const violations = this.db.pragma("foreign_key_check") as unknown[];
        if (violations.length) throw new Error(`Knowledge migration foreign key validation failed (${violations.length} violations)`);
      }
    });
    try {
      if (rebuildsReferencedTable) {
        this.db.pragma("foreign_keys = OFF");
        if (this.db.pragma("foreign_keys", { simple: true }) !== 0) throw new Error("Knowledge migration could not suspend foreign key enforcement");
      }
      // Acquire the writer lock before inspecting migration markers so two
      // startup processes cannot both attempt the same parent-table rebuild.
      run.immediate();
    } finally {
      if (rebuildsReferencedTable && foreignKeysEnabled) this.db.pragma("foreign_keys = ON");
    }
    let postRepairTransaction = false;
    try {
      // Keep additive repairs and legacy backfills under the same writer lock.
      // A second opener therefore observes either the complete migration or
      // the pre-repair state and can safely retry the whole operation.
      this.db.exec("BEGIN IMMEDIATE");
      postRepairTransaction = true;
      // Databases created by the early P01 preview may already carry the
      // 002-domain marker but not the type projections introduced later. Make
      // this additive repair safe and idempotent without rewriting user data.
      // Increment this marker for a new one-time repair generation; old
      // generations remain evidence that their repair completed.
      const postRepairMarker = KNOWLEDGE_POST_REPAIR_MARKER;
      const postRepairNeeded = !this.db.prepare("SELECT 1 FROM schema_migrations WHERE version = ?").get(postRepairMarker);
      if (postRepairNeeded) {
      const requiredTables = ["knowledge_cases", "knowledge_patterns", "knowledge_playbooks", "knowledge_candidates", "knowledge_chunks", "knowledge_candidate_cards", "knowledge_scope_bindings", "knowledge_entity_evidence", "knowledge_ingest_runs", "knowledge_evidence_acl", "knowledge_observations", "knowledge_confirmed_memories", "knowledge_product_documents", "knowledge_product_document_items", "knowledge_product_document_revisions", "knowledge_topics", "knowledge_product_document_bindings", "knowledge_artifact_sets", "knowledge_artifacts", "knowledge_source_baselines", "knowledge_source_files", "knowledge_project_snapshots", "knowledge_project_snapshot_files", "knowledge_source_chunks", "knowledge_source_chunks_fts", "knowledge_artifact_publications", "knowledge_ingest_jobs", "knowledge_product_revisions", "knowledge_product_graph_entities", "knowledge_product_graph_relations"];
      const missingTable = requiredTables.some((name) => !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
      if (missingTable) this.db.exec(KNOWLEDGE_DOMAIN_MIGRATION.sql);
      if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge_product_graph_entities'").get() || !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge_product_graph_relations'").get() || !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_product_graph_entities_scope'").get() || !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_product_graph_relations_scope'").get()) this.db.exec(PRODUCT_GRAPH_MIGRATION.sql);
    const columns: Record<string, Array<[string, string]>> = {
      knowledge_cases: [["status", "TEXT NOT NULL DEFAULT 'draft'"], ["samplemanager_version", "TEXT"], ["solution", "TEXT"], ["module", "TEXT"], ["environment", "TEXT"], ["source_candidate_id", "TEXT"], ["event_id", "TEXT"], ["business_context_json", "TEXT"]],
      knowledge_patterns: [["status", "TEXT NOT NULL DEFAULT 'draft'"], ["samplemanager_version", "TEXT"], ["solution", "TEXT"], ["module", "TEXT"], ["environment", "TEXT"]],
      knowledge_playbooks: [["status", "TEXT NOT NULL DEFAULT 'draft'"], ["samplemanager_version", "TEXT"], ["solution", "TEXT"], ["module", "TEXT"], ["environment", "TEXT"]],
      knowledge_candidates: [["status", "TEXT NOT NULL DEFAULT 'draft'"], ["reviewed_by", "INTEGER"], ["verified_at", "TEXT"], ["samplemanager_version", "TEXT"], ["solution", "TEXT"], ["module", "TEXT"], ["environment", "TEXT"], ["source_observation_id", "TEXT"]],
      knowledge_relations: [["project_id", "TEXT"], ["samplemanager_version", "TEXT"], ["solution", "TEXT"], ["module", "TEXT"], ["environment", "TEXT"], ["source_sha256", "TEXT"]],
      knowledge_candidate_cards: [["event_class", "TEXT"], ["capture_reason", "TEXT"], ["impact", "TEXT"], ["business_context_json", "TEXT"], ["record_type", "TEXT NOT NULL DEFAULT 'candidate'"], ["display_title", "TEXT"], ["display_summary", "TEXT"], ["unknowns_json", "TEXT NOT NULL DEFAULT '[]'"], ["next_action", "TEXT"], ["capture_reason_text", "TEXT"], ["human_status", "TEXT"], ["provenance_json", "TEXT NOT NULL DEFAULT '{}'"]],
      knowledge_observations: [["record_type", "TEXT NOT NULL DEFAULT 'observation'"], ["display_title", "TEXT"], ["display_summary", "TEXT"], ["unknowns_json", "TEXT NOT NULL DEFAULT '[]'"], ["next_action", "TEXT"], ["human_status", "TEXT"], ["provenance_json", "TEXT NOT NULL DEFAULT '{}'"]],
      knowledge_product_documents: [["metadata_json", "TEXT NOT NULL DEFAULT '{}'"], ["diff_review_status", "TEXT NOT NULL DEFAULT 'not_reviewed'"], ["diff_reviewed_by", "INTEGER"], ["diff_reviewed_at", "TEXT"]],
      knowledge_ingest_runs: [["operation_idempotency_key", "TEXT"], ["batch_metadata_json", "TEXT NOT NULL DEFAULT '{}'"], ["source_root", "TEXT"], ["source_commit", "TEXT"], ["source_sha256", "TEXT"]],
      knowledge_evidence: [["environment", "TEXT"]],
      knowledge_weknora_documents: [["identity_hash", "TEXT"], ["failure_code", "TEXT"], ["failure_message", "TEXT"], ["attempt_count", "INTEGER NOT NULL DEFAULT 0"]],
      knowledge_candidate_insights: [["confirmed_facts_json", "TEXT NOT NULL DEFAULT '[]'"], ["observed_behavior_json", "TEXT NOT NULL DEFAULT '[]'"], ["hypothesis", "TEXT"], ["reusable_statement_json", "TEXT"], ["fallback_reason", "TEXT"], ["reviewed_by", "INTEGER"], ["reviewed_at", "TEXT"], ["review_reason", "TEXT"], ["promotion_json", "TEXT"]],
    };
    for (const [table, definitions] of Object.entries(columns)) {
      const present = new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name));
      for (const [name, definition] of definitions) if (!present.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
    // The 035 identity indexes depend on repair-added columns; apply them here
    // (idempotent) so fresh and recovered databases converge.
    this.db.exec(WEKNORA_INGEST_IDENTITY_MIGRATION.sql);
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_weknora_documents_identity ON knowledge_weknora_documents(identity_hash)");
    this.db.exec(`CREATE TABLE IF NOT EXISTS knowledge_observations (
      id TEXT PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, project_id TEXT, event_class TEXT NOT NULL,
      capture_reason TEXT NOT NULL, problem_statement TEXT, facts_json TEXT NOT NULL DEFAULT '[]',
      evidence_refs_json TEXT NOT NULL DEFAULT '[]', source_locator TEXT NOT NULL, source_sha256 TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS idx_knowledge_observations_project ON knowledge_observations(project_id, created_at);`);
    this.db.exec(PARSER_SCOPED_PRODUCT_REVISIONS_SCHEMA);
    this.db.exec(`CREATE TABLE IF NOT EXISTS knowledge_candidate_insight_reviews (
      id TEXT PRIMARY KEY, insight_id TEXT NOT NULL REFERENCES knowledge_candidate_insights(id) ON DELETE CASCADE,
      reviewer_id INTEGER NOT NULL, action TEXT NOT NULL, reason TEXT NOT NULL,
      before_json TEXT NOT NULL, after_json TEXT NOT NULL, created_at TEXT NOT NULL,
      CHECK(action IN ('confirm','edit','reject','promote'))
    ); CREATE INDEX IF NOT EXISTS idx_candidate_insight_reviews_insight ON knowledge_candidate_insight_reviews(insight_id, created_at);
    CREATE TABLE IF NOT EXISTS knowledge_candidate_insight_jobs (
      id TEXT PRIMARY KEY, work_session_id TEXT NOT NULL REFERENCES knowledge_work_sessions(id) ON DELETE CASCADE,
      actor_id INTEGER NOT NULL, evidence_refs_json TEXT NOT NULL DEFAULT '[]', context_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'queued', insight_id TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, CHECK(status IN ('queued','done','failed'))
    ); CREATE INDEX IF NOT EXISTS idx_candidate_insight_jobs_queue ON knowledge_candidate_insight_jobs(status, created_at);`);
    const productColumns = new Set((this.db.prepare("PRAGMA table_info(knowledge_product_documents)").all() as Array<{ name: string }>).map((column) => column.name));
    if (!productColumns.has("revision_id")) this.db.exec("ALTER TABLE knowledge_product_documents ADD COLUMN revision_id TEXT");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_product_documents_revision ON knowledge_product_documents(revision_id)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_knowledge_evidence_environment ON knowledge_evidence(environment, created_at);");
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_ingest_idempotency
      ON knowledge_ingest_runs(operation_idempotency_key)
      WHERE operation_idempotency_key IS NOT NULL;
      CREATE TABLE IF NOT EXISTS knowledge_product_document_items (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES knowledge_ingest_runs(id) ON DELETE CASCADE,
        relative_path TEXT NOT NULL, document_id TEXT REFERENCES knowledge_documents(id) ON DELETE SET NULL,
        status TEXT NOT NULL, source_sha256 TEXT, metadata_json TEXT NOT NULL DEFAULT '{}', warning TEXT, error TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(run_id, relative_path),
        CHECK(status IN ('queued','running','imported','updated','unchanged','deprecated','failed','warning'))
      );
      CREATE INDEX IF NOT EXISTS idx_product_document_items_run ON knowledge_product_document_items(run_id, status, relative_path);
      CREATE TABLE IF NOT EXISTS knowledge_product_document_revisions (
        id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
        against_document_id TEXT NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
        report_json TEXT NOT NULL, review_status TEXT NOT NULL DEFAULT 'not_reviewed', reviewed_by INTEGER,
        reviewed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(document_id, against_document_id), CHECK(review_status IN ('not_reviewed','accepted','rejected','needs_review'))
      );
      CREATE INDEX IF NOT EXISTS idx_product_document_revisions_review ON knowledge_product_document_revisions(review_status, updated_at);`);
    // Legacy databases may contain product-document rows whose canonical
    // document rows were removed or never committed.  Backfill only rows
    // whose parent document still exists; otherwise the binding insert
    // violates the foreign key and prevents every ingest worker from
    // starting.  The cleanup is deliberately limited to orphaned legacy
    // product rows and does not delete user documents.
    this.db.exec(`
      DELETE FROM knowledge_product_documents
      WHERE id NOT IN (SELECT id FROM knowledge_documents);
    `);
      }
      this.backfillDefaultScopes();
      this.backfillProductTopics();
      if (postRepairNeeded) insert.run(postRepairMarker, this.now().toISOString());
      this.db.exec("COMMIT");
      postRepairTransaction = false;
    } finally {
      if (postRepairTransaction && this.db.inTransaction) this.db.exec("ROLLBACK");
    }

  }

  /**
   * Older SQLite builds accepted double-quoted enum literals in the
   * knowledge_documents CHECK constraints and stored that SQL verbatim in
   * sqlite_master. Newer better-sqlite3 builds reject those literals while
   * reparsing the schema for an ALTER TABLE, which prevents later migrations
   * from starting. Rebuild only this legacy table with equivalent constraints;
   * rows, indexes and triggers are retained and the operation is idempotent.
   */
  private repairLegacyDocumentCheckSchema(): void {
    const foreignKeysEnabled = this.db.pragma("foreign_keys", { simple: true }) === 1;
    if (foreignKeysEnabled) this.db.pragma("foreign_keys = OFF");
    try {
      const repair = this.db.transaction(() => {
        const row = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='knowledge_documents'").get() as { sql?: string } | undefined;
        const sql = String(row?.sql ?? "");
        if (!/CHECK\s*\(\s*kind\s+IN\s*\(\s*\"candidate\"/i.test(sql)) return;
        const columns = ["id", "kind", "title", "body", "lifecycle", "project_id", "project_name_snapshot", "samplemanager_version", "solution", "module", "environment", "source_locator", "source_commit", "source_sha256", "created_at", "updated_at"];
        const indexesAndTriggers = this.db.prepare("SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL AND ((type='index' AND tbl_name='knowledge_documents') OR (type='trigger' AND tbl_name='knowledge_documents'))").all() as Array<{ type: string; name: string; sql: string }>;
        this.db.exec("DROP TABLE IF EXISTS knowledge_documents_legacy_repair");
        this.db.exec(`CREATE TABLE knowledge_documents_legacy_repair (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
          lifecycle TEXT NOT NULL, project_id TEXT, project_name_snapshot TEXT,
          samplemanager_version TEXT, solution TEXT, module TEXT, environment TEXT,
          source_locator TEXT NOT NULL, source_commit TEXT, source_sha256 TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          CHECK(kind IN ('candidate','case','pattern','playbook','product_document','fact','evidence','relation')),
          CHECK(lifecycle IN ('draft','reproduced','verified','approved','deprecated'))
        )`);
        const quoted = columns.map((column) => `"${column}"`).join(",");
        this.db.exec(`INSERT INTO knowledge_documents_legacy_repair (${quoted}) SELECT ${quoted} FROM knowledge_documents`);
        this.db.exec("DROP TABLE knowledge_documents; ALTER TABLE knowledge_documents_legacy_repair RENAME TO knowledge_documents");
        for (const item of indexesAndTriggers) this.db.exec(item.sql);
      });
      repair.immediate();
    } finally {
      if (foreignKeysEnabled) this.db.pragma("foreign_keys = ON");
    }
  }

  private backfillProductTopics(): void {
    const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 24);
    const now = this.now().toISOString();
    const rows = this.db.prepare(`SELECT d.id,d.title,d.project_name_snapshot,d.samplemanager_version,p.document_family_id,p.source_path
      FROM knowledge_documents d JOIN knowledge_product_documents p ON p.id=d.id
      WHERE d.kind='product_document'
        AND NOT EXISTS (SELECT 1 FROM knowledge_product_document_bindings b WHERE b.document_id=d.id)`).all() as Array<Record<string, unknown>>;
    const topic = this.db.prepare(`INSERT INTO knowledge_topics(id,canonical_key,canonical_title,kind,domain,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(canonical_key) DO NOTHING`);
    const bind = this.db.prepare(`INSERT OR IGNORE INTO knowledge_product_document_bindings
      (id,topic_id,document_id,product,product_version,source_path,match_method,match_confidence,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    this.db.transaction(() => rows.forEach((row) => {
      const family = String(row.document_family_id ?? row.id);
      const topicId = `topic-${hash(family)}`;
      topic.run(topicId, `product:${family}`, String(row.title ?? family), "product_document", "product", now, now);
      // Resolve the persisted topic id after the canonical-key upsert: an
      // existing legacy row can own the canonical key under a different id,
      // and binding to the proposed id would violate the topic foreign key.
      const persistedTopic = this.db.prepare("SELECT id FROM knowledge_topics WHERE canonical_key = ?").get(`product:${family}`) as { id?: string } | undefined;
      const bindingTopicId = String(persistedTopic?.id ?? topicId);
      // A legacy database can be repaired while another process is importing.
      // Re-check the parent before binding so migration remains safe under
      // partially recovered data and never aborts the whole worker.
      const parent = this.db.prepare("SELECT 1 FROM knowledge_documents WHERE id=?").get(String(row.id));
      if (parent) bind.run(`binding-${hash(`${bindingTopicId}\0${row.samplemanager_version}\0${row.id}`)}`, bindingTopicId, String(row.id), row.project_name_snapshot ?? null, String(row.samplemanager_version ?? ""), String(row.source_path ?? ""), "family_id", 1, "active", now, now);
    }))();
  }

  private backfillDefaultScopes(): void {
    const insert = this.db.prepare(`INSERT OR IGNORE INTO knowledge_scope_bindings
      (id,document_id,scope_type,scope_key,visibility,source_project_id,source_case_id,source_deployment_id,redaction_status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    const now = this.now().toISOString();
    const rows = this.db.prepare("SELECT id,project_id,created_at,updated_at FROM knowledge_documents WHERE NOT EXISTS (SELECT 1 FROM knowledge_scope_bindings s WHERE s.document_id = knowledge_documents.id)").all() as Array<Record<string, unknown>>;
    this.db.transaction(() => rows.forEach((row) => {
      const projectId = row.project_id === null || row.project_id === undefined ? "" : String(row.project_id);
      insert.run(`scope-${String(row.id)}`, String(row.id), "project", projectId, projectId ? "project" : "private", projectId || null, null, null, "unknown", String(row.created_at ?? now), String(row.updated_at ?? now));
    }))();
  }

  append(event: RelayDomainEventInput): void {
    const now = this.now().toISOString();
    const write = this.db.transaction(() => {
      const eventKey = relayEventKey(event);
      if (!eventKey) throw new Error("Knowledge events require eventKey or jobId/deploymentId for deterministic idempotency");
      const sameId = this.db.prepare("SELECT id,type,project_id,project_name_snapshot,job_id,deployment_id,actor_id,event_key,occurred_at,payload_json FROM relay_domain_events WHERE id = ?").get(event.id) as Record<string, unknown> | undefined;
      if (sameId) {
        const sameContent = String(sameId.event_key ?? "") === eventKey
          && String(sameId.type) === event.type
          && (sameId.project_id ?? null) === (event.projectId ?? null)
          && (sameId.project_name_snapshot ?? null) === (event.projectNameSnapshot ?? null)
          && (sameId.job_id ?? null) === (event.jobId ?? null)
          && (sameId.deployment_id ?? null) === (event.deploymentId ?? null)
          && (sameId.actor_id ?? null) === (event.actorId ?? null)
          && String(sameId.occurred_at) === event.occurredAt
          && canonicalJson(JSON.parse(String(sameId.payload_json))) === canonicalJson(event.payload);
        if (!sameContent) throw new EventKeyConflictError(eventKey, String(sameId.id));
        this.db.prepare("INSERT OR IGNORE INTO knowledge_outbox(event_id, available_at) VALUES (?, ?)").run(String(sameId.id), now);
        return;
      }
      const existing = this.db.prepare("SELECT id,type,project_id,job_id,deployment_id,actor_id FROM relay_domain_events WHERE event_key = ?").get(eventKey) as Record<string, unknown> | undefined;
      if (existing) {
        const same = String(existing.type) === event.type
          && (existing.project_id ?? null) === (event.projectId ?? null)
          && (existing.job_id ?? null) === (event.jobId ?? null)
          && (existing.deployment_id ?? null) === (event.deploymentId ?? null)
          && (existing.actor_id ?? null) === (event.actorId ?? null);
        const stored = this.db.prepare("SELECT occurred_at,payload_json,project_name_snapshot FROM relay_domain_events WHERE id = ?").get(String(existing.id)) as Record<string, unknown>;
        const sameImmutableContent = same
          && String(stored.occurred_at) === event.occurredAt
          && (stored.project_name_snapshot ?? null) === (event.projectNameSnapshot ?? null)
          && canonicalJson(JSON.parse(String(stored.payload_json))) === canonicalJson(event.payload);
        if (!sameImmutableContent) throw new EventKeyConflictError(eventKey, String(existing.id));
        this.db.prepare("INSERT OR IGNORE INTO knowledge_outbox(event_id, available_at) VALUES (?, ?)").run(String(existing.id), now);
        return;
      }
      const result = this.db.prepare(`INSERT OR IGNORE INTO relay_domain_events
        (id,type,occurred_at,project_id,project_name_snapshot,job_id,deployment_id,payload_json,event_key,actor_id) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(event.id, event.type, event.occurredAt, event.projectId ?? null, event.projectNameSnapshot ?? null, event.jobId ?? null, event.deploymentId ?? null, JSON.stringify(event.payload), eventKey, event.actorId ?? null);
      const canonical = result.changes ? event.id : (this.db.prepare("SELECT id FROM relay_domain_events WHERE event_key = ?").get(eventKey) as { id?: string } | undefined)?.id;
      if (canonical) this.db.prepare("INSERT OR IGNORE INTO knowledge_outbox(event_id, available_at) VALUES (?, ?)").run(canonical, now);
    });
    write();
  }

  claim(consumerName: string, limit = 20, leaseMs = 30000): KnowledgeOutboxEvent[] {
    const now = this.now(); const nowIso = now.toISOString(); const claimedUntil = new Date(now.getTime() + Math.max(1000, Math.min(leaseMs, 300000))).toISOString(); const claimedBy = randomUUID();
    const tx = this.db.transaction(() => {
      this.heartbeatConsumer(consumerName);
      this.db.prepare(`INSERT OR IGNORE INTO knowledge_outbox_claims(event_id, consumer_name, available_at) SELECT o.event_id, ?, o.available_at FROM knowledge_outbox o JOIN relay_domain_events e ON e.id = o.event_id LEFT JOIN knowledge_consumer_checkpoint c ON c.event_id = o.event_id AND c.consumer_name = ? WHERE c.event_id IS NULL AND length(trim(e.event_key)) > 0`).run(consumerName, consumerName);
      this.db.prepare(`UPDATE knowledge_outbox_claims SET claimed_until = ?, claimed_by = ? WHERE consumer_name = ? AND consumed_at IS NULL AND available_at <= ? AND (claimed_until IS NULL OR claimed_until <= ?) AND event_id IN (SELECT event_id FROM knowledge_outbox_claims c JOIN relay_domain_events e ON e.id = c.event_id WHERE c.consumer_name = ? AND c.consumed_at IS NULL AND c.available_at <= ? AND (c.claimed_until IS NULL OR c.claimed_until <= ?) AND length(trim(e.event_key)) > 0 LIMIT ?)`).run(claimedUntil, claimedBy, consumerName, nowIso, nowIso, consumerName, nowIso, nowIso, Math.max(1, Math.min(limit, 100)));
      return this.db.prepare(`SELECT e.*, c.attempts, c.available_at, c.claimed_by FROM knowledge_outbox_claims c JOIN relay_domain_events e ON e.id = c.event_id WHERE c.consumer_name = ? AND c.claimed_by = ? AND length(trim(e.event_key)) > 0 ORDER BY e.occurred_at`).all(consumerName, claimedBy) as Array<Record<string, unknown>>;
    });
    const rows = tx();
    return rows.map((row) => ({
      id: String(row.id), type: row.type as RelayDomainEvent["type"], occurredAt: String(row.occurred_at),
      projectId: row.project_id ? String(row.project_id) : undefined, projectNameSnapshot: row.project_name_snapshot ? String(row.project_name_snapshot) : undefined, jobId: row.job_id ? String(row.job_id) : undefined,
      deploymentId: row.deployment_id ? String(row.deployment_id) : undefined, eventKey: String(row.event_key), actorId: row.actor_id === null || row.actor_id === undefined ? undefined : Number(row.actor_id), payload: JSON.parse(String(row.payload_json)),
      attempts: Number(row.attempts), availableAt: String(row.available_at), claimToken: String(row.claimed_by),
    }));
  }

  acknowledge(consumerName: string, eventId: string, claimToken?: string): void {
    const now = this.now().toISOString();
    const done = this.db.transaction(() => {
      const result = this.db.prepare("UPDATE knowledge_outbox_claims SET consumed_at = ?, claimed_until = NULL WHERE consumer_name = ? AND event_id = ? AND claimed_by = ? AND claimed_until > ? AND consumed_at IS NULL").run(now, consumerName, eventId, claimToken ?? "", now);
      if (result.changes !== 1) throw new Error("Knowledge outbox claim is no longer owned");
      this.db.prepare("INSERT OR IGNORE INTO knowledge_consumer_checkpoint(consumer_name,event_id,consumed_at) VALUES (?,?,?)").run(consumerName, eventId, now);
      this.heartbeatConsumer(consumerName);
    });
    done();
  }

  fail(eventId: string, error: unknown, retryAfterMs = 1000, consumerName?: string, claimToken?: string): void {
    // Ownership is mandatory: without the consumer name and claim token any
    // caller could mutate another consumer's retry state.
    if (!consumerName || !claimToken) throw new Error("Knowledge outbox fail() requires consumerName and claimToken");
    const message = error instanceof Error ? error.message : String(error); const availableAt = new Date(this.now().getTime() + retryAfterMs).toISOString();
    const result = this.db.prepare("UPDATE knowledge_outbox_claims SET attempts = attempts + 1, last_error = ?, available_at = ?, claimed_until = NULL, claimed_by = NULL WHERE event_id = ? AND consumer_name = ? AND claimed_by = ? AND claimed_until > ? AND consumed_at IS NULL").run(message, availableAt, eventId, consumerName, claimToken, this.now().toISOString());
    if (result.changes !== 1) throw new Error("Knowledge outbox claim is no longer owned");
    this.heartbeatConsumer(consumerName);
  }

  /** Mark a consumer active. Retention ignores consumers after this lease expires. */
  heartbeatConsumer(consumerName: string, ttlMs = DEFAULT_CONSUMER_HEARTBEAT_MS): void {
    const name = consumerName.trim();
    if (!name) throw new Error("Knowledge consumer name is required");
    const effectiveTtlMs = parseBoundedNumber(String(ttlMs), DEFAULT_CONSUMER_HEARTBEAT_MS, 1_000, 90 * 24 * 60 * 60 * 1000);
    const now = this.now();
    this.db.prepare(`INSERT INTO knowledge_consumer_registry(consumer_name,last_seen_at,active_until) VALUES (?,?,?)
      ON CONFLICT(consumer_name) DO UPDATE SET last_seen_at=excluded.last_seen_at, active_until=excluded.active_until`)
      .run(name, now.toISOString(), new Date(now.getTime() + effectiveTtlMs).toISOString());
  }

  consumerBacklog(consumerName: string): { count: number; oldestAvailableAt?: string } {
    const row = this.db.prepare(`SELECT COUNT(*) AS count, MIN(available_at) AS oldestAvailableAt
      FROM knowledge_outbox_claims WHERE consumer_name = ? AND consumed_at IS NULL`).get(consumerName) as { count: number; oldestAvailableAt?: string };
    return { count: Number(row.count), oldestAvailableAt: row.oldestAvailableAt ?? undefined };
  }

  /** Re-queue immutable historical events for a controlled capture replay. */
  replayCaptureEvents(options: { eventIds?: string[]; projectId?: string; allowedProjectIds?:string[]; type?: string; from?: string; to?: string; limit?: number; dryRun?: boolean } = {}): { matched: number; queued: number; eventIds: string[] } {
    const where: string[] = ["length(trim(event_key)) > 0"];
    const params: unknown[] = [];
    if (options.eventIds?.length) { where.push(`id IN (${options.eventIds.map(() => "?").join(",")})`); params.push(...options.eventIds); }
    if (options.projectId) { where.push("project_id = ?"); params.push(options.projectId); }
    if (options.allowedProjectIds) { where.push("project_id IN (SELECT value FROM json_each(?))"); params.push(JSON.stringify(options.allowedProjectIds)); }
    if (options.type) { where.push("type = ?"); params.push(options.type); }
    if (options.from) { where.push("occurred_at >= ?"); params.push(options.from); }
    if (options.to) { where.push("occurred_at <= ?"); params.push(options.to); }
    const limit = Math.max(1, Math.min(options.limit ?? 500, 5000));
    const rows = this.db.prepare(`SELECT id FROM relay_domain_events WHERE ${where.join(" AND ")} ORDER BY occurred_at ASC LIMIT ?`).all(...params, limit) as Array<{ id: string }>;
    if (options.dryRun) return { matched: rows.length, queued: 0, eventIds: rows.map((row) => row.id) };
    const now = this.now().toISOString();
    const queue = this.db.transaction(() => {
      let queued = 0;
      for (const row of rows) {
        this.db.prepare("DELETE FROM knowledge_consumer_checkpoint WHERE event_id = ? AND consumer_name = 'knowledge-capture'").run(row.id);
        this.db.prepare("DELETE FROM knowledge_outbox_claims WHERE event_id = ? AND consumer_name = 'knowledge-capture'").run(row.id);
        queued += Number(this.db.prepare("INSERT OR IGNORE INTO knowledge_outbox(event_id, available_at) VALUES (?, ?)").run(row.id, now).changes);
      }
      return queued;
    });
    return { matched: rows.length, queued: queue(), eventIds: rows.map((row) => row.id) };
  }

  /** Remove acknowledged delivery metadata older than the replay retention window. */
  pruneOutbox(retentionMs = 30 * 24 * 60 * 60 * 1000, consumers = ["knowledge-capture"]): { outbox: number; claims: number; checkpoints: number } {
    const effectiveRetentionMs = parseBoundedNumber(String(retentionMs), 30 * 24 * 60 * 60 * 1000, 60_000, 10 * 365 * 24 * 60 * 60 * 1000);
    const cutoff = new Date(this.now().getTime() - effectiveRetentionMs).toISOString();
    const requestedConsumers = [...new Set(consumers.map((consumer) => consumer.trim()).filter(Boolean))];
    if (requestedConsumers.length === 0) return { outbox: 0, claims: 0, checkpoints: 0 };

    return this.db.transaction(() => {
      const eligible = this.db.prepare("SELECT o.event_id FROM knowledge_outbox o WHERE o.available_at < ?").all(cutoff) as Array<{ event_id: string }>;
      const checkpointExists = this.db.prepare("SELECT 1 FROM knowledge_consumer_checkpoint WHERE consumer_name = ? AND event_id = ?");
      const activeRegisteredConsumers = new Set(
        (this.db.prepare("SELECT consumer_name FROM knowledge_consumer_registry WHERE active_until > ?").all(this.now().toISOString()) as Array<{ consumer_name: string }>)
          .map((row) => row.consumer_name),
      );
      const deleteExpiredRegistrations = this.db.prepare("DELETE FROM knowledge_consumer_registry WHERE active_until <= ?");
      const deleteClaim = this.db.prepare("DELETE FROM knowledge_outbox_claims WHERE event_id = ? AND consumer_name = ?");
      const deleteAllClaims = this.db.prepare("DELETE FROM knowledge_outbox_claims WHERE event_id = ?");
      const deleteAllCheckpoints = this.db.prepare("DELETE FROM knowledge_consumer_checkpoint WHERE event_id = ?");
      const deleteOutbox = this.db.prepare("DELETE FROM knowledge_outbox WHERE event_id = ?");
      let claims = 0, checkpoints = 0, outbox = 0;
      deleteExpiredRegistrations.run(this.now().toISOString());
      for (const row of eligible) {
        // Configured consumers are explicitly active. Dynamic consumers must
        // renew their heartbeat; a permanently stopped consumer cannot retain
        // outbox rows indefinitely merely because it claimed once long ago.
        const activeConsumers = [...new Set([...requestedConsumers, ...activeRegisteredConsumers])];
        const allActiveConsumersCompleted = activeConsumers.every((consumer) => Boolean(checkpointExists.get(consumer, row.event_id)));

        if (allActiveConsumersCompleted) {
          // Once every known/configured consumer has checkpointed, remove all
          // delivery metadata and the outbox row atomically.
          claims += Number(deleteAllClaims.run(row.event_id).changes);
          checkpoints += Number(deleteAllCheckpoints.run(row.event_id).changes);
          outbox += Number(deleteOutbox.run(row.event_id).changes);
          continue;
        }

        // Keep the outbox row and every incomplete consumer claim. A completed
        // consumer's checkpoint must remain while another consumer is pending;
        // otherwise claim() would legitimately recreate the completed delivery.
        // Its consumed claim can be discarded independently to reduce metadata.
        for (const consumer of requestedConsumers) {
          if (!checkpointExists.get(consumer, row.event_id)) continue;
          claims += Number(deleteClaim.run(row.event_id, consumer).changes);
        }
      }
      return { outbox, claims, checkpoints };
    })();
  }

  upsertDocument(document: KnowledgeDocument): KnowledgeDocument {
    if (!(KNOWLEDGE_LIFECYCLE as readonly string[]).includes(document.lifecycle)) {
      throw new Error(`Invalid knowledge lifecycle: ${String(document.lifecycle)}`);
    }
    const existing = this.db.prepare("SELECT kind,lifecycle FROM knowledge_documents WHERE id = ?").get(document.id) as { kind?: KnowledgeDocument["kind"]; lifecycle?: KnowledgeLifecycle } | undefined;
    if (existing?.kind && existing.kind !== document.kind) {
      throw new Error(`Knowledge document kind is immutable: ${existing.kind} -> ${document.kind}`);
    }
    if (existing && existing.lifecycle !== document.lifecycle) assertLifecycleTransition(existing.lifecycle!, document.lifecycle);
    this.db.prepare(`INSERT INTO knowledge_documents (id,kind,title,body,lifecycle,project_id,project_name_snapshot,samplemanager_version,solution,module,environment,source_locator,source_commit,source_sha256,created_at,updated_at)
      VALUES (@id,@kind,@title,@body,@lifecycle,@projectId,@projectNameSnapshot,@sampleManagerVersion,@solution,@module,@environment,@locator,@commit,@sha256,@createdAt,@updatedAt)
      ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,title=excluded.title,body=excluded.body,lifecycle=excluded.lifecycle,project_id=excluded.project_id,project_name_snapshot=excluded.project_name_snapshot,samplemanager_version=excluded.samplemanager_version,solution=excluded.solution,module=excluded.module,environment=excluded.environment,source_locator=excluded.source_locator,source_commit=excluded.source_commit,source_sha256=excluded.source_sha256,updated_at=excluded.updated_at`)
      .run({
        id: document.id,
        kind: document.kind,
        title: document.title,
        body: document.body,
        lifecycle: document.lifecycle,
        // better-sqlite3 throws on absent named parameters; optional scope
        // fields must bind as NULL rather than being omitted.
        projectId: document.projectId ?? null,
        projectNameSnapshot: document.projectNameSnapshot ?? null,
        sampleManagerVersion: document.sampleManagerVersion ?? null,
        solution: document.solution ?? null,
        module: document.module ?? null,
        environment: document.environment ?? null,
        locator: document.locator,
        commit: document.commit ?? null,
        sha256: document.sha256 ?? null,
        createdAt: document.createdAt,
        updatedAt: document.updatedAt,
      });
    // Keep the type-specific projection present for all ingestion paths. The
    // richer KnowledgeRepository subsequently fills optional fields, while
    // lightweight event capture still remains queryable through its domain
    // table.
    const projection = {
      id: document.id,
      status: document.lifecycle,
      sourceLocator: document.locator,
      sourceSha256: document.sha256 ?? null,
      createdAt: document.createdAt,
      updatedAt: document.updatedAt,
    };
    if (document.kind === "case") {
      this.db.prepare(`INSERT OR IGNORE INTO knowledge_cases(id,status,version,evidence_refs_json,source_locator,source_sha256,created_at,updated_at)
        VALUES (@id,@status,'1','[]',@sourceLocator,@sourceSha256,@createdAt,@updatedAt)`).run(projection);
      this.db.prepare("UPDATE knowledge_cases SET status=@status,source_locator=@sourceLocator,source_sha256=@sourceSha256,updated_at=@updatedAt WHERE id=@id").run(projection);
    } else if (document.kind === "pattern") {
      this.db.prepare(`INSERT OR IGNORE INTO knowledge_patterns(id,status,version,case_refs_json,evidence_refs_json,source_locator,source_sha256,created_at,updated_at)
        VALUES (@id,@status,'1','[]','[]',@sourceLocator,@sourceSha256,@createdAt,@updatedAt)`).run(projection);
      this.db.prepare("UPDATE knowledge_patterns SET status=@status,source_locator=@sourceLocator,source_sha256=@sourceSha256,updated_at=@updatedAt WHERE id=@id").run(projection);
    } else if (document.kind === "playbook") {
      this.db.prepare(`INSERT OR IGNORE INTO knowledge_playbooks(id,status,version,steps_json,evidence_refs_json,source_locator,source_sha256,created_at,updated_at)
        VALUES (@id,@status,'1','[]','[]',@sourceLocator,@sourceSha256,@createdAt,@updatedAt)`).run(projection);
      this.db.prepare("UPDATE knowledge_playbooks SET status=@status,source_locator=@sourceLocator,source_sha256=@sourceSha256,updated_at=@updatedAt WHERE id=@id").run(projection);
    } else if (document.kind === "candidate") {
      this.db.prepare(`INSERT OR IGNORE INTO knowledge_candidates(id,status,candidate_type,evidence_refs_json,source_locator,source_sha256,created_at,updated_at)
        VALUES (@id,@status,'case','[]',@sourceLocator,@sourceSha256,@createdAt,@updatedAt)`).run(projection);
      this.db.prepare("UPDATE knowledge_candidates SET status=@status,source_locator=@sourceLocator,source_sha256=@sourceSha256,updated_at=@updatedAt WHERE id=@id").run(projection);
    }
    this.syncDocumentChunks(document, Boolean(existing));
    this.syncScopeBinding(document);
    return document;
  }

  /** Resolve the unindexed FTS document keys before acquiring the writer lock
   * for a large legacy repair. The returned update changes no access bindings
   * and must run in the same transaction as the new revision and metadata. */
  prepareProductBodyReplacement(id: string, previousBody: string): (body: string, now: string) => void {
    const doc = this.db.prepare("SELECT title,updated_at FROM knowledge_documents WHERE id=? AND kind='product_document'")
      .get(id) as { title: string; updated_at: string } | undefined;
    if (!doc?.title.trim()) throw new Error("Product document title missing");
    const match = 'title:"' + doc.title.replaceAll('"', '""') + '"';
    const count = this.db.prepare("SELECT count(*) FROM knowledge_chunks WHERE document_id=?").pluck().get(id);
    const read = (table: "knowledge_fts" | "knowledge_product_chunk_fts") => {
      let rows = this.db.prepare(`SELECT rowid FROM ${table} WHERE ${table} MATCH ? AND document_id=?`).pluck().all(match, id) as number[];
      // Punctuation-only titles can have no searchable tokens.
      if (rows.length !== count) rows = this.db.prepare(`SELECT rowid FROM ${table} WHERE document_id=?`).pluck().all(id) as number[];
      if (rows.length !== count) throw new Error("Product chunk index is inconsistent");
      return rows;
    };
    const hints = { all: read("knowledge_fts"), product: read("knowledge_product_chunk_fts") };
    return (body, now) => {
      if (!this.db.inTransaction) throw new Error("Product repair requires a revision transaction");
      const result = this.db.prepare("UPDATE knowledge_documents SET body=?,updated_at=? WHERE id=? AND kind='product_document' AND title=? AND updated_at=? AND body=?")
        .run(body, now, id, doc.title, doc.updated_at, previousBody);
      if (result.changes !== 1) throw new Error("Product document changed during repair");
      this.syncDocumentChunks({ id, kind: "product_document", title: doc.title, body }, true, hints);
    };
  }

  /** Keep deterministic chunk rows in sync with the canonical document. */
  private syncDocumentChunks(document: Pick<KnowledgeDocument, "id" | "title" | "body" | "kind">, replaceExisting = true,
      hints?: { all: number[]; product: number[] }): void {
    const chunks = localChunkRanges(document.body).map(({ start, end }) => document.body.slice(start, end));
    const remove = this.db.prepare("DELETE FROM knowledge_chunks WHERE document_id = ?");
    const insert = this.db.prepare("INSERT INTO knowledge_chunks(id,document_id,ordinal,content,content_sha256) VALUES (?,?,?,?,?)");
    const ftsRemove = this.db.prepare("DELETE FROM knowledge_fts WHERE document_id = ?");
    const ftsInsert = this.db.prepare("INSERT INTO knowledge_fts(document_id,title,body) VALUES (?,?,?)");
    const productFtsRemove = this.db.prepare("DELETE FROM knowledge_product_chunk_fts WHERE document_id = ?");
    const productFtsInsert = this.db.prepare("INSERT INTO knowledge_product_chunk_fts(chunk_id,document_id,title,body) VALUES (?,?,?,?)");
    this.db.transaction(() => {
      const removed = remove.run(document.id).changes;
      if (hints && replaceExisting) {
        const erase = (table: "knowledge_fts" | "knowledge_product_chunk_fts", rows: number[]) => {
          const result = this.db.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT value FROM json_each(?)) AND document_id=?`)
            .run(JSON.stringify(rows), document.id);
          if (removed !== rows.length || result.changes !== removed) throw new Error("Product chunks changed during repair");
        };
        erase("knowledge_fts", hints.all);
        erase("knowledge_product_chunk_fts", hints.product);
      } else if (replaceExisting) {
        ftsRemove.run(document.id);
        productFtsRemove.run(document.id);
      }
      chunks.forEach((content, ordinal) => {
        const hash = createHash("sha256").update(content, "utf8").digest("hex");
        insert.run(`${document.id}:chunk:${ordinal}`, document.id, ordinal, content, hash);
        ftsInsert.run(document.id, `${document.title} [chunk ${ordinal + 1}]`, content);
        if (document.kind === "product_document") productFtsInsert.run(`${document.id}:chunk:${ordinal}`,document.id,document.title,content);
      });
    })();
  }

  private syncScopeBinding(document: KnowledgeDocument): void {
    const explicit = document.scopeType !== undefined || document.scopeKey !== undefined || document.visibility !== undefined || document.sourceProjectId !== undefined || document.sourceCaseId !== undefined || document.sourceDeploymentId !== undefined || document.redactionStatus !== undefined;
    const scopeType: KnowledgeScopeType = document.scopeType ?? (document.environment ? "environment" : document.module ? "module" : document.solution ? "solution" : document.sampleManagerVersion ? "version" : "project");
    const scopeKey = document.scopeKey ?? document.environment ?? document.module ?? document.solution ?? document.sampleManagerVersion ?? document.projectId ?? "";
    const visibility: KnowledgeVisibility = document.visibility ?? (document.projectId ? "project" : "private");
    const sourceProjectId = document.sourceProjectId ?? document.projectId;
    const existing = this.db.prepare("SELECT id FROM knowledge_scope_bindings WHERE document_id = ? AND scope_type = ? AND scope_key = ?").get(document.id, scopeType, scopeKey) as { id?: string } | undefined;
    if (existing && !explicit) return;
    const id = existing?.id ?? `scope-${document.id}-${scopeType}-${createHash("sha256").update(scopeKey, "utf8").digest("hex").slice(0, 12)}`;
    this.db.prepare(`INSERT INTO knowledge_scope_bindings
      (id,document_id,scope_type,scope_key,visibility,source_project_id,source_case_id,source_deployment_id,redaction_status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(document_id,scope_type,scope_key) DO UPDATE SET visibility=excluded.visibility,source_project_id=excluded.source_project_id,source_case_id=excluded.source_case_id,source_deployment_id=excluded.source_deployment_id,redaction_status=excluded.redaction_status,updated_at=excluded.updated_at`).run(
      id, document.id, scopeType, scopeKey, visibility, sourceProjectId ?? null, document.sourceCaseId ?? null, document.sourceDeploymentId ?? null, document.redactionStatus ?? "unknown", document.createdAt, document.updatedAt,
    );
  }

  getCandidateCard(candidateId: string): CandidateCard | undefined {
    const row = this.db.prepare("SELECT * FROM knowledge_candidate_cards WHERE candidate_id = ?").get(candidateId) as Record<string, unknown> | undefined;
    if (!row) {
      const legacy = this.db.prepare("SELECT d.*, c.event_id, c.job_id, c.deployment_id FROM knowledge_documents d LEFT JOIN knowledge_candidates c ON c.id = d.id WHERE d.id = ? AND d.kind = 'candidate'").get(candidateId) as Record<string, unknown> | undefined;
      if (!legacy) return undefined;
      const evidenceRefs = (this.db.prepare("SELECT evidence_id FROM knowledge_entity_evidence WHERE entity_type = 'candidate' AND entity_id = ? ORDER BY created_at").all(candidateId) as Array<{ evidence_id: string }>).map((item) => item.evidence_id);
      const card = generateDeterministicCandidateCardFromLegacy({
      candidateId,
        projectId: String(legacy.project_id ?? ""),
        body: String(legacy.body ?? ""),
        evidenceRefs,
        eventId: legacy.event_id ? String(legacy.event_id) : undefined,
        jobId: legacy.job_id ? String(legacy.job_id) : undefined,
        deploymentId: legacy.deployment_id ? String(legacy.deployment_id) : undefined,
        sampleManagerVersion: legacy.samplemanager_version ? String(legacy.samplemanager_version) : undefined,
        solution: legacy.solution ? String(legacy.solution) : undefined,
        module: legacy.module ? String(legacy.module) : undefined,
        environment: legacy.environment ? String(legacy.environment) : undefined,
        occurredAt: legacy.created_at ? String(legacy.created_at) : undefined,
        updatedAt: legacy.updated_at ? String(legacy.updated_at) : undefined,
      });
      // The projection is immutable-source compatible: only the derived card
      // is written, while the original Raw Event body remains unchanged.
      this.saveCandidateCard(card);
      return this.getCandidateCard(candidateId);
    }
    const parseArray = (value: unknown): unknown[] => { try { const parsed = JSON.parse(String(value ?? "[]")); return Array.isArray(parsed) ? parsed : []; } catch { return []; } };
    const result: CandidateCard = {
      candidateId: String(row.candidate_id), summary: String(row.summary), problemStatement: String(row.problem_statement), facts: parseArray(row.facts_json) as Array<Record<string, unknown>>, symptoms: parseArray(row.symptoms_json).filter((item): item is string => typeof item === "string"), hypothesis: String(row.hypothesis), verificationPlan: parseArray(row.verification_plan_json).filter((item): item is string => typeof item === "string"), verifiedConclusion: row.verified_conclusion ? String(row.verified_conclusion) : undefined, actions: parseArray(row.actions_json).filter((item): item is string => typeof item === "string"), verification: parseArray(row.verification_json).filter((item): item is string => typeof item === "string"), applicability: row.applicability ? String(row.applicability) : undefined, tags: parseArray(row.tags_json).filter((item): item is string => typeof item === "string"), confidence: row.confidence === null || row.confidence === undefined ? undefined : Number(row.confidence), generatedBy: String(row.generated_by), inferenceStatus: row.inference_status as CandidateCard["inferenceStatus"], updatedAt: String(row.updated_at),
      eventClass: row.event_class ? String(row.event_class) : undefined, captureReason: row.capture_reason ? String(row.capture_reason) : undefined, impact: row.impact ? String(row.impact) : undefined,
      businessContext: (() => { try { const parsed = JSON.parse(String(row.business_context_json ?? "null")); return parsed && typeof parsed === "object" ? parsed as CandidateCard["businessContext"] : undefined; } catch { return undefined; } })(),
      recordType: row.record_type ? String(row.record_type) as "candidate" : "candidate",
      displayTitle: row.display_title ? String(row.display_title) : undefined,
      displaySummary: row.display_summary ? String(row.display_summary) : undefined,
      unknowns: parseArray(row.unknowns_json).filter((item): item is string => typeof item === "string"),
      nextAction: row.next_action ? String(row.next_action) : undefined,
      captureReasonText: row.capture_reason_text ? String(row.capture_reason_text) : undefined,
      humanStatus: row.human_status ? String(row.human_status) : undefined,
      provenance: (() => { try { const parsed = JSON.parse(String(row.provenance_json ?? "{}")); return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : undefined; } catch { return undefined; } })(),
    };
    if (!row.event_class && !row.capture_reason && String(row.generated_by) === "deterministic-rule-v1") {
      delete result.recordType;
      delete result.displayTitle;
      delete result.displaySummary;
      delete result.unknowns;
      delete result.nextAction;
      delete result.captureReasonText;
      delete result.humanStatus;
      delete result.provenance;
    } else if (!result.displayTitle || !result.captureReasonText || !result.nextAction) {
      const projection = candidateDisplayProjection(result, { lifecycle: "draft", sourceLocator: undefined });
      result.displayTitle ??= projection.displayTitle;
      result.displaySummary ??= projection.displaySummary;
      result.unknowns ??= projection.unknowns;
      result.nextAction ??= projection.nextAction;
      result.captureReasonText ??= projection.captureReasonText;
      result.humanStatus ??= projection.humanStatus;
    }
    return result;
  }

  saveCandidateCard(card: CandidateCard): CandidateCard {
    const safeConfidence = card.confidence === undefined ? null : Math.max(0, Math.min(1, card.confidence));
    this.db.prepare(`INSERT INTO knowledge_candidate_cards
      (candidate_id,summary,problem_statement,facts_json,symptoms_json,hypothesis,verification_plan_json,verified_conclusion,actions_json,verification_json,applicability,tags_json,confidence,generated_by,inference_status,event_class,capture_reason,impact,business_context_json,record_type,display_title,display_summary,unknowns_json,next_action,capture_reason_text,human_status,provenance_json,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(candidate_id) DO UPDATE SET summary=excluded.summary,problem_statement=excluded.problem_statement,facts_json=excluded.facts_json,symptoms_json=excluded.symptoms_json,hypothesis=excluded.hypothesis,verification_plan_json=excluded.verification_plan_json,verified_conclusion=excluded.verified_conclusion,actions_json=excluded.actions_json,verification_json=excluded.verification_json,applicability=excluded.applicability,tags_json=excluded.tags_json,confidence=excluded.confidence,generated_by=excluded.generated_by,inference_status=excluded.inference_status,event_class=excluded.event_class,capture_reason=excluded.capture_reason,impact=excluded.impact,business_context_json=excluded.business_context_json,record_type=excluded.record_type,display_title=excluded.display_title,display_summary=excluded.display_summary,unknowns_json=excluded.unknowns_json,next_action=excluded.next_action,capture_reason_text=excluded.capture_reason_text,human_status=excluded.human_status,provenance_json=excluded.provenance_json,updated_at=excluded.updated_at`).run(
      card.candidateId, card.summary, card.problemStatement, JSON.stringify(card.facts), JSON.stringify(card.symptoms), card.hypothesis, JSON.stringify(card.verificationPlan), card.verifiedConclusion ?? null, JSON.stringify(card.actions), JSON.stringify(card.verification), card.applicability ?? null, JSON.stringify(card.tags), safeConfidence, card.generatedBy, card.inferenceStatus, card.eventClass ?? null, card.captureReason ?? null, card.impact ?? null, JSON.stringify(card.businessContext ?? null), card.recordType ?? "candidate", card.displayTitle ?? card.summary, card.displaySummary ?? card.problemStatement, JSON.stringify(card.unknowns ?? []), card.nextAction ?? card.actions[0] ?? card.verificationPlan[0] ?? null, card.captureReasonText ?? card.captureReason ?? null, card.humanStatus ?? lifecycleHumanStatus("draft", "candidate"), JSON.stringify(card.provenance ?? {}), card.updatedAt,
    );
    return card;
  }

  saveObservation(observation: Observation & { facts?: unknown[]; evidenceRefs?: string[] }): void {
    const displayTitle = eventClassLabel(observation.eventClass);
    const displaySummary = observation.problemStatement ?? observation.captureReason;
    const unknowns = ["No reusable conclusion has been verified yet."];
    const nextAction = "Review the linked Evidence and decide whether this observation should become a Candidate.";
    this.db.prepare(`INSERT INTO knowledge_observations
      (id,event_id,project_id,event_class,capture_reason,problem_statement,facts_json,evidence_refs_json,source_locator,source_sha256,record_type,display_title,display_summary,unknowns_json,next_action,human_status,provenance_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(event_id) DO UPDATE SET project_id=excluded.project_id,event_class=excluded.event_class,capture_reason=excluded.capture_reason,problem_statement=excluded.problem_statement,facts_json=excluded.facts_json,evidence_refs_json=excluded.evidence_refs_json,source_locator=excluded.source_locator,source_sha256=excluded.source_sha256,display_title=excluded.display_title,display_summary=excluded.display_summary,unknowns_json=excluded.unknowns_json,provenance_json=excluded.provenance_json,updated_at=excluded.updated_at`).run(
      observation.id, observation.eventId, observation.projectId ?? null, observation.eventClass, observation.captureReason, observation.problemStatement ?? null, JSON.stringify(observation.facts ?? []), JSON.stringify(observation.evidenceRefs ?? []), observation.sourceLocator, observation.sourceSha256 ?? null, "observation", displayTitle, displaySummary, JSON.stringify(unknowns), nextAction, lifecycleHumanStatus("draft", "observation"), JSON.stringify({ eventId: observation.eventId, sourceLocator: observation.sourceLocator }), observation.createdAt, observation.updatedAt,
    );
  }

  getScopeBinding(documentId: string): KnowledgeScopeBinding | undefined {
    const row = this.db.prepare("SELECT * FROM knowledge_scope_bindings WHERE document_id = ? ORDER BY CASE visibility WHEN 'global' THEN 1 WHEN 'organization' THEN 2 WHEN 'project' THEN 3 ELSE 4 END, updated_at DESC LIMIT 1").get(documentId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return { id: String(row.id), documentId: String(row.document_id), scopeType: row.scope_type as KnowledgeScopeType, scopeKey: String(row.scope_key), visibility: row.visibility as KnowledgeVisibility, sourceProjectId: row.source_project_id ? String(row.source_project_id) : undefined, sourceCaseId: row.source_case_id ? String(row.source_case_id) : undefined, sourceDeploymentId: row.source_deployment_id ? String(row.source_deployment_id) : undefined, redactionStatus: row.redaction_status as KnowledgeRedactionStatus, createdBy: row.created_by === null || row.created_by === undefined ? undefined : Number(row.created_by), createdAt: String(row.created_at), updatedAt: String(row.updated_at) };
  }

  saveScopeBinding(binding: Omit<KnowledgeScopeBinding, "id" | "createdAt" | "updatedAt"> & { id?: string; createdAt?: string; updatedAt?: string }): KnowledgeScopeBinding {
    const now = binding.updatedAt ?? this.now().toISOString();
    const result: KnowledgeScopeBinding = { ...binding, id: binding.id ?? `scope-${binding.documentId}-${binding.scopeType}-${binding.scopeKey || "default"}`, createdAt: binding.createdAt ?? now, updatedAt: now };
    this.db.prepare(`INSERT INTO knowledge_scope_bindings
      (id,document_id,scope_type,scope_key,visibility,source_project_id,source_case_id,source_deployment_id,redaction_status,created_by,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(document_id,scope_type,scope_key) DO UPDATE SET visibility=excluded.visibility,source_project_id=excluded.source_project_id,source_case_id=excluded.source_case_id,source_deployment_id=excluded.source_deployment_id,redaction_status=excluded.redaction_status,created_by=excluded.created_by,updated_at=excluded.updated_at`).run(result.id, result.documentId, result.scopeType, result.scopeKey, result.visibility, result.sourceProjectId ?? null, result.sourceCaseId ?? null, result.sourceDeploymentId ?? null, result.redactionStatus, result.createdBy ?? null, result.createdAt, result.updatedAt);
    return result;
  }

  canRead(userId: number, projectId: string | undefined): boolean {
    if (!projectId) return false;
    const row = this.db.prepare("SELECT can_read FROM knowledge_acl WHERE project_id = ? AND user_id = ?").get(projectId, userId) as { can_read?: number } | undefined;
    return row?.can_read === 1 || Boolean(this.canReadProjectOverride?.(userId, projectId));
  }

  grantAcl(projectId: string, userId: number, canReview = false): void {
    // Read-path mirroring must never revoke an already-authorized reviewer.
    // Only an explicit reviewer grant may raise can_review; read grants keep
    // the existing control-plane decision intact.
    this.db.prepare("INSERT INTO knowledge_acl(project_id,user_id,can_read,can_review) VALUES (?,?,1,?) ON CONFLICT(project_id,user_id) DO UPDATE SET can_read=1,can_review=CASE WHEN excluded.can_review=1 THEN 1 ELSE knowledge_acl.can_review END").run(projectId, userId, canReview ? 1 : 0);
  }

  audit(input: { actorId?: number; projectId?: string; action: string; entityType: string; entityId: string; details?: Record<string, unknown> }): void {
    this.db.prepare("INSERT INTO knowledge_audit(id,actor_id,project_id,action,entity_type,entity_id,details_json,occurred_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(randomUUID(), input.actorId ?? null, input.projectId ?? null, input.action, input.entityType, input.entityId, JSON.stringify(sanitizeAuditArguments(input.details ?? {})), this.now().toISOString());
  }

  listDocuments(userId: number, projectId: string): KnowledgeDocument[] {
    if (!this.canRead(userId, projectId)) throw new Error("Knowledge access denied for project");
    const rows = this.db.prepare("SELECT * FROM knowledge_documents WHERE project_id = ? ORDER BY updated_at DESC").all(projectId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({ id: String(row.id), kind: row.kind as KnowledgeDocument["kind"], title: String(row.title), body: String(row.body), lifecycle: row.lifecycle as KnowledgeLifecycle, projectId: String(row.project_id), projectNameSnapshot: row.project_name_snapshot ? String(row.project_name_snapshot) : undefined, sampleManagerVersion: row.samplemanager_version ? String(row.samplemanager_version) : undefined, solution: row.solution ? String(row.solution) : undefined, module: row.module ? String(row.module) : undefined, environment: row.environment ? String(row.environment) : undefined, locator: String(row.source_locator), commit: row.source_commit ? String(row.source_commit) : undefined, sha256: row.source_sha256 ? String(row.source_sha256) : undefined, createdAt: String(row.created_at), updatedAt: String(row.updated_at) }));
  }

  close(): void { try { this.db.close(); } finally { this.onClose?.(); } }
}

export function createKnowledgeStore(options: KnowledgeStoreOptions): KnowledgeStore { return new KnowledgeStore(options); }

/** Run Knowledge migrations in a dedicated, single-connection process. */
export function migrateKnowledgeDatabase(options: KnowledgeStoreOptions): void {
  const store = new KnowledgeStore({ ...options, skipMigrations: true });
  try {
    withMigrationRetry(() => {
      store.db.pragma("locking_mode = EXCLUSIVE");
      store.db.pragma("wal_checkpoint(TRUNCATE)");
      store.db.pragma("journal_mode = DELETE");
    });
    store.migrate();
    withMigrationRetry(() => {
      store.db.pragma("journal_mode = WAL");
      store.db.pragma("locking_mode = NORMAL");
      store.db.pragma("wal_checkpoint(PASSIVE)");
    });
  } finally {
    if (store.db.open) store.db.close();
  }
}

// Stable application/repository exports for API and MCP adapters. The
// implementation lives in repository.ts to keep persistence concerns separate.
export { KnowledgeRepository, KnowledgeApplicationService, createKnowledgeRepository } from "./repository.js";
