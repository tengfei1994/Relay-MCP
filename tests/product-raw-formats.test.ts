import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { zipSync } from 'fflate';
import { createKnowledgeStore } from '../src/knowledge/store.ts';
import { enqueueProductImport, runPendingIngestJobs } from '../src/knowledge/ingest-worker.ts';
import { backfillProductContent, importKnowledgeProducts, importKnowledgeProductsAsync, legacyPdfBody } from '../src/knowledge/knowledge-products.ts';
import { PDF_PARSER_VERSION } from '../src/knowledge/product-text.ts';
import { productIndexText } from '../src/knowledge/weknora-ingest.ts';
import { RENDERED_PRODUCT_PARSER, RENDERED_HTML2_PARSER } from '../src/knowledge/weknora-markdown.ts';

function compressedPdf(text: string): Uint8Array {
  const stream = deflateSync(Buffer.from(`BT /F1 14 Tf 50 700 Td (${text}) Tj ET`));
  const objects = [Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'), Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'), Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>'), Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'), Buffer.concat([Buffer.from(`<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`), stream, Buffer.from('\nendstream')])];
  const parts = [Buffer.from('%PDF-1.4\n')], offsets = [0]; let length = parts[0].length;
  objects.forEach((object, i) => { offsets.push(length); const part = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), object, Buffer.from('\nendobj\n')]); parts.push(part); length += part.length; });
  parts.push(Buffer.from(`xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`));
  return Buffer.concat(parts);
}

test('async outer ZIP import parses compressed nested PDF text and repeats without new documents or chunks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-real-pdf-'));
  const archive = join(root, 'Docs.zip');
  writeFileSync(archive, zipSync({ 'Developer.zip': zipSync({ 'Guide.pdf': compressedPdf('Nested PDF acceptance text') }) }));
  const store = createKnowledgeStore({ dbPath: join(root, 'knowledge.db') });
  try {
    const first = enqueueProductImport(store, { root: archive, sampleManagerVersion: '21.3', idempotencyKey: 'real-pdf-first' });
    await runPendingIngestJobs(store);
    const job = store.db.prepare('SELECT status,result_json FROM knowledge_ingest_jobs WHERE id=?').get(first.id) as any;
    assert.equal(job.status, 'succeeded');
    assert.deepEqual(JSON.parse(job.result_json).parsing, { pdfFiles: 1, chmArchives: 0, chmHtmlFiles: 0, zipArchives: 2 });
    const document = store.db.prepare("SELECT d.id,d.body,p.source_path FROM knowledge_documents d JOIN knowledge_product_documents p ON p.id=d.id WHERE p.document_type='pdf'").get() as any;
    assert.match(document.body, /Nested PDF acceptance text/);
    assert.match(document.source_path, /Developer\.zip.*Guide\.pdf/);
    const counts = () => ({ documents: (store.db.prepare('SELECT COUNT(*) AS n FROM knowledge_documents').get() as any).n, chunks: (store.db.prepare('SELECT COUNT(*) AS n FROM knowledge_chunks').get() as any).n });
    const before = counts();
    const second = enqueueProductImport(store, { root: archive, sampleManagerVersion: '21.3', idempotencyKey: 'real-pdf-repeat' });
    await runPendingIngestJobs(store);
    const repeated = store.db.prepare('SELECT status,result_json FROM knowledge_ingest_jobs WHERE id=?').get(second.id) as any;
    assert.equal(repeated.status, 'succeeded'); assert.deepEqual(counts(), before);
    assert.equal(JSON.parse(repeated.result_json).imported, 0); assert.equal(JSON.parse(repeated.result_json).unchanged, 1);
  } finally { await runPendingIngestJobs(store); store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('async PDF import rejects unreadable content instead of indexing a fallback placeholder', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-invalid-pdf-'));
  const archive = join(root, 'Docs.zip'); writeFileSync(archive, zipSync({ 'Broken.pdf': Buffer.from('not a PDF') }));
  const store = createKnowledgeStore({ dbPath: join(root, 'knowledge.db') });
  try {
    const job = enqueueProductImport(store, { root: archive, sampleManagerVersion: '21.3' }); await runPendingIngestJobs(store);
    assert.equal((store.db.prepare('SELECT status FROM knowledge_ingest_jobs WHERE id=?').get(job.id) as any).status, 'failed');
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM knowledge_documents').get() as any).n, 0);
  } finally { await runPendingIngestJobs(store); store.close(); rmSync(root, { recursive: true, force: true }); }
});
test('native PDF reimport repairs legacy extraction in place while preserving identity, scope and review state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-pdf-upgrade-'));
  const archive = join(root, 'Docs.zip');
  writeFileSync(archive, zipSync({ 'Developer.zip': zipSync({ 'Guide.pdf': compressedPdf('Native PDF upgrade acceptance text') }) }));
  const store = createKnowledgeStore({ dbPath: join(root, 'knowledge.db') });
  const options = { root: archive, sampleManagerVersion: '21.3' };
  try {
    const refused = importKnowledgeProducts(store, { ...options, idempotencyKey: 'sync' });
    assert.equal(refused.status, 'failed');
    assert.equal(store.db.prepare('SELECT count(*) FROM knowledge_documents').pluck().get(), 0);
    const legacy = await importKnowledgeProductsAsync(store, { ...options, idempotencyKey: 'legacy' });
    assert.equal(legacy.imported, 1);
    const fallback = legacyPdfBody(Buffer.from(compressedPdf('Native PDF upgrade acceptance text')));
    store.db.prepare('UPDATE knowledge_documents SET body=?').run(fallback);
    store.db.prepare("UPDATE knowledge_product_documents SET parser_version='html-2',normalized_content_sha256='stale',engine_status='staged',engine_external_document_id='earlier-pdf',metadata_json=json_remove(metadata_json,'$.pdfExtraction')").run();
    const before = store.db.prepare('SELECT * FROM knowledge_documents').get() as any;
    assert.doesNotMatch(before.body, /Native PDF upgrade acceptance text/);
    store.db.prepare("UPDATE knowledge_documents SET lifecycle='deprecated',project_id='project-private',environment='restricted' WHERE id=?").run(before.id);
    store.db.prepare("UPDATE knowledge_scope_bindings SET scope_type='environment',scope_key='restricted',visibility='private',source_project_id='project-private' WHERE document_id=?").run(before.id);
    store.db.prepare("UPDATE knowledge_product_documents SET review_status='reviewed',metadata_json=json_set(metadata_json,'$.reviewNote','preserve') WHERE id=?").run(before.id);
    const scopeBefore = store.db.prepare('SELECT * FROM knowledge_scope_bindings WHERE document_id=?').all(before.id);
    const fixed = await importKnowledgeProductsAsync(store, { ...options, idempotencyKey: 'native-upgrade' });
    assert.equal(fixed.status, 'succeeded'); assert.equal(fixed.imported, 0); assert.equal(fixed.updated, 1); assert.equal(fixed.unchanged, 0);
    const after = store.db.prepare('SELECT * FROM knowledge_documents').get() as any;
    assert.equal(after.id, before.id); assert.equal(after.source_sha256, before.source_sha256); assert.equal(after.created_at, before.created_at);
    assert.equal(after.lifecycle, 'deprecated'); assert.equal(after.project_id, 'project-private'); assert.equal(after.environment, 'restricted');
    assert.match(after.body, /Native PDF upgrade acceptance text/);
    assert.deepEqual(store.db.prepare('SELECT * FROM knowledge_scope_bindings WHERE document_id=?').all(before.id), scopeBefore);
    const product = store.db.prepare('SELECT * FROM knowledge_product_documents WHERE id=?').get(before.id) as any;
    assert.equal(product.review_status, 'reviewed'); assert.equal(JSON.parse(product.metadata_json).reviewNote, 'preserve');
    assert.equal(JSON.parse(product.metadata_json).pdfExtraction, 'pdf-parse');
    assert.equal(product.parser_version, PDF_PARSER_VERSION);
    assert.equal(product.engine_status, 'deprecated');
    assert.equal(product.normalized_content_sha256, JSON.parse(product.metadata_json).normalizedContentSha256);
    assert.match((store.db.prepare('SELECT group_concat(content) body FROM knowledge_chunks WHERE document_id=?').get(before.id) as any).body, /Native PDF upgrade acceptance text/);
    assert.equal((store.db.prepare('SELECT body FROM knowledge_product_revisions WHERE id=?').get(product.revision_id) as any).body, after.body);
    const chunkRows = store.db.prepare('SELECT id,content_sha256 FROM knowledge_chunks WHERE document_id=? ORDER BY ordinal').all(before.id);
    const repeated = await importKnowledgeProductsAsync(store, { ...options, idempotencyKey: 'native-repeat' });
    assert.equal(repeated.imported, 0); assert.equal(repeated.updated, 0); assert.equal(repeated.unchanged, 1);
    assert.deepEqual(store.db.prepare('SELECT id,content_sha256 FROM knowledge_chunks WHERE document_id=? ORDER BY ordinal').all(before.id), chunkRows);    // A user's authored correction is not a legacy parser result.
    store.db.prepare('UPDATE knowledge_documents SET body=? WHERE id=?').run('Reviewed and corrected PDF text', before.id);
    store.db.prepare("UPDATE knowledge_product_documents SET metadata_json=json_remove(metadata_json,'$.pdfExtraction') WHERE id=?").run(before.id);
    const authored = await importKnowledgeProductsAsync(store, { ...options, idempotencyKey: 'native-authored' });
    assert.equal(authored.updated, 0); assert.equal(authored.unchanged, 1);
    assert.equal((store.db.prepare('SELECT body FROM knowledge_documents WHERE id=?').get(before.id) as any).body, 'Reviewed and corrected PDF text');
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a native PDF with a historical HTML label upgrades its proof without rewriting verified text or chunks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-pdf-label-'));
  const store = createKnowledgeStore({ dbPath: join(root, 'knowledge.db') });
  const options = { root, sampleManagerVersion: '21.1' };
  try {
    writeFileSync(join(root,'Guide.pdf'),compressedPdf('Already extracted native PDF text'));
    const first = await importKnowledgeProductsAsync(store, { ...options, idempotencyKey: 'label-original' });
    const id = first.documents[0];
    store.db.prepare("INSERT INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES(?,'product','now')").run(id);
    store.db.exec(`INSERT INTO knowledge_product_revisions(id,normalized_content_sha256,raw_sha256,title,body,sections_json,parser_version,created_at,updated_at)
      SELECT 'old-native-pdf',normalized_content_sha256,raw_sha256,title,body,sections_json,'html-3',created_at,updated_at FROM knowledge_product_revisions;
      UPDATE knowledge_product_documents SET parser_version='html-3',revision_id='old-native-pdf',
      metadata_json=json_set(metadata_json,'$.parserVersion','html-3');
      DELETE FROM knowledge_product_revisions WHERE id!='old-native-pdf';
      CREATE TRIGGER no_chunk_rewrite BEFORE DELETE ON knowledge_chunks BEGIN SELECT RAISE(ABORT, 'unexpected chunk rewrite'); END;`);
    const before = store.db.prepare('SELECT * FROM knowledge_documents WHERE id=?').get(id) as any;
    const source = { rawSha256: before.source_sha256, parserVersion: RENDERED_PRODUCT_PARSER, productVersion: '21.1', sourcePath:'Guide.pdf' };
    assert.throws(() => productIndexText(store,id,before.body,source), /approved extracted/);
    const generic = { ...source, parserVersion:'generic', sourcePath:undefined };
    assert.throws(() => productIndexText(store,id,before.body,generic), /approved extracted/);
    assert.match(productIndexText(store,id,before.body,generic,true),/Already extracted/);
    assert.throws(() => productIndexText(store,id,before.body,source,true), /approved extracted/);
    const replay = store.db.transaction(() => {
      store.db.prepare("UPDATE knowledge_product_documents SET normalized_content_sha256=? WHERE id=?").run('f'.repeat(64),id);
      assert.match(productIndexText(store,id,before.body,generic,true),/Already extracted/);
      assert.throws(() => productIndexText(store,id,before.body,generic), /approved extracted/);
      assert.throws(() => productIndexText(store,id,before.body,source,true), /approved extracted/);
      store.db.prepare("UPDATE knowledge_product_documents SET parser_version='html-2' WHERE id=?").run(id);
      assert.match(productIndexText(store,id,before.body,generic,true),/Already extracted/);
      assert.throws(() => productIndexText(store,id,before.body,generic), /approved extracted/);
      assert.throws(() => productIndexText(store,id,before.body,source,true), /approved extracted/);
      store.db.prepare("UPDATE knowledge_product_documents SET metadata_json=json_remove(metadata_json,'$.normalizedContentSha256') WHERE id=?").run(id);
      assert.throws(() => productIndexText(store,id,before.body,generic,true), /approved extracted/);
      throw new Error('restore fixture');
    });
    assert.throws(replay,/restore fixture/);
    const fixed = await importKnowledgeProductsAsync(store, { ...options, idempotencyKey: 'label-fix' });
    assert.equal(fixed.updated,1);
    assert.deepEqual(fixed.documents,[id]);
    assert.deepEqual(store.db.prepare('SELECT * FROM knowledge_documents WHERE id=?').get(id),before);
    assert.equal(productIndexText(store,id,before.body,source),before.body);
    store.db.prepare("UPDATE knowledge_product_classifications SET classification='project' WHERE document_id=?").run(id);
    assert.match(productIndexText(store,id,before.body,generic),/Already extracted/);
    assert.throws(() => productIndexText(store,id,before.body,source), /approved extracted/);
    assert.throws(() => productIndexText(store,id,before.body,{...generic,sourcePath:"fake.htm"}), /approved extracted/);
    const repeat = await importKnowledgeProductsAsync(store, { ...options, idempotencyKey: 'label-again' });
    assert.equal(repeat.unchanged,1);
  } finally { store.close(); rmSync(root, {recursive:true,force:true}); }
});

test('a concurrent edit invalidates a prepared PDF body replacement without changing the access scope', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-pdf-race-'));
  const store = createKnowledgeStore({ dbPath: join(root, 'knowledge.db') });
  try {
    writeFileSync(join(root,'Guide.pdf'),compressedPdf('PDF before author edit'));
    const result = await importKnowledgeProductsAsync(store, { root, sampleManagerVersion:'21.1' });
    const id = result.documents[0];
    const body = store.db.prepare('SELECT body FROM knowledge_documents WHERE id=?').pluck().get(id) as string;
    const prepared = store.prepareProductBodyReplacement(id,body);
    const scope = store.db.prepare('SELECT * FROM knowledge_scope_bindings WHERE document_id=?').all(id);
    store.db.prepare("UPDATE knowledge_documents SET body='author edit' WHERE id=?").run(id);
    assert.throws(store.db.transaction(() => prepared('replacement','now')), /changed during repair/);
    assert.equal(store.db.prepare('SELECT body FROM knowledge_documents WHERE id=?').pluck().get(id),'author edit');
    assert.deepEqual(store.db.prepare('SELECT * FROM knowledge_scope_bindings WHERE document_id=?').all(id),scope);
  } finally { store.close(); rmSync(root, {recursive:true,force:true}); }
});

test('compiled help indexes extracted pages only and guards rendered revision identity', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-chm-guard-'));
  const store = createKnowledgeStore({ dbPath: join(root, 'knowledge.db') });
  const prev = process.env.RELAY_CHM_EXTRACTOR;
  try {
    const archive = join(root, 'guide.chm');
    writeFileSync(archive, 'broken CHM');
    process.env.RELAY_CHM_EXTRACTOR = join(root, 'missing-extractor');
    const refused = importKnowledgeProducts(store, { root: archive, sampleManagerVersion: '21.1' });
    assert.equal(refused.status, 'failed');
    assert.equal(store.db.prepare('SELECT count(*) FROM knowledge_documents').pluck().get(), 0);
    const folder = join(root, 'topics', 'guide.chm.expanded-1234567890ab');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'code.html'), Buffer.concat([Buffer.from('<h1>Example 1 '),Buffer.from([0x95]),
      Buffer.from(' Syntax</h1><p>Use List&lt;Sample&gt; where a &lt; b</p>')]));
    const result = await importKnowledgeProductsAsync(store, { root: join(root, 'topics'), sampleManagerVersion: '21.1' });
    assert.equal(result.imported, 1);
    const row = store.db.prepare('SELECT * FROM knowledge_documents').get() as any;
    assert.ok(!row.body.includes('\ufffd'));
    store.db.prepare("INSERT INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES(?,'product','now')").run(row.id);
    const source = { rawSha256: row.source_sha256, parserVersion: RENDERED_PRODUCT_PARSER, productVersion: '21.1' };
    assert.equal(productIndexText(store, row.id, row.body, source), row.body);
    assert.throws(() => productIndexText(store, row.id, row.body, {...source,parserVersion:RENDERED_HTML2_PARSER}), /html-2/);
    store.db.prepare("UPDATE knowledge_product_documents SET normalized_content_sha256='changed'").run();
    assert.throws(() => productIndexText(store, row.id, row.body, source), /approved extracted/);
    const historical = row.body.replace('1  Syntax','1 � Syntax');
    assert.notEqual(historical,row.body);
    store.db.prepare('UPDATE knowledge_documents SET body=? WHERE id=?').run(historical,row.id);
    const dir = join(root,'topics');
    assert.equal((await backfillProductContent(store,dir,'21.1',true)).changed,1);
    const proof = () => store.db.prepare('SELECT * FROM knowledge_product_rag_sources WHERE document_id=?').get(row.id);
    const saved = proof();
    store.db.prepare('DELETE FROM knowledge_product_rag_sources WHERE document_id=?').run(row.id);
    const again = await importKnowledgeProductsAsync(store, {root:dir,sampleManagerVersion:'21.1',idempotencyKey:'reimport'});
    assert.equal(again.unchanged,1);
    assert.deepEqual(proof(),saved);
    assert.equal(store.db.prepare('SELECT body FROM knowledge_documents WHERE id=?').pluck().get(row.id),historical);
    writeFileSync(join(folder,'example.html'),'<h1>Unicode example</h1><p>Demonstrate how a replacement character is represented in strings.</p><pre>const replacement = " � ";</pre>');
    const example=await importKnowledgeProductsAsync(store,{root:dir,sampleManagerVersion:'21.1',idempotencyKey:'literal'});
    assert.equal(example.imported,1);
    assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_chunks WHERE instr(content,?)>0").pluck().get('const replacement = " � ";'),1);
    const invalid=join(folder,'tolerance.html');
    writeFileSync(invalid,Buffer.from('<h1>Tolerance</h1><p>Tolerance 10 ± 2</p>',"latin1"));
    const before=store.db.prepare("SELECT count(*) FROM knowledge_documents").pluck().get();
    const rejected=await importKnowledgeProductsAsync(store,{root:dir,sampleManagerVersion:'21.1',idempotencyKey:'operator'});
    assert.equal(rejected.status,'failed');
    assert.match(rejected.errors[0].error,/Unrecognized CHM text encoding/);
    assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_documents").pluck().get(),before);
  } finally {
    if (prev === undefined) delete process.env.RELAY_CHM_EXTRACTOR; else process.env.RELAY_CHM_EXTRACTOR = prev;
    store.close(); rmSync(root, { recursive:true, force:true });
  }
});

test('PDF page counters alone are not text and fallback data cannot enter either engine parser', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-pdf-guard-'));
  const store = createKnowledgeStore({ dbPath: join(root, 'knowledge.db') });
  try {
    writeFileSync(join(root,'scan.pdf'),compressedPdf('   '));
    await assert.rejects(importKnowledgeProductsAsync(store, {root,sampleManagerVersion:'21.1'}), /OCR/);
    for (const parserVersion of [RENDERED_HTML2_PARSER,RENDERED_PRODUCT_PARSER,'generic']) {
      for (const input of ['bad\x00text', '[CHM archive: 42 bytes; extraction is staged for the CHM parser]', '[PDF source: 500 bytes; text extraction unavailable]', '%PDF-1.4 raw', 'A�B�C']) {
        assert.throws(() => productIndexText(store, undefined, input, {parserVersion}), /Cannot index/);
      }
    }
  } finally { store.close(); rmSync(root, { recursive:true, force:true }); }
});
