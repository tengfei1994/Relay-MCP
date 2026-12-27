import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { callOpenAiEmbedding, callOpenAiRerank, callOpenAiChat, listOpenAiModels, ManagedProviderError, probeOpenAiMemory, probeOpenAiVision } from "../src/knowledge/provider-probe.js";

test("Memory tests allow room for reasoning and preserve safe diagnostics without retrying or weakening evidence checks", async () => {
  const fact = { kind: "fact", statement: "Test passed", whyProposed: "Observed", evidenceRefs: ["probe-1"] };
  const valid = JSON.stringify(fact);
  const token = "secret-memory-token";
  const budgets: number[] = [];
  const probe = (content: unknown, finish: string) => probeOpenAiMemory({
    baseUrl: "https://gateway.test/v1", modelId: "qwen3.8-flash", token,
    fetchImpl: async (_, init) => {
      const body = JSON.parse(String(init?.body));
      budgets.push(body.max_tokens);
      return Response.json({
        choices: [{ message: { content, reasoning_content: "private-reasoning" }, finish_reason: finish }],
        usage: { prompt_tokens: 107, completion_tokens: 312, total_tokens: 419 },
      }, { headers: { "x-request-id": "gateway-memory-123" } });
    },
  });
  for (const [content, finish, reason] of [
    ['{"kind":"fact"', "length", "memory_probe_truncated"],
    [valid, "MAX_TOKENS", "memory_probe_truncated"],
    [null, "SAFETY", "memory_probe_blocked"],
    [valid, "content_filter", "memory_probe_blocked"],
    [null, "stop", "memory_probe_empty"],
    ["  ", "stop", "memory_probe_empty"],
    [fact, "stop", "memory_probe_format"],
    ["private-reply", "private-finish", "memory_probe_format"],
    [JSON.stringify({ ...fact, statement: "" }), "stop", "memory_probe_schema"],
    [JSON.stringify({ ...fact, kind: "hypothesis" }), "stop", "memory_probe_schema"],
    [JSON.stringify({ ...fact, statement: "password=" + token }), "stop", "memory_probe_schema"],
    [JSON.stringify({ ...fact, thought: "private-thought" }), "stop", "memory_probe_schema"],
    [JSON.stringify({ ...fact, evidenceRefs: ["probe-1", "probe-1"] }), "stop", "memory_probe_evidence"],
    [JSON.stringify({ ...fact, evidenceRefs: ["private-other"] }), "stop", "memory_probe_evidence"],
  ] as const) {
    const before = budgets.length;
    await assert.rejects(probe(content, finish), (error: unknown) => {
      assert.ok(error instanceof ManagedProviderError);
      assert.equal(error.code, "invalid_response");
      assert.equal(error.retryable, false);
      assert.deepEqual(error.diagnostics, {
        stage: "inference", method: "POST", endpoint: "/chat/completions", upstreamStatus: 200,
        upstreamRequestId: "gateway-memory-123", responseFormat: "json", reason,
      });
      assert.doesNotMatch(error.message + JSON.stringify(error), /private-|secret-memory-token|probe-1/);
      return true;
    });
    assert.equal(budgets.length, before + 1);
  }
  const result = await probe(valid, "stop");
  assert.equal(result.tokenUsage?.completionTokens, 312);
  assert.ok(budgets.every(value => value === 768));
});

test("vision setup distinguishes truncated, empty, malformed and incorrect answers without exposing model output", async () => {
  const token = "secret-vision-token";
  const probe = (content: unknown, finish_reason: string) => probeOpenAiVision({
    baseUrl: "https://gateway.test/v1", modelId: "gemini-3.6-flash", token,
    fetchImpl: async () => Response.json({
      choices: [{ message: { content, reasoning_content: "private-reasoning red" }, finish_reason }],
    }, { headers: { "x-request-id": "gateway-vision-123" } }),
  });
  for (const [content, finish, reason] of [
    ["", "length", "vision_probe_truncated"],
    [null, "MAX_TOKENS", "vision_probe_truncated"],
    ['{"color":"red"}', "length", "vision_probe_truncated"],
    [null, "content_filter", "vision_probe_blocked"],
    ["  ", "stop", "vision_probe_empty"],
    [null, "stop", "vision_probe_empty"],
    ["private-reply red", "stop", "vision_probe_format"],
    ["red", "stop", "vision_probe_format"],
    ['{"color":"unknown"}', "stop", "vision_probe_no_image"],
    ['{"answer":"red"}', "stop", "vision_probe_format"],
    ['{"color":"not red"}', "stop", "vision_probe_mismatch"],
    ['{"color":"blue","note":"red"}', "stop", "vision_probe_mismatch"],
    [JSON.stringify({color:token}), "private-finish", "vision_probe_mismatch"],
  ] as const) {
    await assert.rejects(probe(content, finish), (error: unknown) => {
      assert.ok(error instanceof ManagedProviderError);
      assert.equal(error.code, "invalid_response");
      assert.equal(error.retryable, false);
      assert.deepEqual(error.diagnostics, {
        stage: "inference", method: "POST", endpoint: "/chat/completions", upstreamStatus: 200,
        upstreamRequestId: "gateway-vision-123", responseFormat: "json", reason,
      });
      assert.doesNotMatch(error.message + JSON.stringify(error), /private-|secret-vision-token|data:image/);
      return true;
    });
  }
  assert.equal((await probe('{"color":" RED "}', "stop")).status, 200);
});

test("provider diagnostics preserve HTTP evidence while excluding upstream bodies and unsafe identifiers", async (t) => {
  const token = "fixture-private-provider-token";
  let requestId = "upstream-request-42";
  let mode = "http-error";
  const server = createServer((request, response) => {
    request.resume();
    if (mode === "timeout") return;
    response.setHeader("x-request-id", requestId);
    response.setHeader("content-type", "application/json");
    response.writeHead(mode === "http-error" ? 502 : 200);
    response.end(mode === "invalid-json" ? "not JSON " + token : JSON.stringify({ error: { message: token }, data: [{ embedding: ["invalid"] }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const options = { baseUrl: `http://127.0.0.1:${port}/v1`, modelId: "fixture-model", token };
  const capture = async (operation: () => Promise<unknown>) => {
    try { await operation(); assert.fail("Expected provider failure"); }
    catch (error) { assert.ok(error instanceof ManagedProviderError); return error; }
  };
  try {
    await t.test("every operation identifies its failed endpoint and upstream response", async () => {
      for (const [stage, method, endpoint, call] of [
        ["models", "GET", "/models", () => listOpenAiModels(options)],
        ["embedding", "POST", "/embeddings", () => callOpenAiEmbedding({ ...options, texts: ["probe"] })],
        ["rerank", "POST", "/rerank", () => callOpenAiRerank({ ...options, query: "probe", documents: ["probe"] })],
        ["inference", "POST", "/chat/completions", () => callOpenAiChat({ ...options, prompt: "probe" })],
      ] as const) {
        const error = await capture(call);
        assert.deepEqual((error as any).diagnostics, { stage, method, endpoint, upstreamStatus: 502, upstreamRequestId: requestId, responseFormat: "json" });
        assert.match(error.message, new RegExp(method + " " + endpoint));
        assert.doesNotMatch(error.message + JSON.stringify(error), new RegExp(token));
      }
    });
    await t.test("echoed tokens and malformed request IDs never become diagnostic output", async () => {
      for (requestId of [token, "prefix-" + token, Buffer.from(token).toString("base64url"), "<html>bad</html>", "x".repeat(129)]) {
        const error = await capture(() => listOpenAiModels(options));
        assert.equal((error as any).diagnostics?.upstreamRequestId, undefined);
        assert.ok(!error.message.includes(requestId));
      }
      requestId = "upstream-request-42";
    });
    await t.test("invalid JSON and invalid vectors retain the successful HTTP response evidence", async () => {
      for (mode of ["invalid-json", "invalid-vector"]) {
        const error = await capture(() => callOpenAiEmbedding({ ...options, texts: ["probe"] }));
        assert.equal(error.code, mode === "invalid-json" ? "invalid_response" : "invalid_vector");
        assert.equal((error as any).diagnostics?.stage, "embedding");
        assert.equal((error as any).diagnostics?.upstreamStatus, 200);
        assert.doesNotMatch(error.message + JSON.stringify(error), new RegExp(token));
      }
    });
    await t.test("timeouts identify the attempted endpoint without inventing an upstream status", async () => {
      mode = "timeout";
      const error = await capture(() => listOpenAiModels({ ...options, signal: AbortSignal.timeout(50) }));
      assert.equal(error.code, "timeout");
      assert.deepEqual((error as any).diagnostics, { stage: "models", method: "GET", endpoint: "/models" });
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await t.test("connection failures retain the attempted endpoint and hide raw transport errors", async () => {
    const error = await capture(() => listOpenAiModels({ ...options, signal: AbortSignal.timeout(2000) }));
    assert.equal(error.code, "unavailable");
    assert.deepEqual((error as any).diagnostics, { stage: "models", method: "GET", endpoint: "/models" });
    assert.ok(!error.message.includes(options.baseUrl));
  });
});
