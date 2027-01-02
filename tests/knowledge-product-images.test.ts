import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync } from "fflate";
import sharp from "sharp";
import { KnowledgeStore } from "../src/knowledge/store.js";
import { WikiService } from "../src/knowledge/wiki.js";
import { WikiGenerationService, listWikiTopicGenerationStatuses } from "../src/knowledge/wiki-generation.js";
import type { ManagedProviderHandle } from "../src/knowledge/provider-registry.js";
import { attachWikiFigures } from "../src/knowledge/wiki-figures.js";
import { legacyHtmlBody, legacyHtmlFigures } from "../src/knowledge/product-image-html2.js";
import { backfillProductImages, importKnowledgeProducts, importKnowledgeProductsAsync } from "../src/knowledge/knowledge-products.js";
import { readPublicProduct, searchPublicProductChunks } from "../src/knowledge/product-search-v2.js";
import { WeKnoraClient } from "../src/knowledge/weknora.js";
import { normalizeProductContent } from "../src/knowledge/weknora-ingest.js";
import { RENDERED_HTML2_PARSER } from "../src/knowledge/weknora-markdown.js";
import { issueImageDownload, downloadProductImage, previewProductImages } from "../src/knowledge/product-image-delivery.js";

const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const picture = (width: number, height = 80) => sharp({ create: { width, height, channels: 3, background: "#296ba1" } });
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "relay-figures-"));
  const docs = join(root, "docs");
  mkdirSync(docs);
  const store = new KnowledgeStore({ dbPath: join(root, "knowledge.db") });
  t.after(() => { store.close(); rmSync(root, { force: true, recursive: true }); });
  const publish = (id: string) => store.db.prepare("INSERT INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES(?,'product','now')").run(id);
  return { root, docs, store, publish };
}

test("illustrated Wiki sections require an exact approved source revision, version and cited chunk", async t => {
  const { docs, store, publish } = fixture(t);
  writeFileSync(join(docs, "settings.png"), await picture(720, 480).png().toBuffer());
  writeFileSync(join(docs, "report.md"), "# Reports\nChoose a report.\n## Settings\n![Report options](settings.png)");
  const [id] = importKnowledgeProducts(store, { root: docs, sampleManagerVersion: "21.3" }).documents;
  publish(id);
  const sourceSha256 = store.db.prepare("SELECT source_sha256 FROM knowledge_documents WHERE id=?").pluck().get(id) as string;
  const chunks = store.db.prepare("SELECT id FROM knowledge_chunks WHERE document_id=? ORDER BY ordinal").pluck().all(id) as string[];
  assert.equal(chunks.length, 2);
  const service = new WikiService(store);
  const page = service.upsertGenerated({
    topicGroupId: "topic-reports", title: "Reports", pageKey: "reports", body: "Report options",
    supportedVersions: ["21.3"], sourceRefs: [id], fingerprint: "test", sections: [0, 1, 1, 1, 1].map((chunk, i) => ({
      key: "section-" + i, kind: "common", sortOrder: i, title: "Section " + i, body: "Report options",
      citations: [{ documentId: id, sourceSha256: i === 1 ? "old" : sourceSha256, chunkIds: [chunks[chunk]], productVersion: i === 2 ? "21.2" : "21.3" }],
    })),
  });
  attachWikiFigures(store, page);
  assert.deepEqual(page.sections?.map(section => section.figures?.[0]?.caption), [undefined, undefined, undefined, "Report options", undefined]);
  const figure = page.sections![3].figures![0];
  const doc = await readPublicProduct(store, { documentId: figure.documentId, imageMode: "refs", imageIds: [figure.imageId] });
  assert.equal(doc.images?.[0].caption, figure.caption);
  store.db.prepare("UPDATE knowledge_product_classifications SET classification='project' WHERE document_id=?").run(id);
  const revoked = service.get({ id: page.id, actorId: 7, isAdmin: true });
  attachWikiFigures(store, revoked);
  assert.ok(revoked.sections?.every(section => !section.figures));
});

test("Wiki generation selects cited original screenshots, refreshes on backfill and checks placements on each read", async t => {
  const { docs, store, publish } = fixture(t);
  writeFileSync(join(docs, "report.md"), "# Reports\nChoose a report.\n## Settings\n![Options](panel.png) ![Repeated](panel.png) ![Save](save.png)");
  const [id] = importKnowledgeProducts(store, { root: docs, sampleManagerVersion: "21.3" }).documents;
  publish(id);
  const service = new WikiService(store);
  const status = () => listWikiTopicGenerationStatuses(store)[0];
  const request = { topicGroupId: status().topicGroupId };
  const chunks = store.db.prepare("SELECT id FROM knowledge_chunks WHERE document_id=? ORDER BY ordinal").pluck().all(id) as string[];
  let calls = 0;
  const generator = new WikiGenerationService(store, undefined, { chat: async (messages: {content:string}[]) => {
    calls++;
    const prompt = messages[1].content;
    assert.doesNotMatch(prompt, /data:image|base64/);
    const images = JSON.parse(prompt.split("IMAGE CATALOG:\n")[1].split("\nSOURCE CATALOG:")[0]);
    assert.equal(images.length, calls === 1 ? 0 : 2);
    const [source]=JSON.parse(prompt.split("SOURCE CATALOG:\n")[1]);
    assert.deepEqual(source.chunks.map((c:{chunkId:string})=>c.chunkId),["C1","C2"]);
    assert.equal(source.documentId,"D1");
    if(images.length) assert.deepEqual(images.map((i:{imageId:string})=>i.imageId),["I1","I2"]);
    if (calls === 3) assert.match(prompt, /Select output fields/);
    return { text: JSON.stringify({ title: "Reports", sections: [{
      key: "options", kind: "common", title: "Set up a report", body: "Select fields.\n\n1. Open options.\n2. Save changes.",
      chunkRefs: ["C1","C2"],
      figures: images.length && calls !== 3 ? [
        { imageId:"fake",chunkId:chunks[1],afterBlock:1 },
        { ...images[0],chunkId:chunks[0],afterBlock:1 },
        { ...images[0],afterBlock:99 },
        { ...images[0],afterBlock:2,caption:"Choose report fields" },
        { ...images[0],afterBlock:3 },
        { ...images[1],afterBlock:3,caption:"Save the result" },
      ] : [],
    }, { key:"finish", title:"Finish", kind:"common", body:"Review the output.", chunkRefs:[chunks[0]] }] }) };
  } } as ManagedProviderHandle);
  const initial = await generator.generate(request);
  const read = () => {
    const page = service.get({ id: initial.pageId, actorId: 7, isAdmin: true });
    attachWikiFigures(store, page);
    return page.sections![0].figures ?? [];
  };
  writeFileSync(join(docs, "panel.png"), await picture(600,300).png().toBuffer());
  writeFileSync(join(docs, "save.png"), await picture(800,400).png().toBuffer());
  assert.equal((await backfillProductImages(store,{ root:docs, version:"21.3",apply:true })).linked,3);
  assert.deepEqual(read(), []);
  assert.equal(status().needsUpdate, true);
  const illustrated = await generator.generate(request);
  assert.equal(illustrated.pageId,initial.pageId);
  assert.deepEqual(read().map(f=>[f.afterBlock,f.caption,f.number]),[[2,"Choose report fields",1],[3,"Save the result",2]]);
  assert.equal((await generator.generate(request)).skipped,"unchanged");
  assert.equal(calls,2);
  const selected = read()[0].imageId;
  store.db.prepare("INSERT INTO knowledge_provider_configs(id,kind,provider,model_id,created_at,updated_at) VALUES('local','vision_llm','fixture','vision','now','now')").run();
  store.db.prepare("INSERT INTO knowledge_image_descriptions SELECT sha256,'local','vision','product-image-1',?,'now' FROM knowledge_product_images WHERE id=?")
    .run(JSON.stringify({summary:"Select output fields",controls:[],keywords:[]}),selected);
  assert.equal(status().needsUpdate,true);
  await generator.generate(request);
  assert.deepEqual(read(),[]);
  service.rollback({ id: initial.pageId, actorId: 7, isAdmin: true, revision:2,reason:"restore figures" });
  assert.equal(read().length,2);
  const editRequest = { id:initial.pageId,actorId:7,isAdmin:true };
  service.edit({ ...editRequest, body:service.get(editRequest).body.replace("Review the output.","Save the file."),reason:"edit another section" });
  assert.equal(read().length,2);
  assert.equal(service.get(editRequest).sections?.[1].body,"Save the file.");
  store.db.prepare("UPDATE knowledge_product_images SET sha256=(SELECT sha256 FROM knowledge_product_images WHERE caption='Save') WHERE id=?").run(selected);
  assert.deepEqual(read().map(f=>f.caption),["Save the result"]);
  store.db.prepare("UPDATE knowledge_product_classifications SET classification='project' WHERE document_id=?").run(id);
  assert.deepEqual(read(),[]);
});

test("new editions share files, record import costs and prefer the requested or latest numeric version", async t => {
  const { docs, store, publish } = fixture(t);
  const original = process.env.RELAY_KNOWLEDGE_PREFERRED_VERSION;
  delete process.env.RELAY_KNOWLEDGE_PREFERRED_VERSION;
  t.after(() => {
    if (original === undefined) delete process.env.RELAY_KNOWLEDGE_PREFERRED_VERSION;
    else process.env.RELAY_KNOWLEDGE_PREFERRED_VERSION = original;
  });
  const png = await picture(700, 400).png().toBuffer();
  writeFileSync(join(docs, "shared.png"), png);
  writeFileSync(join(docs, "guide.md"), "# Login control\nLogin settings ![Panel](shared.png) ![Repeated](shared.png)");
  const ingest = (version: string, key?: string) => importKnowledgeProducts(store, { root: docs, sampleManagerVersion: version, idempotencyKey: key });
  const a = ingest("21.9"); publish(a.documents[0]);
  const b = ingest("21.10", "new-edition"); publish(b.documents[0]);
  assert.deepEqual(a.imageUsage, { newFiles: 1, storedBytes: png.length, reusedFiles: 0, reusedReferences: 1, savedBytes: png.length, changedReferences: 0 });
  assert.deepEqual(b.imageUsage, { newFiles: 0, storedBytes: 0, reusedFiles: 1, reusedReferences: 2, savedBytes: 2 * png.length, changedReferences: 0 });
  assert.deepEqual(ingest("21.10", "new-edition").imageUsage, b.imageUsage);
  const search = async (productVersion?: string) => (await searchPublicProductChunks(store, { query: "Login control", imageMode: "refs", productVersion })).references;
  const rows = await search();
  assert.deepEqual(rows.map(r => [r.version, r.imageCount, r.images?.length]), [["21.10", 2, 1]]);
  assert.deepEqual(rows[0].availableVersions, ["21.10","21.9"]);
  const old = await readPublicProduct(store, { documentId: a.documents[0], imageMode: "refs" });
  assert.equal(old.images?.length, 2);
  assert.notEqual(old.images?.[0].imageId, rows[0].images?.[0].imageId);
  process.env.RELAY_KNOWLEDGE_PREFERRED_VERSION = "21.9";
  assert.equal((await search())[0].version, "21.9");
  assert.equal((await search("21.10"))[0].version, "21.10");
  assert.deepEqual(await search("21.6"), []);
  writeFileSync(join(docs, "shared.png"), await picture(800, 400).png().toBuffer());
  const update = ingest("21.10");
  assert.equal(update.imageUsage?.changedReferences, 2);
  assert.equal(update.imageUsage?.newFiles, 1);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_image_blobs").pluck().get(), 2);
});

test("perceptual search groups re-encoded screenshots, preserves visual changes and compares the original versions", async t => {
  const { docs, store, publish } = fixture(t);
  const { diffProductBackend } = await import("../src/knowledge/product-backend.js");
  const dialog = (button: boolean, size = 640) => sharp(Buffer.from(
    '<svg width="640" height="360" xmlns="http://www.w3.org/2000/svg"><rect width="640" height="360" fill="white"/>' +
    Array.from({length: 9}, (_, i) => '<rect x="40" y="' + (26+i*34) + '" width="' + (100+i*22) + '" height="13" fill="#133773"/>').join("") +
    (button ? '<rect x="462" y="265" width="135" height="60" fill="#123466"/>' : '') + '</svg>'
  )).resize(size).png().toBuffer();
  writeFileSync(join(docs, "guide.md"), "# Calibration\n## Setup\nCalibration panel ![Window](screen.png)");
  const ingest = async (version: string, bytes: Buffer) => {
    writeFileSync(join(docs, "screen.png"), bytes);
    const result = importKnowledgeProducts(store, { root:docs, sampleManagerVersion:version });
    publish(result.documents[0]);
    return result;
  };
  const a = await ingest("21.1", await dialog(false));
  const b = await ingest("21.2", await dialog(false, 1280));
  const c = await ingest("21.3", await dialog(true));
  assert.equal(c.imageUsage?.changedReferences, 1);
  const diff = async (leftId: string, rightId: string) => (await diffProductBackend(store,{userId:1,leftId,rightId})).imageChanges!;
  const reencoded = await diff(a.documents[0],b.documents[0]);
  assert.equal(reencoded[0].status, "similar");
  const changed = await diff(b.documents[0],c.documents[0]);
  assert.equal(changed[0].status, "modified");
  assert.ok(changed[0].changedRegions?.includes(8));
  const searched = await searchPublicProductChunks(store, {query:"Calibration",imageMode:"refs"});
  assert.equal(searched.references.flatMap(r=>r.images ?? []).length, 2);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_image_blobs").pluck().get(), 3);
  const pending = searchPublicProductChunks(store, {query:"Calibration",imageMode:"refs"});
  store.db.prepare("UPDATE knowledge_product_classifications SET classification='project' WHERE document_id=?").run(b.documents[0]);
  assert.ok(!(await pending).references.some(row => row.documentId === b.documents[0]));
  await assert.rejects(diff(a.documents[0],b.documents[0]), /denied|not found/i);
});

test("crowded multi-version searches recover illustrated steps from the target edition", async t => {
  const { docs, store, publish } = fixture(t);
  const original = process.env.RELAY_KNOWLEDGE_PREFERRED_VERSION;
  process.env.RELAY_KNOWLEDGE_PREFERRED_VERSION = "22.1";
  t.after(() => {
    if (original === undefined) delete process.env.RELAY_KNOWLEDGE_PREFERRED_VERSION;
    else process.env.RELAY_KNOWLEDGE_PREFERRED_VERSION = original;
  });
  writeFileSync(join(docs,"form.png"),await picture(850,500).png().toBuffer());
  const file = join(docs,"guide.md");
  writeFileSync(file,"# Automation\n" + Array.from({length:160},(_,i)=>"## Automation " + i).join("\n") + "\n![Icon](form.png)");
  publish(importKnowledgeProducts(store,{root:docs,sampleManagerVersion:"21.3"}).documents[0]);
  writeFileSync(file,"# Automation\n## Edit\nUse the Automation panel. " + "Step ".repeat(150) + "![Automation](form.png)");
  const id=importKnowledgeProducts(store,{root:docs,sampleManagerVersion:"22.1"}).documents[0];
  publish(id);
  const found=await searchPublicProductChunks(store,{query:"Automation",imageMode:"refs",limit:1});
  assert.equal(found.references[0].documentId,id);
  assert.equal(found.references[0].images?.length,1);
});

test("version comparison retains exact matches across insertions and moved figures", async t => {
  const { docs, store, publish } = fixture(t);
  const { compareDocumentImages } = await import("../src/knowledge/product-image-diff.js");
  for (const n of [1,2,3,4]) writeFileSync(join(docs,n+".png"), await picture(n*100).png().toBuffer());
  const ingest = (version:string, body:string) => {
    writeFileSync(join(docs,"guide.md"),"# Setup\n"+body);
    const id=importKnowledgeProducts(store,{root:docs,sampleManagerVersion:version}).documents[0];
    publish(id); return id;
  };
  const a = ingest("21.1","![First](1.png) ![Second](2.png) ![Old](3.png)");
  const b = ingest("21.2","![New](4.png) ![First](1.png)\n## Moved\n![Second](2.png)");
  const diff = await compareDocumentImages(store,a,b);
  assert.deepEqual(diff.map(r=>r.status), ["unchanged","moved","removed","added"]);
});

test("orphan cleanup rechecks its scan, preserves all referenced images and never commits a dry run", async t => {
  const { docs, store, publish } = fixture(t);
  const { orphanImages, StaleImageScan } = await import("../src/knowledge/product-image-maintenance.js");
  const png = await picture(800,400).png().toBuffer();
  writeFileSync(join(docs,"guide.md"),"# Panel\n![Step](panel.png)");
  writeFileSync(join(docs,"panel.png"), png);
  const id = importKnowledgeProducts(store,{root:docs,sampleManagerVersion:"21.3"}).documents[0]; publish(id);
  store.db.prepare("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id=?").run(id);
  assert.equal(orphanImages(store).files, 0);
  store.db.exec("CREATE TEMP TABLE saved AS SELECT * FROM knowledge_product_images; DELETE FROM knowledge_product_images");
  const scan = orphanImages(store);
  assert.equal(scan.bytes, png.length); assert.equal(scan.files, 1);
  store.db.exec("INSERT INTO knowledge_product_images SELECT * FROM saved");
  assert.throws(()=>orphanImages(store,scan.scan),StaleImageScan);
  assert.equal(store.db.prepare("SELECT count(*) FROM knowledge_image_blobs").pluck().get(),1);
  store.db.exec("DELETE FROM knowledge_product_images");
  assert.equal(orphanImages(store,orphanImages(store).scan).files,1);
  assert.equal(orphanImages(store).files,0);
});

test("illustrated help survives crowded API and heading results without hijacking developer queries", async t => {
  const { docs, store, publish } = fixture(t);
  writeFileSync(join(docs, "dialog.png"), await picture(1024, 680).png().toBuffer());
  // More than the maximum page of genuine but unhelpful, short API hits.
  const sections = (heading: string) => Array.from({ length: 160 }, (_, i) => "## " + heading + " " + i).join("\n");
  writeFileSync(join(docs, "api.md"), "# Vendor.Server.Workflow Namespace\n" + sections("Workflow Designer"));
  writeFileSync(join(docs, "unrelated.md"), "# Report Designer\n![Report Designer](dialog.png)");
  writeFileSync(join(docs, "guide.md"), "# Creating the Workflow\n" + sections("Details") +
    "\n## Setup\nOpen the Workflow page and configure these steps. ![Workflow settings](dialog.png)");
  const result = importKnowledgeProducts(store, { root: docs, sampleManagerVersion: "21.3" });
  assert.equal(result.imported, 3);
  result.documents.forEach(publish);
  const input = { query: "Workflow Designer", productVersion: "21.3", imageMode: "refs" as const };
  const top = (await searchPublicProductChunks(store, { ...input, limit: 1 })).references[0];
  assert.equal(top.title, "Creating the Workflow");
  assert.match(String(top.snippet), /configure these steps/);
  assert.deepEqual(top.images?.map(image => [image.relation, image.width]), [["inline", 1024]]);
  const page = (await searchPublicProductChunks(store, { ...input, limit: 100 })).references;
  assert.equal(page.length, 100);
  assert.deepEqual(page[0], top);
  assert.equal(new Set(page.map(row => row.chunkId)).size, 100);
  assert.ok(page.every((row, i) => !i || Number(row.score) >= Number(page[i - 1].score)));
  for (const query of ["Vendor.Server.Workflow", "Workflow Namespace", "Report Designer"]) {
    const found = await searchPublicProductChunks(store, { ...input, query, limit: 1 });
    assert.equal(found.references[0]?.title, query === "Report Designer" ? query : "Vendor.Server.Workflow Namespace");
  }
  const plain = await searchPublicProductChunks(store, { query: input.query, limit: 1 });
  assert.equal(plain.references[0].title, "Creating the Workflow");
  assert.equal("images" in plain.references[0], false);
});

test("local image ranking respects publication, filters and current source validity in every candidate pool", async t => {
  const { docs, store, publish } = fixture(t);
  writeFileSync(join(docs, "dialog.png"), await picture(860, 600).png().toBuffer());
  writeFileSync(join(docs, "guide.md"), "# Pump Setup\n## Steps\nPump setup guide. ![Pump](dialog.png)");
  const options = { root: docs, module: "pump", solution: "lims", language: "en" };
  const [id] = importKnowledgeProducts(store, { ...options, sampleManagerVersion: "21.3" }).documents;
  const [other] = importKnowledgeProducts(store, { ...options, sampleManagerVersion: "21.1" }).documents;
  publish(other);
  const input = { query: "Pump Setup", imageMode: "refs" as const, productVersion: "21.3" };
  const search = async (overrides = {}) => (await searchPublicProductChunks(store, { ...input, ...overrides })).references;
  assert.deepEqual(await search(), []);
  publish(id);
  const [first] = await search({ module: "pump", solution: "lims", language: "en" });
  assert.equal(first.documentId, id);
  assert.equal(first.images?.length, 1);
  for (const excluded of [{ module: "other" }, { solution: "other" }, { language: "other" }]) {
    assert.deepEqual(await search(excluded), []);
  }
  store.db.prepare("UPDATE knowledge_product_images SET body_sha256='stale' WHERE document_id=?").run(id);
  assert.ok((await search()).every(hit => hit.images?.length === 0));
  store.db.prepare("UPDATE knowledge_product_chunk_fts SET body='Pump Setup stale' WHERE chunk_id=?").run(first.chunkId);
  assert.ok((await search()).every(hit => hit.chunkId !== first.chunkId));
  store.db.prepare("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id=?").run(id);
  assert.deepEqual(await search(), []);
});

test("an exact title beats partial illustrated matches and search prefers screenshots without reordering reads", async t => {
  const { docs, store, publish } = fixture(t);
  for (const size of [96, 120, 140, 800, 700]) {
    writeFileSync(join(docs, size + ".png"), await picture(size, size).png().toBuffer());
  }
  writeFileSync(join(docs, "title.md"), "# Spectrometer Setup\nFollow the instructions.");
  writeFileSync(join(docs, "gallery.md"), "# Spectrometer\n" + [96, 120, 140, 800]
    .map(size => "![Toolbar](" + size + ".png)").join(" ") + " ![Spectrometer](700.png)");
  const result = importKnowledgeProducts(store, { root: docs, sampleManagerVersion: "21.3" });
  result.documents.forEach(publish);
  const { references } = await searchPublicProductChunks(store, { query: "Spectrometer Setup", imageMode: "refs" });
  assert.equal(references[0].title, "Spectrometer Setup");
  assert.deepEqual(references[0].images, []);
  assert.equal(references[1].imageCount, 5);
  assert.deepEqual(references[1].images?.map(image => image.width), [700, 800, 96]);
  const doc = await readPublicProduct(store, { documentId: String(references[1].documentId), imageMode: "refs" });
  assert.deepEqual(doc.images?.map(image => image.width), [96, 120, 140, 800, 700]);
  const empty = await searchPublicProductChunks(store, { query: "... - /", imageMode: "refs" });
  assert.deepEqual(empty.references, []);
});

test("PNG preserves bounded all-zero padding from legacy ZIPs and rejects other trailing data", async t => {
  const { docs, store, publish } = fixture(t);
  const raw = await picture(144).png().toBuffer();
  const files = [1, 2, 3, 4, 10, 11].map(n => Buffer.alloc(n)).concat([Buffer.from([0,1]), Buffer.from("extra")]);
  const source = files.map((tail,i) => {
    writeFileSync(join(docs,i + ".png"),Buffer.concat([raw,tail]));
    return "![" + i + "](" + i + ".png)";
  });
  writeFileSync(join(docs,"guide.md"),"# Guide\n\n" + source.join(" "));
  const result = importKnowledgeProducts(store,{root:docs,sampleManagerVersion:"21.3"});
  assert.deepEqual(result.images,{linked:5,skipped:3});
  const documentId = result.documents[0];
  publish(documentId);
  const doc = await readPublicProduct(store,{documentId,imageMode:"refs"});
  assert.deepEqual(doc.images?.map(i=>i.sha256),files.slice(0,5).map(tail=>hash(Buffer.concat([raw,tail]))));
  assert.ok((await previewProductImages(store,doc)).every(b=>b?.type==="image"));
});

test("html-2 keeps the source order of a trailing gallery inside its original section", () => {
  const html = '<h1>Menu</h1><p>Update location</p><img src="a.png"><img src="b.png"><img src="c.png">';
  const body = legacyHtmlBody(html);
  const images = legacyHtmlFigures(html, body);
  assert.deepEqual(images.map(i => [i.src, i.section.path, i.start, i.end]), [
    ["a.png","Menu",body.length - 3,body.length - 2],
    ["b.png","Menu",body.length - 2,body.length - 1],
    ["c.png","Menu",body.length - 1,body.length],
  ]);
});

test("html-2 backfill verifies old source and text, anchors repeated steps, excludes logos and stays idempotent", async t => {
  const { docs, store, publish } = fixture(t);
  const html = '<h1>Manual</h1><img class="logoimage" src="brand.png"><h2>First</h2><p>Save &amp; close.</p>' +
    '<a href="full.png" data-mc-popup-alt="Original screenshot"><img src="thumb.png"></a>' +
    '<h2>Second</h2><p>Save &amp; close.</p><img src="other.png" alt="Other">';
  const file = join(docs, "legacy.htm");
  writeFileSync(file, html);
  const id = importKnowledgeProducts(store, {root: docs, sampleManagerVersion:"21.3"}).documents[0];
  publish(id);
  const body = "# Manual\n\n## First\nSave & close.\n\n## Second\nSave & close.";
  store.db.prepare("UPDATE knowledge_product_documents SET parser_version='html-2' WHERE id=?").run(id);
  const set = store.db.prepare("UPDATE knowledge_documents SET body=? WHERE id=?");
  set.run(body + " user edit", id);
  for (const [name,width] of [["full",900],["thumb",140],["brand",120],["other",440]] as const)
    writeFileSync(join(docs, name + ".png"), await picture(width).png().toBuffer());
  const backfill = (apply = true) => backfillProductImages(store, {root: docs,version:"21.3",apply});
  assert.equal((await backfill()).failed, 1);
  set.run(body, id);
  writeFileSync(file, html + " ");
  assert.equal((await backfill()).unmatched, 1);
  writeFileSync(file, html);
  assert.equal((await backfill(false)).linked, 3);
  assert.equal((await backfill()).linked, 3);
  const result = await readPublicProduct(store, {documentId:id,imageMode:"refs"});
  assert.equal(result.body, body);
  assert.deepEqual(result.images?.map(i => [i.width,i.variant,i.sectionPath,i.caption]), [
    [900,"linked","Manual / First","Original screenshot"],[140,"inline","Manual / First","Original screenshot"],
    [440,"inline","Manual / Second","Other"]
  ]);
  assert.equal((await backfill()).existing, 1);
});

test("nested help archives retain separate high-resolution and inline references after cleanup, scoped to a section", async t => {
  const { root, store, publish } = fixture(t);
  const archive = join(root, "docs.zip");
  const source = '<h1>Guide</h1><h2>Setup</h2><p>Calibrate settings.</p>' +
    '<a href="../Images/Dialog (large).png"><img src="../Images/thumb.png" alt="Settings window"></a>' +
    '<h2>Export</h2><p>Exportable records</p><table><tr><td rowspan="2"><img src="../Images/another.jpg" alt="Export menu"></td></tr></table>';
  const full = await picture(1600, 900).png().toBuffer();
  writeFileSync(archive, zipSync({ "manual.zip": zipSync({
    "Help/demo.htm": Buffer.from(source), "Images/Dialog (large).png": full,
    "Images/thumb.png": await picture(180).png().toBuffer(), "Images/another.jpg": await picture(220).jpeg().toBuffer(),
  }) }));
  const imported = await importKnowledgeProductsAsync(store, { root: archive, sampleManagerVersion: "21.3" });
  assert.equal(imported.imported, 1, JSON.stringify(imported.errors));
  assert.deepEqual(imported.images, { linked: 3, skipped: 0 });
  assert.ok(!readdirSync(root).some(file => file.includes("expanded")));
  const documentId = imported.documents[0];
  await assert.rejects(readPublicProduct(store, { documentId, imageMode: "refs" }), /denied/);
  publish(documentId);
  const legacy = await readPublicProduct(store, { documentId });
  assert.equal("images" in legacy, false);
  const found = await searchPublicProductChunks(store, { query: "Calibrate", imageMode: "refs" });
  const ref = found.references[0];
  assert.deepEqual(ref.images?.map(i => [i.variant, i.width, i.sectionPath]), [["linked", 1600, "Guide / Setup"], ["inline", 180, "Guide / Setup"]]);
  assert.equal(JSON.stringify(found).includes(full.toString("base64")), false);
  const chunkId = String(ref.chunkId);
  const imageIds = [ref.images![0].imageId];
  const doc = await readPublicProduct(store, { documentId, chunkId, imageMode: "refs", imageIds });
  assert.equal(doc.images![0].caption, "Settings window");
  const preview = await previewProductImages(store, doc);
  assert.ok(preview[0]);
  const meta = await sharp(Buffer.from(preview[0].data, "base64")).metadata();
  assert.deepEqual([meta.width, meta.height], [1280, 720]);
  const exported = (await searchPublicProductChunks(store, { query: "Exportable", imageMode: "refs" })).references[0];
  assert.equal(exported.images![0].mimeType, "image/jpeg");
  await assert.rejects(readPublicProduct(store, { documentId, chunkId: String(exported.chunkId), imageMode: "refs", imageIds }), /not found/);
  const download = issueImageDownload(store, { id: 7, tokenDbId: 4 }, doc);
  const id = download.downloadUrl.split("/").at(-1)!;
  const get = () => downloadProductImage(store, id, download.token, (actor, token) => assert.deepEqual([actor, token], [7,4]));
  assert.deepEqual((await get()).bytes, full);
  assert.equal(download.sha256, hash(full));
  store.db.prepare("UPDATE knowledge_documents SET lifecycle='deprecated' WHERE id=?").run(documentId);
  await assert.rejects(get(), /denied/);
});

test("re-import detects image-only edits without changing text chunks, and ignores unsafe, unreferenced and literal targets", async t => {
  const { root, docs, store, publish } = fixture(t);
  const input = { root: docs, sampleManagerVersion: "21.3" };
  const image = await picture(156).png().toBuffer();
  writeFileSync(join(root, "outside.png"), image);
  writeFileSync(join(docs, "inside.png"), image);
  writeFileSync(join(docs, "small.png"), await picture(14, 14).png().toBuffer());
  writeFileSync(join(docs, "bad.png"), "a file that is not a valid png");
  writeFileSync(join(docs, "empty.png"), Buffer.concat([image.subarray(0, 33), image.subarray(-12)]));
  writeFileSync(join(docs, "demo.md"), [
    "# First", "![outside](%2e%2e/outside.png)", "![net](https://example.org/inside.png)", "![icon](small.png)",
    "![invalid](bad.png)", "![No pixels](empty.png)", "~~~markdown", "![literal](inside.png)", "~~~", "![First](inside.png)",
    "## Second", "![Second][target]", "", "[target]: inside.png",
  ].join("\n"));
  const report = importKnowledgeProducts(store, input);
  assert.deepEqual(report.images, { linked: 2, skipped: 5 });
  const documentId = report.documents[0];
  publish(documentId);
  const read = () => readPublicProduct(store, { documentId, imageMode: "refs" });
  const before = await read();
  assert.deepEqual(before.images?.map(img => img.caption), ["First", "Second"]);
  const count = () => store.db.prepare("SELECT count(*) AS n FROM knowledge_image_blobs").get();
  assert.deepEqual(count(), { n: 1 });
  const chunks = () => store.db.prepare("SELECT id,content_sha256 FROM knowledge_chunks ORDER BY id").all();
  const original = chunks();
  const old = before.images![0].imageId;
  const transfer = issueImageDownload(store, { id: 1, tokenDbId: 1 }, { ...before, images: [before.images![0]] });
  assert.equal(importKnowledgeProducts(store, input).unchanged, 1);
  assert.equal((await read()).images![0].imageId, old);
  writeFileSync(join(docs, "inside.png"), await picture(834).png().toBuffer());
  assert.equal(importKnowledgeProducts(store, input).unchanged, 1);
  assert.notEqual((await read()).images![0].imageId, old);
  await assert.rejects(readPublicProduct(store, { documentId, imageMode: "refs", imageIds: [old] }), /not found/);
  await assert.rejects(downloadProductImage(store, transfer.downloadUrl.split("/").at(-1)!, transfer.token, () => {}), /denied/);
  assert.deepEqual(chunks(), original);
  assert.deepEqual(count(), { n: 1 });
});

test("dry-run and idempotent backfill require matching version and original hashed page, and never reindex it", async t => {
  const { docs, store, publish } = fixture(t);
  const html = join(docs, "form.htm");
  const body = "<h1>Form</h1><img src='form.png' alt='Sample login'>";
  writeFileSync(html, body);
  const doc = importKnowledgeProducts(store, { root: docs, sampleManagerVersion: "21.3", idempotencyKey: "old" }).documents[0];
  publish(doc);
  const state = () => store.db.prepare("SELECT id,content_sha256 FROM knowledge_chunks").all();
  const previous = state();
  writeFileSync(join(docs, "form.png"), await picture(600).png().toBuffer());
  const options = { root: docs, version: "21.3" };
  assert.equal((await backfillProductImages(store, { ...options, version: "21.1" })).matched, 0);
  writeFileSync(html, body + "changed");
  assert.equal((await backfillProductImages(store, options)).matched, 0);
  writeFileSync(html, body);
  assert.equal((await backfillProductImages(store, options)).linked, 1);
  const refs = async () => (await readPublicProduct(store, { documentId: doc, imageMode: "refs" })).images;
  assert.deepEqual(await refs(), []);
  assert.equal((await backfillProductImages(store, { ...options, apply: true })).linked, 1);
  assert.equal((await refs())!.length, 1);
  assert.equal((await backfillProductImages(store, { ...options, apply: true })).existing, 1);
  assert.deepEqual(state(), previous);
});

async function mappedGuide(t: TestContext, body: string) {
  const { docs, store, publish } = fixture(t);
  writeFileSync(join(docs, "guide.md"), body);
  writeFileSync(join(docs, "a.png"), await picture(500).png().toBuffer());
  const id = importKnowledgeProducts(store, { root: docs, sampleManagerVersion: "21.3" }).documents[0];
  publish(id);
  store.db.prepare("INSERT INTO knowledge_integration_settings(key,value,updated_at) VALUES ('product_provider','weknora','now')").run();
  store.db.prepare("INSERT INTO knowledge_weknora_documents(id,external_document_id,external_knowledge_base_id,external_chunk_ids_json,title,normalized_content_sha256,raw_sha256,parser_version,product_version,status,idempotency_key,created_at,updated_at,upstream_verified_at,upstream_parse_status) VALUES ('mapped','external','kb',?,'Guide',?,?,'html-3','21.3','published','test','now','now','2026-01-02T03:04:05Z','completed')")
    .run(JSON.stringify(["engine-chunk"]), hash(normalizeProductContent(body)), hash(body));
  store.db.prepare("INSERT INTO knowledge_migrations(id,kind,status,idempotency_key,source_manifest_json,created_at,updated_at,published_at) VALUES ('test','product_knowledge','published','test','{}','now','now','now')").run();
  store.db.prepare("INSERT INTO knowledge_migration_documents(migration_id,local_document_id,document_id,idempotency_key,status,created_at,updated_at) VALUES ('test',?,'mapped','test','published','now','now')").run(id);
  return { store, id };
}

test("WeKnora uses exact chunk bounds for figures and keeps the original citation span", async t => {
  const body = "# First 😀\nCalibrate\n![one](a.png)\n\n# Second\nCalibrate\n![two](a.png)";
  const { store, id } = await mappedGuide(t, body);
  const content = "Calibrate\n", start = [...body.slice(0, body.lastIndexOf(content))].length;
  const loc = { type: "text", start: start - 2, end: start + content.length - 1 };
  const data = { id: "engine-chunk", knowledge_id: "external", chunk_type: "text", index_status: "ready",
    start_at: start, end_at: start + content.length, content, source_locators: [loc] };
  const client = new WeKnoraClient({ baseUrl: "https://weknora.example.test", fetchImpl: async () => Response.json({ data }) });
  const control = { knowledgeBaseId: "kb", client: {
    getChunk: client.getChunk.bind(client),
    search: async () => ({ references: [{ documentId: "external", chunkId: "engine-chunk" }] }),
  }} as any;
  const get = () => readPublicProduct(store, { documentId: id, chunkId: "engine-chunk", imageMode: "refs" }, control);
  const result = await searchPublicProductChunks(store, { query: "Calibrate", imageMode: "refs" }, control);
  assert.deepEqual(result.references[0].images?.map(i => i.caption), ["two"]);
  assert.deepEqual(result.references[0].citation.sourceLocators, [loc]);
  assert.deepEqual((await get()).images, result.references[0].images);
  data.end_at--;
  assert.deepEqual((await get()).images, [], "incorrect chunk text must not match");
  data.end_at++;
  loc.start = 0; loc.end = 8;
  assert.deepEqual((await get()).images, [], "a disjoint locator must not override the chunk");
  loc.start = start; loc.end = start + content.length;
  data.start_at = -1;
  assert.deepEqual((await get()).images, [], "malformed chunk bounds cannot fall back to the citation");
});

test("rendered html-2 images use the original revision including literal comparison text", async t => {
  const body = "# Limits\nlow < measured\n![limits](a.png)\nmeasured > high";
  const { store, id } = await mappedGuide(t, body);
  store.db.prepare("UPDATE knowledge_weknora_documents SET parser_version=?,normalized_content_sha256=? WHERE id='mapped'")
    .run(RENDERED_HTML2_PARSER, hash(body));
  const get = () => readPublicProduct(store, { documentId: id, chunkId: "engine-chunk", imageMode: "refs" }, {
    knowledgeBaseId: "kb", client: { getChunk: async () => ({ documentId: "external", chunkId: "engine-chunk",
      content: body, textRange: { start: 0, end: body.length }, sourceLocators: [{ type: "text", end: body.length }] }) },
  } as any);
  assert.deepEqual((await get()).images, []);
  store.db.prepare("UPDATE knowledge_product_documents SET parser_version='html-2' WHERE id=?").run(id);
  assert.deepEqual((await get()).images?.map(i => i.caption), ["limits"]);
  store.db.prepare("UPDATE knowledge_weknora_documents SET normalized_content_sha256=? WHERE id='mapped'").run(hash("other"));
  assert.deepEqual((await get()).images, []);
});

test("WeKnora matches a unique literal after normalization, never an ambiguous occurrence", async t => {
  const body = "# Setup\n<!-- hidden -->\nEnable\nCalibrate\n![panel](a.png)\n\n# Next\nCalibrate\n![other](a.png)";
  const { store, id } = await mappedGuide(t, body);
  const text = normalizeProductContent(body);
  assert.notEqual(text.indexOf("Enable"), body.indexOf("Enable"));
  let content = "Enable";
  const get = () => readPublicProduct(store, { documentId: id, chunkId: "engine-chunk", imageMode: "refs" }, {
    knowledgeBaseId: "kb", client: { getChunk: async () => {
      const start = text.indexOf(content), end = start + content.length;
      return { documentId: "external", chunkId: "engine-chunk", content, textRange: { start, end },
        sourceLocators: [{ type: "text", start, end: end - 1 }] };
    } },
  } as any);
  assert.deepEqual((await get()).images?.map(i => i.caption), ["panel"]);
  content = "Calibrate";
  assert.deepEqual((await get()).images, []);
});

test("WeKnora requires a verified version, digest and unambiguous span even when two sections repeat a step", async t => {
  const body = "# First 😀\nCalibrate\n![one](a.png)\n\n# Second\nCalibrate\n![two](a.png)";
  const { store, id } = await mappedGuide(t, body);
  let content = "Calibrate";
  const start = [...body.slice(0, body.lastIndexOf(content))].length;
  const locators: any[] = [];
  const control = { knowledgeBaseId: "kb", client: {
    search: async () => ({ references: [{ documentId: "external", chunkId: "engine-chunk" }] }),
    getChunk: async () => ({ documentId: "external", chunkId: "engine-chunk", content, sourceLocators: locators, indexStatus: "ready" }),
  }} as any;
  const get = () => readPublicProduct(store, { documentId: id, chunkId: "engine-chunk", imageMode: "refs" }, control);
  assert.deepEqual((await get()).images, []);
  locators.push({ type: "text", start, end: start + content.length });
  const found = await searchPublicProductChunks(store, { query: "Calibrate", imageMode: "refs" }, control);
  assert.deepEqual(found.references[0].images?.map(i => i.caption), ["two"]);
  assert.deepEqual((await get()).images, found.references[0].images);
  content = "# Second";
  assert.deepEqual((await get()).images, [], "a contradictory locator must not select even unique text");
  locators.length = 0;
  assert.deepEqual((await get()).images?.map(i => i.caption), ["two"]);
  const getChunk = control.client.getChunk;
  control.client.getChunk = async () => {
    const chunk = await getChunk();
    store.db.prepare("UPDATE knowledge_weknora_documents SET product_version='21.2' WHERE id='mapped'").run();
    return chunk;
  };
  await assert.rejects(get(), /publication changed during read/);
  store.db.prepare("UPDATE knowledge_weknora_documents SET product_version='21.3' WHERE id='mapped'").run();
  await assert.rejects(searchPublicProductChunks(store, { query: "Second", imageMode: "refs" }, control), /publication changed during search/);
  control.client.getChunk = getChunk;
  assert.deepEqual((await get()).images, []);
  store.db.prepare("UPDATE knowledge_weknora_documents SET product_version='21.3' WHERE id='mapped'").run();
  store.db.prepare("UPDATE knowledge_weknora_documents SET raw_sha256='wrong' WHERE id='mapped'").run();
  assert.deepEqual((await get()).images, []);
});

test("repeated occurrences are paged independently, search deduplicates within a chunk and IDs cannot cross versions", async t => {
  const { docs, store, publish } = fixture(t);
  const path = join(docs, "guide.md");
  writeFileSync(path, "# Calibration\n" + Array.from({ length: 22 }, (_, n) => "![Panel " + n + "](panel.png)").join("\n") +
    "\n# Unrelated\nOther content");
  const ids: string[] = [];
  for (const version of ["21.2","21.3"]) {
    writeFileSync(join(docs, "panel.png"), await picture(version === "21.2" ? 200 : 500).png().toBuffer());
    const id = importKnowledgeProducts(store, { root: docs, sampleManagerVersion: version }).documents[0];
    publish(id); ids.push(id);
  }
  const input = { documentId: ids[1], imageMode: "refs" as const };
  const page = await readPublicProduct(store, input);
  assert.equal(page.imageCount, 22);
  assert.equal(page.images?.length, 20);
  const last = await readPublicProduct(store, { ...input, imageOffset: 20 });
  assert.deepEqual(last.images?.map(item => item.caption), ["Panel 20", "Panel 21"]);
  const ref = (await searchPublicProductChunks(store, { query: "Panel", productVersion: "21.3", imageMode: "refs" })).references[0];
  assert.deepEqual(ref.images?.map(item => item.width), [500]);
  assert.equal(ref.imageCount, 22);
  await assert.rejects(readPublicProduct(store, { ...input, documentId: ids[0], imageIds: [ref.images![0].imageId] }), /not found/);
  const empty = (await searchPublicProductChunks(store, { query: "Unrelated", productVersion: "21.3", imageMode: "refs" })).references[0];
  assert.deepEqual(empty.images, []);
});

test("local offsets keep split Markdown images and nearby steps in their original section", async t => {
  const { docs, store, publish } = fixture(t);
  const first = "# 操作 😀\n执行".padEnd(1995, "字") + "![操作窗口](panel.png)";
  const next = "\n继续提交\n![确认窗口](other.png)\n";
  const body = first + next + "值".repeat(1400) + "\n![远处窗口](panel.png)\n# 另一小节\n无图";
  writeFileSync(join(docs, "guide.md"), body);
  writeFileSync(join(docs, "panel.png"), await picture(230).png().toBuffer());
  writeFileSync(join(docs, "other.png"), await picture(240).png().toBuffer());
  const documentId = importKnowledgeProducts(store, { root: docs, sampleManagerVersion: "21.3" }).documents[0];
  publish(documentId);
  const refs = async (ordinal: number) => {
    const doc = await readPublicProduct(store, { documentId, chunkId: documentId + ":chunk:" + ordinal, imageMode: "refs" });
    return doc.images!.map(i => [i.caption, i.relation]);
  };
  assert.deepEqual(await refs(0), [["操作窗口", "inline"], ["确认窗口", "nearby"]]);
  assert.deepEqual(await refs(1), [["操作窗口", "inline"], ["确认窗口", "inline"], ["远处窗口", "inline"]]);
  assert.deepEqual(await refs(2), []);
});

test("dry run preserves a pre-existing extraction directory and removes only new temporary folders", async t => {
  const { root, store } = fixture(t);
  const file = join(root, "source.zip");
  writeFileSync(file, zipSync({ "manual.md": Buffer.from("instructions") }));
  const collision = file + ".expanded-" + hash(file).slice(0, 12);
  mkdirSync(collision);
  const sentinel = join(collision, "manual.md");
  writeFileSync(sentinel, "existing");
  await assert.rejects(backfillProductImages(store, { root: file, version: "21.3" }), /EEXIST/);
  assert.equal(readFileSync(sentinel, "utf8"), "existing");
  const bad = join(root, "unsafe.zip");
  writeFileSync(bad, zipSync({ "../outside.png": await picture(140).png().toBuffer() }));
  await assert.rejects(backfillProductImages(store, { root: bad, version: "21.3" }), /escapes/);
  assert.ok(!readdirSync(root).some(entry => entry.startsWith("unsafe.zip.expanded-") || entry === "outside.png"));
});
