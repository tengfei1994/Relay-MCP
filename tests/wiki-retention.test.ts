import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { createKnowledgeStore } from "../src/knowledge/store.js";
import { WikiService } from "../src/knowledge/wiki.js";
import { dueWikiRetention, indexRetentionLinks, prepareRetentionLinks, previewWikiRetention, runWikiRetention, setWikiRetention, wikiRetentionPolicy, WikiLinkIndexRequired } from "../src/knowledge/wiki-retention.js";
import { dispatchDueWikiRetention, retentionDiagnostic, startWikiRetention, wikiRetentionPreview } from "../src/knowledge/wiki-retention-dispatch.js";

const initial = new Date("2026-01-01T00:00:00.000Z");
const due = new Date("2026-03-01T00:00:00.000Z");
const rules = {draftDays:30, keepRevisions:3, jobDays:30};
const config = {scope:{}, rules, enabled:true, version:0};

function fixture(t:TestContext) {
  const root = mkdtempSync(join(tmpdir(),"wiki-cleanup-"));
  const file = join(root,"knowledge.db");
  const store = createKnowledgeStore({dbPath:file});
  const db = store.db;
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  const run = (sql:string,...args:unknown[])=>db.prepare(sql).run(...args);
  const scalar = (sql:string,...args:unknown[])=>db.prepare(sql).pluck().get(...args);
  for (const id of ["a","b"]) {
    store.upsertDocument({id,kind:"product_document",title:id,body:"Usage",lifecycle:"approved",locator:"product-doc:"+id,
      sha256:id,createdAt:initial.toISOString(),updatedAt:initial.toISOString()});
    run("INSERT INTO knowledge_product_documents(id,document_family_id,document_type,source_path,version,topic_group_id,created_at,updated_at) VALUES (?,?,'guide',?,'21.3',?,'now','now')",id,id,id,id);
    run("INSERT INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES (?,'product','now')",id);
  }
  let seq=0;
  const generate = (topic:string, members:string[]=[], options:{scope?:{projectId?:string;environment?:string};refs?:string[];at?:Date;body?:string}={}) => {
    const wiki=new WikiService(store,()=>options.at??initial);
    const sourceRefs=options.refs??["a"], body=options.body??"Body "+(++seq);
    return wiki.upsertGenerated({topicGroupId:topic, pageKey:"topic/"+topic+"-"+seq,title:topic,body,sourceRefs,
      supportedVersions:["21.3"],fingerprint:String(++seq),...options.scope,
      sections:[{key:"usage",kind:"common",title:"Usage",body,sortOrder:0,
        citations:sourceRefs.map(id=>({documentId:id,chunkIds:[id+":chunk:0"],sourceSha256:id}))}],
      article:{memberTopics:members,layout:{}}});
  };
  const job = (id:string,status:string,scope={},kind="wiki_generation",date=initial.toISOString())=>
    run("INSERT INTO knowledge_ingest_jobs(id,kind,status,payload_json,created_at,available_at,finished_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
      id,kind,status,JSON.stringify(scope),date,date,date,date);
  const preview = (time=due)=>previewWikiRetention(store,{},rules,time);
  const enable = ()=>setWikiRetention(store,config,1,initial);
  return {store,db,file,run,scalar,generate,job,preview,enable,archives:file+".wiki-archives"};
}

test("disabled on upgrade, preview is read-only, fresh coverage waits 30 days and scope is exact", t=>{
  const {store,scalar,generate,enable,preview}=fixture(t);
  generate("old");
  generate("merged",["old"],{at:new Date("2026-01-30T00:00:00Z")});
  assert.equal(wikiRetentionPolicy(store,{}).enabled,false);
  assert.equal(dueWikiRetention(store,due),undefined);
  assert.equal(runWikiRetention(store,{},due),undefined);
  const before=scalar("SELECT total_changes()");
  assert.equal(preview(new Date(due.getTime()-1)).waiting,1);
  assert.equal(preview(new Date(due.getTime()-1)).drafts,0);
  assert.equal(preview().drafts,1);
  assert.equal(scalar("SELECT total_changes()"),before);
  assert.equal(enable()?.version,1);
  assert.equal(enable(),undefined);
  assert.equal(wikiRetentionPolicy(store,{projectId:"1"}).enabled,false);
  assert.equal(setWikiRetention(store,{...config,version:1,enabled:false},1,due)?.enabled,false);
  assert.equal(runWikiRetention(store,{},due),undefined);
  assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_pages"),2);
});

test("archives covered drafts and matching dependent rows, prunes only machine history and successful Wiki jobs",t=>{
  const {store,run,scalar,generate,job,preview,enable,archives}=fixture(t);
  const old=generate("old");
  const replacement=generate("merged",["old"]);
  let keep=generate("keep");
  for(let i=0;i<4;i++) keep=generate("keep");
  run("INSERT INTO knowledge_wiki_generation_state(topic_group_id,status,generated_page_id,created_at,updated_at) VALUES ('old','succeeded',?,'now','now')",old.id);
  run("INSERT OR IGNORE INTO knowledge_wiki_directory_assignments(identity_key,page_id,display_path,created_at,updated_at) VALUES ('old',?,'x','now','now')",old.id);
  job("expired","succeeded");job("failed","failed");job("project","succeeded",{projectId:"1"});
  job("fresh","succeeded",{},"wiki_generation",due.toISOString());job("import","succeeded",{},"product_documents");
  job("paused","queued");run("UPDATE knowledge_ingest_jobs SET control_state='paused' WHERE id='paused'");
  assert.equal(indexRetentionLinks(store,{},enable()!,due),true);
  assert.deepEqual(preview(),{drafts:1,revisions:2,jobs:1,waiting:0,busy:false,batchSize:100});
  const result=runWikiRetention(store,{},due);
  assert.equal(result?.status,"completed");
  const archive=JSON.parse(gunzipSync(readFileSync(join(archives,result!.backup!))).toString());
  assert.equal(archive.rows.knowledge_wiki_pages[0].body,old.body);
  assert.equal(archive.rows.knowledge_ingest_jobs[0].id,"expired");
  assert.equal(archive.rows.knowledge_wiki_page_revisions.length,3);
  assert.equal(archive.rows.knowledge_wiki_section_citations.length,1);
  assert.equal(scalar("SELECT count(*) FROM knowledge_ingest_jobs"),5);
  for(const table of ["page_revisions","revision_sources","sections","article_revisions","directory_assignments","read_refs","retention_links"])
    assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_"+table+" WHERE page_id=?",old.id),0,table);
  assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_generation_state WHERE generated_page_id=?",old.id),0);
  assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_pages WHERE id=?",replacement.id),1);
  for(const table of ["page_revisions","revision_sources","article_revisions"])
    assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_"+table+" WHERE page_id=?",keep.id),3,table);
  assert.equal(scalar("SELECT count(*) FROM knowledge_product_documents"),2);
  assert.equal(scalar("SELECT count(*) FROM pragma_foreign_key_check"),0);
  assert.equal(scalar("SELECT count(*) FROM knowledge_audit WHERE action='wiki.retention.run'"),1);
  assert.equal(runWikiRetention(store,{},due),undefined);
  assert.equal(preview().drafts,0);
  assert.equal(preview().revisions,0);
});

test("human, published, stale, referenced, cross-scope, incomplete and revoked replacements never justify removal",t=>{
  const {generate,preview,run,scalar,enable,store}=fixture(t);
  const protectedTopics=["manual","published","past","deprecated","edited","linked","partial","missing","scope","stale","project"];
  for(const topic of protectedTopics) {
    const old=generate(topic,[],{refs:topic==="partial"?["a","b"]:["a"]});
    const rep=generate("m-"+topic,[topic],{scope:topic==="scope"?{projectId:"1",environment:"test"}:undefined,
      refs:topic==="missing"?["a","b"]:["a"]});
    if(topic==="manual") run("UPDATE knowledge_wiki_pages SET generation_status='manual' WHERE id=?",old.id);
    if(topic==="published") run("UPDATE knowledge_wiki_pages SET status='published' WHERE id=?",old.id);
    if(topic==="past") run("UPDATE knowledge_wiki_pages SET published_at='2025-02-03' WHERE id=?",old.id);
    if(topic==="deprecated") run("UPDATE knowledge_wiki_pages SET status='deprecated' WHERE id=?",rep.id);
    if(topic==="edited") {
      for(let i=0;i<4;i++) generate(topic);
      run("UPDATE knowledge_wiki_page_revisions SET author_id=7 WHERE page_id=? AND revision=1",old.id);
    }
    if(topic==="linked") generate("links",[],{body:"[Read](/knowledge/wiki?wikiPage="+old.id+")"});
    if(topic==="stale") run("UPDATE knowledge_wiki_section_citations SET quote_hash='expired' WHERE section_id IN (SELECT id FROM knowledge_wiki_sections WHERE page_id=?)",rep.id);
    if(topic==="project") run("UPDATE knowledge_wiki_pages SET project_id='other' WHERE id IN (?,?)",old.id,rep.id);
  }
  run("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id='b'");
  enable();
  assert.equal(preview().drafts,0);
  assert.equal(preview().revisions,0);
  assert.equal(runWikiRetention(store,{},due)?.drafts,0);
  assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_page_revisions WHERE author_id=7"),1);
});

test("a section-only link or one stale sibling citation blocks removal of the draft",t=>{
  const {generate,run,preview}=fixture(t);
  const old=generate("old");
  const replacement=generate("merged",["old"]);
  const referrer=generate("referrer");
  assert.equal(preview().drafts,1);
  run("UPDATE knowledge_wiki_sections SET body=? WHERE page_id=?", "[open](/knowledge/wiki?wikiPage="+old.id+")",referrer.id);
  assert.equal(preview().drafts,0);
  run("UPDATE knowledge_wiki_sections SET body='elsewhere' WHERE page_id=?",referrer.id);
  run("UPDATE knowledge_wiki_page_revisions SET body=? WHERE page_id=?", "[history](/knowledge/wiki?scope=global&amp;wiki%50age="+old.id+")",referrer.id);
  assert.equal(preview().drafts,0);
  run("UPDATE knowledge_wiki_page_revisions SET body=? WHERE page_id=?", "[link](/knowledge/wiki?wiki%4Bey="+encodeURIComponent(old.pageKey)+")",referrer.id);
  assert.equal(preview().drafts,0);
  run("UPDATE knowledge_wiki_page_revisions SET body=? WHERE page_id=?", "<a href='/knowledge/wiki?wikiPage="+old.id+"'>Read</a>",referrer.id);
  assert.equal(preview().drafts,0);
  for (const escaped of ["[Read](/knowledge/wiki?wikiKey="+old.pageKey.replaceAll("/","&#47;")+")",
    "**https://host/knowledge/wiki?wikiKey="+old.pageKey+"**",
    "See www.example.org/knowledge/wiki/"+old.pageKey+".",
    "See https://host/knowledge/wiki?wikiPage="+old.id+".",
    "访问 https://host/knowledge/wiki?wikiKey="+encodeURIComponent(old.pageKey)+"。",
    "<div>".repeat(5500)+"<a href='?wikiKey="+old.pageKey.replaceAll("/","&#47;")+"'>Link</a>"+"</div>".repeat(5500),
    "[Legacy](/knowledge/wiki/"+old.pageKey.replaceAll("/","&#47;")+")",
    "[Escaped](/knowledge/wiki/"+old.pageKey.replaceAll("-","\\-")+")",
    "<a href='/knowledge/wiki?wikiKey="+old.pageKey.replaceAll("/","&#x2F;")+"'>Read</a>"]) {
    run("UPDATE knowledge_wiki_page_revisions SET body=? WHERE page_id=?",escaped,referrer.id);
    assert.equal(preview().drafts,0);
  }
  run("UPDATE knowledge_wiki_page_revisions SET body='none' WHERE page_id=?",referrer.id);
  assert.equal(preview().drafts,1);
  run(`INSERT INTO knowledge_wiki_section_citations(id,section_id,document_id,chunk_id,quote_hash,created_at)
    SELECT 'missing-sibling',id,'a','missing','a','now' FROM knowledge_wiki_sections WHERE page_id=?`,replacement.id);
  assert.equal(preview().drafts,0);
});

test("edits invalidate cached inbound links across pages, sections and both revision tables",t=>{
  const {store,generate,run,scalar,enable,preview}=fixture(t);
  const old=generate("old");
  generate("merged",["old"]);
  const referrer=generate("referrer",[],{scope:{projectId:"1"}});
  const expected=enable()!;
  const indexed=()=>scalar("SELECT count(*) FROM knowledge_wiki_retention_links WHERE page_id=?",referrer.id);
  const index=()=>indexRetentionLinks(store,{},expected,due);
  const link="[Read](./wiki/"+old.pageKey+")";
  assert.equal(indexRetentionLinks(store,{},expected,initial),true);
  assert.equal(indexed(),0,"a fresh replacement does not trigger a historical scan");
  assert.equal(index(),true);
  assert.equal(preview().drafts,1);
  for (const sql of [
    "UPDATE knowledge_wiki_pages SET body=? WHERE id=?",
    "UPDATE knowledge_wiki_sections SET body=? WHERE page_id=?",
    "UPDATE knowledge_wiki_page_revisions SET body=? WHERE page_id=?",
    "UPDATE knowledge_wiki_article_revisions SET sections_json=json_set(sections_json,'$.sections[0].body',?) WHERE page_id=?",
  ]) {
    assert.equal(indexed(),1);
    assert.equal(run(sql,link,referrer.id).changes,1);
    assert.equal(indexed(),0);
    assert.equal(preview().drafts,0);
    assert.equal(indexed(),0,"preview stays read-only");
    assert.equal(index(),true);
    assert.equal(indexed(),2);
    assert.equal(preview().drafts,0);
    run(sql,"clear",referrer.id);
    assert.equal(preview().drafts,1);
    assert.equal(index(),true);
  }
  run("UPDATE knowledge_wiki_sections SET body=? WHERE page_id=?",link,referrer.id);
  setWikiRetention(store,{...config,version:expected.version,enabled:false},1,due);
  assert.equal(index(),false);
  assert.equal(indexed(),0);
});

test("compact GFM table links survive a competing WAL edit during indexing",t=>{
  const {store,db,file,generate,preview,scalar,run}=fixture(t);
  db.pragma("journal_mode=WAL");
  const old=generate("old");
  generate("merged",["old"]);
  const referrer=generate("referrer");
  const table="|Link|Note|\n|---|---|\n|https://host/knowledge/wiki?wikiPage="+old.id+"|Description|";
  const update="UPDATE knowledge_wiki_sections SET body=? WHERE page_id=?";
  run(update,table,referrer.id);
  assert.equal(preview().drafts,0);
  run(update,"no link",referrer.id);
  assert.equal(preview().drafts,1);
  const editor=new Database(file);
  const prepare=db.prepare.bind(db);
  let edited=false;
  t.mock.method(db,"prepare",(sql:string)=>{
    const stmt=prepare(sql);
    if (sql.startsWith("INSERT INTO knowledge_wiki_retention_links(page_id,target,resume)")) {
      const add=stmt.run.bind(stmt);
      t.mock.method(stmt,"run",(...args:unknown[])=>{
        if (!edited) {
          edited=true;
          editor.prepare(update).run(table,referrer.id);
        }
        return add(...args);
      });
    }
    return stmt;
  });
  try {
    assert.deepEqual(prepareRetentionLinks(store),{ready:true,busy:false});
    assert.ok(edited);
    assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_retention_links WHERE target=''"),3);
    assert.equal(preview().drafts,0);
  } finally {editor.close();}
});

test("index completion rechecks a page edited behind the scan cursor",t=>{
  const {db,store,generate,run,scalar,preview}=fixture(t);
  const old=generate("old");
  generate("merged",["old"]);
  const referrer=generate("referrer");
  const transaction=db.transaction.bind(db);
  let edited=false;
  t.mock.method(db,"transaction",(fn:()=>unknown)=>{
    const tx=transaction(fn);
    return {deferred(){
      const result=tx.deferred();
      if (!edited) {
        edited=true;
        run("UPDATE knowledge_wiki_pages SET body=? WHERE id=?","[Read](?wikiPage="+old.id+")",referrer.id);
      }
      return result;
    }};
  });
  assert.deepEqual(prepareRetentionLinks(store),{ready:true,busy:false});
  assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_retention_links WHERE page_id=?",referrer.id),2);
  assert.equal(preview().drafts,0);
});

test("cold previews can resume link indexing while cleanup stays disabled",t=>{
  const {store,file,generate,scalar,job,run}=fixture(t);
  const old=generate("old");
  generate("merged",["old"]);
  generate("referrer",[],{body:"**https://host/knowledge/wiki?wikiKey="+old.pageKey+"**"});
  const db=new Database(file,{readonly:true});
  const preview=()=>previewWikiRetention({db} as typeof store,{},rules,due);
  let clock=0;
  const time=t.mock.method(Date,"now",()=>clock+=16000);
  try {
    assert.throws(preview,WikiLinkIndexRequired);
    time.mock.restore();
    const indexed=()=>scalar("SELECT count(*) FROM knowledge_wiki_retention_links WHERE target=''");
    assert.equal(indexed(),0);
    assert.deepEqual(prepareRetentionLinks(store,0),{ready:false,busy:false});
    assert.equal(indexed(),1);
    job("import","running");
    assert.deepEqual(prepareRetentionLinks(store),{ready:false,busy:true});
    assert.equal(indexed(),1);
    run("UPDATE knowledge_ingest_jobs SET status='failed'");
    assert.deepEqual(prepareRetentionLinks(store),{ready:true,busy:false});
    assert.equal(indexed(),3);
    assert.equal(preview().drafts,0);
    assert.equal(wikiRetentionPolicy(store,{}).enabled,false);
    assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_pages"),3);
  } finally { db.close(); }
});

test("link indexing resumes inside one page history and invalidates partial progress on edit",t=>{
  const {generate,run,store,scalar,preview}=fixture(t);
  const old=generate("old");
  generate("merged",["old"]);
  assert.equal(prepareRetentionLinks(store).ready,true);
  let referrer=generate("referrer");
  for(let i=0;i<5;i++) referrer=generate("referrer");
  const update="UPDATE knowledge_wiki_page_revisions SET body=? WHERE page_id=? AND revision=5";
  const link="[Later](/knowledge/wiki?wikiPage="+old.id+")";
  run(update,link,referrer.id);
  const resume=()=>scalar("SELECT resume FROM knowledge_wiki_retention_links WHERE page_id=? AND target=''",referrer.id);
  const step=()=>prepareRetentionLinks(store,0);
  assert.equal(step().ready,false);
  const first=resume();
  assert.ok(first);
  assert.equal(preview().drafts,0,"preview must include the unscanned tail");
  assert.equal(step().ready,false);
  assert.notEqual(resume(),first);
  run(update,"clear",referrer.id);
  assert.equal(resume(),undefined);
  assert.equal(preview().drafts,1);
  run(update,link,referrer.id);
  for(let i=0;i<30 && !step().ready;i++) assert.equal(preview().drafts,0);
  assert.equal(resume(),"");
  assert.equal(preview().drafts,0);
});

test("a partial indexing checkpoint yields to other due scopes and ignores obsolete schedules",t=>{
  const {store,generate,enable,scalar}=fixture(t);
  generate("old");
  generate("merged",["old"]);
  const first=enable()!;
  setWikiRetention(store,{...config,scope:{projectId:"7"}},1,new Date(initial.getTime()+1));
  assert.equal(dueWikiRetention(store,due)?.projectId,undefined);
  assert.equal(indexRetentionLinks(store,{},first,due,0),false);
  assert.equal(dueWikiRetention(store,due)?.projectId,"7");
  const next=wikiRetentionPolicy(store,{});
  assert.ok(Date.parse(next.nextRun!)>due.getTime());
  assert.ok(Date.parse(next.nextRun!)<=due.getTime()+55_000,"ready by the next tick after a five-second startup");
  assert.equal(indexRetentionLinks(store,{},first,due),false);
  assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_retention_links"),1);
  assert.equal(indexRetentionLinks(store,{},next,new Date(next.nextRun!)),true);
  assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_retention_links"),2);
});

test("multi-batch pruning keeps a conservative link index until the last batch of the page",t=>{
  const {store,run,generate,preview,enable,scalar}=fixture(t);
  const old=generate("old");
  generate("merged",["old"]);
  const referrer=generate("history");
  run(`WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM n WHERE i<105)
    INSERT INTO knowledge_wiki_page_revisions(id,page_id,revision,title,body,change_reason,author_id,created_at)
    SELECT 'auto-'||i,?,i,'history',CASE WHEN i=50 THEN ? ELSE 'draft' END,'generated',0,'2026-01-01' FROM n`,
    referrer.id,"[Read](?wikiPage="+old.id+")");
  run("UPDATE knowledge_wiki_pages SET current_revision=105 WHERE id=?",referrer.id);
  const expected=enable()!;
  assert.equal(indexRetentionLinks(store,{},expected,due),true);
  assert.equal(preview().drafts,0);
  assert.equal(runWikiRetention(store,{},due,expected)?.revisions,100);
  assert.equal(scalar("SELECT min(revision) FROM knowledge_wiki_page_revisions WHERE page_id=?",referrer.id),101,
    "stopping between batches preserves the most recent contiguous history");
  assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_page_revisions WHERE page_id=? AND revision=50",referrer.id),0);
  assert.equal(scalar("SELECT pruning FROM knowledge_wiki_retention_links WHERE page_id=? AND target=''",referrer.id),1);
  assert.equal(preview().drafts,0);
  const next=wikiRetentionPolicy(store,{});
  assert.equal(runWikiRetention(store,{},new Date(next.nextRun!),next)?.revisions,2);
  assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_retention_links WHERE page_id=?",referrer.id),0);
  assert.equal(preview().drafts,1);
});

test("an import that finishes after the indexing check cannot bypass a cold index",t=>{
  const {store,job,generate,enable,scalar,run}=fixture(t);
  generate("old");
  generate("merged",["old"]);
  job("import","running");
  const policy=enable()!;
  assert.equal(indexRetentionLinks(store,{},policy,due),false);
  run("UPDATE knowledge_ingest_jobs SET status='succeeded' WHERE id='import'");
  const deferred=wikiRetentionPolicy(store,{});
  assert.equal(deferred.lastResult?.status,"busy");
  assert.equal(deferred.nextRun,new Date(due.getTime()+900_000).toISOString());
  assert.equal(runWikiRetention(store,{},due,policy),undefined);
  assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_retention_links"),0);
  assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_pages"),2);
  assert.equal(indexRetentionLinks(store,{},deferred,new Date(deferred.nextRun!)),true);
  assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_retention_links"),2);
});

test("busy ingest defers, failed backup and failed commit leave all rows intact",t=>{
  const {store,run,scalar,job,enable,archives}=fixture(t);
  job("old","succeeded");job("active","running");enable();
  assert.equal(runWikiRetention(store,{},initial)?.status,"busy");
  run("UPDATE knowledge_ingest_jobs SET status='failed' WHERE id='active'");
  writeFileSync(archives,"block directory");
  assert.throws(()=>runWikiRetention(store,{},due));
  assert.equal(scalar("SELECT count(*) FROM knowledge_ingest_jobs"),2);
  rmSync(archives);
  run("CREATE TRIGGER fail_audit BEFORE INSERT ON knowledge_audit BEGIN SELECT raise(ABORT,'audit failed'); END");
  assert.throws(()=>runWikiRetention(store,{},due),/audit failed/);
  assert.equal(scalar("SELECT count(*) FROM knowledge_ingest_jobs"),2);
  assert.deepEqual(readdirSync(archives),[]);
});

test("a scoped run cannot touch global pages, another environment, or a source authorized to fewer readers",t=>{
  const {store,generate,job,scalar,run}=fixture(t);
  const lab={projectId:"7",environment:"lab"};
  const live={projectId:"7",environment:"live"};
  for (const scope of [{},lab,live]) {
    generate("old",[],{scope});
    generate("new",["old"],{scope});
    job("job-"+JSON.stringify(scope),"succeeded",scope);
  }
  run("UPDATE knowledge_documents SET project_id='7' WHERE id='b'");
  run("UPDATE knowledge_product_classifications SET classification='project' WHERE document_id='b'");
  generate("private",[],{scope:lab,refs:["b"]});
  generate("mixed",["private"],{scope:lab,refs:["a","b"]});
  setWikiRetention(store,{...config,scope:lab},1,initial);
  const result=runWikiRetention(store,lab,due)!;
  assert.equal(result.drafts,1);
  assert.equal(result.jobs,1);
  assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_pages WHERE topic_group_id='old' AND environment='lab'"),0);
  assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_pages WHERE topic_group_id='old'"),2);
  assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_pages WHERE topic_group_id='private'"),1);
  assert.equal(scalar("SELECT count(*) FROM knowledge_ingest_jobs"),2);
});

test("concurrent edits invalidate the exact selection after backup, preserving both edit and draft",t=>{
  const {store,db,file,generate,enable,archives,scalar}=fixture(t);
  db.pragma("journal_mode=WAL");
  const old=generate("old");
  generate("merged",["old"]);
  const original=enable()!;
  const editor=new Database(file);
  t.after(()=>{ if(editor.open) editor.close(); });
  const prepare=db.prepare.bind(db);
  let edited=false;
  t.mock.method(db,"prepare",(sql:string)=>{
    if (!edited && sql.startsWith("DELETE FROM knowledge_wiki_")) {
      edited=true;
      editor.prepare("UPDATE knowledge_wiki_pages SET generation_status='manual' WHERE id=?").run(old.id);
    }
    return prepare(sql);
  });
  try {
    assert.throws(()=>runWikiRetention(store,{},due,original),{code:"SQLITE_BUSY_SNAPSHOT"});
    assert.ok(edited);
    assert.equal(scalar("SELECT generation_status FROM knowledge_wiki_pages WHERE id=?",old.id),"manual");
    assert.equal(scalar("SELECT count(*) FROM knowledge_wiki_page_revisions"),2);
    assert.deepEqual(readdirSync(archives),[]);
    setWikiRetention(store,{...config,version:1},1,initial);
    assert.equal(runWikiRetention(store,{},due,original),undefined);
  } finally { editor.close(); }
});

test("a reported error after commit preserves the verified backup and recovery marker",t=>{
  const {store,db,job,enable,archives,scalar}=fixture(t);
  job("old","succeeded");
  enable();
  const transaction=db.transaction.bind(db);
  t.mock.method(db,"transaction",(fn:()=>unknown)=>{
    const tx=transaction(fn);
    return {deferred(){ tx.deferred(); throw Error("commit outcome unknown"); }};
  });
  assert.throws(()=>runWikiRetention(store,{},due),/commit outcome unknown/);
  assert.equal(scalar("SELECT count(*) FROM knowledge_ingest_jobs"),0);
  const name=wikiRetentionPolicy(store,{}).lastResult!.backup!;
  assert.deepEqual(readdirSync(archives).sort(),[name,name+".pending-"+process.pid]);
  const archive=JSON.parse(gunzipSync(readFileSync(join(archives,name))).toString());
  assert.equal(archive.rows.knowledge_ingest_jobs[0].id,"old");
});

test("multi-block backups round-trip large jobs with non-ASCII content",t=>{
  const {store,job,enable,archives}=fixture(t);
  const text="业务指南".repeat(140000);
  job("bulk","succeeded",{text});
  job("small","succeeded");
  enable();
  const result=runWikiRetention(store,{},due)!;
  const archived=JSON.parse(gunzipSync(readFileSync(join(archives,result.backup!))).toString());
  const jobs=archived.rows.knowledge_ingest_jobs;
  assert.equal(jobs.length,2);
  assert.equal(JSON.parse(jobs.find((item:{id:string})=>item.id==="bulk").payload_json).text,text);
  const abandoned=join(archives,"12345678-1234-1234-1234-123456789012.json.gz.part");
  writeFileSync(abandoned,"partial");
  utimesSync(abandoned,initial,initial);
  const recovered=result.backup+".part";
  writeFileSync(join(archives,recovered),"recovered");
  utimesSync(join(archives,recovered),initial,initial);
  const exited=spawnSync(process.execPath,["-e",""],{windowsHide:true});
  assert.equal(exited.status,0);
  const uncommitted="12345678-1234-1234-1234-123456789012.json.gz";
  const active="12345678-1234-1234-1234-123456789013.json.gz";
  const marker=active+".pending-"+process.pid;
  for (const item of [active,marker,uncommitted,uncommitted+".pending-"+exited.pid,result.backup+".pending-"+exited.pid]) {
    writeFileSync(join(archives,item),"simulated staging");
    utimesSync(join(archives,item),initial,initial);
  }
  const idle=runWikiRetention(store,{},new Date("2026-03-03T00:00:00Z"))!;
  assert.equal(idle.backup,undefined);
  assert.equal(readdirSync(archives).includes(result.backup+".pending-"+exited.pid),false);
  job("another","succeeded");
  const second=runWikiRetention(store,{},new Date("2026-03-04T00:00:00Z"))!;
  assert.deepEqual(readdirSync(archives).sort(),[
    result.backup,second.backup,recovered,active,marker,uncommitted,
    uncommitted+".pending-"+exited.pid+".unconfirmed",abandoned.split(/[\\/]/).at(-1)+".unconfirmed",
  ].sort());
});

test("failed worker backs off and shutdown waits for a different scope's in-flight batch",async t=>{
  const {store,job,archives,scalar}=fixture(t);
  const scope={projectId:"1"};
  job("blocked","succeeded",{},"wiki_generation","2000-01-01");
  job("second","succeeded",scope,"wiki_generation","2000-01-01");
  setWikiRetention(store,config,1,new Date(0));
  setWikiRetention(store,{...config,scope},1,new Date(1000));
  writeFileSync(archives,"unavailable");
  await assert.rejects(dispatchDueWikiRetention(store), error => {
    assert.deepEqual(retentionDiagnostic(error), {mode:"run",reason:"archive",exitCode:1});
    return true;
  });
  assert.deepEqual(retentionDiagnostic(Error(archives)), {reason:"unavailable"});
  assert.equal(wikiRetentionPolicy(store,{}).lastResult?.status,"failed");
  assert.equal(dueWikiRetention(store)?.projectId,"1");
  rmSync(archives);
  const errors:unknown[]=[];
  const stop=startWikiRetention(store,()=>errors.push("dispatch failure"),5);
  await new Promise(resolve=>setTimeout(resolve,40));
  await stop();
  assert.deepEqual(errors,[]);
  assert.equal(scalar("SELECT count(*) FROM knowledge_ingest_jobs WHERE id='blocked'"),1);
  assert.equal(scalar("SELECT count(*) FROM knowledge_ingest_jobs WHERE id='second'"),0);
});

test("real preview and scheduled child respect the switch, daily cadence and 100-row budget",async t=>{
  const {store,job,scalar,enable}=fixture(t);
  for(let i=0;i<103;i++) job("job-"+i,"succeeded",{},"wiki_generation","2001-01-01T00:00:00Z");
  const result=await wikiRetentionPreview(store,{scope:{},rules});
  assert.ok("jobs" in result && result.jobs===103);
  await dispatchDueWikiRetention(store);
  assert.equal(scalar("SELECT count(*) FROM knowledge_ingest_jobs"),103);
  setWikiRetention(store,config,1,new Date(0));
  assert.equal(enable(),undefined);
  await Promise.all([dispatchDueWikiRetention(store),dispatchDueWikiRetention(store)]);
  assert.equal(scalar("SELECT count(*) FROM knowledge_ingest_jobs"),3);
  assert.equal(wikiRetentionPolicy(store,{}).lastResult?.jobs,100);
  await dispatchDueWikiRetention(store);
  assert.equal(scalar("SELECT count(*) FROM knowledge_ingest_jobs"),3);
});
