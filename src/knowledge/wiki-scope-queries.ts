import type { KnowledgeStore } from "./store.js";

export function pageVisibility(store: KnowledgeStore, column: "id" | "page_key", identity: string) {
  return store.db.prepare(`SELECT id,project_id,source_refs_json FROM knowledge_wiki_pages WHERE ${column}=?`).get(identity) as Record<string, unknown> | undefined;
}

export function pageScope(store: KnowledgeStore, column: "id" | "page_key", identity: string) {
  return store.db.prepare(`SELECT project_id,environment FROM knowledge_wiki_pages WHERE ${column}=?`).get(identity) as { project_id?: string | null; environment?: string | null } | undefined;
}
