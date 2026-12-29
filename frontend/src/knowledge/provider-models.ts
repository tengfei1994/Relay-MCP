import type { EngineStatus, IntakeStats, ProviderConnection } from "../api/client";

export interface RuntimeModel {
  id: string; provider?: string; connectionId?: string; connectionName?: string;
  kind: string; modelId: string; status: string; lastTestAt?: string; lastErrorCode?: string; reindexRequired?: boolean;
  baseUrl?: string; tokenConfigured?: boolean; dimensions?: number; indexVersion?: number;
}

export function modelTestStatus(record: RuntimeModel) {
  if (record.lastErrorCode || (record.lastTestAt && record.status === "degraded")) return "Test failed";
  if (record.reindexRequired || record.status === "pending_reindex") return "Reindex pending";
  return record.lastTestAt ? "Test passed" : "Untested";
}

export function modelLibraryStatus(records: RuntimeModel[], missing = false) {
  const active = records.filter(record => record.status !== "disabled");
  const warnings: string[] = missing ? ["Missing from catalog"] : [];
  if (!records.length) return missing ? warnings[0] : "Untested";
  if (!active.length) return [...warnings, "Disabled"].join(" · ");
  if (active.some(record => modelTestStatus(record) === "Test failed")) warnings.push("Test failed");
  if (active.some(record => record.reindexRequired || record.status === "pending_reindex")) warnings.push("Reindex pending");
  if (active.some(record => !record.lastTestAt && !record.lastErrorCode)) warnings.push("Untested");
  if (active.length < records.length) warnings.push("Partially disabled");
  return warnings.join(" · ") || "Test passed";
}

export interface ModelChoice {
  value: string; label: string; providerId?: string; connectionId?: string; modelId: string;
  disabled?: boolean; group?: string; needsTest?: boolean;
}

export const engines = [
  { kind: "embedding", label: "Embedding", key: "embeddingProviderId", hint: "Builds the search index. Required for the knowledge engine." },
  { kind: "wiki_llm", label: "Wiki generation", key: "wikiProviderId", hint: "Writes Wiki pages from approved sources." },
  { kind: "rerank", label: "Rerank", key: "rerankProviderId", hint: "Reorders search results by relevance." },
  { kind: "candidate_llm", label: "Memory consolidation", key: "memory", hint: "Groups agent submissions by topic. Enable each project in Memory settings." },
  { kind: "vision_llm", label: "Image descriptions (Vision)", key: "vision", hint: "Describes screenshots for previews and confirmed batches." },
] as const;
export type EngineKind = typeof engines[number]["kind"];
export type Assignments = Partial<Record<EngineKind, string>>;
export type IntakeSettings = Pick<IntakeStats, "memory" | "vision">;

export function assignmentIds(engine?: EngineStatus, intake?: IntakeSettings): Assignments {
  return {
    embedding: engine?.embeddingProviderId, wiki_llm: engine?.wikiProviderId, rerank: engine?.rerankProviderId,
    candidate_llm: intake?.memory.providerId, vision_llm: intake?.vision.providerId,
  };
}

export interface LibraryModel {
  value: string; name: string; modelId: string; connectionId?: string;
  records: RuntimeModel[]; missing: boolean;
}

function modelKey(connectionId: string, modelId: string) {
  return JSON.stringify([connectionId, modelId]);
}

export function modelLibrary(providers: RuntimeModel[], connections: ProviderConnection[]) {
  const library = new Map<string, LibraryModel>();
  for (const c of connections) {
    const available = new Set(c.models);
    for (const modelId of c.includedModels) {
      const value = modelKey(c.id, modelId);
      library.set(value, { value, name: c.name, connectionId: c.id, modelId, records: [], missing: !available.has(modelId) });
    }
  }
  for (const p of providers) {
    const value = p.connectionId ? modelKey(p.connectionId, p.modelId) : JSON.stringify([p.id]);
    // Read-only clients and the image preview only receive tested runtime rows.
    if (!library.has(value) && (!p.connectionId || !connections.length)) {
      library.set(value, {value, name: providerName(p), modelId: p.modelId, connectionId: p.connectionId, records: [], missing: false});
    }
    library.get(value)?.records.push(p);
  }
  return [...library.values()].sort((a,b) => a.name.localeCompare(b.name) || a.modelId.localeCompare(b.modelId));
}

// Old single-model configurations often used the protocol as the provider name.
export function providerName(p: RuntimeModel) {
  return p.connectionName || (p.provider && p.provider !== "openai-compatible" ? p.provider : p.id);
}

// Labels are presentation only. Even "a-b" + "c" and "a" + "b-c" must
// remain different choices. Do not split the label or normalize model casing.
export function modelChoices(kind: string, providers: RuntimeModel[], connections: ProviderConnection[]): ModelChoice[] {
  const choices: ModelChoice[] = [];
  const names = new Map(connections.map(c => [c.id, c.name]));
  for (const model of modelLibrary(providers, connections)) {
    const p = model.records.find(record => record.kind === kind);
    if (!p && (!model.connectionId || !connections.length)) continue;
    const tested = p && (p.status === "ready" || (kind === "embedding" && p.status === "pending_reindex"))
      && p.lastTestAt && !p.lastErrorCode;
    // On an assignment, a saved model can be tested on demand after rotation.
    // A preview without the library must still require a successful Vision test.
    const needsTest = !!(p && model.connectionId && connections.length && !p.lastTestAt && !p.lastErrorCode);
    const unavailable = model.missing ? "Missing from catalog" : p?.status === "disabled" ? "Disabled"
      : p && !tested && !needsTest ? "Test required" : undefined;
    choices.push({ value:model.value, label:model.name + "-" + model.modelId, providerId:p?.id,
      connectionId:model.connectionId, modelId:model.modelId, disabled:!!unavailable, group:unavailable, needsTest });
  }
  const counts = new Map<string, number>();
  for (const c of choices) counts.set(c.label, (counts.get(c.label) ?? 0) + 1);
  for (const c of choices) {
    if (counts.get(c.label)! > 1) c.label += c.connectionId
      ? " · " + (names.get(c.connectionId) ?? c.connectionId) + " / " + c.modelId
      : " · Standalone " + c.providerId;
  }
  return choices.sort((a, b) => a.label.localeCompare(b.label));
}

export function selectedModel(choices: ModelChoice[], id?: string) {
  return id ? choices.find(c => c.providerId === id)?.value ?? "" : "";
}

export async function resolveModel(choices: ModelChoice[], value: string, kind: string,
  prepare: (id: string, kind: string, modelId: string) => Promise<{ providerId: string }>) {
  const choice = choices.find(c => c.value === value);
  if (!choice || choice.disabled) throw new Error("Choose an available model. The list may have changed.");
  if (choice.providerId && !choice.needsTest) return choice.providerId;
  if (!choice.connectionId) throw new Error("Provider connection missing.");
  return (await prepare(choice.connectionId, kind, choice.modelId)).providerId;
}
