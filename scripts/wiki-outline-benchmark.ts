/** Local synthetic benchmark. Run with node --import tsx scripts/wiki-outline-benchmark.ts. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKnowledgeStore } from "../src/knowledge/store.js";
import { readKnowledgeInWorker } from "../src/server/knowledge-read-worker.js";
import { WIKI_DIRECTORY_TAXONOMY_VERSION } from "../src/knowledge/wiki-directory-assignments.js";
import type { WikiSnapshot } from "../src/server/wiki-read.js";

const root = await mkdtemp(join(tmpdir(), "wiki-outline-benchmark-"));
const store = createKnowledgeStore({dbPath:join(root,"knowledge.db")});
const db = store.db;
const count = 11_069;
try {
  db.transaction(() => {
    db.exec(`
      CREATE TEMP TABLE fixture(n INTEGER PRIMARY KEY);
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<${count})
        INSERT INTO fixture SELECT n FROM seq;
      INSERT INTO knowledge_documents(id,kind,title,body,lifecycle,source_locator,created_at,updated_at)
        SELECT 'doc'||n,'product_document','Guide '||n,zeroblob(2000),'approved','fixture/'||n,'now','now' FROM fixture;
      INSERT INTO knowledge_product_classifications(document_id,classification,updated_at)
        SELECT 'doc'||n,'product','now' FROM fixture;
      INSERT INTO knowledge_wiki_pages(id,page_key,title,body,topic_group_id,source_refs_json,created_by,created_at,updated_at,generation_status)
        SELECT 'p'||n,'page/'||n,'Member '||n||' Property',hex(zeroblob(256)),'t'||n,json_array('doc'||n),0,'now','now','succeeded' FROM fixture;
      INSERT INTO knowledge_wiki_directory_assignments(identity_key,page_id,topic_group_id,display_path,classification_source,taxonomy_version,created_at,updated_at)
        SELECT 'topic:t'||n,'p'||n,'t'||n,'Demo/API reference/Module '||(n%12)||'/Type '||(n%2304),
          'api_topic',${WIKI_DIRECTORY_TAXONOMY_VERSION},'now','now' FROM fixture;
      INSERT INTO knowledge_wiki_sections(id,page_id,section_key,section_kind,title,body,created_at,updated_at)
        SELECT 's'||n,'p'||n,'use','common','Use','Example','now','now' FROM fixture;
      INSERT INTO knowledge_wiki_section_citations(id,section_id,document_id,chunk_id,created_at)
        SELECT 'c'||n||'-'||i,'s'||n,'doc'||n,'chunk'||i,'now' FROM fixture CROSS JOIN (SELECT 1 i UNION ALL SELECT 2 UNION ALL SELECT 3);`);
  })();
  const run = async (label:string, path?:string, readTopic=false) => {
    const start = performance.now();
    const [result] = await readKnowledgeInWorker(db, {kind:"navigation",canProduct:true,
      input:{actorId:1,isAdmin:true,path,readTopic}}) as [WikiSnapshot];
    assert.ok("navigation" in result);
    const {navigation} = result;
    console.log(JSON.stringify({label,ms:Math.round(performance.now()-start),pages:navigation.descendantTotal,
      topics:navigation.readingCount,nodes:navigation.nodes.length}));
    return navigation;
  };
  const first = await run("initial");
  assert.equal(first.descendantTotal,count);
  assert.equal(first.readingCount,2304);
  assert.equal(first.nodes.length,12);
  assert.deepEqual(await run("repeat"),first);
  const child = await run("branch", first.nodes[0].key);
  const topic = await run("topic",child.nodes[0].key,true);
  assert.equal(topic.articles?.length,topic.total);
  db.prepare("UPDATE knowledge_documents SET lifecycle='draft' WHERE id='doc1'").run();
  assert.equal((await run("after withdrawal")).descendantTotal,count-1);
} finally {
  store.close();
  await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});
}
