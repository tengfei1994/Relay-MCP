import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { readKnowledgeInWorker } from "../src/server/knowledge-read-worker.js";

test("long Knowledge reads leave the event loop responsive and cancellation releases the worker", async () => {
  const root = mkdtempSync(join(tmpdir(), "knowledge-read-worker-"));
  const db = new Database(join(root, "test.db"));
  db.exec("CREATE TABLE sample(value INTEGER); INSERT INTO sample VALUES (7)");
  const controller = new AbortController();
  try {
    const slow = readKnowledgeInWorker(db, [{ mode: "get", sql: "WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x<20000000) SELECT SUM(x) AS total FROM n" }], controller.signal);
    const rejected = assert.rejects(slow, { name: "AbortError" });
    let timerRan = false;
    await new Promise<void>(resolve => setTimeout(() => { timerRan = true; resolve(); }, 50));
    assert.equal(timerRan, true, "the main event loop must not wait for the SQLite scan");
    controller.abort();
    await rejected;
    const [result] = await readKnowledgeInWorker(db, [{ mode: "get", sql: "SELECT value FROM sample" }]) as [{value:number}];
    assert.equal(result.value, 7);
    const [fallback] = await readKnowledgeInWorker(db, [{ mode: "get", sql: "SELECT * FROM missing_table", fallback: { count: 0 } }]);
    assert.deepEqual(fallback, { count: 0 });
  } finally {
    controller.abort();
    db.close();
    // On Windows the cancelled worker can still hold the SQLite file until
    // its native call returns. Keep cleanup bounded and fail if it stays open.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("in-memory reads use the original connection", async () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE sample(value INTEGER); INSERT INTO sample VALUES (9)");
    assert.deepEqual(await readKnowledgeInWorker(db, [{ mode: "all", sql: "SELECT value FROM sample" }]), [[{ value: 9 }]]);
  } finally { db.close(); }
});

test("the worker remains CommonJS when its parent uses --input-type=module", () => {
  const root = mkdtempSync(join(tmpdir(), "knowledge-read-esm-"));
  try {
    const moduleUrl = pathToFileURL(join(process.cwd(), "src/server/knowledge-read-worker.ts")).href;
    const databasePath = join(root, "test.db");
    const script = `import Database from 'better-sqlite3'; import {readKnowledgeInWorker} from ${JSON.stringify(moduleUrl)};
      const db=new Database(${JSON.stringify(databasePath)}); db.exec('CREATE TABLE t(x INTEGER); INSERT INTO t VALUES (7)');
      const [row]=await readKnowledgeInWorker(db,[{mode:'get',sql:'SELECT x FROM t'}]); db.close(); if(row.x!==7) process.exit(1);`;
    const child = spawnSync(process.execPath, ["--import", "tsx/esm", "--input-type=module", "-e", script], { cwd: process.cwd(), encoding: "utf8", timeout: 15000 });
    assert.equal(child.status, 0, child.stderr);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
