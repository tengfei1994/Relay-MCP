import type { KnowledgeStore } from "./store.js";
import type { SourceManifest } from "./source-baseline.js";
import { createHash } from "node:crypto";

export function artifactSets(store: KnowledgeStore, isAdmin: boolean, limit: number) {
  return store.db.prepare(`SELECT s.id,s.kind,s.name,s.version,s.sha256,s.status,s.created_at,s.updated_at, (SELECT COUNT(*) FROM knowledge_artifacts a WHERE a.set_id=s.id) AS file_count FROM knowledge_artifact_sets s ${isAdmin ? "" : "JOIN knowledge_artifact_publications p ON p.artifact_set_id=s.id AND p.status='published'"} ORDER BY s.created_at DESC LIMIT ?`).all(limit);
}

export function projectSnapshots(store: KnowledgeStore, projectIds: string[], includePublic: boolean, limit: number, offset: number) {
  const access = { where: "WHERE s.project_id IN (SELECT value FROM json_each(?)) OR (s.project_id IS NULL AND ?=1)", params: [JSON.stringify(projectIds), includePublic ? 1 : 0] as unknown[] };
  const snapshots = store.db.prepare(`SELECT s.id,s.project_id,s.name,s.version,s.manifest_sha256,s.created_at,COUNT(f.id) AS file_count FROM knowledge_project_snapshots s LEFT JOIN knowledge_project_snapshot_files f ON f.snapshot_id=s.id ${access.where} GROUP BY s.id ORDER BY s.created_at DESC LIMIT ? OFFSET ?`).all(...access.params, limit, offset);
  const total = store.db.prepare(`SELECT COUNT(*) AS count FROM knowledge_project_snapshots s ${access.where}`).get(...access.params) as { count?: number };
  return { snapshots, total };
}

export function sourceSearch(store: KnowledgeStore, query: string, limit: number, baselineId?: string, snapshotId?: string) {
  const where = ["knowledge_source_chunks_fts MATCH ?"]; const params: unknown[] = [query]; if (baselineId) { where.push("c.baseline_id=?"); params.push(baselineId); } if (snapshotId) { where.push("c.snapshot_id=?"); params.push(snapshotId); }
  return store.db.prepare(`SELECT c.id,c.relative_path,c.symbol,c.line_start,c.line_end,c.content,c.content_sha256,c.parser_version,b.solution,b.version FROM knowledge_source_chunks_fts f JOIN knowledge_source_chunks c ON c.id=f.chunk_id LEFT JOIN knowledge_source_baselines b ON b.id=c.baseline_id WHERE ${where.join(" AND ")} ORDER BY rank LIMIT ?`).all(...params, limit);
}

export function sourceManifest(store: KnowledgeStore, snapshot: boolean, id: string): SourceManifest {
  const table = snapshot ? "knowledge_project_snapshot_files" : "knowledge_source_files";
  const rows = store.db.prepare(`SELECT relative_path AS path,sha256,size_bytes AS size,language FROM ${table} WHERE ${table === "knowledge_project_snapshot_files" ? "snapshot_id" : "baseline_id"}=? ORDER BY relative_path`).all(id) as Array<{ path: string; sha256: string; size: number; language?: string }>;
  if (!rows.length) throw new Error("Source snapshot not found or empty"); return { root: id, files: rows, sha256: createHash("sha256").update(JSON.stringify(rows)).digest("hex") };
}

export function sourceIds(store: KnowledgeStore, snapshot: boolean, id: string) {
  const table = snapshot ? "knowledge_project_snapshot_files" : "knowledge_source_files";
  const key = snapshot ? "snapshot_id" : "baseline_id";
  return new Map((store.db.prepare(`SELECT relative_path,id FROM ${table} WHERE ${key}=?`).all(id) as Array<{ relative_path: string; id: string }>).map((row) => [row.relative_path, row.id]));
}

export function artifactSet(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT id FROM knowledge_artifact_sets WHERE id=?").get(id);
}

function publishSet(store: KnowledgeStore, now: string, id: string) {
  return store.db.prepare("UPDATE knowledge_artifact_sets SET status='published',updated_at=? WHERE id=?").run(now, id);
}

function recordPublication(store: KnowledgeStore, id: string, status: string, userId: number, now: string) {
  return store.db.prepare("INSERT INTO knowledge_artifact_publications(artifact_set_id,status,published_by,published_at) VALUES(?,?,?,?) ON CONFLICT(artifact_set_id) DO UPDATE SET status='published',published_by=excluded.published_by,published_at=excluded.published_at,retired_at=NULL").run(id, status, userId, now);
}

export function retireSet(store: KnowledgeStore, now: string, id: string) {
  return store.db.prepare("UPDATE knowledge_artifact_sets SET status='retired',updated_at=? WHERE id=?").run(now, id);
}

export function retirePublication(store: KnowledgeStore, now: string, id: string) {
  return store.db.prepare("UPDATE knowledge_artifact_publications SET status='retired',retired_at=? WHERE artifact_set_id=?").run(now, id);
}

export function publishedBaselines(store: KnowledgeStore, limit: number, offset: number) {
  return store.db.prepare(`SELECT b.id,b.solution,b.version,b.manifest_sha256,b.created_at,b.artifact_set_id,p.status FROM knowledge_source_baselines b JOIN knowledge_artifact_publications p ON p.artifact_set_id=b.artifact_set_id AND p.status='published' ORDER BY b.solution,b.version LIMIT ? OFFSET ?`).all(limit, offset);
}

export function baselineCount(store: KnowledgeStore) {
  return store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_source_baselines b JOIN knowledge_artifact_publications p ON p.artifact_set_id=b.artifact_set_id AND p.status='published'").get() as { count?: number };
}

export function isPublished(store: KnowledgeStore, baselineId: string) {
  return store.db.prepare("SELECT 1 FROM knowledge_source_baselines b JOIN knowledge_artifact_publications p ON p.artifact_set_id=b.artifact_set_id AND p.status='published' WHERE b.id=?").get(baselineId);
}

export function snapshotProject(store: KnowledgeStore, snapshotId: string) {
  return store.db.prepare("SELECT project_id FROM knowledge_project_snapshots WHERE id=?").get(snapshotId) as { project_id?: string } | undefined;
}

export function publishedBaseline(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT b.id,b.solution,b.version,b.manifest_sha256,b.created_at,b.artifact_set_id FROM knowledge_source_baselines b JOIN knowledge_artifact_publications p ON p.artifact_set_id=b.artifact_set_id AND p.status='published' WHERE b.id=?").get(id);
}

export function baselineFiles(store: KnowledgeStore, id: string, limit: number, offset: number) {
  return store.db.prepare("SELECT id,relative_path AS path,sha256,size_bytes AS size,language FROM knowledge_source_files WHERE baseline_id=? ORDER BY relative_path LIMIT ? OFFSET ?").all(id, limit, offset);
}

export function baselineFileCount(store: KnowledgeStore, id: string) {
  return store.db.prepare("SELECT COUNT(*) AS count FROM knowledge_source_files WHERE baseline_id=?").get(id) as { count?: number };
}

export function countPublishedPair(store: KnowledgeStore, oldBaselineId: string, newBaselineId: string) {
  return store.db.prepare("SELECT COUNT(*) AS n FROM knowledge_source_baselines b JOIN knowledge_artifact_publications p ON p.artifact_set_id=b.artifact_set_id AND p.status='published' WHERE b.id IN (?,?)").get(oldBaselineId, newBaselineId) as { n?: number };
}

export function publishArtifactSet(store: KnowledgeStore, id: string, userId: number, now: string) {
  store.db.transaction(() => {
    publishSet(store, now, id);
    recordPublication(store, id, "published", userId, now);
  })();
}
