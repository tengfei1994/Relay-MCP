import assert from "node:assert/strict";
import test, {type TestContext} from "node:test";
import {mkdirSync,mkdtempSync,rmSync,truncateSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {zipSync,strToU8} from "fflate";
import {createKnowledgeStore} from "../src/knowledge/store.js";
import {backfillWikiOutline,importKnowledgeProducts} from "../src/knowledge/knowledge-products.js";
import {parseHelpOutlines,outlineWriter,type SourceOutline} from "../src/knowledge/wiki-source-outline.js";
import {wikiCatalog,pendingWikiWork,restoreWikiProgress} from "../src/knowledge/wiki-plans.js";
import {readingSection,sharedSection} from "../src/knowledge/wiki-outline-plans.js";
import {WikiGenerationService,listWikiTopicGenerationStatuses} from "../src/knowledge/wiki-generation.js";
import {enqueueWikiGenerationDetailed,executeIngestJob} from "../src/knowledge/ingest-worker.js";
import {WikiService} from "../src/knowledge/wiki.js";
import {wikiReadEpoch} from "../src/knowledge/wiki-access.js";
import {classifyWikiDirectory,ensureWikiDirectoryAssignments,listWikiDirectoryAssignments,wikiDirectoryNeedsRepair} from "../src/knowledge/wiki-directory-assignments.js";
import type {ManagedProviderHandle} from "../src/knowledge/provider-registry.js";

function fixture(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),"wiki-outline-"));
  const store=createKnowledgeStore({dbPath:join(root,"test.db")});
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  const write=outlineWriter(store.db);
  const chapter:SourceOutline={book:"21.3 Docs/User/DS_HTML5",library:"",parent:"41",path:["Workflows","Reporting nodes"],order:1};
  function add(id:string,options:{lang?:string;project?:string;title?:string;version?:string;member?:string;owner?:string;module?:string}={}) {
    const {lang="en",project,title="Guide "+id,version="21.3",member=id,owner,module="Lab"}=options;
    const path=owner ? "SampleManagerDevDocs/Content/SampleManagerFormDesigner/"+id+".html" : "DS_HTML5/Content/SM/Workflow/"+id+".htm";
    store.upsertDocument({id,kind:"product_document",title,body:"# "+title+"\n\nText "+id,lifecycle:"approved",
      solution:"SampleManager",module,projectId:project,locator:"product-doc:"+path,sha256:id,createdAt:"now",updatedAt:"now"});
    store.db.prepare("INSERT INTO knowledge_product_documents(id,document_family_id,document_type,language,source_path,source_sha256,version,topic_group_id,created_at,updated_at) VALUES (?,?, 'guide',?,?,?,?,?,'now','now')")
      .run(id,owner ? "help:Thermo.SM~Thermo.SM."+owner+"~"+id : id,lang,path,id,version,"topic-"+member);
    store.db.prepare("INSERT INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES (?,?,'now')").run(id,project?"project":"product");
  }
  return {store,root,write,chapter,add};
}

const script=(path:string,body:string)=>({path,read:()=>body});
const outline="DS_HTML5/Data/Tocs/";
const tree="define({numchunks:1,tree:{n:[{i:0,c:0,n:[{i:1,c:0},{i:2,c:0}]}]}});";
const chunk="define({'/Content/SM/Main.htm':{i:[0],t:['Batch Management'],b:['']},'/Content/SM/Add.htm':{i:[1],t:['New Batch'],b:['']},'/Content/SM/Edit.htm':{i:[2],t:['Batch Editor'],b:['']}});";

test("original directory indexes are data, preserve vendor ordering and disambiguate nested books",()=>{
  const prefix="Docs/Manual.zip.expanded-0123456789ab/";
  const dev="SampleManagerDevDocs/Content/VGL/_toc/";
  const entries=parseHelpOutlines([
    script(prefix+outline+"toc.js",tree),
    script(prefix+outline+"toc_Chunk0.js",chunk),
    script(dev+"c0.js",'(function () { Innovasys.DynamicToc.injectNodeInfo("n0", null, [{"id":"n1","t":"Lists &amp; Sets","cc":"c1"},])})();'),
    script(dev+"c1.js",'(function () { Innovasys.DynamicToc.injectNodeInfo("n1", "c1", [{"id":"n2","t":"Log(String[])","u":"Data%20Types.html#example"},{"id":"n3","t":"Bad","u":"../else.html"},])})();'),
  ]);
  assert.equal(entries.size,4);
  const add=entries.get("Docs/Manual.zip/DS_HTML5/Content/SM/Add.htm")!;
  assert.deepEqual(add.path,["Batch Management"]);assert.equal(add.order,2);
  assert.deepEqual(add.ancestors,["0"]);
  assert.deepEqual(entries.get("SampleManagerDevDocs/Content/VGL/Data Types.html")?.path,["Lists & Sets"]);
});

test("root and nested developer manuals use the official title without exposing the wrapper folder",()=>{
  for (const [heading,expected] of [
    ["Thermo Scientific SampleManager LIMS Form Designer Documentation","Form Designer"],
    ["SampleManager REST API Documentation","REST API"],
    ["VGL Documentation","VGL"],
    ["Unrecognized manual","Reference"],
  ]) {
    const index=script("_toc/c0.js",`(function () { Innovasys.DynamicToc.injectNodeInfo("n0", null, [{"id":"n1","t":"${heading}","u":"start.html"}])})();`);
    const item=parseHelpOutlines([index]).get("start.html")!;
    assert.equal(item.book,".");
    assert.equal(item.library,expected);
    assert.equal(readingSection(item)[1],expected);
    const nested=parseHelpOutlines([{...index,path:"Private.zip/_toc/c0.js"}]).get("Private.zip/start.html")!;
    assert.equal(nested.library,expected);
    assert.ok(!readingSection(nested).join("/").includes("Private.zip"));
  }
});

test("separate root manuals cannot share a chapter while edition folders retain one volume",t=>{
  const {store,add,write}=fixture(t);
  const files=[script("Data/Tocs/toc.js",tree),script("Data/Tocs/toc_Chunk0.js",chunk)];
  const root=(name:string,version="21.3")=>parseHelpOutlines(files,undefined,undefined,name,version).get("Content/SM/Add.htm")!;
  const a=root("Redbook 21.3.zip"),b=root("Bluebook 21.3.zip"),older=root("Redbook 21.1.zip","21.1");
  assert.notEqual(root("Protocol 1.0.zip").archive,root("Protocol 2.0.zip").archive);
  assert.notEqual(root("Lab-A.zip").archive,root("Lab_A.zip").archive);
  assert.notEqual(root("Lab.zip").archive,root("Lab 21.3.zip").archive);
  assert.notEqual(root("Lab v21.3.zip").archive,root("Lab 21.3.zip").archive);
  assert.equal(a.book,".");
  assert.notEqual(a.archive,b.archive);
  assert.ok(!JSON.stringify(a).includes("Redbook"));
  const editions=[{version:"21.1",entry:{...older,book:"21.1 Docs"}},{version:"21.3",entry:{...a,book:"21.3 Docs"}}];
  assert.equal(sharedSection(editions,s=>s.entry),editions[1].entry);
  const manuals=editions.map((s,i)=>({...s,entry:{...s.entry,book:s.version+" Docs/Protocol/"+(i+1)+".0/Help"}}));
  assert.equal(sharedSection(manuals,s=>s.entry),undefined);
  add("first");write("first",a);
  add("second");write("second",b);
  assert.equal(wikiCatalog(store,{}).plans.length,2);
  write("second",a);
  assert.equal(wikiCatalog(store,{}).plans.length,1);
});

test("TOC paths normalize inside the book and escaping links cannot authorize removal",()=>{
  const scanned=new Set<string>();
  const parse=(target:string)=>parseHelpOutlines([script(outline+"toc.js",tree),
    script(outline+"toc_Chunk0.js",chunk.replace("Content/SM/Add.htm",target))],undefined,scanned);
  assert.equal(parse("Content/../Content/SM/Add.htm").get("DS_HTML5/Content/SM/Add.htm")?.order,2);
  assert.equal(scanned.size,1);
  assert.ok(parse("Content/Caf\\u00e9.htm").has("DS_HTML5/Content/Café.htm"));
  scanned.clear();
  assert.equal(parse("Content/Bad\\uZZZZ.htm").size,0);
  assert.equal(parse("Content/%2e%2e/../outside.htm").size,2);
  assert.equal(parse("%2fother.example/test.htm").size,2);
  assert.equal(parse("Content/Add.ht").size,2);
  assert.equal(scanned.size,0);
});

test("a malformed link does not discard valid links from the same book",()=>{
  const parsed=parseHelpOutlines([script(outline+"toc.js",tree),
    script(outline+"toc_Chunk0.js",chunk.replace("Edit.htm","100%.htm"))]);
  assert.equal(parsed.size,2);
  assert.equal(parsed.get("DS_HTML5/Content/SM/Add.htm")?.order,2);
  const quoted=parseHelpOutlines([script(outline+"toc.js",tree),
    script(outline+"toc_Chunk0.js",chunk.replace("Edit.htm","Bob\\'s.htm"))]);
  assert.equal(quoted.get("DS_HTML5/Content/SM/Bob's.htm")?.order,3);
  assert.equal(quoted.has("DS_HTML5/s.htm"),false);
});

test("a corrected developer library title refreshes an unchanged HTML page in the same archive",t=>{
  const {store,root}=fixture(t);
  const file=join(root,"manual.zip");
  const pack=(heading:string)=>writeFileSync(file,zipSync({
    "_toc/c0.js":strToU8(`(function () { Innovasys.DynamicToc.injectNodeInfo("n0",null,[{"id":"intro","t":"${heading}","u":"start.html"}])})();`),
    "start.html":strToU8("<h1>Start</h1>"),
  }));
  pack("Release documentation");
  const imported=importKnowledgeProducts(store,{root:file,sampleManagerVersion:"21.3",classification:"product"});
  assert.equal(imported.imported,1);
  store.db.prepare("INSERT OR REPLACE INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES (?,'product','now')").run(imported.documents[0]);
  const library=store.db.prepare("SELECT json_extract(entry_json,'$.library') FROM knowledge_wiki_source_outline").pluck();
  assert.equal(library.get(),"Reference");
  pack("VGL Documentation");
  assert.equal(backfillWikiOutline(store,file,"21.3",true).changed,1);
  assert.equal(library.get(),"VGL");
  writeFileSync(file,zipSync({
    "_toc/c0.js":strToU8('(function () { Innovasys.DynamicToc.injectNodeInfo("n0",null,[{"id":"intro","t":"Guide","u":"start.pdf"}])})();'),
    "start.html":strToU8("<h1>Start</h1>"),
  }));
  assert.throws(()=>backfillWikiOutline(store,file,"21.3",true),/No supported help links/);
  assert.equal(library.get(),"VGL");
});

test("corrupt or cyclic indexes fall back independently and ambiguous links stay out of the catalog",()=>{
  const bad=script("Other/_toc/c0.js",'(function () { Innovasys.DynamicToc.injectNodeInfo("n0",null,[{"id":"a","t":"oops","u":"x.htm"}])})();globalThis.fail()');
  const warnings:string[]=[];
  const entries=parseHelpOutlines([script(outline+"toc.js",tree.replace("i:2","i:0")),
    script("Example/_toc/c0.js",'(function () { Innovasys.DynamicToc.injectNodeInfo("n0", null, [{"id":"a","t":"A","u":"same.htm"},{"id":"b","t":"B","u":"same.htm"}])})();'),
    script(outline+"toc_Chunk0.js",chunk),bad],w=>warnings.push(w));
  assert.equal(warnings.length,1);
  assert.deepEqual([...entries.keys()],["Other/x.htm"]);
});

test("nested ZIP import attaches indexes to HTML only, backfill requires matching path, version, hash and public status",t=>{
  const {store,root}=fixture(t);
  const file=join(root,"manual 21.3.zip");
  const pack=(change=false,toc:string|Uint8Array=chunk)=>writeFileSync(file,zipSync({"21.3 Docs/Manual.zip":zipSync({
    ...(toc ? {[outline+"toc.js"]:strToU8(tree),[outline+"toc_Chunk0.js"]:typeof toc==="string"?strToU8(toc):toc} : {}),
    "DS_HTML5/Content/SM/Main.htm":strToU8("<h1>Batch Management</h1>"),
    "DS_HTML5/Content/SM/Edit.htm":strToU8("<h1>Set a status</h1>"),
    "DS_HTML5/Content/SM/Add.htm":strToU8(change?"<h1>Different</h1>":"<h1>Plan a new batch</h1>"),
  })}));
  pack();
  const options={root:file,sampleManagerVersion:"21.3",solution:"SampleManager",module:"Lab",classification:"product" as const};
  const report=importKnowledgeProducts(store,options);
  assert.equal(report.imported,3,JSON.stringify(report.errors));
  assert.equal(store.db.prepare("select count(*) from knowledge_wiki_source_outline").pluck().get(),3);
  for(const id of report.documents)store.db.prepare("INSERT OR REPLACE INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES (?,'product','now')").run(id);
  const before=wikiCatalog(store,{});assert.equal(before.plans.length,1);
  store.db.exec("DELETE FROM knowledge_wiki_source_outline");
  assert.equal(wikiCatalog(store,{}).plans.length,3);
  assert.equal(backfillWikiOutline(store,file,"21.1").matched,0);
  assert.equal(backfillWikiOutline(store,file,"21.3").matched,3);
  const copy=join(root,"manual 21.1.zip");
  store.db.prepare("UPDATE knowledge_ingest_runs SET source_root=? WHERE id=?").run(copy,report.runId);
  assert.equal(backfillWikiOutline(store,file,"21.3",true).matched,0);
  store.db.prepare("UPDATE knowledge_ingest_runs SET source_root=NULL WHERE id=?").run(report.runId);
  assert.equal(backfillWikiOutline(store,file,"21.3",true).matched,0);
  store.db.prepare("UPDATE knowledge_ingest_runs SET source_root=? WHERE id=?").run(file,report.runId);
  assert.equal(store.db.prepare("select count(*) from knowledge_wiki_source_outline").pluck().get(),0);
  pack(true);
  assert.equal(backfillWikiOutline(store,file,"21.3",true).changed,2);
  assert.equal(backfillWikiOutline(store,file,"21.3",true).changed,0);
  pack();
  store.db.exec("UPDATE knowledge_product_classifications SET classification='project'");
  assert.equal(backfillWikiOutline(store,file,"21.3",true).matched,0);
  store.db.exec("UPDATE knowledge_product_classifications SET classification='product'");
  assert.equal(importKnowledgeProducts(store,options).unchanged,3);
  assert.equal(wikiCatalog(store,{}).plans.length,1);
  const damaged=strToU8(chunk);
  damaged[chunk.indexOf("Add.htm")]=0xff;
  pack(false,damaged);
  assert.throws(()=>backfillWikiOutline(store,file,"21.3",true),/incomplete help outline/);
  assert.equal(importKnowledgeProducts(store,options).unchanged,3);
  assert.equal(store.db.prepare("select count(*) from knowledge_wiki_source_outline").pluck().get(),3);
  pack(false,chunk.replace("/Add.htm","/100%.htm"));
  const badLink=backfillWikiOutline(store,file,"21.3",true);
  assert.equal(badLink.warnings.length,1);
  assert.equal(badLink.changed,0);
  assert.equal(importKnowledgeProducts(store,options).unchanged,3);
  assert.equal(store.db.prepare("select count(*) from knowledge_wiki_source_outline").pluck().get(),3);
  // Keep the unrelated broken URL, and make Add a top-level node as well
  // as a child of Batch Management.
  const dualTree=tree.replace("{i:2,c:0}]}","{i:2,c:0}]},{i:3,c:0}");
  const dualChunk=chunk.replace("/Edit.htm","/100%.htm").replace("i:[1],t:['New Batch']","i:[1,3],t:['New Batch','New Batch']");
  writeFileSync(file,zipSync({"21.3 Docs/Manual.zip":zipSync({
    [outline+"toc.js"]:strToU8(dualTree),[outline+"toc_Chunk0.js"]:strToU8(dualChunk),
    "DS_HTML5/Content/SM/Add.htm":strToU8("<h1>Plan a new batch</h1>"),
    "DS_HTML5/Content/SM/Edit.htm":strToU8("<h1>Set a status</h1>"),
  })}));
  assert.equal(backfillWikiOutline(store,file,"21.3",true).changed,1);
  assert.equal(store.db.prepare("select count(*) from knowledge_wiki_source_outline").pluck().get(),2);
  pack();
  assert.equal(backfillWikiOutline(store,file,"21.3",true).changed,1);
  pack(false,chunk.replace("/Add.htm","/Removed.htm"));
  const removed=backfillWikiOutline(store,file,"21.3",true);
  assert.equal(removed.changed,1);assert.equal(removed.unlisted,1);
  assert.equal(store.db.prepare("select count(*) from knowledge_wiki_source_outline").pluck().get(),2);
  pack(false,"");
  assert.equal(importKnowledgeProducts(store,options).unchanged,3);
  assert.equal(store.db.prepare("select count(*) from knowledge_wiki_source_outline").pluck().get(),2);
  assert.equal(wikiCatalog(store,{}).plans.length,2);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_ingest_jobs WHERE kind='wiki_generation'").pluck().get(),0);
});

test("a partial archive removes obsolete links only from the book with an updated outline",t=>{
  const {store,root}=fixture(t);
  const file=join(root,"books.zip");
  const pack=(partial:boolean,broken=false)=>writeFileSync(file,zipSync({
    ["A/"+outline+"toc.js"]:strToU8(tree),
    ["A/"+outline+"toc_Chunk0.js"]:strToU8(partial ? chunk.replace("/Add.htm","/Removed.htm") : chunk),
    ...(broken ? {["B/"+outline+"toc.js"]:strToU8(tree)} :
      !partial ? {["B/"+outline+"toc.js"]:strToU8(tree),["B/"+outline+"toc_Chunk0.js"]:strToU8(chunk)} : {}),
    "A/DS_HTML5/Content/SM/Add.htm":strToU8("<h1>Plan a batch</h1>"),
    "B/DS_HTML5/Content/SM/Add.htm":strToU8("<h1>Plan an experiment</h1>"),
  }));
  pack(false);
  const report=importKnowledgeProducts(store,{root:file,sampleManagerVersion:"21.3",solution:"SampleManager",module:"Lab",classification:"product"});
  assert.equal(report.imported,2,JSON.stringify(report.errors));
  for(const id of report.documents)store.db.prepare("INSERT OR REPLACE INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES (?,'product','now')").run(id);
  const books=store.db.prepare("SELECT json_extract(entry_json,'$.book') FROM knowledge_wiki_source_outline ORDER BY 1").pluck();
  assert.deepEqual(books.all(),["A/DS_HTML5","B/DS_HTML5"]);
  pack(true);
  assert.equal(backfillWikiOutline(store,file,"21.3",true).changed,1);
  assert.deepEqual(books.all(),["B/DS_HTML5"]);
  assert.equal(backfillWikiOutline(store,file,"21.3",true).changed,0);
  const reimported=importKnowledgeProducts(store,{root:file,sampleManagerVersion:"21.3",solution:"SampleManager",module:"Lab",classification:"product"});
  assert.equal(reimported.unchanged,2);
  assert.deepEqual(books.all(),["B/DS_HTML5"]);
  pack(false,true);
  const repaired=backfillWikiOutline(store,file,"21.3",true);
  assert.equal(repaired.changed,1);
  assert.equal(repaired.warnings.length,1);
  assert.deepEqual(books.all(),["A/DS_HTML5","B/DS_HTML5"]);
  writeFileSync(file,zipSync({
    "Data/Tocs/toc.js":strToU8(tree),
    "Data/Tocs/toc_Chunk0.js":strToU8(chunk.replace("/Content/SM/Add.htm","/B/DS_HTML5/Content/SM/Add.htm")),
    "B/DS_HTML5/Content/SM/Add.htm":strToU8("<h1>Plan an experiment</h1>"),
  }));
  const external=backfillWikiOutline(store,file,"21.3",true);
  assert.equal(external.matched,1);
  assert.equal(external.changed,0);
  assert.deepEqual(books.all(),["A/DS_HTML5","B/DS_HTML5"]);
  writeFileSync(file,zipSync({["B/"+outline+"toc.js"]:strToU8(tree)}));
  assert.throws(()=>backfillWikiOutline(store,file,"21.3",true),/Ignored incomplete help outline/);
  assert.deepEqual(books.all(),["A/DS_HTML5","B/DS_HTML5"]);
});

test("a rejected oversized index leaves the read budget for the next book",t=>{
  const {store,root}=fixture(t);
  const docs=join(root,"docs");
  mkdirSync(join(docs,"A/_toc"),{recursive:true});
  const huge=join(docs,"A/_toc/c0.js");
  writeFileSync(huge,"");
  truncateSync(huge,65*1024*1024);
  mkdirSync(join(docs,"B",outline),{recursive:true});
  mkdirSync(join(docs,"B/DS_HTML5/Content/SM"),{recursive:true});
  writeFileSync(join(docs,"B",outline,"toc.js"),tree);
  writeFileSync(join(docs,"B",outline,"toc_Chunk0.js"),chunk);
  writeFileSync(join(docs,"B/DS_HTML5/Content/SM/Add.htm"),"<h1>Plan a batch</h1>");
  const report=importKnowledgeProducts(store,{root:docs,sampleManagerVersion:"21.3",solution:"SampleManager",module:"Lab",classification:"product"});
  assert.equal(report.imported,1);
  assert.equal(report.warnings.filter(w=>w.includes("Ignored incomplete help outline")).length,1);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_wiki_source_outline").pluck().get(),1);
});

test("root libraries with identical parent IDs keep their own plans and localized subsections",t=>{
  const {store,add,chapter,write}=fixture(t);
  const wiki=new WikiService(store);
  const entries=["VGL","REST API","VGL"].map((library,i)=>({
    ...chapter,book:".",library,order:i+1,path:[i===2 ? "Connect" : "Getting started"],
  }));
  assert.equal(sharedSection(entries.slice(0,2).map(entry=>({version:"21.3",entry})),s=>s.entry),undefined);
  assert.equal(sharedSection([entries[0],entries[2]].map(entry=>({version:"21.3",entry})),s=>s.entry),undefined);
  for(const [i,entry] of entries.entries()) {
    const id="guide"+i;
    add(id,{lang:"fr"});
    write(id,entry);
    wiki.upsertGenerated({topicGroupId:"topic-"+id,pageKey:"guide/"+id,title:"Read "+id,body:"Body",fingerprint:id,
      sourceRefs:[id],supportedVersions:["21.3"],sections:[{key:"main",kind:"common",title:"Overview",body:"Body",
        citations:[{documentId:id,chunkIds:[id+":chunk:0"]}],sortOrder:0}]});
  }
  assert.equal(wikiCatalog(store,{}).plans.length,3);
  ensureWikiDirectoryAssignments(store);
  const paths=listWikiDirectoryAssignments(store).map(a=>a.displayPath.join("/"));
  assert.deepEqual(new Set(paths),new Set(entries.map(e=>"SampleManager/Developer reference (fr)/"+e.library+"/"+e.path[0])));
});

test("same-named reader chapters stay separate across books and modules",t=>{
  const {store,add,chapter,write}=fixture(t);
  const wiki=new WikiService(store);
  for (const id of ["a","b","c","d"]) {
    add(id,{module:id==="b" ? "B" : "A"});
    write(id,id==="c" ? {...chapter,book:"21.3 Docs/Private/DS_HTML5"} : chapter);
    wiki.upsertGenerated({topicGroupId:"topic-"+id,pageKey:"old/"+id,title:"Read "+id,body:"Body",fingerprint:id,
      sourceRefs:[id],supportedVersions:["21.3"],sections:[{key:"main",kind:"common",title:"Overview",body:"Body",
        citations:[{documentId:id,chunkIds:[id+":chunk:0"]}],sortOrder:0}]});
  }
  ensureWikiDirectoryAssignments(store);
  const paths=new Map(listWikiDirectoryAssignments(store).map(a=>[a.topicGroupId,a.displayPath.join("/")]));
  assert.equal(paths.size,4);
  assert.equal(new Set(paths.values()).size,3);
  assert.equal(paths.get("topic-a"),paths.get("topic-d"));
  for (const path of paths.values()) assert.match(path,/^SampleManager\/Workflows\/Reporting nodes \(Volume [123]\)$/);
  const read=wiki.listNavigation({actorId:0,isAdmin:true,readTopic:true,path:paths.get("topic-a")!});
  assert.deepEqual(read.articles?.map(a=>a.title),["Read a","Read d"]);
  write("d",{...chapter,parent:"another-parent"});
  ensureWikiDirectoryAssignments(store);
  const distinct=listWikiDirectoryAssignments(store).map(a=>a.displayPath.join("/"));
  assert.equal(new Set(distinct).size,4);
  write("d",{...chapter,book:"21.1 Docs/User/DS_HTML5"});
  ensureWikiDirectoryAssignments(store);
  const physical=listWikiDirectoryAssignments(store).map(a=>a.displayPath.join("/"));
  assert.equal(new Set(physical).size,4);
  write("d",chapter);
  for(const id of ["a","d"]) {
    add(id+"-next",{member:id,module:"A",version:"21.4"});
    write(id+"-next",{...chapter,book:(id==="a"?"21.4 Docs":"v21.4")+"/User/DS_HTML5"});
  }
  ensureWikiDirectoryAssignments(store);
  assert.equal(new Set(listWikiDirectoryAssignments(store).map(a=>a.displayPath.join("/"))).size,4);
});

test("12-topic chapters preserve scoped owners, edition pairs, source coverage and paused member selections",t=>{
  const {store,add,chapter,write}=fixture(t);
  for(let i=0;i<25;i++)add("s"+i);
  const old=wikiCatalog(store,{});
  const pending=pendingWikiWork(old,{topicGroupIds:["topic-s0"]});
  for(let i=0;i<25;i++)write("s"+i,{...chapter,order:25-i});
  const current=wikiCatalog(store,{});
  assert.equal(current.plans.length,3);
  assert.equal(new Set(current.plans.flatMap(p=>p.sources.map(s=>s.id))).size,25);
  assert.equal(current.byId.get("topic-s24")!.sources[0].id,"s24");
  const next=pendingWikiWork(current,pending);
  assert.deepEqual(next.topicGroupIds,["topic-s0"]);
  write("s0",{...chapter,order:0});
  const moved=pendingWikiWork(wikiCatalog(store,{}),next);
  assert.equal(moved.topicGroupIds.length,1);
  assert.equal(moved.guideMembers[moved.topicGroupIds[0]].length,1);
  for(const [id,options] of [["fr",{lang:"fr"}],["private",{project:"lab"}],["other",{module:"Other"}]] as const) {
    add(id,options);write(id,chapter);
  }
  add("old",{version:"21.1",member:"s0"});write("old",{...chapter,book:"21.1 Docs/User/DS_HTML5",parent:"older",path:["Former category"]});
  const scoped=wikiCatalog(store,{projectId:"lab"});
  for(const id of ["fr","private","other"]) assert.equal(scoped.byId.get("topic-"+id)?.sources.length,1);
  const editions=scoped.byId.get("topic-s0")!;
  assert.ok(editions.sources.some(s=>s.id==="old"));assert.deepEqual(editions.outlinePath,chapter.path);
});

test("a legacy synthesis alias of one remaining guide does not select the entire new chapter",t=>{
  const {store,add,chapter,write}=fixture(t);
  add("a",{title:"Reports overview"});add("old",{title:"Creating a report"});
  const alias=wikiCatalog(store,{}).byId.get("topic-a")!.topicGroupId;
  store.db.exec("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id='old'");
  add("b",{title:"Sampling"});
  write("a",chapter);write("b",chapter);
  const current=wikiCatalog(store,{});
  const pending=pendingWikiWork(current,{topicGroupIds:[alias]});
  assert.equal(pending.topicGroupIds.length,1);
  assert.equal(pending.guideMembers[pending.topicGroupIds[0]].length,1);
  write("b",{...chapter,parent:"different"});
  assert.deepEqual(pendingWikiWork(wikiCatalog(store,{}),pending).topicGroupIds,["topic-a"]);
});

test("raw aliases do not pin other API members when a related guide is regrouped",t=>{
  const {store,add,write,chapter}=fixture(t);
  add("guide",{member:"shared"});add("other");
  add("First",{member:"shared",owner:"Example",title:"First Method"});add("Second",{owner:"Example",title:"Second Method"});
  write("guide",chapter);write("other",chapter);
  const catalog=wikiCatalog(store,{});
  const work=pendingWikiWork(catalog,{topicGroupIds:["topic-shared"]});
  assert.deepEqual(Object.values(work.chapterSources).flat(),["First"]);
  assert.equal(Object.values(work.guideMembers).flat().length,1);
});

test("an outline article keeps its current location when only the older edition of a moved family is cited",async t=>{
  const {store,add,chapter,write}=fixture(t);
  add("a");add("old",{member:"a",version:"21.1"});add("b");
  write("a",chapter);write("b",{...chapter,order:4});
  write("old",{...chapter,book:"21.1 Docs/User/DS_HTML5",parent:"former",path:["Legacy"]});
  const driver=new WikiGenerationService(store,undefined,{chat:async()=>({text:JSON.stringify({sections:[
    {key:"first",title:"Old",body:"Earlier",kind:"version",productVersion:"21.1",sourceRefs:["old"]},
    {key:"second",title:"New",body:"Later",kind:"version",productVersion:"21.3",sourceRefs:["b"]},
  ]})})} as ManagedProviderHandle);
  await driver.generate({topicGroupId:"topic-a"});
  assert.deepEqual(listWikiDirectoryAssignments(store)[0].displayPath,["SampleManager",...chapter.path]);
  write("old",{...chapter,book:"21.1 Docs/User/DS_HTML5",order:5});
  ensureWikiDirectoryAssignments(store);
  assert.equal(listWikiDirectoryAssignments(store)[0].officialOrder,1);
  write("a",{...chapter,order:2});
  assert.ok(wikiDirectoryNeedsRepair(store,{}));
  ensureWikiDirectoryAssignments(store);
  assert.equal(listWikiDirectoryAssignments(store)[0].officialOrder,2);
  for(const id of ["a","b"]) {
    add(id+"-next",{member:id,version:"21.4"});
    write(id+"-next",{...chapter,book:"21.4 Docs/User/DS_HTML5",parent:"new",path:["Revised"]});
  }
  ensureWikiDirectoryAssignments(store);
  assert.deepEqual(listWikiDirectoryAssignments(store)[0].displayPath,["SampleManager","Revised"]);
  store.db.exec("UPDATE knowledge_product_documents SET source_path='OtherUserDocs/Content/Workflows/x.htm' WHERE id='b-next'");
  write("b-next",{...chapter,book:"21.4 Docs/User/DS_HTML5",parent:"new",path:["Revised"]});
  ensureWikiDirectoryAssignments(store);
  assert.equal(listWikiDirectoryAssignments(store)[0].officialOrder,undefined);
});

test("a standalone guide citing only the previous edition follows the current official heading",t=>{
  const {store,add,chapter,write}=fixture(t);
  add("a");add("old",{member:"a",version:"21.1"});
  write("a",chapter);
  write("old",{...chapter,book:"21.1 Docs/User/DS_HTML5",parent:"former",path:["Legacy"]});
  const plan=wikiCatalog(store,{}).plans[0];
  assert.equal(plan.previousTopics,undefined);
  store.db.exec(`INSERT INTO knowledge_topics(id,canonical_key,canonical_title,created_at,updated_at) VALUES ('topic-a','linked','Guide','now','now');
    UPDATE knowledge_product_documents SET topic_group_id='' WHERE id='old';
    INSERT INTO knowledge_product_document_bindings(id,topic_id,document_id,product_version,source_path,created_at,updated_at)
      VALUES ('old','topic-a','old','21.1','old.htm','now','now');`);
  new WikiService(store).upsertGenerated({topicGroupId:plan.topicGroupId,pageKey:"a",title:"Guide",body:"Body",fingerprint:"a",
    sourceRefs:["old"],supportedVersions:["21.1"],sections:[{key:"main",kind:"common",title:"Overview",body:"Body",
      citations:[{documentId:"old",chunkIds:["old:chunk:0"]}],sortOrder:0}]});
  ensureWikiDirectoryAssignments(store);
  assert.deepEqual(listWikiDirectoryAssignments(store)[0].displayPath,["SampleManager",...chapter.path]);
  write("a",{...chapter,order:3});
  assert.ok(wikiDirectoryNeedsRepair(store,{}));
  ensureWikiDirectoryAssignments(store);
  assert.equal(listWikiDirectoryAssignments(store)[0].officialOrder,3);
  store.db.exec("DELETE FROM knowledge_product_document_bindings WHERE document_id='old'; UPDATE knowledge_product_documents SET topic_group_id='family:old' WHERE id='a'");
  ensureWikiDirectoryAssignments(store);
  write("a",{...chapter,order:2});
  assert.ok(wikiDirectoryNeedsRepair(store,{}));
  store.db.exec("UPDATE knowledge_product_documents SET topic_group_id='topic-a' WHERE id IN ('a','old')");
  write("a",{...chapter,order:3});
  add("peer");write("peer",chapter);
  ensureWikiDirectoryAssignments(store);
  assert.equal(wikiCatalog(store,{}).plans.length,1);
  assert.equal(listWikiDirectoryAssignments(store)[0].officialOrder,3);
  write("a",undefined);
  ensureWikiDirectoryAssignments(store);
  assert.equal(listWikiDirectoryAssignments(store)[0].officialOrder,undefined);
  write("a",chapter);
  ensureWikiDirectoryAssignments(store);
  assert.ok(!wikiDirectoryNeedsRepair(store,{}));
  add("unlisted",{member:"a",version:"21.4"});
  assert.ok(wikiDirectoryNeedsRepair(store,{}));
  ensureWikiDirectoryAssignments(store);
  assert.equal(listWikiDirectoryAssignments(store)[0].officialOrder,undefined);
  store.db.exec("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id='unlisted'");
  assert.ok(wikiDirectoryNeedsRepair(store,{}));
  ensureWikiDirectoryAssignments(store);
  assert.equal(listWikiDirectoryAssignments(store)[0].officialOrder,1);
});

test("the directory follows the latest chapter for editions linked by an active binding",t=>{
  const {store,add,chapter,write}=fixture(t);
  add("early",{version:"21.1"});add("late");
  store.db.exec(`UPDATE knowledge_product_documents SET topic_group_id='';
    INSERT INTO knowledge_topics(id,canonical_key,canonical_title,created_at,updated_at) VALUES ('linked','linked','Guide','now','now');
    INSERT INTO knowledge_product_document_bindings(id,topic_id,document_id,product_version,source_path,created_at,updated_at)
      SELECT id,'linked',id,version,source_path,'now','now' FROM knowledge_product_documents;`);
  write("early",{...chapter,book:"21.1 Docs/User/DS_HTML5",parent:"former",path:["Legacy"]});
  write("late",chapter);
  assert.equal(wikiCatalog(store,{}).plans.length,1);
  new WikiService(store).upsertGenerated({topicGroupId:"linked",pageKey:"linked",title:"Guide",body:"Body",fingerprint:"linked",
    sourceRefs:["early","late"],supportedVersions:["21.1","21.3"],sections:[{key:"main",kind:"common",title:"Overview",body:"Body",
      citations:["early","late"].map(documentId=>({documentId,chunkIds:[documentId+":chunk:0"]})),sortOrder:0}]});
  ensureWikiDirectoryAssignments(store);
  assert.deepEqual(listWikiDirectoryAssignments(store)[0].displayPath,["SampleManager",...chapter.path]);
});

test("an unindexed subject stays independent and indexed siblings follow official order within a family",t=>{
  const {store,add,write,chapter}=fixture(t);
  add("alpha",{member:"family"});
  add("zulu",{member:"family"});
  add("peer");add("offline");
  for(const [order,id] of ["zulu","peer","alpha","offline"].entries()) write(id,{...chapter,order});
  store.db.prepare("DELETE FROM knowledge_chunks WHERE document_id='offline'").run();
  const catalog=wikiCatalog(store,{});
  assert.deepEqual(catalog.byId.get("topic-offline")?.sources.map(s=>s.id),["offline"]);
  assert.deepEqual(catalog.byId.get("topic-peer")?.sources.map(s=>s.id),["zulu","peer","alpha"]);
  const plan=catalog.byId.get("topic-peer")!;
  const pending={...pendingWikiWork(catalog,{topicGroupIds:[plan.topicGroupId]}),catalogKey:catalog.key};
  restoreWikiProgress(pending,{inBatchCursor:1,failures:[{topicGroupId:plan.topicGroupId}],
    inBatchVersions:{[plan.topicGroupId]:catalog.chapterVersion(plan)}});
  const versions=t.mock.method(catalog,"chapterVersion");
  assert.deepEqual(pendingWikiWork(catalog,pending).topicGroupIds,[]);
  assert.equal(versions.mock.callCount(),0);
});

test("large documents split before a combined evidence pass can exceed its budget",t=>{
  const {store,add,chapter,write}=fixture(t);
  for(let i=0;i<12;i++) {
    const id="large"+i;
    add(id);
    write(id,{...chapter,order:i});
  }
  assert.equal(wikiCatalog(store,{}).plans.length,1);
  const insert=store.db.prepare("INSERT INTO knowledge_chunks(id,document_id,ordinal,content,content_sha256) VALUES(?,?,?,?,'hash')");
  store.db.transaction(()=>{
    for(let i=0;i<12;i++) for(let j=1;j<=30;j++) insert.run("extra"+i+"-"+j,"large"+i,j,"x".repeat(2000));
  })();
  const catalog=wikiCatalog(store,{});
  assert.equal(catalog.plans.length,2);
  for(const plan of catalog.plans) assert.ok(plan.sources.length*31<=12*22);
});

test("reviewed chapters do not mark newly inserted members as generated",async t=>{
  const {store,add,chapter,write}=fixture(t);
  const original=Array.from({length:12},(_,i)=>"old"+(i+1));
  for(const [i,id] of original.entries()) {add(id);write(id,{...chapter,order:i+1});}
  const driver=new WikiGenerationService(store,undefined,{chat:async()=>({text:JSON.stringify({sections:[
    {key:"main",title:"Read",kind:"common",body:"Notes",sourceRefs:original},
  ]})})} as ManagedProviderHandle);
  const generated=await driver.generate({topicGroupId:"topic-old1"});
  const wiki=new WikiService(store),actor={actorId:0,isAdmin:true,id:generated.pageId};
  wiki.edit({...actor,reason:"Reviewed",body:"Reviewed version"});
  add("new");write("new",{...chapter,order:0});
  const plans=wikiCatalog(store,{});
  for (const id of original) assert.equal(plans.byId.get("topic-"+id)?.topicGroupId,generated.topicGroupId);
  assert.equal(plans.byId.get("topic-new")?.topicGroupId,"topic-new");
  const state=listWikiTopicGenerationStatuses(store);
  assert.equal(state.find(s=>s.topicGroupId==="topic-new")?.generationStatus,"not_started");
  assert.equal(wiki.get(actor).body,"Reviewed version");
  add("tail");write("tail",{...chapter,order:15});
  const separated=wikiCatalog(store,{});
  assert.notEqual(separated.byId.get("topic-new")!.topicGroupId,separated.byId.get("topic-tail")!.topicGroupId);
  add("same-title",{title:"Guide old1"});
  write("same-title",{...chapter,order:16});
  const mixed=wikiCatalog(store,{});
  assert.equal(mixed.byId.get("topic-old1")!.topicGroupId,generated.topicGroupId);
  assert.notEqual(mixed.byId.get("topic-same-title")!.topicGroupId,generated.topicGroupId);
  for (const [i,id] of original.entries()) {
    add(id+"-v2",{version:"21.4",member:id});
    write(id+"-v2",{...chapter,book:"21.4 Docs/User/DS_HTML5",order:i+1});
  }
  assert.equal(wikiCatalog(store,{}).byId.get("topic-old1")!.topicGroupId,generated.topicGroupId);
});

test("a previous edition's independent family has to agree with the chapter of the current family",t=>{
  const {store,add,chapter,write}=fixture(t);
  add("a",{title:"Reports overview"});
  add("b",{title:"Creating a report",version:"21.1"});
  add("c",{title:"Procedures"});
  write("a",chapter);
  write("b",{...chapter,book:"21.1 Docs/User/DS_HTML5",path:["Administration"]});
  write("c",chapter);
  const plans=wikiCatalog(store,{});
  assert.equal(plans.byId.get("topic-a")!.sources.length,2);
  assert.equal(plans.byId.get("topic-a")!.outlinePath,undefined);
  assert.equal(plans.plans.length,2);
  write("b",{...chapter,book:"21.1 Docs/User/DS_HTML5",parent:"different"});
  assert.equal(wikiCatalog(store,{}).plans.length,2);
  write("a",{...chapter,order:15});
  write("c",{...chapter,order:12});
  write("b",{...chapter,book:"21.1 Docs/User/DS_HTML5"});
  assert.equal(wikiCatalog(store,{}).plans.length,1);
  assert.equal(wikiCatalog(store,{}).plans[0].sources[0].id,"b");
  write("c",{...chapter,book:"21.1 Docs/User/DS_HTML5"});
  assert.equal(wikiCatalog(store,{}).plans.length,2);
});

test("a guide completed before the archive is linked follows its scoped source into the chapter",async t=>{
  const {store,add,chapter,write}=fixture(t);
  add("a");add("b");add("other");
  const job=enqueueWikiGenerationDetailed(store,{topicGroupIds:["topic-a","topic-other"]}).job!.id;
  const calls:string[]=[];
  t.mock.method(WikiGenerationService.prototype,"generate",async ({topicGroupId}:{topicGroupId:string})=>{
    calls.push(topicGroupId);
    if (topicGroupId==="topic-other") {write("a",chapter);write("b",chapter);}
    return {topicGroupId};
  });
  store.db.prepare("UPDATE knowledge_ingest_jobs SET status='running',control_state='active',owner_token='test',owner_pid=? WHERE id=?").run(process.ppid,job);
  assert.equal((await executeIngestJob(store,job,{ownerToken:"test"})).status,"succeeded");
  assert.deepEqual(calls,["topic-a","topic-other",wikiCatalog(store,{}).byId.get("topic-a")!.topicGroupId]);
});

test("a new partition reports migration for displaced chapters without replacing the original draft",async t=>{
  const {store,add,chapter,write}=fixture(t);
  const original=Array.from({length:12},(_,i)=>"old"+(i+1));
  for(const [i,id] of original.entries()) {add(id);write(id,{...chapter,order:i+1});}
  const driver=new WikiGenerationService(store,undefined,{chat:async()=>({text:JSON.stringify({sections:[
    {key:"main",title:"Read",kind:"common",body:"Notes",sourceRefs:original},
  ]})})} as ManagedProviderHandle);
  const generated=await driver.generate({topicGroupId:"topic-old1"});
  add("intro");write("intro",{...chapter,order:0});
  const current=listWikiTopicGenerationStatuses(store);
  assert.equal(current.length,2);
  assert.ok(current.every(plan=>plan.migrationPending && plan.topicGroupId!==generated.topicGroupId));
  assert.equal(new WikiService(store).get({actorId:0,isAdmin:true,id:generated.pageId}).sourceRefs.length,12);
});

test("completed outline work follows only the selected members after a chapter boundary shifts",t=>{
  const {store,add,chapter,write}=fixture(t);
  for (let i=1;i<=14;i++) {add("item"+i);write("item"+i,{...chapter,order:i});}
  const before=wikiCatalog(store,{});
  const first=before.byId.get("topic-item1")!;
  const initial=pendingWikiWork(before,{topicGroupIds:[first.topicGroupId]});
  const checkpoint={...initial,catalogKey:before.key};
  restoreWikiProgress(checkpoint,{inBatchCursor:1,failures:[],inBatchVersions:{[first.topicGroupId]:before.chapterVersion(first)}});
  assert.deepEqual(pendingWikiWork(before,checkpoint).topicGroupIds,[]);
  add("intro");write("intro",{...chapter,order:0});
  const after=wikiCatalog(store,{}), remaining=pendingWikiWork(after,JSON.parse(JSON.stringify(checkpoint)));
  const second=after.byId.get("topic-item12")!;
  assert.notEqual(second.topicGroupId,first.topicGroupId);
  assert.deepEqual(remaining.stalePins,[first.topicGroupId]);
  const replacement=after.byId.get("topic-item1")!;
  assert.notEqual(replacement.topicGroupId,first.topicGroupId);
  assert.deepEqual(new Set(remaining.topicGroupIds),new Set([replacement.topicGroupId,second.topicGroupId]));
  assert.deepEqual(new Set(Object.values(remaining.guideMembers).flat()),new Set(first.guideMembers));
  assert.deepEqual(remaining.guideMembers[second.topicGroupId],[first.guideMembers!.at(-1)]);
});

for(const fail of [false,true]) test("worker follows "+(fail?"failed":"completed")+" outline selections when an import splits the chapter",async t=>{
  const {store,add,chapter,write}=fixture(t);
  for (const id of ["a","b","c","d"]) { add(id);write(id,chapter); }
  add("other");
  const first=wikiCatalog(store,{}).byId.get("topic-a")!.topicGroupId;
  const job=enqueueWikiGenerationDetailed(store,{topicGroupIds:[first,"topic-other"]}).job!.id;
  const calls:string[]=[];
  t.mock.method(WikiGenerationService.prototype,"generate",async ({topicGroupId}:{topicGroupId:string})=>{
    calls.push(topicGroupId);
    if (fail && calls.length===1) throw Error("superseded");
    if (topicGroupId==="topic-other") for (const id of ["c","d"]) write(id,{...chapter,parent:"new",path:["Workflows","Other nodes"]});
    return {topicGroupId};
  });
  store.db.prepare("UPDATE knowledge_ingest_jobs SET status='running',control_state='active',owner_token='test',owner_pid=? WHERE id=?").run(process.ppid,job);
  const result=await executeIngestJob(store,job,{ownerToken:"test"});
  const second=wikiCatalog(store,{}).byId.get("topic-c")!.topicGroupId;
  assert.equal(result.status,"succeeded");
  const replacement=wikiCatalog(store,{}).byId.get("topic-a")!.topicGroupId;
  assert.notEqual(replacement,first);
  assert.deepEqual(calls.slice(0,2),[first,"topic-other"]);
  assert.deepEqual(calls.slice(2).sort(),[replacement,second].sort());
});

test("publisher order crosses pre-grouped family boundaries and different inferred products remain separate",t=>{
  const {store,add,chapter,write}=fixture(t);
  add("b",{title:"Reports overview"});
  add("a",{title:"Creating a report"});
  add("c",{title:"Tickets"});
  add("other",{title:"Schedules"});
  store.db.prepare("UPDATE knowledge_product_documents SET source_path='OtherUserDocs/Content/Workflows/x.htm' WHERE id='other'").run();
  const old=wikiCatalog(store,{}).byId.get("topic-b")!;
  assert.equal(old.sources.length,2);
  new WikiService(store).upsertGenerated({topicGroupId:old.topicGroupId,pageKey:"old/report",title:"Reports",body:"Report",fingerprint:"old",
    sourceRefs:["a"],supportedVersions:["21.3"],sections:[{key:"main",kind:"common",title:"Read",body:"Report",
      citations:[{documentId:"a",chunkIds:["a:chunk:0"]}],sortOrder:0}]});
  for(const [i,id] of ["b","c","a","other"].entries()) write(id,{...chapter,order:i+1});
  const catalog=wikiCatalog(store,{});
  assert.deepEqual(catalog.byId.get("topic-b")!.sources.map(s=>s.id),["b","c","a"]);
  assert.deepEqual(catalog.byId.get("topic-other")!.sources.map(s=>s.id),["other"]);
  assert.equal(listWikiTopicGenerationStatuses(store).find(s=>s.topicGroupId===catalog.byId.get("topic-b")!.topicGroupId)?.migrationPending,true);
});

test("interleaved subjects do not pull the end of a long section into its first chapter",t=>{
  const {store,add,chapter,write}=fixture(t);
  add("a",{title:"Reports overview"});add("b",{title:"Creating a report"});
  write("a",chapter);write("b",{...chapter,order:15});
  for(let i=2;i<=13;i++) {add("item"+i);write("item"+i,{...chapter,order:i});}
  const plan=wikiCatalog(store,{}).byId.get("topic-a")!;
  assert.deepEqual(plan.sources.map(s=>s.id),["a","b"]);
  assert.equal(plan.previousTopics,undefined);
  store.db.exec("UPDATE knowledge_product_documents SET version='21.1' WHERE id='b'");
  write("b",{...chapter,book:"21.1 Docs/User/DS_HTML5",order:15});
  assert.deepEqual(wikiCatalog(store,{}).byId.get("topic-a")!.sources.map(s=>s.id),["a","b"]);
});

test("outline write invalidates existing navigation, retains manual work and verifies every cited family",async t=>{
  const {store,add,chapter,write}=fixture(t),wiki=new WikiService(store);
  for (const id of ["foo","bar"]) {
    add(id);
    wiki.upsertGenerated({topicGroupId:"topic-"+id,pageKey:"old/"+id,title:"Read "+id,body:"Body",fingerprint:id,
      sourceRefs:[id],supportedVersions:["21.3"],sections:[{key:"main",kind:"common",title:"Overview",body:"Body",
        citations:[{documentId:id,chunkIds:[id+":chunk:0"]}],sortOrder:0}]});
  }
  ensureWikiDirectoryAssignments(store);
  const old=wikiReadEpoch(store,{},true);
  write("foo",chapter);write("bar",{...chapter,order:2});
  assert.ok(wikiReadEpoch(store,{},true)>old && wikiDirectoryNeedsRepair(store,{}));
  ensureWikiDirectoryAssignments(store);
  const read={actorId:0,isAdmin:true,readTopic:true,path:"SampleManager/Workflows/Reporting nodes"};
  const legacy=wiki.listNavigation(read);
  assert.deepEqual(legacy.articles?.map(p=>p.title),["Read foo","Read bar"]);
  const edited=legacy.articles![0];
  wiki.edit({...read,id:edited.id,body:"Keep this edit",reason:"Reviewed"});
  let refs=["foo"];
  const driver=new WikiGenerationService(store,undefined,{chat:async messages=>{
    assert.match(messages[1].content,/one integrated chapter/);
    return {text:JSON.stringify({title:"Wrong heading",sections:[{key:"one",title:"Steps",kind:"common",body:"Steps",sourceRefs:refs}]})};
  }} as ManagedProviderHandle);
  await assert.rejects(driver.generate({topicGroupId:"topic-foo"}),/omitted a source family/);
  refs=["foo","bar"];
  const page=await driver.generate({topicGroupId:"topic-foo"});
  assert.equal(page.title,"Reporting nodes");
  assert.equal(wiki.get({...read,id:edited.id}).body,"Keep this edit");
  assert.equal(wiki.listNavigation(read).descendantTotal,2);
  assert.equal((await driver.generate({topicGroupId:"topic-bar"})).skipped,"unchanged");
});

test("short official API references retain signatures, detail and citations without sending a model request",async t=>{
  const {store,add,chapter,write}=fixture(t);
  for(const id of ["Show(String[])","Hide"]) {
    add(id,{owner:"View",title:id+" Method"});write(id,{...chapter,library:"Form Designer"});
  }
  const service=new WikiGenerationService(store,undefined,{chat:async()=>{throw Error("unexpected provider call")}} as ManagedProviderHandle);
  const result=await service.generate({topicGroupId:"topic-Hide"});
  const page=new WikiService(store).get({actorId:0,isAdmin:true,id:result.pageId});
  assert.match(page.body,/Member index/);
  assert.match(page.body,/Text Show\(String\[\]\)/);
  assert.equal(page.sections?.length,3);
  write("Hide",{...chapter,library:"VGL"});
  assert.equal(wikiCatalog(store,{}).byId.get("topic-Hide")!.officialReference,undefined);
  write("Hide");
  assert.equal(wikiCatalog(store,{}).byId.get("topic-Hide")!.officialReference,undefined);
  await assert.rejects(service.generate({topicGroupId:"topic-Hide"}),/unexpected provider call/);
  assert.deepEqual(new Set(page.sourceRefs),new Set(["Show(String[])","Hide"]));
});

test("guide citations resolve only within their prompt, preserving real IDs and edition constraints",async t=>{
  const {store,add,chapter,write}=fixture(t);
  const long="product-document-"+"b".repeat(32);
  add("D1",{member:"first"});add(long,{member:"first",version:"21.1"});add("peer");
  for(const id of ["D1",long,"peer"])write(id,{...chapter,book:"Manual"});
  let fault="unknown";
  const service=new WikiGenerationService(store,undefined,{chat:async messages=>{
    const prompt=messages[1].content;
    const catalog=JSON.parse(prompt.split("SOURCE CATALOG:\n")[1]);
    assert.deepEqual(catalog.map((s:{documentId:string})=>s.documentId),["D2","D3","D4"]);
    assert.deepEqual(catalog.map((s:{family:string})=>s.family),["F1","F1","F2"]);
    assert.ok(!prompt.includes(long+":chunk:"));
    const first={kind:"common",body:"Read",title:"Read",chunkRefs:["C1","C2","C3"]};
    const second={kind:"version",productVersion:"21.3",body:"Details",title:"Details",
      sourceRefs:[fault==="mismatch"?"D4":"D3"],chunkRefs:[fault==="unknown"?"C99":fault==="edition"?"C1":"C2"]};
    return {text:JSON.stringify({sections:[first,second]})};
  }} as ManagedProviderHandle);
  const request={topicGroupId:"topic-first"};
  await assert.rejects(service.generate(request),/invalid chunk citation/);
  fault="mismatch";await assert.rejects(service.generate(request),/no matching chunk/);
  fault="edition";await assert.rejects(service.generate(request),/another version/);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_wiki_pages").pluck().get(),0);
  fault="";
  const generated=await service.generate(request);
  const page=new WikiService(store).get({id:generated.pageId,actorId:0,isAdmin:true});
  assert.deepEqual(new Set(page.sourceRefs),new Set(["D1",long,"peer"]));
  assert.deepEqual(page.sections![1].citations[0].chunkIds,["D1:chunk:0"]);
});

test("a short API reference with missing text cannot be published as complete",async t=>{
  const {store,add,chapter,write}=fixture(t);
  add("Draw",{owner:"View",title:"Draw Method"});
  write("Draw",{...chapter,library:"Form Designer"});
  store.db.exec("UPDATE knowledge_documents SET body=body || char(10) || '# Missing' WHERE id='Draw'");
  const service=new WikiGenerationService(store,undefined,{chat:async()=>{throw Error("unexpected provider call")}} as ManagedProviderHandle);
  await assert.rejects(service.generate({topicGroupId:"topic-Draw"}),/Incomplete Wiki reference/);
  for (const content of ["X".repeat(2000),"![Example](drawing.png)"]) {
    store.db.prepare("UPDATE knowledge_documents SET body=? WHERE id='Draw'").run(content+"\n# Missing");
    store.db.prepare("UPDATE knowledge_chunks SET content=? WHERE document_id='Draw'").run(content);
    await assert.rejects(service.generate({topicGroupId:"topic-Draw"}),/Incomplete Wiki reference/);
  }
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_wiki_pages").pluck().get(),0);
});

test("a single-member API reference includes the signature from metadata even when the passage omits it",async t=>{
  const {store,add,chapter,write}=fixture(t);
  add("one",{owner:"View",title:"Show Method"});
  store.db.prepare("UPDATE knowledge_product_documents SET document_family_id=? WHERE id='one'").run("help:Thermo.SM~Thermo.SM.View~Show(String,Int32)~Variant");
  write("one",{...chapter,library:"Form Designer"});
  const service=new WikiGenerationService(store,undefined,{chat:async()=>{throw Error("unexpected provider call")}} as ManagedProviderHandle);
  const result=await service.generate({topicGroupId:"topic-one"});
  const page=new WikiService(store).get({actorId:0,isAdmin:true,id:result.pageId});
  assert.ok(page.body.includes("Show(String,Int32)\\~Variant"));
  assert.deepEqual(page.sourceRefs,["one"]);
});

test("a book change invalidates an in-flight chapter and leaves no incomplete revision",async t=>{
  const {store,add,chapter,write}=fixture(t);
  for(const id of ["one","two"]) {add(id);write(id,chapter);}
  const previous=wikiCatalog(store,{}).plans[0];
  assert.ok(previous.previousTopics);
  const driver=new WikiGenerationService(store,undefined,{chat:async()=>{
    write("two",{...chapter,parent:"different",path:["Workflows","Lab nodes"]});
    return {text:JSON.stringify({sections:[{key:"main",kind:"common",body:"old grouping",title:"Old",sourceRefs:["one","two"]}]})};
  }} as ManagedProviderHandle);
  await assert.rejects(driver.generate({topicGroupId:previous.topicGroupId}),/sources changed/);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_wiki_pages").pluck().get(),0);
  assert.equal(wikiCatalog(store,{}).plans.length,2);
});

test("different books, incomplete editions and repeated old topic titles cannot pull other manuals into an article",t=>{
  const {store,add,chapter,write}=fixture(t);
  add("here");write("here",chapter);
  add("here-old",{member:"here",version:"21.1"});write("here-old",{...chapter,book:"21.1 Docs/Other/DS_HTML5"});
  add("missing");write("missing",chapter);
  add("missing-old",{member:"missing",version:"21.1"});
  add("single");write("single",chapter);
  assert.equal(wikiCatalog(store,{}).plans.length,3);
  const old=wikiCatalog(store,{}).byId.get("topic-single")!;
  assert.deepEqual(old.sources.map(s=>s.id),["single"]);
  store.db.prepare("UPDATE knowledge_product_documents SET source_path='Other.htm' WHERE id='single'").run();
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_wiki_source_outline WHERE document_id='single'").pluck().get(),0);
});

test("a short guide reads as one chapter list while large sections retain their subsections",()=>{
  const candidates=Array.from({length:13},(_,i)=>({identityKey:"id"+i,pageId:"page"+i,title:"Entry "+i,
    officialPath:["SampleManager","Dynamic Data","Batch Management","Section "+i],officialOrder:i+1}));
  const short=classifyWikiDirectory(candidates.slice(0,12));
  assert.deepEqual(short.get("id0")!.displayPath,["SampleManager","Dynamic Data","Batch Management"]);
  assert.equal(short.get("id0")!.directoryContext,"Section 0");
  const repeated=classifyWikiDirectory(candidates.slice(0,3).map((item,i)=>({...item,officialBoundary:"book",
    officialParent:"parent"+i,officialAncestors:["root",i===2?"different":"same","parent"+i]})));
  assert.deepEqual(repeated.get("id0")!.displayPath,repeated.get("id1")!.displayPath);
  assert.notDeepEqual(repeated.get("id0")!.displayPath,repeated.get("id2")!.displayPath);
  const linked=classifyWikiDirectory(candidates.slice(0,4).map((item,i)=>{
    const parent=i<2?"A":"B";
    const trail=i%2?[parent,"sub"+i]:[parent];
    return {...item,officialBoundary:"book",officialParent:trail.at(-1),officialAncestors:["root",...trail],
      officialPath:i%2?item.officialPath:item.officialPath.slice(0,3)};
  }));
  assert.deepEqual(linked.get("id0")!.displayPath,linked.get("id1")!.displayPath);
  assert.deepEqual(linked.get("id2")!.displayPath,linked.get("id3")!.displayPath);
  assert.notDeepEqual(linked.get("id0")!.displayPath,linked.get("id2")!.displayPath);
  const large=classifyWikiDirectory(candidates);
  assert.deepEqual(large.get("id0")!.displayPath,candidates[0].officialPath);
});

test("a missing child chunk never turns an index page into a leaf and localized titles are immutable",()=>{
  const missing=script("VGL/_toc/c0.js",'(function () { Innovasys.DynamicToc.injectNodeInfo("n0",null,[{"id":"n1","t":"Groups","u":"g.htm","cc":"c3"}])})();');
  const warnings:string[]=[];
  assert.equal(parseHelpOutlines([missing],w=>warnings.push(w)).size,0);
  assert.equal(warnings.length,1);
  const scriptBody=(link:string)=>`(function () { Innovasys.DynamicToc.injectNodeInfo("n1","${link}",[{"id":"n2","t":"Example","u":"item.htm"}])})();`;
  assert.equal(parseHelpOutlines([missing,script("VGL/_toc/c2.js",scriptBody("c2"))]).size,0);
  assert.equal(parseHelpOutlines([missing,script("VGL/_toc/c3.js",scriptBody("c2"))]).size,0);
  assert.equal(parseHelpOutlines([missing,script("VGL/_toc/c3.js",scriptBody("c0"))]).size,2);
  const scanned=new Set<string>();
  assert.equal(parseHelpOutlines([missing,script("VGL/_toc/c3.js",scriptBody("c0").replace(/\[.*\]/,"[]"))],undefined,scanned).size,0);
  assert.equal(scanned.size,0);
  assert.equal(parseHelpOutlines([script(outline+"toc.js",tree),script(outline+"toc_Chunk1.js",chunk)]).size,0);
  for(const bad of ['"u":false','"cc":0']) {
    const broken=scriptBody("c0").replace('"u":"item.htm"',bad);
    assert.equal(parseHelpOutlines([missing,script("VGL/_toc/c3.js",broken)],undefined,scanned).size,0);
    assert.equal(scanned.size,0);
  }
  const noUrl=scriptBody("c0").replace(',"u":"item.htm"',"");
  assert.equal(parseHelpOutlines([missing,script("VGL/_toc/c3.js",noUrl)],undefined,scanned).size,1);
  assert.equal(scanned.size,0);
  const partial=tree.replace("numchunks:1","numchunks:2");
  assert.equal(parseHelpOutlines([script(outline+"toc.js",partial),script(outline+"toc_Chunk0.js",chunk)],undefined,scanned).size,0);
  for (const damaged of [chunk.replace("New Batch","New' 'Batch"),chunk.replace("b:['']","b:['a''b']")])
    assert.equal(parseHelpOutlines([script(outline+"toc.js",tree),script(outline+"toc_Chunk0.js",damaged)],undefined,scanned).size,0);
  const shortTree=tree.replace(",{i:2,c:0}","");
  assert.equal(parseHelpOutlines([script(outline+"toc.js",shortTree),script(outline+"toc_Chunk0.js",chunk)],undefined,scanned).size,0);
  assert.equal(scanned.size,0);
  for (const suffix of ["","});"]) {
    const damaged=chunk.slice(0,chunk.lastIndexOf("b:[")+3)+suffix;
    assert.equal(parseHelpOutlines([script(outline+"toc.js",tree),script(outline+"toc_Chunk0.js",damaged)],undefined,scanned).size,0);
    assert.equal(scanned.size,0);
  }
  const entry={book:"Test",library:"",order:1,path:["Actions"],parent:"p"};
  readingSection(entry)[0]+=" (fr)";
  assert.deepEqual(readingSection(entry),["Actions"]);
});

test("repeated outline writes and reverse input order preserve the numeric latest edition", t => {
  const {store,add,chapter}=fixture(t);
  add("edition");
  const write=outlineWriter(store.db);
  const newest={...chapter,book:"21.10 Docs/User/DS_HTML5",order:7};
  assert.equal(write("edition",newest),1);
  assert.equal(write("edition",newest),0);
  const editions=[
    {version:"21.3",entry:chapter},
    {version:"21.10",entry:newest},
    {version:"21.10",entry:{...newest,order:11}},
  ];
  for (const rows of [editions,[...editions].reverse()]) {
    assert.deepEqual(sharedSection(rows,s=>s.entry),newest);
  }
});
