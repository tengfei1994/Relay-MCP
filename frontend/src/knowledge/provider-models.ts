import type { ProviderConnection } from "../api/client";

export interface RuntimeModel {
  id: string; provider?: string; connectionId?: string; connectionName?: string;
  kind: string; modelId: string; status: string; lastTestAt?: string; lastErrorCode?: string;
}

export interface ModelChoice {
  value: string; label: string; providerId?: string; connectionId?: string; modelId: string;
  disabled?: boolean; group?: string;
}

// Old single-model configurations often used the protocol as the provider name.
export function modelLabel(p: Pick<RuntimeModel, "provider" | "id" | "modelId" | "connectionName">) {
  const name = p.connectionName || (p.provider && p.provider !== "openai-compatible" ? p.provider : p.id);
  return name + "-" + p.modelId;
}

// Labels are presentation only. Even "a-b" + "c" and "a" + "b-c" must
// remain different choices. Do not split the label or normalize model casing.
export function modelChoices(kind: string, providers: RuntimeModel[], connections: ProviderConnection[]): ModelChoice[] {
  const entries = new Map<string, ModelChoice>();
  const key = (connectionId: string, modelId: string) => JSON.stringify([connectionId, modelId]);
  const names = new Map(connections.map(c => [c.id, c.name]));
  for (const c of connections) {
    for (const modelId of c.models) {
      const value = key(c.id, modelId);
      entries.set(value, { value, label: c.name + "-" + modelId, connectionId: c.id, modelId });
    }
  }
  for (const p of providers) {
    if (p.kind !== kind) continue;
    const value = p.connectionId ? key(p.connectionId, p.modelId) : JSON.stringify([p.id]);
    const requiresTest = (kind === "vision_llm" || kind === "candidate_llm")
      && (p.status !== "ready" || !p.lastTestAt || !!p.lastErrorCode);
    const disabled = p.status === "disabled" || requiresTest;
    const label = modelLabel({ ...p, connectionName: p.connectionName || names.get(p.connectionId ?? "") });
    entries.set(value, { value, label, providerId: p.id, modelId: p.modelId, connectionId: p.connectionId, disabled,
      group: disabled ? (p.status === "disabled" ? "Disabled" : "Test required") : undefined });
  }
  const choices = [...entries.values()];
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
  if (choice.providerId) return choice.providerId;
  if (!choice.connectionId) throw new Error("Provider connection missing.");
  return (await prepare(choice.connectionId, kind, choice.modelId)).providerId;
}
