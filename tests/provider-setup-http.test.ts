import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("provider setup discovers models, tests before saving and persists only encrypted credentials", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "provider-setup-"));
  const keys = ["DB_PATH", "KNOWLEDGE_DB_PATH", "PROVIDER_SECRET_KEY_FILE"] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.DB_PATH = join(root, "app.db");
  process.env.KNOWLEDGE_DB_PATH = join(root, "knowledge.db");
  process.env.PROVIDER_SECRET_KEY_FILE = join(root, "provider.key");
  const token = "fixture-private-token-one";
  const replacement = "fixture-private-token-two";
  const previousFetch = globalThis.fetch;
  let mode = "ok";
  let calls: Array<{ url: string; auth: string | null; method: string; redirect?: string }> = [];
  globalThis.fetch = (async (url, init) => {
    calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), method: init?.method ?? "GET", redirect: init?.redirect });
    if (mode === "unauthorized") return new Response(token, { status: 401 });
    if (mode === "malformed") return new Response("not json " + token);
    if (mode === "redirect") return new Response(null, { status: 302, headers: { location: "https://other.test" } });
    if (mode === "models-502" || (mode === "embedding-502" && String(url).endsWith("/embeddings"))
      || (mode === "chat-502" && String(url).endsWith("/chat/completions"))) {
      return new Response("private upstream error " + token, { status: 502, headers: { "x-request-id": "gateway-request-123", "content-type": "text/html" } });
    }
    if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "embed-model", secret: token }, { id: "chat-model" }, { id: "embed-model" }] });
    const body = JSON.parse(String(init?.body));
    if (mode === "memory-cutoff" || mode === "memory-ok") {
      const limited = mode === "memory-cutoff" || body.max_tokens < 320;
      const content = limited ? "private-partial" : JSON.stringify({
        kind: "fact", statement: "Passed", whyProposed: "Test", evidenceRefs: ["probe-1"],
      });
      return Response.json({ choices: [{ finish_reason: limited ? "length" : "stop",
        message: { content, reasoning_content: "private-reasoning" } }] }, { headers: { "x-request-id": "gateway-memory-123" } });
    }
    if (String(url).endsWith("/embeddings")) {
      assert.equal(body.model, "embed-model");
      return Response.json({ data: [{ embedding: [0.1, 0.2, 0.3] }] });
    }
    return Response.json({ choices: [{ message: { content: "ok" } }] });
  }) as typeof fetch;
  const { default: Fastify } = await import("fastify");
  const { db, runMigrations } = await import("../src/server/db/index.js");
  const { knowledgeRoutes } = await import("../src/server/routes/knowledge.js");
  const { getKnowledgeStore } = await import("../src/server/knowledge-context.js");
  runMigrations();
  const store = getKnowledgeStore();
  let logs = "";
  const app = Fastify({ logger: { stream: { write: (line: string) => { logs += line; } } } });
  app.decorate("authenticate", async (req: any) => { req.user = { id: 7, isAdmin: req.headers["x-reader"] !== "true" }; });
  await app.register(knowledgeRoutes);
  const base = "/api/knowledge/providers/managed";
  const connections = "/api/knowledge/providers/connections";
  const setup = { kind: "embedding", provider: "gateway", baseUrl: "https://gateway.test", modelId: "embed-model", token };
  try {
    await t.test("only administrators can discover, save or clear credentials", async () => {
      for (const [url, payload] of [
        [base + "/models", { baseUrl: setup.baseUrl, token }],
        [base + "/embed/configure", setup],
        [base + "/embed/token", { token: null }],
      ] as const) {
        const response = await app.inject({ method: "POST", url, payload, headers: { "x-reader": "true" } });
        assert.equal(response.statusCode, 403, response.body);
      }
      assert.equal(calls.length, 0);
    });
    await t.test("root and /v1 URLs discover sanitized unique model IDs using bearer auth", async () => {
      for (const baseUrl of ["https://gateway.test", "https://gateway.test/v1/"]) {
        const response = await app.inject({ method: "POST", url: base + "/models", payload: { baseUrl, token } });
        assert.equal(response.statusCode, 200, response.body);
        assert.deepEqual(response.json().models, [{ id: "chat-model" }, { id: "embed-model" }]);
        assert.ok(!response.body.includes(token));
        assert.deepEqual(calls.at(-1), { url: "https://gateway.test/v1/models", auth: "Bearer " + token, method: "GET", redirect: "error" });
      }
    });
    await t.test("connection APIs restrict credentials to the saved host and expose only sanitized catalogs", async () => {
      const payload = { name:"botcf", baseUrl:setup.baseUrl, token };
      const model = { kind:"wiki_llm", modelId:"chat-model" };
      const headers = { "x-reader": "true" };
      const before = calls.length;
      for (const request of [
        { method:"GET",url:connections },
        { method:"POST",url:connections,payload },
        { method:"PUT",url:connections+"/example",payload },
        { method:"POST",url:connections+"/example/models",payload:{modelIds:[model.modelId]} },
        { method:"DELETE",url:connections+"/example/models",payload:{modelId:model.modelId} },
        { method:"POST",url:connections+"/example/refresh",payload:{} },
        { method:"POST",url:connections+"/example/prepare",payload:model },
        { method:"DELETE",url:connections+"/example" },
      ] as const) assert.equal((await app.inject({...request,headers})).statusCode,403);
      assert.equal(calls.length,before);
      const create = await app.inject({method:"POST",url:connections,payload});
      assert.equal(create.statusCode,200,create.body);
      const catalog = await app.inject({method:"GET",url:connections});
      assert.equal(catalog.headers["cache-control"],"no-store");
      assert.deepEqual(catalog.json().connections[0].models,["chat-model","embed-model"]);
      assert.doesNotMatch(create.body+catalog.body,/fixture-private|managed:\/\/|secret_ref/);
      const path = connections+"/"+create.json().id;
      for (const [url,body] of [
        [path+"/refresh",{}], [path+"/prepare",model], [connections,{name:"new",providerId:"old"}],
      ] as const) {
        const response = await app.inject({method:"POST",url,payload:{...body,baseUrl:"https://other.invalid"}});
        assert.equal(response.statusCode,400,response.body);
      }
      assert.equal(calls.length,before+1);
      assert.deepEqual(create.json().includedModels,[]);
      assert.equal((await app.inject({method:"POST",url:path+"/prepare",payload:model})).statusCode,409);
      assert.equal((await app.inject({method:"PUT",url:path,payload:{name:"abc",baseUrl:"https://other.invalid"}})).statusCode,409);
      assert.equal(calls.length,before+1);
      const include = await app.inject({method:"POST",url:path+"/models",payload:{modelIds:[model.modelId]}});
      assert.deepEqual(include.json().includedModels,[model.modelId]);
      const summary = (await app.inject({method:"GET",url:connections+"?view=summary"})).json().connections[0];
      assert.deepEqual(Object.keys(summary).sort(),["baseUrl","hasModels","id","name","updatedAt"]);
      assert.equal(summary.hasModels,true);
      const selected = (await app.inject({method:"GET",url:connections+"?view=selected"})).json().connections[0];
      assert.deepEqual(selected.models,[model.modelId]);
      const prepare = await app.inject({method:"POST",url:path+"/prepare",payload:model});
      assert.equal(prepare.statusCode,200,prepare.body);
      assert.deepEqual(Object.keys(prepare.json()),["providerId"]);
      assert.equal(calls.at(-1)?.url,"https://gateway.test/v1/chat/completions");
      const saved = store.db.prepare("SELECT secret_ref,last_test_at FROM knowledge_provider_configs WHERE id=?");
      const providerId = prepare.json().providerId;
      const original = saved.get(providerId) as {secret_ref:string;last_test_at:string};
      const replace = () => app.inject({method:"PUT",url:path,payload:{...payload,token:replacement}});
      mode = "unauthorized";
      assert.equal((await replace()).statusCode,502);
      assert.deepEqual(saved.get(providerId),original);
      mode = "chat-502";
      const previousCalls = calls.length;
      const edited = await replace();
      assert.equal(edited.statusCode,200,edited.body);
      assert.deepEqual(calls.slice(previousCalls).map(c=>[c.method,c.url]),[["GET","https://gateway.test/v1/models"]]);
      const updated = saved.get(providerId) as {secret_ref:string;last_test_at:string|null};
      assert.notEqual(updated.secret_ref,original.secret_ref);
      assert.equal(updated.last_test_at,null);
      const probe = await app.inject({method:"POST",url:base+"/"+providerId+"/test",payload:{}});
      assert.equal(probe.json().report.ok,false);
      assert.equal(probe.json().report.httpStatus,502);
      assert.equal(calls.at(-1)?.auth,"Bearer "+replacement);
      assert.doesNotMatch(edited.body+probe.body,/private upstream|fixture-private|managed:\/\//);
      mode = "ok";
      assert.equal((await app.inject({method:"DELETE",url:path})).statusCode,409);
      assert.equal((await app.inject({method:"DELETE",url:base+"/"+prepare.json().providerId})).statusCode,200);
      assert.equal((await app.inject({method:"DELETE",url:path+"/models",payload:{modelId:model.modelId}})).statusCode,200);
      assert.equal((await app.inject({method:"DELETE",url:path})).statusCode,200);
    });
    await t.test("Memory prepare and retest explain truncated HTTP 200 replies without binding or leaking output", async () => {
      const created = await app.inject({ method: "POST", url: connections, payload: { name: "memory", baseUrl: setup.baseUrl, token } });
      const path = connections + "/" + created.json().id;
      const model = { kind: "candidate_llm", modelId: "chat-model" };
      await app.inject({ method: "POST", url: path + "/models", payload: { modelIds: [model.modelId] } });
      const prepare = () => app.inject({ method: "POST", url: path + "/prepare", payload: model });
      mode = "memory-cutoff";
      const cutoff = await prepare();
      assert.equal(cutoff.statusCode, 502, cutoff.body);
      assert.equal(cutoff.json().diagnostics.reason, "memory_probe_truncated");
      assert.equal(cutoff.json().diagnostics.upstreamStatus, 200);
      assert.equal(cutoff.json().diagnostics.upstreamRequestId, "gateway-memory-123");
      assert.match(cutoff.json().error, /output limit/);
      assert.equal(store.db.prepare("SELECT 1 FROM knowledge_provider_configs WHERE kind='candidate_llm'").get(), undefined);
      mode = "memory-ok";
      const saved = await prepare();
      assert.equal(saved.statusCode, 200, saved.body);
      mode = "memory-cutoff";
      const provider = base + "/" + saved.json().providerId;
      const tested = await app.inject({ method: "POST", url: provider + "/test", payload: {} });
      assert.equal(tested.json().report.ok, false);
      assert.equal(tested.json().report.httpStatus, 200);
      assert.match(tested.json().report.failureMessage, /output limit/);
      assert.equal(store.db.prepare("SELECT 1 FROM knowledge_intake_settings WHERE purpose='candidate_llm'").get(), undefined);
      assert.doesNotMatch(cutoff.body + tested.body + logs + JSON.stringify(store.db.prepare("SELECT * FROM knowledge_audit").all()),
        /private-partial|private-reasoning|fixture-private-token/);
      mode = "ok";
      assert.equal((await app.inject({ method: "DELETE", url: provider })).statusCode, 200);
      assert.equal((await app.inject({ method: "DELETE", url: path + "/models", payload: { modelId: model.modelId } })).statusCode, 200);
      assert.equal((await app.inject({ method: "DELETE", url: path })).statusCode, 200);
    });
    await t.test("credential-bearing URLs and upstream failures never echo tokens", async () => {
      const count = calls.length;
      for (const baseUrl of ["https://user:pass@gateway.test", "https://gateway.test?token=" + token, "https://gateway.test#" + token]) {
        const response = await app.inject({ method: "POST", url: base + "/models", payload: { baseUrl, token } });
        assert.equal(response.statusCode, 400);
        assert.ok(!response.body.includes(token));
      }
      assert.equal(calls.length, count);
      for (mode of ["unauthorized", "malformed", "redirect"]) {
        const response = await app.inject({ method: "POST", url: base + "/models", payload: { baseUrl: setup.baseUrl, token } });
        assert.equal(response.statusCode, 502, response.body);
        assert.ok(!response.body.includes(token));
      }
      mode = "ok";
    });
    await t.test("save probes the selected model and derives dimensions without leaking or storing plaintext", async () => {
      const response = await app.inject({ method: "POST", url: base + "/embed/configure", payload: setup });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json().provider.dimensions, 3);
      assert.equal(response.json().provider.tokenConfigured, true);
      assert.equal(response.json().report.ok, true);
      assert.ok(!response.body.includes(token));
      const summary = await app.inject({ method: "GET", url: "/api/knowledge/operations/providers" });
      assert.equal(summary.statusCode, 200, summary.body);
      const listed = summary.json().providers.find((provider: Record<string, unknown>) => provider.id === "embed");
      assert.equal(listed?.name, "embed");
      assert.equal(listed?.kind, "embedding");
      assert.equal(listed?.modelId, "embed-model");
      assert.equal(listed?.secretConfigured, true);
      const rows = store.db.prepare("SELECT * FROM knowledge_provider_secrets").all();
      assert.equal(rows.length, 1);
      assert.ok(!JSON.stringify(rows).includes(token));
      assert.equal(readFileSync(process.env.PROVIDER_SECRET_KEY_FILE!).length, 32);
      assert.ok(!JSON.stringify(store.db.prepare("SELECT * FROM knowledge_audit").all()).includes(token));
      store.db.pragma("wal_checkpoint(TRUNCATE)");
      assert.ok(!readFileSync(process.env.KNOWLEDGE_DB_PATH!).includes(Buffer.from(token)));
      const freshRuntime = (await import("../src/knowledge/provider-setup.js")).createManagedProviderRegistry(store);
      assert.equal((await freshRuntime.probe("embed", 7)).ok, true);
      assert.equal(calls.at(-1)?.auth, "Bearer " + token);
    });
    await t.test("setup errors identify discovery versus embedding failures and correlate safe logs without saving", async () => {
      const before = JSON.stringify(store.db.prepare("SELECT * FROM knowledge_provider_configs").all());
      for (const [failure, stage, method, endpoint, count] of [
        ["models-502", "models", "GET", "/models", 1],
        ["embedding-502", "embedding", "POST", "/embeddings", 2],
      ] as const) {
        mode = failure; calls = []; logs = "";
        const response = await app.inject({ method: "POST", url: base + "/embed/configure", payload: setup });
        assert.equal(response.statusCode, 502);
        const body = response.json();
        assert.deepEqual(body.diagnostics, { stage, method, endpoint, upstreamStatus: 502, upstreamRequestId: "gateway-request-123", responseFormat: "html" });
        assert.match(body.error, new RegExp(method + " " + endpoint));
        assert.match(body.error, /gateway-request-123/);
        assert.match(body.requestId, /^[a-f0-9-]{36}$/);
        assert.ok(body.error.includes(body.requestId), "the existing frontend must display the Relay diagnostic ID");
        assert.equal(response.headers["cache-control"], "no-store");
        const diagnosticLog = logs.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((entry) => entry.event === "provider_setup_failed");
        assert.equal(diagnosticLog.requestId, body.requestId);
        assert.deepEqual(diagnosticLog.diagnostics, body.diagnostics);
        assert.doesNotMatch(response.body + logs, /fixture-private-token-one|private upstream error/);
        assert.equal(calls.length, count);
        assert.equal(JSON.stringify(store.db.prepare("SELECT * FROM knowledge_provider_configs").all()), before);
        assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM knowledge_provider_secrets").get().n, 1);
      }
      mode = "ok";
    });
    await t.test("a new standalone configuration cannot overwrite an existing ID or change its purpose", async () => {
      const before = calls.length;
      for (const payload of [{...setup,createOnly:true},{...setup,kind:"wiki_llm"}]) {
        const response = await app.inject({method:"POST",url:base+"/embed/configure",payload});
        assert.equal(response.statusCode,409,response.body);
      }
      assert.equal(calls.length,before);
    });
    await t.test("failed validation leaves the working provider and credential intact", async () => {
      mode = "unauthorized";
      const failed = await app.inject({ method: "POST", url: base + "/embed/configure", payload: { ...setup, token: replacement } });
      assert.equal(failed.statusCode, 502, failed.body);
      mode = "ok";
      const unknown = await app.inject({ method: "POST", url: base + "/embed/configure", payload: { ...setup, modelId: "not-listed" } });
      assert.equal(unknown.statusCode, 400, unknown.body);
      const tested = await app.inject({ method: "POST", url: base + "/embed/test", payload: {} });
      assert.equal(tested.json().report.ok, true);
      assert.equal(calls.at(-1)?.auth, "Bearer " + token);
    });
    await t.test("rotation replaces the encrypted credential and clearing disables the provider", async () => {
      const rotated = await app.inject({ method: "POST", url: base + "/embed/token", payload: { token: replacement } });
      assert.equal(rotated.statusCode, 200, rotated.body);
      await app.inject({ method: "POST", url: base + "/embed/test", payload: {} });
      assert.equal(calls.at(-1)?.auth, "Bearer " + replacement);
      assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM knowledge_provider_secrets").get().n, 1);
      const cleared = await app.inject({ method: "POST", url: base + "/embed/token", payload: { token: null } });
      assert.equal(cleared.statusCode, 200, cleared.body);
      assert.equal(cleared.json().provider.tokenConfigured, false);
      assert.equal(cleared.json().provider.status, "disabled");
      assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM knowledge_provider_secrets").get().n, 0);
      const count = calls.length;
      await app.inject({ method: "POST", url: base + "/embed/test", payload: {} });
      assert.equal(calls.length, count);
    });
    await t.test("administrators can delete a managed provider and its encrypted credential", async () => {
      const deleted = await app.inject({ method: "DELETE", url: base + "/embed" });
      assert.equal(deleted.statusCode, 200, deleted.body);
      assert.deepEqual(deleted.json(), { id: "embed", deleted: true });
      assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM knowledge_provider_configs WHERE id=?").get("embed").n, 0);
      assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM knowledge_provider_secrets").get().n, 0);
    });
  } finally {
    await app.close();
    store.close();
    (db as any).session.client.close();
    globalThis.fetch = previousFetch;
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
    rmSync(root, { recursive: true, force: true });
  }
});
