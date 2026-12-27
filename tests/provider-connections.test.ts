import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createKnowledgeStore } from "../src/knowledge/store.js";
import { writeEngineControl } from "../src/knowledge/engine-config.js";
import { KnowledgeEngineManager } from "../src/knowledge/engine-manager.js";
import { WikiGenerationService } from "../src/knowledge/wiki-generation.js";
import { configureIntake, intakeBinding } from "../src/knowledge/intake-settings.js";
import { ProviderConnections } from "../src/knowledge/provider-connections.js";
import { createManagedProviderRegistry, ProviderSetupService } from "../src/knowledge/provider-setup.js";
import { PROVIDER_MODELS_MIGRATION } from "../src/knowledge/migrations/061-provider-models.js";
import { modelLibrary, modelChoices, selectedModel, resolveModel } from "../frontend/src/knowledge/provider-models.js";

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "relay-connections-"));
  const key = process.env.PROVIDER_SECRET_KEY_FILE;
  process.env.PROVIDER_SECRET_KEY_FILE = join(root, "fixture.key");
  const store = createKnowledgeStore({ dbPath: join(root, "test.db") });
  const old = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = old;
    if (key === undefined) delete process.env.PROVIDER_SECRET_KEY_FILE; else process.env.PROVIDER_SECRET_KEY_FILE = key;
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const calls: Array<{ host: string; token: string | null; model?: string }> = [];
  const state = { fail: false, models: ["qwen3.7", "a-b", "b", "embed-1"], midProbe: () => {} };
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(String(options?.body ?? "{}"));
    const host = new URL(String(url)).host;
    const token = new Headers(options?.headers).get("authorization");
    calls.push({ host, token, model: body.model });
    if (String(url).endsWith("/models")) return Response.json({ data: state.models.map(id => ({id})) });
    state.midProbe();
    if (state.fail) return new Response("private details", { status: 502 });
    if (String(url).endsWith("/embeddings")) return Response.json({data:[{embedding:[0.1,0.2]}]});
    const content = body.messages?.[0].role === "system" ? JSON.stringify({
      title: "Sample", sections: [{ key:"common", kind:"common", title:"Summary", body:"Test", sourceRefs:["doc"] }],
    }) : !body.response_format ? "ok" : Array.isArray(body.messages[0].content)
      ? '{"color":"red"}' : JSON.stringify({ kind:"fact", statement:"passed", whyProposed:"probe", evidenceRefs:["probe-1"] });
    return Response.json({ choices: [{message:{content}}] });
  };
  const catalog = new ProviderConnections(store);
  const registry = createManagedProviderRegistry(store);
  const setup = new ProviderSetupService(store);
  const add = async (name: string) => {
    const c = await catalog.create({ name, baseUrl: "https://" + name + ".invalid", token: "fake-" + name + "-token" }, 1);
    return catalog.addModels(c.id, c.models, 1);
  };
  const secrets = () => store.db.prepare("SELECT count(*) FROM knowledge_provider_secrets").pluck().get();
  return { root, store, calls, state, catalog, registry, setup, add, secrets };
}

test("binding selects the exact gateway for identical model IDs and preserves separate purpose probes", async t => {
  const { calls, catalog, registry, add, secrets, store } = fixture(t);
  const bot = await add("botcf"), other = await add("test");
  assert.equal(calls.length, 2);
  await assert.rejects(add("BotCF"), /already in use/);
  const before = modelChoices("wiki_llm", [], catalog.list());
  const pair = before.filter(c => c.modelId === "qwen3.7");
  assert.deepEqual(pair.map(c => c.label), ["botcf-qwen3.7", "test-qwen3.7"]);
  const prepare = async (id: string, kind: string, model: string) =>
    ({providerId:(await catalog.prepare(id, kind as "wiki_llm", model, 1)).id});
  const id = await resolveModel(before, pair[1].value, "wiki_llm", prepare);
  assert.deepEqual(calls.at(-1), { host:"test.invalid", token:"Bearer fake-test-token", model:"qwen3.7" });
  const first = await catalog.prepare(bot.id, "wiki_llm", "qwen3.7", 1);
  const second = await catalog.prepare(bot.id, "wiki_llm", "a-b", 1);
  const memory = await catalog.prepare(other.id, "candidate_llm", "qwen3.7", 1);
  const vision = await catalog.prepare(other.id, "vision_llm", "qwen3.7", 1);
  assert.equal(new Set([id, first.id, second.id, memory.id, vision.id]).size, 5);
  assert.equal(secrets(), 2);
  const reloaded = modelChoices("wiki_llm", registry.list(), catalog.list());
  assert.equal(selectedModel(reloaded, id), pair[1].value);
  assert.equal(reloaded.length, before.length);
  const n = calls.length;
  assert.equal((await catalog.prepare(other.id, "wiki_llm", "qwen3.7", 1)).id, id);
  assert.equal(await resolveModel(reloaded, pair[1].value, "wiki_llm", prepare), id);
  await assert.rejects(catalog.prepare(bot.id, "wiki_llm", "QWEN3.7", 1), /listed/);
  assert.equal(calls.length, n);
  await registry.resolveCandidateProvider(first.id).complete("synthetic");
  await registry.resolveCandidateProvider(id).complete("synthetic");
  assert.deepEqual(calls.slice(-2), [
    { host:"botcf.invalid", token:"Bearer fake-botcf-token", model:"qwen3.7" },
    { host:"test.invalid", token:"Bearer fake-test-token", model:"qwen3.7" },
  ]);
  assert.doesNotMatch(JSON.stringify([catalog.list(),registry.list(),store.db.prepare("SELECT * FROM knowledge_audit").all()]),
    /fake-test-token|fake-botcf-token|managed:\/\//);
});

test("combined labels never identify connections by parsing hyphens, preserve case and distinguish collisions", () => {
  const choices = modelChoices("wiki_llm", [], [
    { id:"one", name:"a-b", baseUrl:"https://one.invalid", models:["c", "Qwen3.7"], includedModels:["c", "Qwen3.7"], updatedAt:"" },
    { id:"two", name:"a", baseUrl:"https://two.invalid", models:["b-c"], includedModels:["b-c"], updatedAt:"" },
  ]);
  assert.equal(new Set(choices.map(c => c.value)).size, 3);
  assert.equal(new Set(choices.map(c => c.label)).size, 3);
  assert.ok(choices.some(c => c.label === "a-b-Qwen3.7"));
  assert.ok(choices.some(c => c.modelId === "b-c" && c.connectionId === "two"));
  const overlap = modelChoices("wiki_llm", [{id:"botcf",kind:"wiki_llm",provider:"openai-compatible",status:"ready",modelId:"same"}],
    [{id:"one",name:"botcf",baseUrl:"https://one.invalid",models:["same"],includedModels:["same"],updatedAt:""}]);
  assert.notEqual(overlap[0].label,overlap[1].label);
});

test("startup cannot silently bind a catalog model after an interrupted Apply", async t => {
  const {root, registry, catalog, add} = fixture(t);
  writeFileSync(join(root,"engine.json"), JSON.stringify({schemaVersion:1,version:"fixture",baseUrl:"http://localhost:18190",
    relayGatewayUrl:"http://localhost:3000/internal",gatewayToken:"fixture",ownerEmail:"owner@example.invalid",ownerPassword:"fixture"}));
  const manager = new KnowledgeEngineManager({home:root,registry,fetchImpl:async()=>{throw new Error("unexpected request");}});
  writeEngineControl(root,{schemaVersion:1,apiKey:"local-test",bindings:[]});
  const connection = await add("botcf");
  const embedding = await catalog.prepare(connection.id,"embedding","embed-1",1);
  await catalog.prepare(connection.id,"wiki_llm","qwen3.7",1);
  await assert.rejects(manager.initialize({actorId:0}), /select_embedding_provider/);
  const first = manager.initialize({actorId:1,embeddingProviderId:embedding.id});
  await assert.rejects(manager.initialize({actorId:2,embeddingProviderId:"other"}), /initialization_locked/);
  await assert.rejects(first, /engine_unavailable/);
  assert.deepEqual(manager.bindings().map(b=>b.providerId), [embedding.id]);
});

test("Wiki worker follows the selected gateway, fails closed on stale or disabled bindings and never picks the first same-named model", async t => {
  const {root, store, add, calls, catalog, registry} = fixture(t);
  const home = process.env.KNOWLEDGE_ENGINE_HOME;
  process.env.KNOWLEDGE_ENGINE_HOME = root;
  t.after(() => { if (home === undefined) delete process.env.KNOWLEDGE_ENGINE_HOME; else process.env.KNOWLEDGE_ENGINE_HOME = home; });
  const now = new Date().toISOString();
  store.upsertDocument({id:"doc",kind:"product_document",title:"Sample",body:"Synthetic source",lifecycle:"approved",
    sampleManagerVersion:"1",locator:"fixture://doc",sha256:"synthetic",createdAt:now,updatedAt:now});
  store.db.prepare(`INSERT INTO knowledge_product_documents(id,document_family_id,document_type,language,authority,source_path,
    source_sha256,version,topic_group_id,normalized_content_sha256,parser_version,created_at,updated_at)
    VALUES('doc','sample','guide','en','official','doc.md','synthetic','1','topic','n','v1',?,?)`).run(now,now);
  store.db.prepare("INSERT INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES ('doc','product',?)").run(now);
  await catalog.prepare((await add("botcf")).id,"wiki_llm","qwen3.7",1);
  const p = await catalog.prepare((await add("test")).id,"wiki_llm","qwen3.7",1);
  const bind = (modelId:string) => writeEngineControl(root,{schemaVersion:1,phase:"ready",bindings:[
    {kind:"wiki_llm",providerId:p.id,modelId,indexVersion:p.indexVersion,alias:"relay-wiki"},
  ]});
  const generate = () => new WikiGenerationService(store).generate({topicGroupId:"topic"});
  const n = calls.length;
  await assert.rejects(generate(),/Choose a Wiki/);
  bind("stale-model");
  await assert.rejects(generate());
  assert.equal(calls.length,n);
  bind(p.modelId);
  assert.equal((await generate()).sourceCount,1);
  assert.deepEqual(calls.at(-1), {host:"test.invalid",token:"Bearer fake-test-token",model:"qwen3.7"});
  registry.disable(p.id,1);
  await assert.rejects(generate(),/disabled/);
  assert.equal(calls.length,n+1);
});

test("adopting a standalone model keeps its ID and index, deleting a sibling never clears shared credentials", async t => {
  const { catalog, registry, setup, store, calls, secrets } = fixture(t);
  const original = { id:"botcf-embedding", provider:"openai-compatible", baseUrl:"https://botcf.invalid", actorId:1,
    modelId:"embed-1", kind:"embedding" as const, token:"private-fixture-token" };
  await setup.configure(original);
  const before = registry.get(original.id)!;
  const connection = await catalog.create({name:"botcf",providerId:original.id}, 1);
  assert.deepEqual(registry.get(original.id), {...before, connectionId:connection.id, connectionName:connection.name});
  assert.equal(registry.pendingReindex().length, 0);
  assert.equal((await catalog.prepare(connection.id,"embedding","embed-1",1)).id, original.id);
  assert.equal(calls.length, 3);
  catalog.addModels(connection.id,["qwen3.7"],1);
  const extra = await catalog.prepare(connection.id,"wiki_llm","qwen3.7",1);
  assert.throws(() => catalog.remove(connection.id,1), /models first/);
  await assert.rejects(setup.updateToken(extra.id,null,1), /connection/);
  await assert.rejects(setup.configure(original), /already in use/);
  assert.throws(() => registry.upsert({...original,baseUrl:"https://other.invalid"}), /connection/);
  assert.throws(() => registry.rotateSecret(extra.id, "vault://other", 1));
  await setup.remove(extra.id,1);
  assert.equal(secrets(),1);
  assert.equal((await registry.probe(original.id,1)).ok,true);
  assert.equal(calls.at(-1)?.token,"Bearer private-fixture-token");
  await setup.remove(original.id,1);
  assert.equal(secrets(),1);
  catalog.removeModel(connection.id,"embed-1",1,new Set());
  catalog.removeModel(connection.id,"qwen3.7",1,new Set());
  catalog.remove(connection.id,1);
  assert.equal(secrets(),0);
  assert.deepEqual(store.db.pragma("foreign_key_check"),[]);
});

test("failed probes, catalog refresh and credential rotation respect active defaults", async t => {
  const { catalog, registry, store, calls, state, setup, add, secrets } = fixture(t);
  const connection = await add("botcf");
  const p = await catalog.prepare(connection.id,"candidate_llm","qwen3.7",1);
  const binding = configureIntake(store,1,{purpose:"candidate_llm", providerId:p.id, automatic:true});
  await assert.rejects(setup.remove(p.id,1), /processing default/);
  state.fail = true;
  await assert.rejects(catalog.prepare(connection.id,"candidate_llm","b",1));
  state.models = state.models.filter(m => m !== p.modelId);
  await assert.rejects(catalog.refresh(connection.id,1,"limited-new-token"),/original token was kept/);
  state.models.push(p.modelId);
  state.fail = false;
  state.models.push("new");
  assert.ok((await catalog.refresh(connection.id,1)).models.includes("new"));
  assert.equal(registry.list().length, 1);
  assert.deepEqual(intakeBinding(store,"candidate_llm"), binding);
  assert.equal(calls.at(-1)?.token,"Bearer fake-botcf-token");
  await catalog.refresh(connection.id,1,"good-new-token");
  assert.equal(intakeBinding(store,"candidate_llm").providerId, undefined);
  assert.equal(secrets(), 1);
  assert.equal((await registry.probe(p.id,1)).ok,true);
  assert.equal(calls.at(-1)?.token,"Bearer good-new-token");
  registry.disable(p.id, 1);
  const options = modelChoices("candidate_llm", registry.list(), catalog.list());
  assert.ok(options.find(c => c.providerId === p.id)?.disabled);
  await assert.rejects(catalog.prepare(connection.id,"candidate_llm","qwen3.7",1), /disabled/);
  assert.equal((await catalog.prepare(connection.id,"candidate_llm","qwen3.7",1,p.id)).status,"ready");
  assert.equal(intakeBinding(store,"candidate_llm").providerId,undefined);
  state.midProbe = () => store.db.prepare("UPDATE knowledge_provider_connections SET models_json='[]'").run();
  await assert.rejects(catalog.prepare(connection.id,"wiki_llm","b",1), /changed/);
  assert.equal(registry.list().length, 1);
});

test("provider edits use only the catalog and distinguish repeated credentials from rotation", async t => {
  const {catalog, registry, store, calls, state, add, secrets} = fixture(t);
  const c = await add("botcf");
  const wiki = await catalog.prepare(c.id,"wiki_llm","qwen3.7",1);
  const mem = await catalog.prepare(c.id,"candidate_llm","qwen3.7",1);
  const vision = await catalog.prepare(c.id,"vision_llm","qwen3.7",1);
  const embedding = await catalog.prepare(c.id,"embedding","embed-1",1);
  const memoryBinding = configureIntake(store,1,{purpose:"candidate_llm",providerId:mem.id,automatic:true});
  const visionBinding = configureIntake(store,1,{purpose:"vision_llm",providerId:vision.id,automatic:false});
  const before = registry.list();
  const start = calls.length;
  state.fail = true;
  state.models.push("new-llm");
  const details = {name:c.name,baseUrl:c.baseUrl};
  const refreshed = await catalog.edit(c.id,1,{...details,token:"fake-botcf-token"});
  assert.ok(refreshed.models.includes("new-llm"));
  assert.deepEqual(intakeBinding(store,"candidate_llm"),memoryBinding);
  assert.deepEqual(intakeBinding(store,"vision_llm"),visionBinding);
  assert.deepEqual(registry.list(),before);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_audit WHERE action='knowledge.connection.rotate'").pluck().get(),0);
  await catalog.edit(c.id,1,{...details,token:"rotated"});
  assert.deepEqual(calls.slice(start).map(c=>[c.token,c.model]),[
    ["Bearer fake-botcf-token",undefined],["Bearer rotated",undefined],
  ]);
  assert.equal(secrets(),1);
  assert.equal(registry.get(wiki.id)?.modelId,wiki.modelId);
  assert.equal(registry.get(embedding.id)?.indexVersion,embedding.indexVersion);
  assert.equal(registry.get(embedding.id)?.dimensions,embedding.dimensions);
  assert.ok(registry.list().every(p=>!p.lastTestAt && !p.lastErrorCode));
  assert.equal(intakeBinding(store,"candidate_llm").providerId,undefined);
  assert.equal(intakeBinding(store,"vision_llm").providerId,undefined);
  assert.throws(()=>configureIntake(store,1,{purpose:"candidate_llm",providerId:mem.id,automatic:true}),/Test/);
  assert.ok(modelChoices("vision_llm",registry.list(),[]).find(m=>m.providerId===vision.id)?.disabled);
  const choices = modelChoices("candidate_llm",registry.list(),catalog.list());
  const value = selectedModel(choices,mem.id);
  const prepare = async (id:string,kind:string,modelId:string) =>
    ({providerId:(await catalog.prepare(id,kind as "candidate_llm",modelId,1)).id});
  await assert.rejects(resolveModel(choices,value,mem.kind,prepare),/502/);
  assert.equal(registry.get(mem.id)?.lastTestAt,undefined);
  assert.equal(calls.at(-1)?.token,"Bearer rotated");
  state.fail = false;
  assert.equal(await resolveModel(choices,value,mem.kind,prepare),mem.id);
  assert.ok(registry.get(mem.id)?.lastTestAt);
});

test("a model test that finishes after credential rotation cannot approve the new credential", async t => {
  const {catalog, registry, add} = fixture(t);
  const c = await add("botcf");
  const p = await catalog.prepare(c.id,"wiki_llm","qwen3.7",1);
  const send = globalThis.fetch;
  let start!:()=>void, finish!:()=>void;
  const started = new Promise<void>(resolve => { start=resolve; });
  const gate = new Promise<void>(resolve => { finish=resolve; });
  globalThis.fetch = async (url,options) => {
    if (String(url).endsWith("/chat/completions")) { start(); await gate; }
    return send(url,options);
  };
  const pending = registry.probe(p.id,1);
  await started;
  try { await catalog.refresh(c.id,1,"new-key"); }
  finally { finish(); }
  assert.equal((await pending).errorCode,"provider_changed");
  assert.equal(registry.get(p.id)?.lastTestAt,undefined);
  assert.ok((await registry.probe(p.id,1)).ok);
});

test("upgrade keeps each managed token and active binding, including a shared model with two different purposes", async t => {
  const {catalog, registry, store, setup, add, calls, secrets} = fixture(t);
  const shared = await add("test");
  await catalog.prepare(shared.id,"wiki_llm","qwen3.7",1);
  await catalog.prepare(shared.id,"vision_llm","qwen3.7",1);
  const existing = {provider:"openai-compatible", baseUrl:"https://botcf.invalid", actorId:1};
  await setup.configure({...existing, id:"qwen", kind:"embedding", modelId:"embed-1",token:"original-embedding"});
  store.db.prepare("UPDATE knowledge_provider_configs SET index_version=2 WHERE id='qwen'").run();
  await setup.configure({...existing, id:"botcf-wikillm", kind:"wiki_llm", modelId:"qwen3.7", token:"original-wiki"});
  await setup.configure({...existing, id:"test", kind:"candidate_llm", modelId:"qwen3.7", token:"original-memory"});
  const before = configureIntake(store,1,{purpose:"candidate_llm",providerId:"test",automatic:true});
  registry.upsert({id:"external", kind:"rerank", provider:"custom", modelId:"rank", secretRef:"env://TEST", actorId:1});
  const n = calls.length;
  const keys = secrets();
  const index = registry.get("qwen");
  // Recreate the exact schema delta from an installation on 060.
  store.db.exec("DROP TABLE knowledge_provider_models; ALTER TABLE knowledge_provider_configs DROP COLUMN inherited_binding;");
  store.db.transaction(() => store.db.exec(PROVIDER_MODELS_MIGRATION.sql))();
  assert.equal(calls.length,n);
  assert.equal(secrets(),keys);
  const connections = catalog.list();
  assert.equal(connections.length,4);
  assert.equal(new Set(connections.map(c=>c.name)).size,4);
  assert.equal(connections.filter(c=>c.baseUrl === "https://botcf.invalid/v1").length,3);
  assert.deepEqual(connections.find(c=>c.id === shared.id)?.includedModels,["qwen3.7"]);
  assert.equal(modelLibrary(registry.list(),connections).find(m=>m.connectionId === shared.id)?.records.length,2);
  assert.equal(registry.get("external")?.connectionId,undefined);
  assert.deepEqual(registry.get("qwen"),{...index,inheritedBinding:true,connectionId:connections.find(c=>c.name === "qwen")?.id,connectionName:"qwen"});
  assert.equal(registry.pendingReindex().length,0);
  const after = intakeBinding(store,"candidate_llm");
  assert.deepEqual(after,{...before,connectionName:registry.get("test")!.connectionName});
  assert.equal(registry.get("botcf-wikillm")?.connectionName,"botcf-wikillm");
  assert.ok((await registry.probe("qwen",1)).ok);
  assert.equal(calls.at(-1)?.token,"Bearer original-embedding");
  assert.ok((await registry.probe("botcf-wikillm",1)).ok);
  assert.equal(calls.at(-1)?.token,"Bearer original-wiki");
  assert.deepEqual(store.db.pragma("foreign_key_check"),[]);
});

test("only added models can be assigned, catalog refresh never alters membership and deletion is all-or-nothing", async t => {
  const {catalog, registry, store, calls, state, secrets} = fixture(t);
  const c = await catalog.create({name:"one",baseUrl:"https://one.invalid",token:"key-one"},1);
  assert.equal(modelChoices("wiki_llm",[],catalog.list()).length,0);
  assert.throws(()=>catalog.addModels(c.id,["qwen3.7","other"],1),/listed/);
  assert.deepEqual(catalog.list()[0].includedModels,[]);
  await assert.rejects(catalog.prepare(c.id,"wiki_llm","qwen3.7",1),/Add a listed model/);
  assert.deepEqual(catalog.addModels(c.id,["qwen3.7","qwen3.7"],1).includedModels,["qwen3.7"]);
  assert.equal(calls.length,1);
  const memory = await catalog.prepare(c.id,"candidate_llm","qwen3.7",1);
  const wiki = await catalog.prepare(c.id,"wiki_llm","qwen3.7",1);
  configureIntake(store,1,{purpose:"candidate_llm",providerId:memory.id,automatic:true});
  const before = registry.list();
  assert.throws(()=>catalog.removeModel(c.id,"qwen3.7",1,new Set()),/in use/);
  configureIntake(store,1,{purpose:"candidate_llm",providerId:null,automatic:false});
  assert.throws(()=>catalog.removeModel(c.id,"qwen3.7",1,new Set([wiki.id])),/in use/);
  assert.deepEqual(registry.list(),before);
  state.models=["new-model"];
  await catalog.refresh(c.id,1);
  const choices = modelChoices("wiki_llm",registry.list(),catalog.list());
  assert.equal(choices.length,1);
  assert.equal(choices[0].providerId,wiki.id);
  assert.ok(choices[0].disabled);
  assert.equal(modelLibrary(registry.list(),catalog.list()).length,1);
  catalog.removeModel(c.id,"qwen3.7",1,new Set());
  assert.equal(secrets(),1);
  assert.equal(registry.list().length,0);
  assert.equal(catalog.list()[0].includedModels.length,0);
  assert.deepEqual(store.db.pragma("foreign_key_check"),[]);
});

test("editing connections never redirects saved credentials or silently migrates models", async t => {
  const {catalog, registry, calls, secrets} = fixture(t);
  const c = await catalog.create({name:"one",baseUrl:"https://one.invalid",token:"key-one"},1);
  await assert.rejects(catalog.edit(c.id,1,{name:"two",baseUrl:"https://two.invalid"}),/new token/);
  assert.equal(calls.length,1);
  const moved = await catalog.edit(c.id,1,{name:"two",baseUrl:"https://two.invalid",token:"key-two"});
  assert.equal(calls.at(-1)?.host,"two.invalid");
  assert.equal(calls.at(-1)?.token,"Bearer key-two");
  assert.equal(secrets(),1);
  catalog.addModels(c.id,["b"],1);
  const model = await catalog.prepare(c.id,"wiki_llm","b",1);
  const n = calls.length;
  await assert.rejects(catalog.edit(c.id,1,{name:"two",baseUrl:"https://third.invalid",token:"key-third"}),/Remove/);
  const renamed = await catalog.edit(c.id,1,{name:"botcf",baseUrl:moved.baseUrl});
  assert.equal(calls.length,n);
  assert.equal(renamed.id,c.id);
  const choice = modelChoices("wiki_llm",registry.list(),[renamed])[0];
  assert.equal(choice.label,"botcf-b");
  assert.equal(choice.providerId,model.id);
});
