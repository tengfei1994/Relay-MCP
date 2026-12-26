import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createKnowledgeStore, type KnowledgeStore } from "../src/knowledge/store.ts";
import { MigrationController } from "../src/knowledge/migration-control.ts";
import { searchProductBackend, getProductBackend, diffProductBackend, listEngineProductBackend, productCatalogVisibility, type ProductBackendControlPlane } from "../src/knowledge/product-backend.ts";
import { persistProductGraph, type ProductGraph } from "../src/knowledge/product-graph.ts";
import {updateProductDocumentLifecycle,correctProductMetadata} from "../src/knowledge/knowledge-products.ts";
import { WeKnoraClient } from "../src/knowledge/weknora.ts";
import type { KnowledgeReference, WeKnoraDocumentRead, WeKnoraSearchInput } from "../src/knowledge/weknora.ts";

const NOW = "2026-10-25T00:00:00.000Z";
const KB = "kb-current";
function local(store: KnowledgeStore, id: string, project?: string, environment?: string) {
  store.db.prepare("INSERT INTO knowledge_documents(id,kind,title,body,lifecycle,project_id,environment,samplemanager_version,source_locator,source_sha256,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, "product_document", "Local pump manual", "Obsolete local pump body", "approved", project ?? null, environment ?? null, "21.3", "old/" + id, "old-sha", NOW, NOW);
  store.db.prepare("INSERT INTO knowledge_product_documents(id,document_family_id,document_type,language,source_path,source_sha256,version,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(id, "pump-family", "guide", "en", "old/" + id, "old-sha", "21.3", NOW, NOW);
  store.db.prepare("INSERT OR IGNORE INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES (?,?,?)").run(id,project ? "project" : environment ? "pending" : "product",NOW);
}
function mapped(store: KnowledgeStore, id: string, values: { project?: string; environment?: string; status?: string; kb?: string; verified?: boolean; version?: string } = {}) {
  store.db.prepare("INSERT INTO knowledge_weknora_documents(id,external_document_id,external_knowledge_base_id,external_chunk_ids_json,title,normalized_content_sha256,raw_sha256,parser_version,product_version,source_path,project_id,environment,language,status,idempotency_key,created_at,updated_at,upstream_verified_at,upstream_parse_status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, "ext-" + id, values.kb ?? KB, JSON.stringify(["chunk-" + id]), "Verified pump manual", createHash("sha256").update("Actual engine body").digest("hex"), "a".repeat(64), "v2", values.version ?? "21.3", "manual/" + id + ".html#setup", values.project ?? "p1", values.environment ?? "dev", "en", values.status ?? "published", id, NOW, NOW, values.verified === false ? null : NOW, "completed");
  store.db.prepare("INSERT OR IGNORE INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES (?,'project',?)").run(id,NOW);
}
function reference(id: string, override: Partial<KnowledgeReference> = {}): KnowledgeReference {
  return { provider: "weknora", documentId: "ext-" + id, chunkId: "chunk-" + id, title: "Untrusted upstream title", version: "wrong", sourceLocator: "wrong/private/path", snippet: "Actual engine pump excerpt", score: 0.9, retrievalRunId: "run-1", ...override };
}
async function fixture(fn: (f: {
  store: KnowledgeStore; control: ProductBackendControlPlane; refs: KnowledgeReference[]; reads: string[]; searches: WeKnoraSearchInput[];
  select: () => string; fail: () => void; readResult: (value: WeKnoraDocumentRead) => void;
}) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "relay-product-backend-"));
  const store = createKnowledgeStore({ dbPath: join(root, "knowledge.db") });
  store.grantAcl("p1", 7, true); store.grantAcl("p2", 10, true);
  const controller = new MigrationController(store);
  const refs: KnowledgeReference[] = [], reads: string[] = [], searches: WeKnoraSearchInput[] = [];
  let failing = false, override: WeKnoraDocumentRead | undefined;
  const control: ProductBackendControlPlane = { knowledgeBaseId: KB, client: {
    search: async input => { searches.push(input); if (failing) throw new Error("password: upstream-secret"); return { references: refs, retrievalRunId: "run-1" }; },
    readDocument: async id => { reads.push(id); if (failing) throw new Error("password: upstream-secret"); return override ?? { documentId: id, parseStatus: "completed", title: "Upstream title", content: "Actual engine body", chunks: [{ documentId: id, chunkId: "chunk-" + id.slice(4), content: "Actual engine body", seq: 0, isEnabled: true }] }; },
  } };
  const select = () => {
    const m = controller.create({ actorId: 7, idempotencyKey: "select", sourceManifest: {} });
    store.db.prepare("UPDATE knowledge_migrations SET status='published',published_at=? WHERE id=?").run(NOW, m.id);
    store.db.prepare("INSERT INTO knowledge_integration_settings(key,value,migration_id,updated_by,updated_at) VALUES ('product_provider','weknora',?,?,?)").run(m.id, 7, NOW); return m.id;
  };
  try { await fn({ store, control, refs, reads, searches, select, fail: () => { failing = true; }, readResult: value => { override = value; } }); }
  finally { store.close(); rmSync(root, { recursive: true, force: true }); }
}
const scope = { userId: 7, projectId: "p1", environment: "dev" };

test("summary source locators survive Product DTO and citation hydration", () => fixture(async ({ store, control, refs, select }) => {
  mapped(store, "good"); select();
  store.db.prepare("UPDATE knowledge_weknora_documents SET source_path='manual.pdf' WHERE id='good'").run();
  refs.push(reference("good", { sourceLocator: "untrusted-path#page=42", sourceLocators: [{ type: "pdf", page: 42 }], matchReason: "summary_match_source_chunk" }));
  const [row] = await searchProductBackend(store, { ...scope, query: "pump" }, control);
  assert.equal(row.sourceLocator, "manual.pdf#page=42");
  assert.equal(row.citation, row.sourceLocator);
  assert.equal((row.citations as any[])[0].sourceLocator, row.sourceLocator);
  assert.deepEqual(row.sourceLocators, [{ type: "pdf", page: 42 }]);
}));

test("local product backend preserves legacy reads but filters foreign project and environment", () => fixture(async ({ store, control }) => {
  local(store, "public");
  local(store, "mine", "p1", "dev");
  local(store, "foreign", "p2", "dev");
  local(store, "production", "p1", "prod");
  const rows = await searchProductBackend(store, scope, control);
  assert.deepEqual(rows.map(row => row.id).sort(), ["mine", "public"]);
  assert.equal((await getProductBackend(store, { ...scope, documentId: "mine" }, control)).body, "Obsolete local pump body");
  await assert.rejects(getProductBackend(store, { ...scope, documentId: "foreign" }, control), /denied|not found/i);
  await assert.rejects(getProductBackend(store, { ...scope, documentId: "production" }, control), /denied|not found/i);
}));

test("engine search prefilters exact project/environment/version/current KB and verified publication", () => fixture(async ({ store, control, refs, searches, select }) => {
  mapped(store, "good");
  mapped(store, "foreign", { project: "p2" });
  mapped(store, "prod", { environment: "prod" });
  mapped(store, "staged", { status: "staged" });
  mapped(store, "deprecated", { status: "deprecated" });
  mapped(store, "unverified", { verified: false });
  mapped(store, "old-kb", { kb: "previous-kb" });
  mapped(store, "old-version", { version: "21.1" });
  select(); refs.push(reference("good"));
  const rows = await searchProductBackend(store, { ...scope, query: "pump", sampleManagerVersion: "21.3" }, control);
  assert.deepEqual(searches[0].knowledgeIds, ["ext-good"]);
  assert.equal(searches[0].documentMetadata!["ext-good"].version, "21.3");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "Verified pump manual");
  assert.equal(rows[0].sourcePath, "manual/good.html#setup");
  assert.equal(rows[0].sourceSha256, "a".repeat(64));
  assert.equal(rows[0].sampleManagerVersion, "21.3");
  assert.equal(rows[0].provider, "weknora");
  assert.equal(rows[0].snippet, "Actual engine pump excerpt");
  assert.ok(!JSON.stringify(rows).includes(KB));
}));

test("empty engine scope does not perform an unbounded upstream query", () => fixture(async ({ store, control, searches, select }) => {
  mapped(store, "foreign", { project: "p2" }); select();
  assert.deepEqual(await searchProductBackend(store, { ...scope, query: "pump" }, control), []);
  assert.equal(searches.length, 0);
  await assert.rejects(searchProductBackend(store, { ...scope, userId: 10, query: "pump" }, control), /denied/i);
  assert.equal(searches.length, 0);
}));

test("engine search rejects forged document and chunk references even if upstream returns them", () => fixture(async ({ store, control, refs, select }) => {
  mapped(store, "good"); select();
  refs.push(reference("unknown"));
  await assert.rejects(searchProductBackend(store, { ...scope, query: "pump" }, control), /reference|scope/i);
  refs.splice(0, 1, reference("good", { chunkId: "foreign-chunk" }));
  await assert.rejects(searchProductBackend(store, { ...scope, query: "pump" }, control), /chunk|reference/i);
}));

test("legacy product ID resolves through a published migration and reads only actual engine body", () => fixture(async ({ store, control, reads, select }) => {
  local(store, "legacy-doc", "p1", "dev"); mapped(store, "good");
  const migration = select();
  store.db.prepare("INSERT INTO knowledge_migration_documents(migration_id,local_document_id,document_id,idempotency_key,external_document_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(migration, "legacy-doc", "good", "alias", "ext-good", "published", NOW, NOW);
  const row = await getProductBackend(store, { ...scope, documentId: "legacy-doc" }, control);
  assert.equal(row.id, "legacy-doc");
  assert.equal(row.kind, "product_document");
  assert.equal(row.body, "Actual engine body");
  assert.equal(row.sourceLocator, "manual/good.html#setup");
  assert.equal((row.citations as any[])[0].chunkId, "chunk-good");
  assert.deepEqual(reads, ["ext-good"]);
  assert.ok(!JSON.stringify(row).includes("Obsolete local"));
}));

test("selected engine never falls back to local content or leaks error bodies on outage", () => fixture(async ({ store, control, refs, fail, select }) => {
  local(store, "good", "p1", "dev"); mapped(store, "good"); select(); refs.push(reference("good")); fail();
  for (const operation of [
    () => searchProductBackend(store, { ...scope, query: "pump" }, control),
    () => getProductBackend(store, { ...scope, documentId: "good" }, control),
  ]) await assert.rejects(operation, error => error instanceof Error && /unavailable|degraded/i.test(error.message) && !error.message.includes("upstream-secret"));
}));

test("engine get rejects unpublished, wrong-scope and unknown IDs before fetching content", () => fixture(async ({ store, control, reads, select }) => {
  mapped(store, "foreign", { project: "p2" }); mapped(store, "staged", { status: "staged" }); mapped(store, "prod", { environment: "prod" });
  local(store, "unmigrated", "p1", "dev"); select();
  for (const documentId of ["foreign", "staged", "prod", "unmigrated"]) await assert.rejects(getProductBackend(store, { ...scope, documentId }, control), /denied|not found|migration/i);
  assert.equal(reads.length, 0);
}));

test("engine get rejects stale parse and mismatched chunk ownership without local shadow", () => fixture(async ({ store, control, readResult, select }) => {
  mapped(store, "good"); select();
  readResult({ documentId: "ext-good", parseStatus: "processing", content: "Partial", chunks: [] });
  await assert.rejects(getProductBackend(store, { ...scope, documentId: "good" }, control), /ready|parsed|processing/i);
  readResult({ documentId: "ext-good", parseStatus: "completed", content: "Foreign", chunks: [{ documentId: "ext-foreign", chunkId: "chunk-good", content: "Foreign", seq: 0 }] });
  await assert.rejects(getProductBackend(store, { ...scope, documentId: "good" }, control), /chunk|reference/i);
}));

test("explicit local rollback restores local provider and does not call engine", () => fixture(async ({ store, control, searches, select }) => {
  local(store, "local-only", "p1", "dev"); select();
  new MigrationController(store).setProductProvider("relay_local", 7);
  const rows = await searchProductBackend(store, scope, control);
  assert.deepEqual(rows.map(row => row.id), ["local-only"]);
  assert.equal(searches.length, 0);
}));


test("Product search rechecks publication after a concurrent upstream request", () => fixture(async ({store,control,select}) => {
  mapped(store,"good");select();
  control.client.search=async ()=>{store.db.prepare("UPDATE knowledge_weknora_documents SET status='deprecated' WHERE id='good'").run();return {retrievalRunId:"run",references:[reference("good")]};};
  await assert.rejects(searchProductBackend(store,{...scope,query:"pump"},control),/reference|scope|publication/i);
}));

test("a scoped Project can retrieve explicitly global published Product sources without seeing foreign scopes",()=>fixture(async({store,control,refs,select,searches})=>{
  mapped(store,"global");store.db.prepare("UPDATE knowledge_weknora_documents SET project_id=NULL,environment=NULL WHERE id='global'").run();
  store.db.prepare("UPDATE knowledge_product_classifications SET classification='product' WHERE document_id='global'").run();
  mapped(store,"foreign-global-env",{project:"p2",environment:"prod"});
  select();refs.push(reference("global"));
  const rows=await searchProductBackend(store,{...scope,query:"pump"},control);
  assert.equal(rows.length,1);assert.equal(rows[0].id,"global");assert.deepEqual(searches[0].knowledgeIds,["ext-global"]);
}));


test("deprecating a legacy Product ID also removes its migrated publication",()=>fixture(async({store,control,select})=>{
  local(store,"legacy-doc","p1","dev");mapped(store,"good");const migration=select();
  store.db.prepare("INSERT INTO knowledge_migration_documents(migration_id,local_document_id,document_id,idempotency_key,external_document_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run(migration,"legacy-doc","good","alias","ext-good","published",NOW,NOW);
  updateProductDocumentLifecycle(store,"legacy-doc","deprecated");
  assert.equal((store.db.prepare("SELECT status FROM knowledge_weknora_documents WHERE id='good'").get() as {status:string}).status,"deprecated");
  assert.deepEqual(await searchProductBackend(store,scope,control),[]);
  await assert.rejects(getProductBackend(store,{...scope,documentId:"legacy-doc"},control),/not found|denied/i);
}));

test("Product diff uses selected engine bodies and enforces both source scopes",()=>fixture(async({store,control,select})=>{
  local(store,"left","p1","dev");local(store,"right","p1","dev");mapped(store,"left");mapped(store,"right");const migration=select();
  for(const id of ["left","right"])store.db.prepare("INSERT INTO knowledge_migration_documents(migration_id,local_document_id,document_id,idempotency_key,external_document_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run(migration,id,id,id,"ext-"+id,"published",NOW,NOW);
  const diff=await diffProductBackend(store,{...scope,leftId:"left",rightId:"right"},control);
  assert.ok(JSON.stringify(diff).includes("Actual engine body"));assert.ok(!JSON.stringify(diff).includes("Obsolete local"));
  store.db.prepare("UPDATE knowledge_weknora_documents SET project_id='p2' WHERE id='right'").run();
  await assert.rejects(diffProductBackend(store,{...scope,leftId:"left",rightId:"right"},control),/denied|not found/i);
}));


test("engine listing counts and pages beyond 500 published documents",()=>fixture(async({store,control,select})=>{
  store.db.transaction(()=>{for(let i=0;i<501;i++)mapped(store,"doc-"+String(i).padStart(4,"0"));})();select();
  const page=await listEngineProductBackend(store,{...scope,limit:100,offset:500},control);
  assert.equal(page.page.total,501);assert.equal(page.documents.length,1);assert.equal(page.documents[0].id,"doc-0500");
}));

test("engine catalog filters visible titles and public paths before pagination",()=>fixture(async({store,control,select,searches})=>{
  mapped(store,"alpha"); mapped(store,"beta"); mapped(store,"other",{project:"p2"}); select();
  store.db.prepare("UPDATE knowledge_weknora_documents SET source_path=? WHERE id='alpha'").run("/private/folder/alpha.md");
  const byTitle = await listEngineProductBackend(store,{...scope,query:" PUMP ",offset:1,limit:1},control);
  assert.equal(byTitle.page.total,2);
  assert.equal(byTitle.documents.length,1);
  const byPath = await listEngineProductBackend(store,{...scope,query:"BETA.HTML"},control);
  assert.deepEqual(byPath.documents.map(row=>row.id),["beta"]);
  for (const query of ["private", "other.html", "%", "body"]) {
    const empty=await listEngineProductBackend(store,{...scope,query},control);
    assert.equal(empty.page.total,0,query);
  }
  assert.equal(searches.length,0);
}));

test("engine catalog status filters never return approved publications for draft or deprecated",()=>fixture(async({store,control,select,reads,searches})=>{
  mapped(store,"published");mapped(store,"staged",{status:"staged"});mapped(store,"deprecated",{status:"deprecated"});mapped(store,"foreign",{project:"p2"});mapped(store,"old-binding",{kb:"old-kb"});select();
  for(const status of [undefined,"","approved","published"]){
    const result=await listEngineProductBackend(store,{...scope,...{status},limit:1,offset:0},control);
    assert.deepEqual(result.documents.map(row=>row.id),["published"],String(status));
    assert.equal(result.documents[0].lifecycle,"approved");assert.equal(result.page.total,1);
  }
  for(const status of ["draft","deprecated","staged","failed","unknown"]){
    const result=await listEngineProductBackend(store,{...scope,...{status},limit:50,offset:100},control);
    assert.deepEqual(result.documents,[],status);assert.deepEqual(result.page,{limit:50,offset:100,total:0});assert.equal(result.provider,"weknora");
  }
  await assert.rejects(listEngineProductBackend(store,{...scope,userId:10,...{status:"draft"}},control),/denied/i);
  assert.equal(reads.length,0);assert.equal(searches.length,0);
}));


test("local rollback keeps same-family Product diff compatible",()=>fixture(async({store,control})=>{
  local(store,"left","p1","dev");local(store,"right","p1","dev");
  const diff=await diffProductBackend(store,{...scope,leftId:"left",rightId:"right"},control);
  assert.equal(diff.leftId,"left");assert.equal(diff.rightVersion,"21.3");
}));

test("display metadata and no-op corrections preserve publication; changed source identity requires validation",()=>fixture(async({store,control,select})=>{
  local(store,"legacy-doc","p1","dev");mapped(store,"good");const migration=select();
  store.db.prepare("INSERT INTO knowledge_migration_documents(migration_id,local_document_id,document_id,idempotency_key,external_document_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run(migration,"legacy-doc","good","alias","ext-good","published",NOW,NOW);
  assert.equal(correctProductMetadata(store,{ids:["legacy-doc"],authority:"official",documentType:"guide",language:"en",reason:"reviewed"}).engineRepublishRequired,0);
  assert.equal((await getProductBackend(store,{...scope,documentId:"legacy-doc"},control)).authority,"official");
  assert.equal(correctProductMetadata(store,{ids:["legacy-doc"],module:"New module",reason:"source correction"}).engineRepublishRequired,1);
  assert.deepEqual(await searchProductBackend(store,scope,control),[]);
}));


test("Product read passes the immutable normalized source hash and rejects corrupted source text",()=>fixture(async({store,control,select})=>{
  mapped(store,"good");select();
  const original=control.client.readDocument;
  let hash: string | undefined;
  control.client.readDocument=async(id,options)=>{hash=options?.expectedNormalizedSha256;return original(id,options);};
  assert.equal((await getProductBackend(store,{...scope,documentId:"good"},control)).body,"Actual engine body");
  assert.equal(hash,createHash("sha256").update("Actual engine body").digest("hex"));
  control.client.readDocument=async(id,options)=>({...await original(id,options),content:"Corrupted source text"});
  await assert.rejects(getProductBackend(store,{...scope,documentId:"good"},control),/hash|integrity|identity/i);
}));

test("Product read rechecks the normalized hash and ACL after the original-file request",()=>fixture(async({store,control,select})=>{
  mapped(store,"good");select();
  const original=control.client.readDocument;
  control.client.readDocument=async(id,options)=>{
    const result=await original(id,options);
    store.db.prepare("UPDATE knowledge_weknora_documents SET normalized_content_sha256=? WHERE id='good'").run("a".repeat(64));
    return result;
  };
  await assert.rejects(getProductBackend(store,{...scope,documentId:"good"},control),/hash|integrity|identity/i);
  control.client.readDocument=async(id,options)=>{
    const result=await original(id,options);
    store.db.prepare("UPDATE knowledge_acl SET can_read=0 WHERE project_id='p1' AND user_id=7").run();
    return result;
  };
  await assert.rejects(getProductBackend(store,{...scope,documentId:"good"},control),/denied/i);
}));


test("Product source limit is applied after real client chunk-to-document projection", () => fixture(async ({ store, control, select }) => {
  mapped(store, "dense"); mapped(store, "other"); select();
  const chunks = Array.from({ length: 180 }, (_, i) => "dense-" + i);
  store.db.prepare("UPDATE knowledge_weknora_documents SET external_chunk_ids_json=? WHERE id='dense'").run(JSON.stringify(chunks));
  const candidates = [...chunks.map((id, i) => ({ id, knowledge_id: "ext-dense", content: "Dense source " + i, chunk_type: "text", score: 1 - i / 1000 })),
    { id: "chunk-other", knowledge_id: "ext-other", content: "Independent source", chunk_type: "text", score: 0.7 }];
  control.client = new WeKnoraClient({ baseUrl: "https://engine.invalid", fetchImpl: async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ success: true, data: candidates.slice(0, request.match_count) }), { headers: { "content-type": "application/json" } });
  } });
  const results = await searchProductBackend(store, { ...scope, query: "configuration", limit: 2 }, control);
  assert.deepEqual(results.map(row => [row.id, row.snippet]), [["dense", "Dense source 0"], ["other", "Independent source"]]);
  assert.equal((results[0].citations as any[])[0].chunkId, "dense-0");
}));
test("no-project Product boundaries expose global local records without ACL and exclude private or environment-only rows even for admins", () => fixture(async ({ store, control }) => {
  local(store, "global");
  local(store, "private", "p1", "dev");
  local(store, "environment-only", undefined, "dev");
  const input = { userId: 99, isAdmin: true };
  assert.deepEqual((await searchProductBackend(store, input, control)).map(row => row.id), ["global"]);
  assert.deepEqual((await productCatalogVisibility(store, input, control)).documents.map(row => row.documentId), ["global"]);
  assert.equal((await getProductBackend(store, { ...input, documentId: "global" }, control)).body, "Obsolete local pump body");
  await assert.rejects(getProductBackend(store, { ...input, documentId: "private" }, control), /denied|not found/i);
  await assert.rejects(getProductBackend(store, { ...input, documentId: "environment-only" }, control), /denied|not found/i);
}));

test("relay_local directly reads only verified published global engine mappings by engine or external ID", () => fixture(async ({ store, control, reads }) => {
  mapped(store, "global");
  store.db.prepare("UPDATE knowledge_weknora_documents SET project_id=NULL,environment=NULL WHERE id='global'").run();
  store.db.prepare("UPDATE knowledge_product_classifications SET classification='product' WHERE document_id='global'").run();
  const input = { userId: 99, isAdmin: true };
  assert.equal((await getProductBackend(store, { ...input, documentId: "global" }, control)).body, "Actual engine body");
  assert.equal((await getProductBackend(store, { ...input, documentId: "ext-global" }, control)).body, "Actual engine body");
  assert.deepEqual(reads, ["ext-global", "ext-global"]);
}));
test("no-ACL global engine search, read, and catalog stay global-only", () => fixture(async ({ store, control, refs, select }) => {
  local(store, "global");
  mapped(store, "global");
  mapped(store, "private", { project: "p1", environment: "dev" });
  mapped(store, "environment-only", { project: "p1", environment: "dev" });
  store.db.prepare("UPDATE knowledge_weknora_documents SET project_id=NULL WHERE id='environment-only'").run();
  store.db.prepare("UPDATE knowledge_weknora_documents SET project_id=NULL,environment=NULL WHERE id='global'").run();
  const migration = select();
  store.db.prepare("INSERT INTO knowledge_migration_documents(migration_id,local_document_id,document_id,idempotency_key,external_document_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(migration, "global", "global", "global-alias", "ext-global", "published", NOW, NOW);
  refs.push(reference("global"));
  const input = { userId: 99, isAdmin: false };
  assert.deepEqual((await searchProductBackend(store, { ...input, query: "pump" }, control)).map(row => row.id), ["global"]);
  assert.deepEqual((await listEngineProductBackend(store, { ...input, limit: 50 }, control)).documents.map(row => row.id), ["global"]);
  assert.deepEqual((await productCatalogVisibility(store, input, control)).documents.map(row => row.documentId), ["global"]);
  assert.equal((await getProductBackend(store, { ...input, documentId: "global" }, control)).body, "Actual engine body");
  await assert.rejects(getProductBackend(store, { ...input, documentId: "private" }, control), /denied|not found/i);
  await assert.rejects(getProductBackend(store, { ...input, documentId: "environment-only" }, control), /denied|not found/i);
}));
test("local Product backend excludes draft sources from search, catalog, and direct reads", () => fixture(async ({ store, control }) => {
  local(store, "draft"); local(store, "verified");
  store.db.prepare("UPDATE knowledge_documents SET lifecycle='draft' WHERE id='draft'").run();
  store.db.prepare("UPDATE knowledge_documents SET lifecycle='verified' WHERE id='verified'").run();
  assert.deepEqual((await searchProductBackend(store, { userId: 7 }, control)).map((row) => row.id), ["verified"]);
  assert.deepEqual((await productCatalogVisibility(store, { userId: 7 }, control)).documents.map((row) => row.documentId), ["verified"]);
  await assert.rejects(getProductBackend(store, { userId: 7, documentId: "draft" }, control), /denied|not found/i);
}));
test("Product search augments keyword results with ACL-scoped graph neighbors", () => fixture(async ({ store, control }) => {
  local(store, "graph-a", "p1", "dev"); local(store, "graph-b", "p1", "dev");
  store.db.prepare("UPDATE knowledge_documents SET title='Cache guide',body='Cache configuration' WHERE id='graph-b'").run();
  const graph: ProductGraph = {
    entities: [
      { id: "graph-entity-a", canonicalKey: "component:pump", name: "Pump", kind: "component", documentId: "graph-a", sourceLocator: "graph-a#pump", sourceSha256: "a".repeat(64), projectId: "p1", environment: "dev", confidence: 1, extractionVersion: "test" },
      { id: "graph-entity-link", canonicalKey: "setting:cache", name: "Cache", kind: "setting", documentId: "graph-a", sourceLocator: "graph-a#cache", sourceSha256: "a".repeat(64), projectId: "p1", environment: "dev", confidence: 0.9, extractionVersion: "test" },
      { id: "graph-entity-b", canonicalKey: "setting:cache", name: "Cache", kind: "setting", documentId: "graph-b", sourceLocator: "graph-b#cache", sourceSha256: "b".repeat(64), projectId: "p1", environment: "dev", confidence: 0.9, extractionVersion: "test" },
    ],
    relations: [{ id: "graph-relation", fromEntityId: "graph-entity-a", toEntityId: "graph-entity-link", relationType: "related_to", documentId: "graph-a", sourceLocator: "graph-a#pump", sourceSha256: "a".repeat(64), projectId: "p1", environment: "dev", confidence: 1, verified: true, extractionVersion: "test" }],
  };
  persistProductGraph(store, { entities: [graph.entities[2]], relations: [] });
  persistProductGraph(store, { entities: [graph.entities[0], graph.entities[1]], relations: graph.relations });
  const rows = await searchProductBackend(store, { userId: 7, projectId: "p1", environment: "dev", query: "pump", limit: 10 }, control);
  assert.ok(rows.some((row) => row.id === "graph-a"));
  assert.ok(rows.some((row) => row.id === "graph-b" && (row.matchReasons as string[]).includes("Product graph neighbor")));
}));
