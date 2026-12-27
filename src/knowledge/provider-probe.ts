/**
 * Minimal OpenAI-compatible HTTP calls for managed providers (embedding,
 * rerank, chat). Errors are classified into safe categories; messages and
 * audit never carry prompts, request bodies, or response bodies.
 */
import { isProviderErrorCode, providerFailureReasons, readProviderErrorSummary, safeProviderRequestId, type UpstreamErrorSummary } from "./provider-error-summary.js";

export type ManagedProviderErrorCode =
  | "timeout"
  | "rate_limited"
  | "unauthorized"
  | "invalid_response"
  | "invalid_vector"
  | "dimension_mismatch"
  | "unavailable";

const stages = { "/models": "models", "/embeddings": "embedding", "/rerank": "rerank", "/chat/completions": "inference" } as const;
export interface ManagedProviderDiagnostics extends UpstreamErrorSummary {
  stage: (typeof stages)[keyof typeof stages];
  method: "GET" | "POST";
  /** Fixed adapter path only: never a user-supplied URL or query string. */
  endpoint: keyof typeof stages;
  upstreamStatus?: number;
  responseFormat?: "json" | "html" | "other";
}

export class ManagedProviderError extends Error {
  readonly retryable: boolean;
  constructor(readonly code: ManagedProviderErrorCode, message: string, readonly status?: number, readonly diagnostics?: ManagedProviderDiagnostics) {
    const labels = { models: "Model discovery", embedding: "Embedding", rerank: "Rerank", inference: "Inference" };
    const summary = diagnostics
      ? `${diagnostics.upstreamErrorCode ? `; upstream code: ${diagnostics.upstreamErrorCode}` : ""}${diagnostics.upstreamReportedStatus ? `; upstream reported HTTP ${diagnostics.upstreamReportedStatus}` : ""}${diagnostics.reason ? `; ${providerFailureReasons[diagnostics.reason]}` : ""}`
      : "";
    super(diagnostics
      ? `${labels[diagnostics.stage]} failed (${diagnostics.method} ${diagnostics.endpoint}): ${message}${summary}${diagnostics.upstreamRequestId ? `; upstream request ID: ${diagnostics.upstreamRequestId}` : ""}`
      : message);
    this.name = "ManagedProviderError";
    this.retryable = code === "timeout" || code === "rate_limited" || (code === "unavailable" && (status === undefined || status >= 500));
  }
}

/** Persist only fixed diagnostics; messages, request IDs and response bodies stay out of audit. */
export function providerErrorAuditDetails(error: unknown): {
  httpStatus?: number; upstreamErrorCode?: UpstreamErrorSummary["upstreamErrorCode"]; reason?: UpstreamErrorSummary["reason"];
} {
  if (!(error instanceof ManagedProviderError)) return {};
  const result: ReturnType<typeof providerErrorAuditDetails> = {};
  if (Number.isInteger(error.status) && error.status! >= 100 && error.status! <= 599) result.httpStatus = error.status;
  const code = error.diagnostics?.upstreamErrorCode, reason = error.diagnostics?.reason;
  if (isProviderErrorCode(code)) result.upstreamErrorCode = code;
  if (typeof reason === "string" && Object.hasOwn(providerFailureReasons, reason)) result.reason = reason;
  return result;
}

export interface ProviderTokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface ManagedHttpOptions {
  baseUrl: string;
  modelId: string;
  /** Resolved plaintext token for this single call; never logged or stored. */
  token?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  now?: () => number;
}

export interface EmbeddingCallResult {
  status: number;
  latencyMs: number;
  vectors: number[][];
  tokenUsage?: ProviderTokenUsage;
}

export interface RerankCallResult {
  status: number;
  latencyMs: number;
  scores: Array<{ index: number; score: number }>;
  tokenUsage?: ProviderTokenUsage;
}

export interface ChatCallResult { finishReason?: string;
  status: number;
  latencyMs: number;
  text: string;
  tokenUsage?: ProviderTokenUsage;
}

function endpoint(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function tokenUsageOf(body: unknown): ProviderTokenUsage | undefined {
  const usage = asRecord(asRecord(body)?.usage);
  if (!usage) return undefined;
  const read = (key: string): number | undefined => {
    const value = usage[key];
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  };
  const result = { promptTokens: read("prompt_tokens"), completionTokens: read("completion_tokens"), totalTokens: read("total_tokens") };
  return result.promptTokens === undefined && result.completionTokens === undefined && result.totalTokens === undefined ? undefined : result;
}

function safeUpstreamRequestId(response: Response, token?: string, requestBody?: string): string | undefined {
  // Never forward response bodies or arbitrary headers. Reject even a syntactically
  // valid ID if the upstream echoed this call's credential (raw or encoded).
  for (const header of ["x-request-id", "request-id", "cf-ray"]) {
    const id = safeProviderRequestId(response.headers.get(header), token, requestBody);
    if (id) return id;
  }
  return undefined;
}

async function requestJson(options: ManagedHttpOptions, path: keyof typeof stages, payload?: unknown): Promise<{ status: number; latencyMs: number; body: unknown; diagnostics: ManagedProviderDiagnostics }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const diagnostics: ManagedProviderDiagnostics = { stage: stages[path], method: payload === undefined ? "GET" : "POST", endpoint: path };
  const requestBody = payload === undefined ? undefined : JSON.stringify(payload);
  const fail = (code: ManagedProviderErrorCode, message: string) => new ManagedProviderError(code, message, diagnostics.upstreamStatus, diagnostics);
  const started = now();
  let response: Response;
  try {
    response = await fetchImpl(endpoint(options.baseUrl, path), { method: diagnostics.method, headers, body: requestBody, signal: options.signal, redirect: "error" });
  } catch {
    if (options.signal?.aborted) throw fail("timeout", "Managed provider request timed out");
    throw fail("unavailable", "Managed provider request failed before an HTTP response was received");
  }
  diagnostics.upstreamStatus = response.status;
  const upstreamRequestId = safeUpstreamRequestId(response, options.token, requestBody);
  if (upstreamRequestId) diagnostics.upstreamRequestId = upstreamRequestId;
  const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  diagnostics.responseFormat = contentType === "application/json" || contentType.endsWith("+json") ? "json" : contentType === "text/html" ? "html" : "other";
  const latencyMs = Math.max(0, Math.round(now() - started));
  if (!response.ok) {
    if (diagnostics.responseFormat === "json") {
      const summary = await readProviderErrorSummary(response, options.token, requestBody);
      Object.assign(diagnostics, summary);
      if (upstreamRequestId) diagnostics.upstreamRequestId = upstreamRequestId;
    } else { await response.body?.cancel().catch(() => undefined); }
    if (response.status === 401 || response.status === 403) throw fail("unauthorized", "Managed provider authorization failed; check the token");
    if (response.status === 429) throw fail("rate_limited", "Managed provider rate limit exceeded");
    throw fail("unavailable", `Managed provider returned HTTP ${response.status}`);
  }
  let body: unknown;
  try {
    const limit = path === "/models" ? 2 * 1024 * 1024 : 16 * 1024 * 1024;
    const reader = response.body?.getReader();
    if (!reader) throw new Error("empty response");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) throw new Error("response too large");
        chunks.push(value);
      }
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } finally { await reader.cancel(); }
  } catch {
    if (options.signal?.aborted) throw fail("timeout", "Managed provider request timed out");
    throw fail("invalid_response", "Managed provider returned invalid JSON");
  }
  return { status: response.status, latencyMs, body, diagnostics };
}

export async function listOpenAiModels(options: ManagedHttpOptions): Promise<Array<{ id: string }>> {
  const { body, diagnostics } = await requestJson(options, "/models");
  const data = asRecord(body)?.data;
  if (!Array.isArray(data) || data.length > 10_000) throw new ManagedProviderError("invalid_response", "Provider returned an invalid model list", diagnostics.upstreamStatus, diagnostics);
  const ids = new Set<string>();
  for (const entry of data) {
    const id = asRecord(entry)?.id;
    if (typeof id !== "string" || !id.trim() || id.length > 200 || /[\x00-\x1f\x7f]/.test(id) || (options.token && id.includes(options.token))) {
      throw new ManagedProviderError("invalid_response", "Provider returned an invalid model ID", diagnostics.upstreamStatus, diagnostics);
    }
    ids.add(id);
  }
  return [...ids].sort().map((id) => ({ id }));
}

export async function callOpenAiEmbedding(options: ManagedHttpOptions & { texts: string[]; expectedDimensions?: number }): Promise<EmbeddingCallResult> {
  const { status, latencyMs, body, diagnostics } = await requestJson(options, "/embeddings", { model: options.modelId, input: options.texts });
  const data = asRecord(body)?.data;
  if (!Array.isArray(data) || data.length !== options.texts.length) throw new ManagedProviderError("invalid_response", "Embedding response does not match the request shape", status, diagnostics);
  const vectors = data.map((entry) => {
    const embedding = asRecord(entry)?.embedding;
    if (!Array.isArray(embedding) || embedding.length === 0 || embedding.some((value) => typeof value !== "number" || !Number.isFinite(value))) {
      throw new ManagedProviderError("invalid_vector", "Embedding response contains an invalid vector", status, diagnostics);
    }
    return embedding as number[];
  });
  if (options.expectedDimensions !== undefined) {
    for (const vector of vectors) {
      if (vector.length !== options.expectedDimensions) {
        throw new ManagedProviderError("dimension_mismatch", `Embedding dimension ${vector.length} does not match configured ${options.expectedDimensions}`, status, diagnostics);
      }
    }
  }
  return { status, latencyMs, vectors, tokenUsage: tokenUsageOf(body) };
}

export async function callOpenAiRerank(options: ManagedHttpOptions & { query: string; documents: string[] }): Promise<RerankCallResult> {
  const { status, latencyMs, body, diagnostics } = await requestJson(options, "/rerank", { model: options.modelId, query: options.query, documents: options.documents });
  const results = asRecord(body)?.results;
  if (!Array.isArray(results)) throw new ManagedProviderError("invalid_response", "Rerank response has no results array", status, diagnostics);
  const scores = results.map((entry) => {
    const record = asRecord(entry);
    const index = record?.index;
    const score = record?.relevance_score ?? record?.score;
    if (!Number.isInteger(index) || typeof score !== "number" || !Number.isFinite(score) || (index as number) < 0 || (index as number) >= options.documents.length) {
      throw new ManagedProviderError("invalid_response", "Rerank response contains an invalid result entry", status, diagnostics);
    }
    return { index: index as number, score };
  });
  return { status, latencyMs, scores, tokenUsage: tokenUsageOf(body) };
}

export interface ManagedChatMessage { role: "system" | "user" | "assistant"; content: string; }
export interface VisionPreview { mimeType: string; data: string; }
interface VisionMessage {
  role: "user";
  content: [{ type: "text"; text: string }, { type: "image_url"; image_url: { url: string } }];
}

/** Only locally decoded, bounded previews. No model-side retrieval of user-supplied URLs. */
export function callOpenAiVision(options: ManagedHttpOptions, image: VisionPreview, prompt: string, probe = false) {
  if (!["image/png", "image/jpeg"].includes(image.mimeType) || image.data.length > 2_000_000 || !/^[a-zA-Z0-9+/]+=*$/.test(image.data))
    throw new Error("Invalid vision preview");
  const message: VisionMessage = { role: "user", content: [
    { type: "text", text: prompt },
    { type: "image_url", image_url: { url: `data:${image.mimeType};base64,${image.data}` } },
  ] };
  // Some gateways count reasoning towards max_tokens. Test the same JSON
  // transport and bounded output budget that a real description will use.
  return callOpenAiChat({ ...options, messages: [message], maxTokens: 768, responseFormat: { type: "json_object" } },
    probe ? visionProbeFailure : undefined);
}

export async function probeOpenAiMemory(options: ManagedHttpOptions) {
  const { candidateInsightOutputSchema, scanCandidateContent } = await import("./candidate-insight.js");
  // Reasoning can share the completion budget with the visible JSON. Leave room
  // in this single synthetic request without retrying or changing extraction limits.
  return callOpenAiChat({
    ...options, responseFormat: { type: "json_object" }, maxTokens: 768,
    prompt: 'Return one bare JSON object for synthetic evidence probe-1 (a test passed). Use exactly four fields. '
      + 'Set "kind" to "fact" and "evidenceRefs" to ["probe-1"]. Write "statement" and "whyProposed" as short, nonempty strings.',
  }, jsonProbeCheck("memory", output => {
    const parsed = candidateInsightOutputSchema.safeParse(output);
    if (!parsed.success || parsed.data.kind !== "fact" || scanCandidateContent(output)) return "memory_probe_schema";
    if (parsed.data.evidenceRefs.length !== 1 || parsed.data.evidenceRefs[0] !== "probe-1") return "memory_probe_evidence";
  }));
}

type ChatResponseCheck = (content: unknown, finishReason?: string) => ManagedProviderDiagnostics["reason"];

function jsonProbeCheck(kind: "memory" | "vision", validate: (value: unknown) => ManagedProviderDiagnostics["reason"]): ChatResponseCheck {
  return (content, finishReason) => {
    switch (finishReason?.toLowerCase()) {
      case "length": case "max_tokens": return `${kind}_probe_truncated`;
      case "content_filter": case "safety": return `${kind}_probe_blocked`;
    }
    if (content == null || (typeof content === "string" && !content.trim())) return `${kind}_probe_empty`;
    if (typeof content !== "string") return `${kind}_probe_format`;
    let output: unknown;
    try { output = JSON.parse(content); }
    catch { return `${kind}_probe_format`; }
    return validate(output);
  };
}

const visionProbeFailure = jsonProbeCheck("vision", output => {
  const color = asRecord(output)?.color;
  if (typeof color !== "string" || !color.trim()) return "vision_probe_format";
  if (/^unknown$/i.test(color.trim())) return "vision_probe_no_image";
  if (!/^red[.!]?$/i.test(color.trim())) return "vision_probe_mismatch";
});

export async function probeOpenAiVision(options: ManagedHttpOptions) {
  const { default: sharp } = await import("sharp");
  const bytes = await sharp({ create: { width: 128, height: 128, channels: 3, background: "#ff0000" } }).png().toBuffer();
  return callOpenAiVision(options, { mimeType: "image/png", data: bytes.toString("base64") },
    'Inspect the square in the attached image. Return only a JSON object with a single key "color". Use one basic English color name for the dominant color. If the image is missing, use "unknown".', true);
}
export interface ManagedChatGenerationOptions { temperature?: number; enableThinking?: boolean; }
export function validateChatGenerationOptions(options: ManagedChatGenerationOptions): ManagedChatGenerationOptions {
  const { temperature, enableThinking } = options;
  if ((temperature !== undefined && (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)) ||
      (enableThinking !== undefined && typeof enableThinking !== "boolean")) throw new Error("invalid_chat_generation_options");
  return { ...(temperature !== undefined ? { temperature } : {}), ...(enableThinking !== undefined ? { enableThinking } : {}) };
}
export async function callOpenAiChat(options: ManagedHttpOptions & ManagedChatGenerationOptions & {
  prompt?: string; messages?: (ManagedChatMessage | VisionMessage)[]; maxTokens?: number; responseFormat?: {type: "text" | "json_object"};
}, check?: ChatResponseCheck): Promise<ChatCallResult> {
  const controls = validateChatGenerationOptions(options);
  const { status, latencyMs, body, diagnostics } = await requestJson(options, "/chat/completions", {
    model: options.modelId,
    messages: options.messages ?? [{ role: "user", content: options.prompt ?? "" }],
    ...(options.responseFormat ? {response_format: options.responseFormat} : {}),
    max_tokens: Math.max(1, Math.min(options.maxTokens ?? 16, 32768)),
    ...(controls.temperature !== undefined ? { temperature: controls.temperature } : {}),
    ...(controls.enableThinking !== undefined ? { enable_thinking: controls.enableThinking } : {}),
  });
  const choices = asRecord(body)?.choices;
  const choice = Array.isArray(choices) ? asRecord(choices[0]) : undefined;
  const content = asRecord(choice?.message)?.content;
  const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : undefined;
  const reason = check?.(content, finishReason);
  if (reason) throw new ManagedProviderError("invalid_response", "Unexpected model response", status, { ...diagnostics, reason });
  if (typeof content !== "string") throw new ManagedProviderError("invalid_response", "Chat response has no message content", status, diagnostics);
  return { status, latencyMs, text: content, finishReason, tokenUsage: tokenUsageOf(body) };
}
