import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { KnowledgeStore } from "../src/knowledge/store.js";
import { MigrationController } from "../src/knowledge/migration-control.js";
import { ProviderRegistry } from "../src/knowledge/provider-registry.js";
import { completeVerifiedEngineReindex } from "../src/knowledge/engine-reindex.js";
import { WeKnoraClientDocumentWriter, WeKnoraIngestor } from "../src/knowledge/weknora-ingest.js";
import { distinctProductEditions } from "../src/knowledge/product-rag-search.js";
import { helpContentIdentity } from "../src/knowledge/product-content-identity.js";
import { backfillProductContent, importKnowledgeProducts, invalidateEngineProductMappings } from "../src/knowledge/knowledge-products.js";
import { legacyHtmlBody } from "../src/knowledge/product-image-html2.js";
import { RENDERED_HTML2_PARSER, RENDERED_PRODUCT_PARSER } from "../src/knowledge/weknora-markdown.js";
import { searchPublicProductChunks, readPublicProduct } from "../src/knowledge/product-search-v2.js";
import { diffProductBackend, getProductBackend, searchProductBackend, productCatalogVisibility } from "../src/knowledge/product-backend.js";

const help = (n: number, body = "Set the Calibration limit to 21.1.") =>
  '<html><head><title>Calibration</title></head><body><div class="i-breadcrumbs-container">Forms &gt; Settings</div>' +
  '<div id="i-body-content">' + (n === 1 ? "" : '<div class="i-page-title">Calibration</div><div class="i-in-this-topic-container">Links</div>') +
  '<p>' + body + '</p><a href="topic' + n + '.html">Details</a><div id="i-footer-content">Copyright ' + n + '</div></div></body></html>';

test("content proof tolerates template changes but protects parameters, literals, tables, images and real links", () => {
  const key = (s: string) => helpContentIdentity(s)?.key;
  assert.ok(key(help(1)));
  assert.equal(key(help(1)),key(help(19)));
  assert.equal(key(help(1,'<pre><a href="topic42.html">Field</a> example</pre>')),
    key(help(2,'<pre><a href="topic83.html">Field</a> example</pre>')));
  assert.equal(key(help(1).replace("Copyright 1","notice")),key(help(19)));
  const heading=(src:string)=>help(2).replace('title">Calibration</div>',`title">Calibration<img src="${src}"></div>`);
  assert.notEqual(key(heading("enter.png")),key(heading("escape.png")));
  assert.equal(key(help(1)),key(help(2).replace('title">Calibration</div>','title"><div class="i-page-title-text">Calibration</div></div>')));
  const parameter = (n:number)=>`<dl><dt>chartType</dt><dd><a href="topic${n}.html">Type</a></dd></dl>`;
  assert.equal(key(help(1,parameter(2939))),key(help(2,parameter(2952))));
  assert.notEqual(key(help(1,parameter(2939))),key(help(2,parameter(2952).replace("chartType","seriesName"))));
  for (const [a,b] of [
    ["21.1","21.3"],["yes","no"],["<pre>if (a)  b()</pre>","<pre>if (a) b()</pre>"],
    ['<span title="30 seconds">Timeout</span>','<span title="60 seconds">Timeout</span>'],
    ['<pre class="language-sql">DELETE</pre>','<pre class="language-js">DELETE</pre>'],
    ['<code lang="en">yes</code>','<code lang="de">yes</code>'],
    ['<div id="i-syntax-CS" class="i-code i-filtered-content-CS">return "A  B";</div>',
     '<div id="i-syntax-CS" class="i-code i-filtered-content-CS">return "A B";</div>'],
    ["<code>SELECT<br>1</code>","<code>SELECT1</code>"],
    ["<code>git</code> <code>status</code>","<code>git</code><code>status</code>"],
    ["Run <code>git</code> status","Run<code>git</code>status"],
    ['Run <span class="codeSnippetBody">git</span> status','Run<span class="codeSnippetBody">git</span>status'],
    ["<pre>read topic42.html</pre>","<pre>read topic83.html</pre>"],
    ['<pre><a href="topic1.html#a">F</a></pre>','<pre><a href="topic1.html#b">F</a></pre>'],
    ["<pre><div>one</div><div>two</div></pre>","<pre><div>onetwo</div></pre>"],
    ['Timeout: <input readonly value="30">','Timeout: <input readonly value="60">'],
    ['Allow <input type="checkbox" checked>','Allow <input type="checkbox">'],
    ['Pick <select><option selected>A</option></select>','Pick <select><option>A</option></select>'],
    ["one parameter","one parameter (required)"],['<img src="a.png">','<img src="b.png">'],
    ['Press <img src="template/packages/keys/enter.png" alt="Enter">','Press <img src="template/packages/keys/escape.png" alt="Escape">'],
    ['<img src="a.png" srcset="b.png 2x">','<img src="a.png" srcset="c.png 2x">'],
    ['<a href="https://a">help</a>','<a href="https://b">help</a>'],
    ["<table><tr><td>A</td><td>B</td></tr></table>","<table><tr><td>AB</td></tr></table>"],
    ["<ol><li>Open</li><li>Save</li></ol>","<ol reversed><li>Open</li><li>Save</li></ol>"],
    ["Feature <span hidden>not </span>supported","Feature <span>not </span>supported"],
    ['Feature <span class="hidden">not </span>supported','Feature <span>not </span>supported'],
    ['Feature <span style="font-size:0">not </span>supported','Feature <span>not </span>supported'],
    ['<span style="text-decoration: line-through">30</span>','<span>30</span>'],
    ["<strike>retired</strike>","retired"],
    ["<div>Limit 1<hr>0</div>","<div>Limit 10</div>"],
    ["Read only</p><p>Write","Read</p><p>only Write"],
    ["<table><tr><td><p>Read only</p><p>Write</p></td></tr></table>","<table><tr><td><p>Read</p><p>only Write</p></td></tr></table>"],
    ['<span style="white-space: pre">A  B</span>','<span style="white-space: pre">A B</span>'],
    ['Run <span style="white-space: pre">git</span> status','Run<span style="white-space: pre">git</span>status'],
    ["<table><tr><td>A</td></tr></table><table><tr><td>B</td></tr></table>","<table><tr><td>A</td></tr><tr><td>B</td></tr></table>"],
  ]) assert.notEqual(key(help(1,a)),key(help(2,b)));
  assert.notEqual(key(help(1)),key(help(1).replace("Forms","Batch")));
  assert.equal(key(help(1).replace("<head>",'<head><base href="https://example.org/">')),undefined);
  const fields=(name:string)=>help(1,'Structure Field '+name+' Syntax<pre>[StructureFieldName("A")]\n[StructureFieldName("B")]</pre>');
  assert.notEqual(key(fields("A")),key(fields("B")));
  assert.equal(key(help(1).replace("i-body-content","other")),undefined);
  assert.equal(key(help(1,"bad\ufffddata")),undefined);
  assert.equal(key(help(1,'<style>.hidden{display:none}</style>Feature <span class="hidden">not </span>supported')),undefined);
  const article = '<title>Setup</title><div id="mc-main-content" role="main">Calibration</div>';
  const flare = (s:string,p:string) => helpContentIdentity(s,"docs/DS_HTML5/Content/" + p + ".htm")?.key;
  assert.ok(flare(article,"a"));
  assert.equal(flare(article,"a"),flare(article + "Copyright","a"));
  assert.notEqual(flare(article,"a"),flare(article,"b"));
  for (const tag of ["p","pre"]) {
    const linked = (n:number) => article.replace("Calibration",`<${tag}><a href="topic${n}.html">Calibration</a></${tag}>`);
    assert.notEqual(flare(linked(1),"a"),flare(linked(2),"a"));
  }
});

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(),"relay-rag-"));
  const store = new KnowledgeStore({ dbPath:join(root,"knowledge.db") });
  t.after(() => { store.close(); rmSync(root,{recursive:true,force:true}); });
  const controller = new MigrationController(store);
  const ingest = (version:string, html:string, module="lims",language="en",scope="product") => {
    const dir = join(root,version);
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,"topic" + version.replace(".","") + ".html"),html);
    const report = importKnowledgeProducts(store,{root:dir,sampleManagerVersion:version,module,language});
    assert.equal(report.failed,0,JSON.stringify(report.errors));
    const id = report.documents[0];
    store.db.prepare("INSERT INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES(?,?,'now')").run(id,scope);
    return id;
  };
  const model = {knowledgeBaseId:"kb",providerId:"provider",modelId:"embedding",dimensions:1024,indexVersion:1};
  const writes: string[] = [];
  const ingestor = new WeKnoraIngestor(store,{
    async getModelProvenance() { return {...model}; },
    async upsertDocument(input) {
      writes.push(input.normalizedContent);
      return {knowledgeBaseId:"kb",externalDocumentId:"remote"+writes.length,externalChunkIds:["c"+writes.length],parseStatus:"completed"};
    },
  });
  const stage = (ids:string[],key:string,limit?:number) => controller.createFromLocal({
    localDocumentIds:ids,idempotencyKey:key,parserVersion:"v1",actorId:1,
  },ingestor,undefined,{maxDocumentsPerPass:limit});
  const control = { knowledgeBaseId:"kb",client:{
    async search({knowledgeIds}:{knowledgeIds:string[]}) {
      return { retrievalRunId:"run",references:knowledgeIds.map(id => ({provider:"weknora" as const,documentId:id,chunkId:id.replace("remote","c"),
        snippet:"Calibration limit",retrievalRunId:"run"})) };
    },
    async getChunk(chunkId:string) {
      return { documentId:chunkId.replace("c","remote"),chunkId,content:"Calibration limit",isEnabled:true,indexStatus:"ready" };
    },
    async readDocument() { throw Error("Unexpected remote read for local alias"); },
    async requestJson() { return {}; },
  }};
  return {root,store,controller,ingest,ingestor,model,writes,stage,control};
}

test("archive backfill verifies the original and html-2 text before reusing it for html-3",async t => {
  const {root,store,controller,ingest,ingestor,writes} = fixture(t);
  const id = ingest("21.3",help(93)),other = ingest("21.1",help(1));
  const dir = join(root,"21.3");
  store.db.prepare("UPDATE knowledge_documents SET body=? WHERE id=?").run(legacyHtmlBody(help(93)),id);
  store.db.prepare("UPDATE knowledge_product_documents SET parser_version='html-2' WHERE id=?").run(id);
  assert.equal((await backfillProductContent(store,dir,"21.3")).matched,1);
  assert.equal((await backfillProductContent(store,dir,"21.3",true)).changed,1);
  assert.equal((await backfillProductContent(store,dir,"21.3",true)).changed,0);
  const stage = (localDocumentId:string,parserVersion:string) => controller.createFromLocal({
    localDocumentIds:[localDocumentId],idempotencyKey:localDocumentId,actorId:1,parserVersion,
  },ingestor);
  const first = await stage(id,RENDERED_HTML2_PARSER);
  controller.publish(first.id,1);
  const second = await stage(other,RENDERED_PRODUCT_PARSER);
  assert.equal(second.report.reused,1);
  controller.publish(second.id,1);
  assert.equal(writes.length,1);
  store.db.prepare("UPDATE knowledge_documents SET title='Edited title' WHERE id=?").run(id);
  assert.equal((await backfillProductContent(store,dir,"21.3",true)).unverified,1);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_product_rag_sources WHERE document_id=?").pluck().get(id),0);
  store.db.prepare("UPDATE knowledge_documents SET title='topic213' WHERE id=?").run(id);
  assert.equal((await backfillProductContent(store,dir,"21.3",true)).changed,1);
  store.db.prepare("UPDATE knowledge_documents SET body='manually edited' WHERE id=?").run(id);
  assert.equal((await backfillProductContent(store,dir,"21.3",true)).unverified,1);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_product_rag_sources WHERE document_id=?").pluck().get(id),0);
});

test("a version comparison keeps both originals and a changed parameter never collapses",async t => {
  const {store,ingest} = fixture(t);
  const a=ingest("21.1",help(1)),b=ingest("21.3",help(2)),c=ingest("21.4",help(3,"Set the Calibration limit to 14."));
  const ids = async (query:string) => new Set((await searchPublicProductChunks(store,{query})).references.map(r => r.documentId));
  assert.deepEqual(await ids("Calibration"),new Set([b,c]));
  assert.deepEqual(await ids("比较 21.1 和 21.3 Calibration"),new Set([a,b,c]));
  const list = await searchProductBackend(store,{userId:1});
  assert.equal(list.length,3);
});

test("local search fills its limit after grouping all matching editions",async t => {
  const {store,ingest} = fixture(t);
  for (let i=1;i<=8;i++) ingest("21."+i,help(i));
  const other = ingest("22.1",help(12,"Calibration " + "different ".repeat(50)));
  const rows = await searchProductBackend(store,{userId:1,query:"Calibration",limit:2});
  assert.equal(rows.length,2);
  assert.ok(rows.some(r => r.id===other));
  assert.deepEqual(rows.find(r=>r.id!==other)?.availableVersions,["21.8","21.7","21.6","21.5","21.4","21.3","21.2","21.1"]);
  store.db.exec("DROP TABLE knowledge_fts");
  assert.equal((await searchProductBackend(store,{userId:1,query:"Calibration",limit:2})).length,2);
});

test("async alias search rechecks publication and does not disclose a newly restricted edition",async t => {
  const {store,controller,ingest,stage,control} = fixture(t);
  const a=ingest("21.1",help(1)),b=ingest("21.3",help(3));
  controller.publish((await stage([b],"owner")).id,1);
  controller.publish((await stage([a],"alias")).id,1);
  const getChunk = control.client.getChunk;
  control.client.getChunk = async id => {
    store.db.prepare("UPDATE knowledge_product_classifications SET classification='project' WHERE document_id=?").run(a);
    return getChunk(id);
  };
  const previous=process.env.RELAY_KNOWLEDGE_PREFERRED_VERSION;
  try {
    for (const preferred of ["21.3","21.1"]) {
      process.env.RELAY_KNOWLEDGE_PREFERRED_VERSION=preferred;
      store.db.prepare("UPDATE knowledge_product_classifications SET classification='product' WHERE document_id=?").run(a);
      await assert.rejects(searchPublicProductChunks(store,{query:"Calibration"},control as never),/publication changed/);
    }
  } finally {
    if (previous===undefined) delete process.env.RELAY_KNOWLEDGE_PREFERRED_VERSION;
    else process.env.RELAY_KNOWLEDGE_PREFERRED_VERSION=previous;
  }
});

test("one verified index serves both editions with the correct local chunk, version and citation", async t => {
  const {store,controller,ingest,writes,stage,control} = fixture(t);
  const newest=ingest("21.10",help(42)), older=ingest("21.9",help(1));
  const search = (productVersion?:string) => searchPublicProductChunks(store,{query:"Calibration",productVersion,limit:1},control as never);
  const local = (await search()).references[0];
  assert.equal(local.documentId,newest);
  assert.deepEqual(local.availableVersions,["21.10","21.9"]);
  const first = await stage([newest],"first");
  controller.publish(first.id,1);
  const second = await stage([older],"second");
  assert.equal(writes.length,1);
  assert.equal(second.report.reused,1);
  assert.equal(second.report.uniqueIndexes,1);
  assert.deepEqual((await search("21.9")).references,[]);
  controller.publish(second.id,1);
  assert.deepEqual((await search()).references[0].availableVersions,["21.10","21.9"]);
  const old = (await search("21.9")).references[0];
  assert.equal(old.documentId,older);
  assert.equal(old.version,"21.9");
  assert.match(String(old.chunkId),/:chunk:/);
  assert.equal(old.sourceSha256,store.db.prepare("SELECT source_sha256 FROM knowledge_documents WHERE id=?").pluck().get(older));
  const read = (chunkId?:string) => readPublicProduct(store,{documentId:older,chunkId},control as never);
  assert.equal((await read(String(old.chunkId))).body,old.snippet);
  await assert.rejects(read("c1"),/chunk not found/);
  const input = { userId:1,query:"Calibration",sampleManagerVersion:"21.9" };
  const rows = await searchProductBackend(store,input,control as never);
  assert.deepEqual(rows.map(r => [r.id,r.version]),[[older,"21.9"]]);
  assert.equal((await getProductBackend(store,{userId:1,documentId:older},control as never)).body,(await read()).body);
  assert.equal((await productCatalogVisibility(store,{userId:1},control as never)).documents.length,2);
  store.db.prepare("UPDATE knowledge_product_classifications SET classification='project' WHERE document_id=?").run(older);
  assert.deepEqual((await search("21.9")).references,[]);
  assert.equal((await search()).references[0].availableVersions,undefined);
  await assert.rejects(read(),/denied/);
  store.db.prepare("UPDATE knowledge_product_classifications SET classification='product' WHERE document_id=?").run(older);
  invalidateEngineProductMappings(store,[older]);
  assert.equal(controller.get(second.id)?.mappingCounts.withdrawn,1);
  assert.equal(store.db.prepare("SELECT json_extract(details_json,'$.reason') FROM knowledge_audit WHERE entity_id=? AND action='knowledge.migration.withdraw_document'").pluck().get(second.id),"alias_source_deprecated");
  assert.equal((await search("21.10")).references[0].documentId,newest);
  assert.deepEqual(store.db.pragma("foreign_key_check"),[]);
});

test("multi-pass migration links equivalent editions once and fails closed on a source edit",async t => {
  const {store,controller,ingest,writes,stage} = fixture(t);
  const ids = [ingest("21.1",help(1)),ingest("21.3",help(7))];
  assert.equal((await stage(ids,"multi",1)).report.yielded,true);
  const staged = await stage(ids,"multi",1);
  assert.equal(staged.report.mapped,2);
  assert.equal(staged.report.reused,1);
  assert.equal(staged.report.uniqueIndexes,1);
  assert.equal(writes.length,1);
  await stage(ids,"multi");
  assert.equal(writes.length,1);
  const alias = store.db.prepare("SELECT local_document_id FROM knowledge_product_rag_reuse").pluck().get();
  store.db.prepare("UPDATE knowledge_documents SET body='changed' WHERE id=?").run(alias);
  assert.throws(() => controller.publish(staged.id,1),/Shared Product/);
  assert.equal(controller.activeProductProvider(),"relay_local");
});

test("retiring an owner cannot erase a published edition from reindex coverage",async t => {
  const {store,model,ingest,stage,controller} = fixture(t);
  const registry = new ProviderRegistry(store);
  const setModel = () => registry.upsert({id:model.providerId,kind:"embedding",provider:"openai",modelId:model.modelId,dimensions:model.dimensions,actorId:1});
  setModel();
  const owner=ingest("21.3",help(3)),alias=ingest("21.1",help(1));
  controller.publish((await stage([owner],"original")).id,1);
  controller.publish((await stage([alias],"dependent")).id,1);
  invalidateEngineProductMappings(store,[owner]);
  model.modelId="embedding-new"; model.indexVersion++; setModel();
  const job=registry.pendingReindex()[0].job.id;
  const finish=()=>completeVerifiedEngineReindex(store,job,1,{registry,manager:{
    status:()=>({phase:"ready"}),control:()=>({knowledgeBaseId:model.knowledgeBaseId,bindings:[{...model,kind:"embedding",alias:"managed-embedding"}]})
  }});
  controller.publish((await stage([owner],"new-owner")).id,1);
  assert.throws(finish,/corpus_incomplete/);
  controller.publish((await stage([alias],"new-alias")).id,1);
  assert.equal(finish().status,"completed");
});

test("a whole-document engine match cites the relevant local step even with limit one",async t => {
  const {store,ingest,stage,controller,control,writes}=fixture(t);
  const body="Intro " + "background ".repeat(250) + " Final calibration procedure";
  const owner=ingest("21.3",help(3,body)),alias=ingest("21.1",help(1,body));
  controller.publish((await stage([owner],"original")).id,1);
  controller.publish((await stage([alias],"dependent")).id,1);
  control.client.getChunk=async chunkId=>({documentId:"remote1",chunkId,content:writes[0],isEnabled:true,indexStatus:"ready"});
  const hit=(await searchPublicProductChunks(store,{productVersion:"21.1",query:"Final calibration procedure",limit:1},control as never)).references[0];
  assert.equal(hit.documentId,alias);
  assert.match(String(hit.snippet),/Final calibration procedure/);
});

test("ranking an identical whole document is independent of available result slots",async t => {
  const {store,ingest,stage,controller,control,writes}=fixture(t);
  const html=help(1,"Intro " + "background ".repeat(400) + " Final calibration procedure");
  const owner=ingest("21.3",html),alias=ingest("21.1",html);
  controller.publish((await stage([owner],"original")).id,1);
  controller.publish((await stage([alias],"dependent")).id,1);
  control.client.getChunk=async chunkId=>({documentId:"remote1",chunkId,content:writes[0],isEnabled:true,indexStatus:"ready"});
  const find=async(limit:number,query="Final calibration procedure")=>
    (await searchPublicProductChunks(store,{productVersion:"21.1",query,limit},control as never)).references[0];
  const hit=await find(1);
  assert.equal(hit.documentId,alias);
  assert.match(String(hit.snippet),/Final calibration procedure/);
  assert.equal((await find(5)).chunkId,hit.chunkId);
  const semantic=await find(1,"adjust threshold");
  assert.equal(semantic.documentId,alias);
  assert.equal(semantic.chunkId,undefined);
  const full=String((await readPublicProduct(store,{documentId:alias},control as never)).body);
  assert.equal(semantic.snippet,full.slice(0,2000));
  assert.match(full,/Final calibration procedure/);
  const [row]=await searchProductBackend(store,{userId:1,productVersion:"21.1",query:"adjust threshold"},control as never);
  assert.equal(row.id,alias);
  assert.equal(row.chunkId,undefined);
  assert.equal(row.snippet,semantic.snippet);
});

test("a common word cannot ground a different rendering's missing procedure",async t => {
  const {store,ingest,stage,controller,control,writes}=fixture(t);
  const owner=ingest("21.1",help(2).replace(">Links<",">Unique dilution procedure<")),alias=ingest("21.3",help(1));
  controller.publish((await stage([owner],"original")).id,1);
  controller.publish((await stage([alias],"dependent")).id,1);
  control.client.getChunk=async chunkId=>({documentId:"remote1",chunkId,content:writes[0],isEnabled:true,indexStatus:"ready"});
  const query="Calibration dilution procedure";
  assert.deepEqual((await searchPublicProductChunks(store,{productVersion:"21.3",query},control as never)).references,[]);
  assert.equal((await searchPublicProductChunks(store,{query},control as never)).references[0].documentId,owner);
  const [semantic]=(await searchPublicProductChunks(store,{productVersion:"21.3",query:"adjust threshold"},control as never)).references;
  assert.equal(semantic.documentId,alias);
  assert.equal(semantic.chunkId,undefined);
});

test("a stale rendered extraction cannot become a reuse checkpoint",async t=>{
  const {store,controller,ingest,ingestor}=fixture(t);
  const a=ingest("21.1",help(1)),b=ingest("21.3",help(2));
  const run=(id:string,reuseOnly=false)=>controller.createFromLocal({actorId:1,localDocumentIds:[id],idempotencyKey:id,
    parserVersion:RENDERED_PRODUCT_PARSER},ingestor,undefined,{reuseOnly});
  controller.publish((await run(a)).id,1);
  store.db.prepare("UPDATE knowledge_product_documents SET normalized_content_sha256=? WHERE id=?").run("f".repeat(64),a);
  await assert.rejects(run(b,true),/No verified shared index/);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_product_rag_reuse").pluck().get(),0);
});

test("an earlier open migration never depends on a newer unpublished owner",async t => {
  const {controller,ingest,stage,writes} = fixture(t);
  const older = controller.create({actorId:1,idempotencyKey:"older",sourceManifest:{}});
  const a = ingest("21.1",help(1)), b = ingest("21.3",help(2));
  const newer = await stage([b],"newer");
  const resumed = await stage([a],"older");
  assert.equal(resumed.id,older.id);
  assert.equal(writes.length,2);
  controller.publish(older.id,1);
  controller.publish(newer.id,1);
});

test("a change in topic binding prevents publishing a staged shared edition",async t => {
  const {store,controller,ingest,stage} = fixture(t);
  const a=ingest("21.1",help(1)), b=ingest("21.3",help(2));
  controller.publish((await stage([b],"owner")).id,1);
  const shared=await stage([a],"alias");
  store.db.prepare("DELETE FROM knowledge_product_document_bindings WHERE document_id=?").run(a);
  assert.throws(()=>controller.publish(shared.id,1),/Shared Product/);
});

test("a changed topic after publication prevents alias discovery and citation reads",async t => {
  const {store,controller,ingest,stage,control} = fixture(t);
  const a=ingest("21.1",help(1)), b=ingest("21.3",help(2));
  controller.publish((await stage([b],"owner")).id,1);
  controller.publish((await stage([a],"alias")).id,1);
  const find=async()=> (await searchPublicProductChunks(store,{productVersion:"21.1",query:"Calibration"},control as never)).references;
  const [reference]=await find();
  assert.equal(reference.documentId,a);
  store.db.prepare("DELETE FROM knowledge_product_document_bindings WHERE document_id=?").run(a);
  assert.deepEqual(await find(),[]);
  await assert.rejects(readPublicProduct(store,{documentId:a,chunkId:String(reference.chunkId)},control as never),/denied/);
  await assert.rejects(getProductBackend(store,{documentId:a,userId:1},control as never),/denied|not found/i);
});

test("a physical publication without valid verified chunks no longer authorizes shared editions",async t => {
  const {store,controller,ingest,stage,control} = fixture(t);
  const a=ingest("21.1",help(1)), b=ingest("21.3",help(2));
  controller.publish((await stage([b],"owner")).id,1);
  controller.publish((await stage([a],"alias")).id,1);
  store.db.prepare("UPDATE knowledge_weknora_documents SET upstream_verified_at='now'").run();
  await assert.rejects(readPublicProduct(store,{documentId:a},control as never),/denied/);
  store.db.prepare("UPDATE knowledge_weknora_documents SET upstream_verified_at=?").run(new Date().toISOString());
  for(const ids of ["[]", "broken", '[null]', '["c1"," "]', '["\\u00a0"]', '{"name":"c1"}']) {
    store.db.prepare("UPDATE knowledge_weknora_documents SET external_chunk_ids_json=?").run(ids);
    assert.deepEqual((await searchPublicProductChunks(store,{productVersion:"21.1",query:"Calibration"},control as never)).references,[]);
    await assert.rejects(readPublicProduct(store,{documentId:a},control as never),/denied/);
  }
});

test("losing the owner's original topic invalidates its staged dependent",async t => {
  const {store,controller,ingest,stage} = fixture(t);
  const a=ingest("21.1",help(1)), b=ingest("21.3",help(2));
  controller.publish((await stage([b],"owner")).id,1);
  const shared=await stage([a],"alias");
  store.db.prepare("DELETE FROM knowledge_product_document_bindings WHERE document_id=?").run(b);
  assert.throws(()=>controller.publish(shared.id,1),/Shared Product/);
});

test("a query match cannot substitute for an absent or ambiguous passage in a shared edition",async t => {
  const {store,controller,ingest,stage,control} = fixture(t);
  const body = "Calibration limit " + "More instructions for calibration. ".repeat(150) + " Calibration limit";
  const owner = ingest("21.1",help(1,body)), alias = ingest("21.3",help(2,body));
  controller.publish((await stage([owner],"owner")).id,1);
  controller.publish((await stage([alias],"alias")).id,1);
  const input = {query:"Calibration",productVersion:"21.3"};
  assert.ok(Number(store.db.prepare("SELECT count(*) FROM knowledge_chunks WHERE document_id=? AND instr(content,'Calibration limit')>0").pluck().get(alias))>1);
  assert.deepEqual((await searchPublicProductChunks(store,input,control as never)).references,[]);
  assert.deepEqual(await searchProductBackend(store,{...input,userId:1},control as never),[]);
  const unfiltered = (await searchPublicProductChunks(store,{query:"Calibration"},control as never)).references;
  assert.deepEqual(unfiltered.map(r => [r.documentId,r.version,r.chunkId]),[[owner,"21.1","c1"]]);
  assert.deepEqual((await searchProductBackend(store,{query:"Calibration",userId:1},control as never)).map(r => r.id),[owner]);
  const getChunk = control.client.getChunk;
  control.client.getChunk = async id => ({...await getChunk(id),content:"Navigation from another edition"});
  assert.deepEqual((await searchPublicProductChunks(store,input,control as never)).references,[]);
  control.client.getChunk = async id => ({...await getChunk(id),content:"Calibration limit More instructions"});
  assert.deepEqual((await searchPublicProductChunks(store,{query:"Calibration"},control as never)).references.map(r=>r.documentId),[alias]);
});

test("a local citation remains readable when a direct index becomes available",async t => {
  const {store,controller,ingest,stage,control,model} = fixture(t);
  const owner = ingest("21.3",help(1)), alias = ingest("21.1",help(2));
  controller.publish((await stage([owner],"owner")).id,1);
  controller.publish((await stage([alias],"alias")).id,1);
  const input = {query:"Calibration",productVersion:"21.1"};
  const [shared] = (await searchPublicProductChunks(store,input,control as never)).references;
  model.indexVersion++;
  controller.publish((await stage([alias],"direct")).id,1);
  const [direct] = (await searchPublicProductChunks(store,input,control as never)).references;
  assert.equal(direct.chunkId,"c2");
  for (const hit of [shared,direct]) {
    assert.equal((await readPublicProduct(store,{documentId:alias,chunkId:String(hit.chunkId)},control as never)).body,hit.snippet);
  }
  invalidateEngineProductMappings(store,[owner]);
  assert.equal((await readPublicProduct(store,{documentId:alias,chunkId:String(shared.chunkId)},control as never)).body,shared.snippet);
  model.indexVersion++;
  controller.publish((await stage([alias],"replacement")).id,1);
  store.db.prepare("UPDATE knowledge_weknora_documents SET external_chunk_ids_json='[]' WHERE external_document_id='remote2'").run();
  assert.equal((await readPublicProduct(store,{documentId:alias,chunkId:String(shared.chunkId)},control as never)).body,shared.snippet);
  invalidateEngineProductMappings(store,[alias]);
  await assert.rejects(readPublicProduct(store,{documentId:alias,chunkId:String(shared.chunkId)},control as never),/denied/);
});

test("a newer shared generation replaces historical direct hits and keeps a semantic single-chunk match",async t => {
  const {store,controller,ingest,stage,model,control,writes}=fixture(t);
  const a=ingest("21.1",help(1)),b=ingest("21.3",help(1));
  controller.publish((await stage([a],"old")).id,1);
  model.indexVersion++;
  controller.publish((await stage([b],"current")).id,1);
  controller.publish((await stage([a],"rebuild")).id,1);
  control.client.getChunk=async chunkId=>({documentId:chunkId.replace("c","remote"),chunkId,content:writes[1],isEnabled:true,indexStatus:"ready"});
  const [hit]=(await searchPublicProductChunks(store,{query:"adjust threshold",productVersion:"21.1"},control as never)).references;
  assert.equal(hit.documentId,a);
  assert.match(String(hit.chunkId),/:chunk:/);
  assert.equal((await readPublicProduct(store,{documentId:a,chunkId:String(hit.chunkId)},control as never)).body,hit.snippet);
  assert.equal((await readPublicProduct(store,{documentId:a,chunkId:"c1"},control as never)).chunkId,"c1");
});

test("an alias without getChunk validates the complete owner even when a snippet is present",async t => {
  const {store,controller,ingest,stage,control,writes} = fixture(t);
  const owner=ingest("21.3",help(3)),alias=ingest("21.1",help(1));
  controller.publish((await stage([owner],"owner")).id,1);
  controller.publish((await stage([alias],"alias")).id,1);
  let enabled = true;
  const legacy = {knowledgeBaseId:"kb",client:{
    search:control.client.search,
    async readDocument() {
      return {documentId:"remote1",parseStatus:"completed",content:writes[0],
        chunks:[{chunkId:"c1",documentId:"remote1",content:writes[0],isEnabled:enabled,seq:0}]};
    },
  }};
  const run=()=>searchProductBackend(store,{query:"Calibration",userId:1,productVersion:"21.1"},legacy as never);
  assert.equal((await run())[0].id,alias);
  enabled=false;
  await assert.rejects(run(),/Invalid shared Product chunk/);
});

test("a unique remote passage spans two real chunks, survives missing snippets and supersedes provisional owner hits",async t => {
  const {store,controller,ingest,stage,control} = fixture(t);
  const body = "Start " + "X".repeat(1980) + " unique boundary " + "Y".repeat(500);
  const owner = ingest("21.1",help(1,body)), alias = ingest("21.3",help(2,body));
  controller.publish((await stage([owner],"owner")).id,1);
  controller.publish((await stage([alias],"alias")).id,1);
  const chunks = store.db.prepare("SELECT id,content FROM knowledge_chunks WHERE document_id=? ORDER BY ordinal")
    .all(alias) as {id:string;content:string}[];
  assert.equal(chunks.length,2);
  const span = chunks[0].content.slice(-100) + chunks[1].content.slice(0,100);
  store.db.prepare("UPDATE knowledge_weknora_documents SET external_chunk_ids_json=?").run(JSON.stringify(["c1","c2"]));
  control.client.getChunk = async chunkId => ({documentId:"remote1",chunkId,content:chunkId==="c2" ? span : "Absent navigation",isEnabled:true,indexStatus:"ready"});
  control.client.search = async input => ({retrievalRunId:"run",references:((input as {distinctDocuments?:boolean}).distinctDocuments?["c1"]:["c1","c2"]).map(chunkId =>
    ({provider:"weknora" as const,documentId:"remote1",chunkId,snippet:"",retrievalRunId:"run"}))});
  const input = {query:"Calibration"};
  const hits = (await searchPublicProductChunks(store,input,control as never)).references;
  assert.deepEqual(hits.map(r=>[r.documentId,r.chunkId]),chunks.map(c=>[alias,c.id]));
  assert.equal((await searchPublicProductChunks(store,{...input,limit:1},control as never)).references[0].documentId,alias);
  const [match] = await searchProductBackend(store,{...input,productVersion:"21.3",userId:1},control as never);
  assert.equal(match.id,alias);
  assert.equal((match.citations as unknown[]).length,2);
  const mixed = span.replace("unique boundary","[unique boundary](topic7.html)");
  assert.notEqual(mixed,span);
  control.client.getChunk = async chunkId => ({documentId:"remote1",chunkId,content:mixed,isEnabled:true,indexStatus:"ready"});
  const filtered = {...input,productVersion:"21.3"};
  assert.deepEqual((await searchPublicProductChunks(store,filtered,control as never)).references.map(r=>r.chunkId),chunks.map(c=>c.id));
  control.client.getChunk = async chunkId => ({documentId:"remote1",chunkId,content:"Other version "+chunks[0].content,isEnabled:true,indexStatus:"ready"});
  assert.equal((await searchPublicProductChunks(store,filtered,control as never)).references.length,0);
});

test("a failed reuse check is checkpointed before the failure hook and can retry without uploading",async t => {
  const {controller,ingest,ingestor,stage,writes} = fixture(t);
  const owner=ingest("21.1",help(1)),alias=ingest("21.3",help(3));
  controller.publish((await stage([owner],"owner")).id,1);
  const input={localDocumentIds:[alias],idempotencyKey:"retry-lookup",parserVersion:"v1",actorId:1};
  let failures=0;
  const model=ingestor.modelForReuse.bind(ingestor);
  ingestor.modelForReuse=async()=>{throw new Error("provenance unavailable");};
  const failed=await controller.createFromLocal(input,ingestor,undefined,{afterDocumentFailure:async()=>{failures++;}});
  assert.equal(failed.mappingCounts.failed,1);
  assert.equal(failures,1);
  ingestor.modelForReuse=model;
  await assert.rejects(controller.createFromLocal(input,ingestor,undefined,{reuseOnly:true}),new RegExp("Unresolved reuse-only checkpoint for "+alias));
  const retried=await controller.createFromLocal({...input,retry:true},ingestor,undefined,{reuseOnly:true});
  assert.equal(retried.report.reused,1);
  assert.equal(writes.length,1);
  controller.publish(retried.id,1);
});

test("different scope, language, parameter values and index generations are never reused",async t => {
  const {controller,ingest,writes,stage,model} = fixture(t);
  const first = await stage([ingest("21.1",help(1))],"a");
  controller.publish(first.id,1);
  await stage([ingest("21.2",help(2),"other")],"b");
  await stage([ingest("21.3",help(3),"lims","de")],"c");
  await stage([ingest("21.4",help(4,"Set the Calibration limit to 42."))],"d");
  await stage([ingest("21.5",help(5),"lims","en","project")],"e");
  model.indexVersion++;
  await stage([ingest("21.6",help(6))],"f");
  assert.equal(writes.length,6);
});

test("offline reconciliation refuses to upload and a changed illustration belongs to its own edition",async t => {
  const {root,store,controller,ingest,stage,writes,ingestor,control} = fixture(t);
  async function pictured(version:string,background:string) {
    const dir = join(root,version);
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,"step.png"),await sharp({create:{width:600,height:400,channels:3,background}}).png().toBuffer());
    return ingest(version,help(1,'Calibration limit setup <img src="step.png" alt="Panel">'));
  }
  const owner = await pictured("21.3","red"), older = await pictured("21.1","blue");
  const reuse = (localDocumentId:string,key:string) => controller.createFromLocal({
    localDocumentIds:[localDocumentId],idempotencyKey:key,actorId:1,parserVersion:"v1",
  },ingestor,undefined,{reuseOnly:true});
  await assert.rejects(reuse(older,"no-owner"),/No verified shared index/);
  assert.equal(writes.length,0);
  controller.publish((await stage([owner],"owner")).id,1);
  controller.publish((await reuse(older,"offline")).id,1);
  assert.equal(writes.length,1);
  const hit = (await searchPublicProductChunks(store,{query:"Calibration",productVersion:"21.1",imageMode:"refs"},control as never)).references[0];
  const image = store.db.prepare("SELECT id FROM knowledge_product_images WHERE document_id=?").pluck().get(older);
  assert.ok(image);
  assert.equal(hit.images?.[0].imageId,image);
  const source = await readPublicProduct(store,{documentId:older,chunkId:String(hit.chunkId),imageMode:"refs"},control as never);
  assert.equal(source.images?.[0].imageId,image);
  assert.equal((await searchPublicProductChunks(store,{query:"Calibration"},control as never)).references.length,1);
});

test("already indexed originals are retained but only one is searched per equivalent group",async t => {
  const {store,controller,ingest,writes,stage,control} = fixture(t);
  const first=ingest("21.1",help(1)),second=ingest("21.3",help(3));
  const saved = store.db.prepare("SELECT * FROM knowledge_product_rag_sources WHERE document_id=?").get(first) as object;
  store.db.prepare("DELETE FROM knowledge_product_rag_sources WHERE document_id=?").run(first);
  controller.publish((await stage([first,second],"historical")).id,1);
  assert.equal(writes.length,2);
  store.db.prepare("INSERT INTO knowledge_product_rag_sources VALUES(@document_id,@source_sha256,@body_sha256,@content_key)").run(saved);
  const result = await searchPublicProductChunks(store,{query:"Calibration"},control as never);
  assert.equal(result.references.length,1);
  assert.equal(result.references[0].documentId,second);
  assert.deepEqual(result.references[0].availableVersions,["21.3","21.1"]);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_weknora_documents WHERE status='published'").pluck().get(),2);
  store.db.prepare("UPDATE knowledge_migration_documents SET content_sha256=? WHERE local_document_id=?").run("f".repeat(64),first);
  assert.equal((await searchPublicProductChunks(store,{query:"Calibration"},control as never)).references.length,2);
  assert.equal((await searchProductBackend(store,{userId:1,query:"Calibration"},control as never)).length,2);
});

test("a later parser publication wins within one generation but historical chunk reads still work",async t => {
  const {store,controller,ingest,ingestor,control} = fixture(t);
  const id=ingest("21.1",help(1));
  for (const key of ["parser-a","parser-b"]) {
    const migration=await controller.createFromLocal({localDocumentIds:[id],idempotencyKey:key,actorId:1,parserVersion:key},ingestor);
    controller.publish(migration.id,1);
  }
  const docs=store.db.prepare("SELECT id,external_document_id FROM knowledge_weknora_documents ORDER BY id").all() as {id:string,external_document_id:string}[];
  assert.equal(docs.length,2);
  store.db.prepare("UPDATE knowledge_weknora_documents SET published_at=CASE WHEN id=? THEN '2026-03-01' ELSE '2026-02-01' END").run(docs[1].id);
  const input={query:"Calibration"};
  assert.equal((await searchPublicProductChunks(store,input,control as never)).references[0].externalDocumentId,docs[1].external_document_id);
  assert.equal((await searchProductBackend(store,{...input,userId:1},control as never))[0].externalDocumentId,docs[1].external_document_id);
  const chunkId=docs[0].external_document_id.replace("remote","c");
  assert.equal((await readPublicProduct(store,{documentId:id,chunkId},control as never)).chunkId,chunkId);
  store.db.prepare("UPDATE knowledge_weknora_documents SET external_chunk_ids_json='[]' WHERE id=?").run(docs[1].id);
  assert.equal((await searchPublicProductChunks(store,input,control as never)).references[0].externalDocumentId,docs[0].external_document_id);
  assert.equal((await searchProductBackend(store,{...input,userId:1},control as never))[0].externalDocumentId,docs[0].external_document_id);
});

test("a later shared parser wins within one generation and preserves read filters and review state",async t => {
  const {store,controller,ingest,ingestor,control}=fixture(t);
  const alias=ingest("21.1",help(1)),owner=ingest("21.3",help(2));
  const publish=async (id:string,parserVersion:string,key:string)=>{
    const m=await controller.createFromLocal({localDocumentIds:[id],idempotencyKey:key,actorId:1,parserVersion},ingestor);
    controller.publish(m.id,1);
    return m;
  };
  await publish(alias,"parser-a","first");
  store.db.exec("UPDATE knowledge_weknora_documents SET published_at='2020-01-01'");
  await publish(owner,"parser-b","next");
  assert.equal((await publish(alias,"parser-b","reconcile")).report.reused,1);
  store.db.prepare("UPDATE knowledge_product_documents SET diff_review_status='reviewed' WHERE id=?").run(alias);
  const input={userId:1,documentId:alias,productVersion:"21.1",language:"en"};
  const result=await getProductBackend(store,input,control as never);
  assert.equal(result.sharedIndex,true);
  assert.equal(result.diffReviewStatus,"reviewed");
  for (const filters of [{language:"zh"},{authority:"missing"},{product:"other"},{documentType:"other"},{productVersion:"21.3"}]) {
    const filtered={...input,...filters};
    await assert.rejects(getProductBackend(store,filtered,control as never),/denied/);
  }
  const [hit]=(await searchPublicProductChunks(store,{query:"Calibration",productVersion:"21.1"},control as never)).references;
  assert.equal(hit.externalDocumentId,"remote2");
  assert.equal((await readPublicProduct(store,{documentId:alias,chunkId:"c1"},control as never)).chunkId,"c1");
});

test("reuse-only batches resolve every ID and skip permanently withdrawn staged owners",async t=>{
  const {store,controller,ingest,stage,ingestor,writes}=fixture(t);
  const owner=ingest("21.1",help(1)),alias=ingest("21.2",help(2)),other=ingest("21.3",help(3,"different"));
  const staging=await stage([owner,other],"staging");
  const reconcile=(ids:string[],key:string)=>controller.createFromLocal({
    localDocumentIds:ids,idempotencyKey:key,actorId:1,parserVersion:"v1",
  },ingestor,undefined,{reuseOnly:true});
  await assert.rejects(reconcile([alias,"gone"],"incomplete"),/every requested source ID/);
  await assert.rejects(reconcile([],"empty"),/nonempty list/);
  await assert.rejects(controller.createFromLocal({idempotencyKey:"unspecified",actorId:1,parserVersion:"v1"},
    ingestor,undefined,{reuseOnly:true}),/nonempty list/);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_migrations WHERE idempotency_key IN ('empty','unspecified')").pluck().get(),0);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_product_rag_reuse").pluck().get(),0);
  const change=store.db.prepare("UPDATE knowledge_migration_documents SET status=? WHERE local_document_id=? AND migration_id=?");
  change.run("failed",other,staging.id);
  await assert.rejects(reconcile([alias],"failed-batch"),/No verified shared index/);
  change.run("staged",other,staging.id);
  invalidateEngineProductMappings(store,[other]);
  await assert.rejects(reconcile([alias],"withdrawn"),/No verified shared index/);
  assert.equal(writes.length,2);
});

test("publication order, withdrawal and rollback guard an alias without removing the owner's index",async t => {
  const {store,controller,ingest,stage,writes,control} = fixture(t);
  const owner=ingest("21.3",help(1)),alias=ingest("21.1",help(2));
  const first = await stage([owner],"a"), second = await stage([alias],"b");
  assert.equal(writes.length,1);
  assert.throws(() => controller.publish(second.id,1),/owner is not published/);
  controller.publish(first.id,1);
  controller.publish(second.id,1);
  assert.throws(()=>controller.rollback(first.id,1,"out of order"),/dependent Product migration/);
  assert.equal(controller.get(first.id)?.status,"published");
  assert.equal((await readPublicProduct(store,{documentId:alias},control as never)).documentId,alias);
  controller.rollback(second.id,1,"restore local routing");
  assert.equal(store.db.prepare("SELECT status FROM knowledge_weknora_documents").pluck().get(),"published");
  controller.setProductProvider("weknora",1,{migrationId:first.id});
  await assert.rejects(readPublicProduct(store,{documentId:alias},control as never),/denied/);
  const third = await stage([alias],"c");
  controller.publish(third.id,1);
  invalidateEngineProductMappings(store,[owner]);
  assert.equal(controller.get(third.id)?.mappingCounts.withdrawn,1);
  const audit=JSON.parse(String(store.db.prepare("SELECT details_json FROM knowledge_audit WHERE entity_id=? AND action='knowledge.migration.withdraw_document'").pluck().get(third.id)));
  assert.deepEqual([audit.localDocumentId,audit.ownerLocalId,audit.previousStatus,audit.reason],[alias,owner,"published","shared_source_deprecated"]);
  assert.equal(audit.externalDocumentId,"remote1");
  controller.rollback(first.id,1,"withdrawn dependency");
  assert.equal(controller.get(first.id)?.status,"rolled_back");
  await assert.rejects(readPublicProduct(store,{documentId:alias},control as never),/denied/);
});

test("the same index in a later batch cannot silently take over an earlier dependency",async t=>{
  const {store,controller,ingest,stage}=fixture(t);
  const a=ingest("21.1",help(1)),b=ingest("21.2",help(2));
  const first=await stage([a],"first");
  controller.publish(first.id,1);
  store.db.prepare("UPDATE knowledge_migrations SET published_at='2026-03-01' WHERE id=?").run(first.id);
  const shared=await stage([b],"other");
  controller.publish(shared.id,1);
  const later=await stage([a],"duplicate");
  controller.publish(later.id,1);
  assert.throws(()=>controller.rollback(first.id,1,"early"),/dependent Product migration/);
  controller.rollback(later.id,1,"duplicate");
  assert.equal(store.db.prepare("SELECT status FROM knowledge_weknora_documents").pluck().get(),"published");
  assert.equal(store.db.prepare("SELECT published_at FROM knowledge_weknora_documents").pluck().get(),"2026-03-01");
  controller.rollback(shared.id,1,"dependent");
  controller.rollback(first.id,1,"original");
  assert.equal(store.db.prepare("SELECT status FROM knowledge_weknora_documents").pluck().get(),"staged");
});

test("reconciliation verifies the actual writer target and frozen configuration",async t=>{
  const {store,controller,ingest,stage,model}=fixture(t);
  const a=ingest("21.1",help(1)),b=ingest("21.2",help(2));
  controller.publish((await stage([a],"first")).id,1);
  const reconcile=(kb:string)=>controller.createFromLocal({
    localDocumentIds:[b],actorId:1,parserVersion:"v1",idempotencyKey:"check-"+kb,
  },new WeKnoraIngestor(store,new WeKnoraClientDocumentWriter({} as never,kb,{
    modelProvenance:model,assertCurrentConfiguration(){throw Error("binding changed");},
  })),undefined,{reuseOnly:true});
  await assert.rejects(reconcile("other"),/target knowledge base/);
  await assert.rejects(reconcile("kb"),/configuration changed/);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_product_rag_reuse").pluck().get(),0);
});

test("regrouping graph neighbors retains other authorized editions only",t=>{
  const {store,ingest}=fixture(t);
  const ids=["21.1","21.2","21.3"].map((v,i)=>ingest(v,help(i)));
  const group=(rows:{id:string}[],allowed=ids)=>distinctProductEditions(store,rows,row=>row.id,"Calibration",false,new Set(allowed));
  const expanded=[...group(ids.map(id=>({id}))),{id:ids[0]}];
  const retained=ids.slice(0,2).map(id=>({id}));
  assert.equal(distinctProductEditions(store,retained,row=>row.id,"Calibration",false,undefined,new Set([ids[0]]))[0].id,ids[0]);
  assert.equal(distinctProductEditions(store,retained,row=>row.id,"Calibration",false,undefined,new Set(ids)).length,2);
  assert.deepEqual(group(expanded)[0].availableVersions,["21.3","21.2","21.1"]);
  assert.deepEqual(group(expanded,[ids[0],ids[2]])[0].availableVersions,["21.3","21.1"]);
  store.db.prepare("UPDATE knowledge_product_classifications SET classification='project' WHERE document_id=?").run(ids[1]);
  assert.deepEqual(group(expanded)[0].availableVersions,["21.3","21.1"]);
});

test("a published mapping wins over a staged duplicate and tied article hits do not guess a chunk",async t=>{
  const {store,controller,ingest,stage,control,writes}=fixture(t);
  const text="Calibration limit " + "background ".repeat(250) + " Calibration limit";
  const a=ingest("21.1",help(1,text)),b=ingest("21.2",help(2,text));
  await stage([a],"unpublished");
  const live=await stage([a],"live");
  controller.publish(live.id,1);
  const shared=await stage([b],"other");
  assert.equal(shared.report.reused,1);
  controller.publish(shared.id,1);
  assert.equal(store.db.prepare("SELECT owner_migration_id FROM knowledge_product_rag_reuse").pluck().get(),live.id);
  control.client.getChunk=async chunkId=>({documentId:"remote1",chunkId,content:writes[0],isEnabled:true,indexStatus:"ready"});
  const [hit]=(await searchPublicProductChunks(store,{query:"Calibration limit",productVersion:"21.2"},control as never)).references;
  assert.equal(hit.documentId,b);
  assert.equal(hit.chunkId,undefined);
  assert.equal(hit.snippet,String((await readPublicProduct(store,{documentId:b},control as never)).body).slice(0,2000));
});

test("a fallback after independent reindex uses only the current owner publication",async t=>{
  const {store,controller,ingest,stage,control,model}=fixture(t);
  const a=ingest("21.1",help(1)),b=ingest("21.3",help(2));
  controller.publish((await stage([a],"first")).id,1);
  controller.publish((await stage([b],"other")).id,1);
  model.indexVersion++;
  controller.publish((await stage([a],"replacement")).id,1);
  const get=control.client.getChunk;
  control.client.getChunk=async id=>({...await get(id),content:id==="c1"?"Missing menu":"Calibration limit"});
  const input={query:"Calibration",limit:1};
  const [ref]=(await searchPublicProductChunks(store,input,control as never)).references;
  assert.deepEqual([ref.documentId,ref.chunkId],[a,"c2"]);
  const [row]=await searchProductBackend(store,{...input,userId:1},control as never);
  assert.deepEqual([row.id,row.chunkId],[a,"c2"]);
  control.client.getChunk=get;
  assert.deepEqual((await searchProductBackend(store,{...input,userId:1},control as never)).map(row=>row.id),[b]);
  control.client.getChunk=async id=>{assert.notEqual(id,"c2");return get(id);};
  assert.deepEqual((await searchPublicProductChunks(store,{...input,limit:2},control as never)).references.map(ref=>ref.documentId),[b]);
});

test("rolling back an unpublished owner retires staged proofs and permits a new batch",async t=>{
  const {store,controller,ingest,stage}=fixture(t);
  const a=ingest("21.1",help(1)),b=ingest("21.2",help(2));
  const first=await stage([a],"original"), shared=await stage([b],"staged");
  controller.rollback(first.id,1,"cancel");
  assert.equal(controller.get(shared.id)?.mappingCounts.withdrawn,1);
  await assert.rejects(controller.createFromLocal({actorId:1,localDocumentIds:[b],parserVersion:"v1",idempotencyKey:"staged",retry:true},
    new WeKnoraIngestor(store,{async upsertDocument(){throw Error("unexpected upload");}}),undefined,{reuseOnly:true}),/Unresolved reuse-only/);
  assert.equal(store.db.prepare("SELECT withdrawal_reason FROM knowledge_migration_documents WHERE migration_id=?").pluck().get(shared.id),"shared_owner_rolled_back");
  assert.throws(()=>controller.publish(shared.id,1),/withdrawn/);
  controller.publish((await stage([b],"replacement")).id,1);
});

test("a single literal alias match cannot hide another occurrence rendered as a link",async t=>{
  const {root,store,controller,ingest,ingestor,control}=fixture(t);
  const content='First <a href="topic9.html">Calibration</a> limit. '+"background ".repeat(300)+" Last Calibration limit.";
  const owner=ingest("21.1",help(1,content)),alias=ingest("21.3",help(2,content));
  store.db.prepare("UPDATE knowledge_documents SET body=? WHERE id=?").run(legacyHtmlBody(help(1,content)),owner);
  store.db.prepare("UPDATE knowledge_product_documents SET parser_version='html-2' WHERE id=?").run(owner);
  assert.equal((await backfillProductContent(store,join(root,"21.1"),"21.1",true)).changed,1);
  for(const [id,parserVersion] of [[owner,RENDERED_HTML2_PARSER],[alias,RENDERED_PRODUCT_PARSER]]) {
    const m=await controller.createFromLocal({actorId:1,localDocumentIds:[id],parserVersion,idempotencyKey:id},ingestor);
    if(id===alias) assert.equal(m.report.reused,1);
    controller.publish(m.id,1);
  }
  const input={query:"Calibration limit",productVersion:"21.3"};
  assert.deepEqual((await searchPublicProductChunks(store,input,control as never)).references,[]);
  // Graph neighbors may still cite the whole article, never the ambiguous passage.
  for(const row of await searchProductBackend(store,{...input,userId:1},control as never)){
    assert.equal(row.chunkId,undefined);
    for(const citation of row.citations as {chunkId?:string}[]) assert.equal(citation.chunkId,undefined);
  }
  const get=control.client.getChunk;
  control.client.getChunk=async id=>({...await get(id),content:"topic9.html"});
  assert.deepEqual((await searchPublicProductChunks(store,input,control as never)).references,[]);
  control.client.getChunk=async id=>({...await get(id),content:"Last Calibration limit."});
  assert.equal((await searchPublicProductChunks(store,input,control as never)).references[0].documentId,alias);
});

test("a partial fenced sample retains its literal spaces even without the opening delimiter",async t=>{
  const {store,controller,ingest,stage,control}=fixture(t);
  const content='<pre>return "A  B";\n'+"[".repeat(16000)+'</pre>';
  const owner=ingest("21.1",help(1,content)), alias=ingest("21.2",help(2,content));
  controller.publish((await stage([owner],"original")).id,1);
  controller.publish((await stage([alias],"shared")).id,1);
  const get=control.client.getChunk;
  control.client.getChunk=async id=>({...await get(id),content:'return "A  B";'});
  const [hit]=(await searchPublicProductChunks(store,{query:"return",productVersion:"21.2"},control as never)).references;
  assert.equal(hit.documentId,alias);
  assert.match(String(hit.snippet),/return "A  B";/);
});

test("a literal match in a shared edition takes precedence over lossy markup removal",async t=>{
  const {store,controller,ingest,stage,control}=fixture(t);
  const content='foobar example and <pre>foo&lt;b&gt;bar</pre>';
  const owner=ingest("21.1",help(1,content)), alias=ingest("21.2",help(2,content));
  controller.publish((await stage([owner],"original")).id,1);
  controller.publish((await stage([alias],"shared")).id,1);
  const get=control.client.getChunk;
  control.client.getChunk=async id=>({...await get(id),content:"foo<b>bar"});
  const [hit]=(await searchPublicProductChunks(store,{query:"foo",productVersion:"21.2"},control as never)).references;
  assert.equal(hit.documentId,alias);
  assert.match(String(hit.snippet),/foo<b>bar/);
  control.client.getChunk=async id=>({...await get(id),content:"foo<b>bar example"});
  assert.deepEqual((await searchPublicProductChunks(store,{query:"foo",productVersion:"21.2"},control as never)).references,[]);
});

test("a current direct edition can supply evidence when the former owner is now shared",async t=>{
  const {store,controller,ingest,stage,model,control}=fixture(t);
  const a=ingest("21.1",help(1)), b=ingest("21.3",help(2)), c=ingest("21.2",help(3));
  for(const [id,key] of [[a,"original"],[b,"dependent"]]) controller.publish((await stage([id],key)).id,1);
  model.indexVersion++;
  controller.publish((await stage([c],"current")).id,1);
  controller.publish((await stage([a],"republished")).id,1);
  const get=control.client.getChunk;
  control.client.getChunk=async id=>({...await get(id),content:id==="c1"?"Missing menu":"Calibration limit"});
  const input={query:"Calibration",limit:1};
  const [hit]=(await searchPublicProductChunks(store,input,control as never)).references;
  assert.deepEqual([hit.documentId,hit.chunkId],[c,"c2"]);
  assert.equal((await searchProductBackend(store,{...input,userId:1},control as never))[0].id,c);
  assert.deepEqual((await searchPublicProductChunks(store,{...input,productVersion:"21.3"},control as never)).references,[]);
});

test("direct-only chunk searches keep the requested upstream limit",async t=>{
  const {store,controller,ingest,stage,control}=fixture(t);
  const a=ingest("21.1",help(1));
  controller.publish((await stage([a],"direct")).id,1);
  const search=control.client.search;
  control.client.search=async input=>{
    assert.equal((input as {limit?:number}).limit,1);
    return search(input);
  };
  assert.equal((await searchPublicProductChunks(store,{query:"Calibration",limit:1},control as never)).references[0].documentId,a);
});

test("shared editions do not crowd out distinct matching documents",async t=>{
  const {store,controller,ingest,stage,control}=fixture(t);
  const a=ingest("21.1",help(1)), b=ingest("21.3",help(2)), other=ingest("22.1",help(3,"Calibration limit for a different procedure"));
  controller.publish((await stage([a],"original")).id,1);
  controller.publish((await stage([b],"shared")).id,1);
  controller.publish((await stage([other],"independent")).id,1);
  const ids=Array.from({length:180},(_,i)=>"first"+i);
  store.db.prepare("UPDATE knowledge_weknora_documents SET external_chunk_ids_json=? WHERE external_document_id='remote1'").run(JSON.stringify(ids));
  control.client.search=async input=>({retrievalRunId:"run",references:[...ids,"c2"].slice(0,(input as {limit?:number}).limit).map(chunkId=>
    ({provider:"weknora" as const,documentId:chunkId==="c2"?"remote2":"remote1",chunkId,snippet:"Calibration limit",retrievalRunId:"run"}))});
  control.client.getChunk=async chunkId=>({documentId:"remote1",chunkId,content:"Calibration limit",isEnabled:true,indexStatus:"ready"});
  const found=await searchProductBackend(store,{userId:1,query:"Calibration",limit:2},control as never);
  assert.deepEqual(found.map(row=>row.id),[b,other]);
  let reads=0;
  control.client.getChunk=async chunkId=>{
    reads++;
    if (reads>4) throw Error("unneeded request");
    return {documentId:"remote1",chunkId,content:reads===4?"Calibration limit":"irrelevant navigation",isEnabled:true,indexStatus:"ready"};
  };
  const [fourth]=await searchProductBackend(store,{userId:1,query:"Calibration",productVersion:"21.3",limit:1},control as never);
  assert.equal(fourth.id,b);
  assert.equal(reads,4);
  reads=0;
  const [citation]=(await searchPublicProductChunks(store,{query:"Calibration",productVersion:"21.3",limit:1},control as never)).references;
  assert.equal(citation.documentId,b);
  assert.equal(reads,4);
  let active=0,peak=0;
  reads=0;
  control.client.getChunk=async chunkId=>{
    reads++;
    peak=Math.max(peak,++active);
    await new Promise(resolve=>setImmediate(resolve));
    active--;
    return {documentId:"remote1",chunkId,content:chunkId==="first11"?"Calibration limit":"irrelevant navigation",isEnabled:true,indexStatus:"ready"};
  };
  const [preferred]=await searchPublicProductChunks(store,{query:"Calibration",limit:1},control as never).then(r=>r.references);
  assert.equal(preferred.documentId,b);
  assert.equal(peak,4);
  assert.equal(reads,12);
});

test("whole hits compare the alias's indexed Markdown while reading the untouched source",async t=>{
  const {root,store,controller,stage,control,writes}=fixture(t);
  const markdown="<!-- internal comment Calibration limit -->\n\nCheck the field. " + "step ".repeat(500) + "Calibration limit";
  function source(version:string) {
    const dir=join(root,version);
    mkdirSync(dir);
    writeFileSync(join(dir,"lesson.md"),markdown);
    const [id]=importKnowledgeProducts(store,{root:dir,sampleManagerVersion:version,module:"lims",language:"en"}).documents;
    store.db.prepare("INSERT INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES(?,'product','now')").run(id);
    return id;
  }
  const owner=source("21.1"),alias=source("21.2");
  controller.publish((await stage([owner],"first")).id,1);
  controller.publish((await stage([alias],"second")).id,1);
  assert.equal(writes.length,1);
  assert.ok(!writes[0].includes("internal comment"));
  control.client.getChunk=async chunkId=>({documentId:"remote1",chunkId,content:"internal comment",isEnabled:true,indexStatus:"ready"});
  assert.deepEqual((await searchPublicProductChunks(store,{query:"comment",productVersion:"21.2"},control as never)).references,[]);
  control.client.getChunk=async chunkId=>({documentId:"remote1",chunkId,content:"step step Calibration limit",isEnabled:true,indexStatus:"ready"});
  const [passage]=(await searchPublicProductChunks(store,{query:"step",productVersion:"21.2"},control as never)).references;
  assert.equal(passage.documentId,alias);
  assert.ok(passage.chunkId);
  assert.match(String(passage.snippet),/step step Calibration limit/);
  control.client.getChunk=async chunkId=>({documentId:"remote1",chunkId,content:writes[0],isEnabled:true,indexStatus:"ready"});
  const [ref]=(await searchPublicProductChunks(store,{query:"adjust threshold",productVersion:"21.2"},control as never)).references;
  assert.equal(ref.documentId,alias);
  assert.match(String(ref.snippet),/internal comment/);
  const [visible]=(await searchPublicProductChunks(store,{query:"Calibration limit",productVersion:"21.2"},control as never)).references;
  assert.equal(visible.chunkId,undefined);
  const readDocument=async()=>({documentId:"remote1",parseStatus:"completed",content:writes[0],
    chunks:[{chunkId:"c1",documentId:"remote1",content:writes[0],isEnabled:true,seq:0}]});
  const diff=await diffProductBackend(store,{userId:1,leftId:owner,rightId:alias},{...control,client:{...control.client,readDocument}} as never);
  assert.equal(diff.changes[0].status,"unchanged");
  const compared=diff.changes[0].left as {text:string;citations:{documentId:string;chunkId?:string}[]};
  assert.equal(compared.text,markdown);
  assert.equal(compared.citations[0].documentId,owner);
  assert.equal(compared.citations[0].chunkId,undefined);
  const withdrawing=async()=>{invalidateEngineProductMappings(store,[alias]);return readDocument();};
  await assert.rejects(diffProductBackend(store,{userId:1,leftId:alias,rightId:owner},
    {...control,client:{...control.client,readDocument:withdrawing}} as never),/publication changed/);
});

test("overlapping retries of an identical proof produce one shared checkpoint and audit",async t=>{
  const {store,controller,ingest,stage,writes}=fixture(t);
  const a=ingest("21.1",help(1)),b=ingest("21.2",help(2));
  controller.publish((await stage([a],"first")).id,1);
  const [one,two]=await Promise.all([stage([b],"overlap"),stage([b],"overlap")]);
  assert.equal(one.id,two.id);
  assert.equal(writes.length,1);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_audit WHERE action='knowledge.migration.reuse_document' AND entity_id=?").pluck().get(one.id),1);
  controller.publish(one.id,1);
});

test("late upload errors and callbacks cannot undo an independently verified physical checkpoint",async t=>{
  const {store,controller,ingest,stage,model}=fixture(t);
  for (const callback of [false,true]) {
    const id=ingest(callback ? "21.2" : "21.1",help(1,"Calibration "+String(callback)));
    const key="direct-"+String(callback);
    let started!:()=>void, finish!:()=>void;
    const pending=new Promise<void>(resolve=>{started=resolve;});
    const gate=new Promise<void>(resolve=>{finish=resolve;});
    const slow=new WeKnoraIngestor(store,{
      async getModelProvenance(){return model;},
      async upsertDocument(_input,options) {
        started();
        await gate;
        if (callback) await options?.onAccepted?.({externalDocumentId:"remote2",knowledgeBaseId:"kb",parseStatus:"pending"});
        throw Error("late timeout");
      }
    });
    const delayed=controller.createFromLocal({actorId:1,localDocumentIds:[id],idempotencyKey:key,parserVersion:"v1"},slow);
    await pending;
    const success=await stage([id],key);
    const state=()=>store.db.prepare("SELECT * FROM knowledge_weknora_documents WHERE idempotency_key=?").get(key+":"+id);
    const before=state();
    finish();
    assert.equal((await delayed).report.failed,0);
    assert.deepEqual(state(),before);
    assert.equal(store.db.prepare("SELECT engine_status FROM knowledge_product_documents WHERE id=?").pluck().get(id),"staged");
    controller.publish(success.id,1);
  }
});

test("concurrent reuse prevents a late upload after either asynchronous model check",async t=>{
  const {store,controller,ingest,stage,model}=fixture(t);
  const a=ingest("21.1",help(1));
  controller.publish((await stage([a],"first")).id,1);
  for(const pauseAt of [1,2]){
    const b=ingest("21."+(pauseAt+1),help(pauseAt+1));
    const key="race-"+pauseAt;
    let started!:()=>void,finish!:()=>void,checks=0,uploads=0;
    const pending=new Promise<void>(resolve=>{started=resolve;});
    const gate=new Promise<void>(resolve=>{finish=resolve;});
    const slow=new WeKnoraIngestor(store,{
      async getModelProvenance(){
        if(++checks===pauseAt){started();await gate;}
        return {...model,indexVersion:model.indexVersion+1};
      },
      async upsertDocument(){uploads++;throw Error("unexpected upload");}
    });
    const delayed=controller.createFromLocal({actorId:1,localDocumentIds:[b],idempotencyKey:key,parserVersion:"v1"},slow);
    await pending;
    const success=await stage([b],key);
    finish();
    assert.equal((await delayed).report.reused,1);
    assert.equal(uploads,0);
    assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_weknora_documents").pluck().get(),1);
    controller.publish(success.id,1);
  }
});

test("a delayed lookup failure cannot overwrite a concurrent shared proof",async t=>{
  const {store,controller,ingest,stage}=fixture(t);
  const a=ingest("21.1",help(1)),b=ingest("21.2",help(2));
  controller.publish((await stage([a],"first")).id,1);
  let fail!:(e:Error)=>void;
  const wait=new Promise<never>((_,reject)=>{fail=reject;});
  const delayed=controller.createFromLocal({actorId:1,localDocumentIds:[b],idempotencyKey:"overlap",parserVersion:"v1"},
    {modelForReuse:()=>wait} as never);
  const success=await stage([b],"overlap");
  fail(Error("late lookup failure"));
  const finished=await delayed;
  assert.equal(finished.report.reused,1);
  assert.equal(finished.report.failed,0);
  controller.publish(success.id,1);
});

test("a provisional result skips unrelated reads but can still be replaced by its preferred edition",async t=>{
  const {store,controller,ingest,stage,control}=fixture(t);
  const a=ingest("21.1",help(1)), b=ingest("21.3",help(2)), other=ingest("22.1",help(3,"Calibration other"));
  for(const [id,key] of [[a,"owner"],[b,"shared"],[other,"unrelated"]]) controller.publish((await stage([id],key)).id,1);
  store.db.prepare("UPDATE knowledge_weknora_documents SET external_chunk_ids_json=? WHERE external_document_id='remote1'").run('["c1","c3"]');
  control.client.search=async()=>({retrievalRunId:"run",references:["c1","c2","c3"].map(chunkId=>
    ({provider:"weknora" as const,documentId:chunkId==="c2"?"remote2":"remote1",chunkId,snippet:"Calibration limit",retrievalRunId:"run"}))});
  control.client.getChunk=async chunkId=>{
    assert.notEqual(chunkId,"c2");
    return {documentId:"remote1",chunkId,content:chunkId==="c1"?"Unmatched menu":"Calibration limit",isEnabled:true,indexStatus:"ready"};
  };
  const [ref]=(await searchPublicProductChunks(store,{query:"Calibration",limit:1},control as never)).references;
  assert.equal(ref.documentId,b);
});
