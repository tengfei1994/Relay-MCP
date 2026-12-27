import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import Fastify from "fastify";
import sharp from "sharp";
import { PROVIDER_CONFIG_MIGRATION } from "../src/knowledge/migrations/030-provider-configs.js";
import { PROVIDER_RUNTIME_MIGRATION } from "../src/knowledge/migrations/034-provider-runtime.js";
import { PRODUCT_IMAGES_MIGRATION } from "../src/knowledge/migrations/057-product-images.js";
import { VISION_PROVIDER_MIGRATION } from "../src/knowledge/migrations/058-vision-provider.js";

test("vision migration preserves existing provider configuration, constraints and active reindex jobs", () => {
  const db = new Database(":memory:");
  try {
    db.exec(PROVIDER_CONFIG_MIGRATION.sql + PROVIDER_RUNTIME_MIGRATION.sql + PRODUCT_IMAGES_MIGRATION.sql);
    db.exec(`INSERT INTO knowledge_provider_configs(id,kind,provider,model_id,status,secret_ref,quota_max_calls,quota_window_ms,index_version,created_at,updated_at)
      VALUES('old','embedding','gateway','embed','pending_reindex','ref',10,30000,5,'a','b');
      INSERT INTO knowledge_provider_reindex_jobs(id,provider_id,index_version,to_model_id,created_at,updated_at)
      VALUES('job','old',5,'embed','a','b')`);
    const before = db.prepare("SELECT * FROM knowledge_provider_configs").get();
    db.pragma("foreign_keys = OFF");
    db.transaction(() => db.exec(VISION_PROVIDER_MIGRATION.sql))();
    db.pragma("foreign_keys = ON");
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    assert.deepEqual(db.prepare("SELECT * FROM knowledge_provider_configs").get(), before);
    assert.throws(() => db.exec("DELETE FROM knowledge_provider_configs WHERE id='old'"), /FOREIGN KEY/);
    const insert = db.prepare("INSERT INTO knowledge_provider_configs(id,kind,provider,model_id,created_at,updated_at) VALUES(?,?,'gateway','test','a','b')");
    insert.run("vision","vision_llm");
    assert.throws(() => insert.run("dup","vision_llm"), /UNIQUE/);
    assert.throws(() => insert.run("invalid","other"), /CHECK/);
  } finally { db.close(); }
});

test("vision is opt-in and admin only, with safe probes, bounded input, cache invalidation and graceful failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-image-vision-"));
  const env = { WORKSPACE_ROOT: root, RELAY_STATE_ROOT: join(root, "state"), DB_PATH: join(root, "app.db"),
    KNOWLEDGE_DB_PATH: join(root, "knowledge.db"), PROVIDER_SECRET_KEY_FILE: join(root,"provider.key") };
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const { db, runMigrations } = await import("../src/server/db/index.js");
  const { users } = await import("../src/server/db/schema.js");
  const { getKnowledgeStore } = await import("../src/server/knowledge-context.js");
  const { knowledgeRoutes } = await import("../src/server/routes/knowledge.js");
  const { importKnowledgeProducts } = await import("../src/knowledge/knowledge-products.js");
  runMigrations();
  db.insert(users).values([
    { id: 7, username: "admin", passwordHash: "fixture", knowledgeEnabled: true, isAdmin: true },
    { id: 8, username: "reader", passwordHash: "fixture", knowledgeEnabled: true },
    { id: 9, username: "other", passwordHash: "fixture", knowledgeEnabled: false },
  ]).run();
  const store = getKnowledgeStore(), previousFetch = globalThis.fetch;
  let logs = "";
  const app = Fastify({ logger: { stream: { write: (line: string) => { logs += line; } } } });
  app.decorate("authenticate", async (req: any) => {
    const id = Number(req.headers["x-user"] ?? 7);
    req.user = { id, isAdmin: id === 7 };
  });
  await app.register(knowledgeRoutes);
  const token = "fixture-vision-secret";
  const description = { summary: "校准对话框", controls: ["OK"], keywords: ["校准"] };
  let color = "", answer = JSON.stringify(description), calls = 0, probes = 0, analyses = 0;
  let pixels = "";
  globalThis.fetch = (async (url, init) => {
    calls++;
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + token);
    if (String(url) === "https://gateway.test/v1/models") return Response.json({ data: [{ id: "v1" }, { id: "v2" }] });
    assert.equal(String(url), "https://gateway.test/v1/chat/completions");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.messages.length, 1);
    const [text, image] = body.messages[0].content;
    assert.equal(text.type, "text");
    assert.equal(image.type, "image_url");
    assert.match(image.image_url.url, /^data:image\/png;base64,/);
    assert.doesNotMatch(String(init?.body), /private-path|private-body|private-caption|fixture-vision-secret/);
    const bytes = Buffer.from(image.image_url.url.split(",")[1], "base64");
    const meta = await sharp(bytes).metadata();
    const probe = meta.width === 128;
    assert.deepEqual(body.response_format, { type: "json_object" });
    assert.equal(body.max_tokens, 768);
    if (probe) {
      probes++;
      assert.equal(meta.height, 128);
      assert.match(text.text, /JSON/);
      assert.doesNotMatch(text.text, /\bred\b|ff0000/i);
      assert.deepEqual([...await sharp(bytes).resize(1).raw().toBuffer()], [255,0,0]);
      if (!color) return Response.json({ choices: [{
        finish_reason: "length", message: { content: "", reasoning_content: "private-thoughts red" },
      }] });
    } else {
      analyses++;
      assert.equal(meta.width, 1280);
      assert.equal(bytes.toString("base64"), pixels);
    }
    return Response.json({ choices: [{ message: { content: probe ? JSON.stringify({ color }) : answer } }] });
  }) as typeof fetch;
  try {
    const docs = join(root, "source");
    mkdirSync(docs);
    const png = await sharp({ create: { width: 1600, height: 800, channels: 3, background: "#3688af" } }).png().toBuffer();
    writeFileSync(join(docs, "private-path.png"), png);
    writeFileSync(join(docs, "private-path.md"), "# Settings\n\nprivate-body ![private-caption](private-path.png)");
    const doc = importKnowledgeProducts(store, { root: docs, sampleManagerVersion: "21.3" }).documents[0];
    store.db.prepare("INSERT INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES(?,'product','now')").run(doc);
    const base = "/api/knowledge/product-documents/" + encodeURIComponent(doc);
    const read = async () => (await app.inject({ method: "GET", url: base + "?imageMode=refs", headers: { "x-user": "8" } })).json().document;
    const ref = (await read()).images[0];
    const url = base + "/images/" + ref.imageId;
    const preview = await app.inject({ method: "GET", url: url + "/preview", headers: { "x-user": "8" } });
    assert.equal(preview.statusCode, 200);
    pixels = preview.rawPayload.toString("base64");
    assert.equal((await app.inject({ method: "GET", url: url + "/preview", headers: { "x-user": "9" } })).statusCode, 403);
    assert.equal(calls, 0);
    const provider = "/api/knowledge/providers/managed/vision";
    const configure = (modelId: string) => app.inject({ method: "POST", url: provider + "/configure",
      payload: { kind: "vision_llm", provider: "gateway", baseUrl: "https://gateway.test", modelId, token } });
    const describe = (user = "7") => app.inject({ method: "POST", url: url + "/describe",
      payload: { providerId: "vision" }, headers: { "x-user": user } });
    const truncated = await configure("v1");
    assert.equal(truncated.statusCode, 502, truncated.body);
    assert.equal(truncated.json().diagnostics.reason, "vision_probe_truncated");
    assert.match(truncated.json().error, /output limit/);
    assert.doesNotMatch(truncated.body + logs, /private-thoughts|fixture-vision-secret|data:image/);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM knowledge_provider_secrets").get().n, 0);
    color = "blue";
    const bad = await configure("v1");
    assert.equal(bad.statusCode, 502, bad.body);
    assert.equal(bad.json().diagnostics.reason, "vision_probe_mismatch");
    assert.equal(store.db.prepare("SELECT 1 FROM knowledge_provider_configs WHERE id='vision'").get(), undefined);
    color = "Red";
    const saved = await configure("v1");
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(probes, 3);
    assert.equal((await describe("8")).statusCode, 403);
    assert.equal(analyses, 0);
    const callsBeforeCorruption = calls;
    store.db.prepare("UPDATE knowledge_image_blobs SET content=zeroblob(bytes) WHERE sha256=?").run(ref.sha256);
    assert.equal((await app.inject({ method: "GET", url: url + "/preview" })).statusCode, 404);
    assert.equal((await describe()).statusCode, 409);
    assert.equal(calls, callsBeforeCorruption, "an invalid original must never reach the vision provider");
    store.db.prepare("UPDATE knowledge_image_blobs SET content=? WHERE sha256=?").run(png, ref.sha256);
    const result = await describe();
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual(result.json(), { cached: false, vision: { ...description, source: "vision_llm" } });
    assert.equal((await describe()).json().cached, true);
    assert.equal(analyses, 1);
    const enriched = (await read()).images[0];
    assert.deepEqual(enriched.vision, result.json().vision);
    const { searchPublicProductChunks } = await import("../src/knowledge/product-search-v2.js");
    const visualSearch = (productVersion="21.3") => searchPublicProductChunks(store,{query:"校准",imageMode:"refs",productVersion});
    assert.equal((await visualSearch()).references[0]?.documentId,doc);
    assert.equal((await visualSearch("wrong")).references.length,0);
    assert.equal((await searchPublicProductChunks(store,{query:"校准"})).references.length,0);
    store.db.prepare("UPDATE knowledge_product_classifications SET classification='pending' WHERE document_id=?").run(doc);
    assert.equal((await visualSearch()).references.length,0);
    store.db.prepare("UPDATE knowledge_product_classifications SET classification='product' WHERE document_id=?").run(doc);
    const intake="/api/knowledge/operations/intake";
    const selection={source:"images",limit:5};
    const bind = () => app.inject({method:"PUT",url:intake,payload:{purpose:"vision_llm",providerId:"vision",automatic:false,confirm:true}});
    const scan = () => app.inject({method:"POST",url:intake+"/preview",payload:{selection}});
    assert.equal((await app.inject({method:"GET",url:intake,headers:{"x-user":"8"}})).statusCode,403);
    assert.equal((await bind()).statusCode,200);
    const configured = (await app.inject({method:"GET",url:intake})).json();
    const memory = {purpose:"candidate_llm",providerId:null,automatic:true,generation:configured.memory.generation};
    const vision = {purpose:"vision_llm",providerId:"vision",automatic:false,generation:configured.vision.generation};
    const assign = (changes:object[]) => app.inject({method:"PUT",url:intake,payload:{changes,confirm:true}});
    assert.equal((await assign([memory, memory])).statusCode,400);
    assert.equal((await assign([memory, {...vision,generation:"stale"}])).statusCode,409);
    assert.equal((await assign([memory, {...vision,providerId:"missing"}])).statusCode,400);
    const unchanged = (await app.inject({method:"GET",url:intake})).json();
    assert.deepEqual(unchanged.memory,configured.memory);
    assert.deepEqual(unchanged.vision,configured.vision);
    assert.equal((await scan()).json().cached,1);
    assert.equal(enriched.caption, "private-caption");
    assert.equal((await app.inject({ method: "GET", url: base })).json().document.images, undefined);
    assert.equal((await configure("v2")).statusCode, 200);
    assert.equal((await visualSearch()).references.length,0);
    assert.equal((await scan()).statusCode,409);
    assert.equal(store.db.prepare("SELECT 1 FROM knowledge_image_descriptions").get(), undefined);
    assert.equal((await read()).images[0].vision, undefined);
    answer = "untrusted-private-response";
    const failed = await describe();
    assert.equal(failed.statusCode, 409);
    assert.equal(analyses, 2);
    assert.deepEqual((await read()).images[0], ref);
    answer = JSON.stringify(description);
    assert.equal((await bind()).statusCode,200);
    const batch=(await scan()).json();
    assert.equal(batch.count,1);
    const queue = (confirm:boolean) => app.inject({method:"POST",url:intake+"/queue",
      payload:{selection,token:batch.token,...(confirm ? {confirm} : {})}});
    assert.equal((await queue(false)).statusCode,400);
    assert.equal((await queue(true)).statusCode,202);
    assert.equal((await queue(true)).statusCode,409);
    assert.equal(analyses,2);
    const {processVision}=await import("../src/knowledge/vision-queue.js");
    const {intakeAccess}=await import("../src/server/intake-access.js");
    assert.equal(await processVision(store,intakeAccess),true);
    assert.equal(analyses,3);
    assert.equal((await describe()).json().cached,true);
    assert.equal((await scan()).json().count,0);
    store.db.prepare("UPDATE knowledge_image_descriptions SET analysis_json='invalid'").run();
    assert.deepEqual((await read()).images[0], ref);
    assert.equal((await describe()).json().cached, false);
    assert.deepEqual((await read()).images[0].vision, result.json().vision);
    assert.equal((await app.inject({ method: "POST", url: provider + "/token", payload: { token: null } })).statusCode, 200);
    const count = calls;
    assert.equal((await describe()).statusCode, 409);
    assert.equal((await read()).images[0].vision, undefined);
    assert.equal(calls, count);
    const output = logs + JSON.stringify(store.db.prepare("SELECT * FROM knowledge_audit").all()) + failed.body + saved.body;
    assert.doesNotMatch(output, /fixture-vision-secret|untrusted-private-response|data:image/);
    assert.ok(!output.includes(pixels));
  } finally {
    globalThis.fetch = previousFetch;
    await app.close(); store.close(); (db as any).session.client.close();
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true });
  }
});
