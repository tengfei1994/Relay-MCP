import { normalizeWikiGenerationJob } from "./ingest-dispatch.js";
import type { KnowledgeStore } from "./store.js";
import { wikiPageVisible, wikiSourcesVisible } from "./wiki-access.js";
import type { WikiTopicGenerationRecord } from "./wiki-generation.js";
import { articleTarget, type WikiScope } from "./wiki-plans.js";

type Row = Record<string, unknown>;

// Worker errors may contain upstream bodies, credentials or process output.
export function wikiFailureMessage(value: unknown) {
  const raw = String(value ?? "");
  const timeout = raw.match(/timed out after (\d+)ms/i);
  if (timeout) return `Wiki model timed out after ${Number(timeout[1]) / 1000} seconds.`;
  if (/quota is exhausted/.test(raw)) return "Wiki model quota exhausted. Retry after the quota resets.";
  if (/circuit is open/.test(raw)) return "Wiki model temporarily unavailable. Retry later.";
  if (/^Import exceeded \d+ ms/.test(raw)) return "The generation worker reached its time limit.";
  if (/^Wiki (?:provider returned|model binding|generation (?:provider|is turned off)|sources changed|page changed|article (?:exceeds|omitted)|topic has no|source has no|evidence pass|section \d+ has)[\w ,.()-]{1,150}$/.test(raw)) return raw;
  return "Generation failed. Check the Wiki model and source documents before retrying.";
}

/** Resolve one page at a time so job polling never has to rebuild the article catalog. */
export function wikiJobView(store: KnowledgeStore, scope: WikiScope, canManage: boolean) {
  const target = articleTarget(store, scope);
  const readPage = store.db.prepare("SELECT id,title,project_id,source_refs_json FROM knowledge_wiki_pages WHERE id=? AND project_id IS ? AND environment IS ?");
  const state = store.db.prepare("SELECT status,updated_at FROM knowledge_wiki_generation_state WHERE project_id=? AND environment=? AND topic_group_id=?");
  const visiblePage = (id: string) => {
    const row = readPage.get(id, scope.projectId ?? null, scope.environment ?? null) as Row | undefined;
    return row && wikiPageVisible(store, row, Boolean(scope.includePublic), scope.projectId) ? row : undefined;
  };
  const topic = (record: WikiTopicGenerationRecord) => {
    const page = record.generatedPageId && visiblePage(record.generatedPageId);
    return { ...record, title: page && String(page.title).trim() || record.title,
      generatedPageId: page ? record.generatedPageId : undefined,
      lastError: record.lastError ? wikiFailureMessage(record.lastError) : undefined };
  };
  const job = (row: Row) => {
    const { result, error, ...summary } = normalizeWikiGenerationJob(row);
    if (!canManage || summary.total !== 1) return summary;
    const payload = JSON.parse(String(row.payload_json));
    const id = payload.topicGroupIds?.[0];
    if (payload.topicGroupIds?.length !== 1 || typeof id !== "string" || !id.trim()) return summary;
    const current = target(id);
    const page = current && visiblePage(current.id);
    if (current && !page) return summary;
    const snapshot = payload.article;
    if (!page && (!snapshot?.sourceRefs?.length || !wikiSourcesVisible(store, snapshot.sourceRefs, scope.projectId, Boolean(scope.includePublic)))) return summary;
    const latest = state.get(scope.projectId ?? "", scope.environment ?? "", id) as Row | undefined;
    const failure = (result as { failures?: Row[] } | undefined)?.failures;
    const detail = Array.isArray(failure) && failure.find(item => item.topicGroupId === id)?.error;
    const failed = summary.status === "failed";
    const canRetry = failed && !current?.protected && (!latest || (latest.status === "failed" && String(latest.updated_at) <= String(row.updated_at)));
    return { ...summary, article: { topicGroupId: id, title: page?.title || snapshot?.title || id, pageId: page?.id,
      canRetry, failure: failed ? wikiFailureMessage(detail || error) : undefined } };
  };
  return { topic, job };
}
