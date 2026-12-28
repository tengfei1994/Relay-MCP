import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import type Database from "better-sqlite3";
import type { WikiRead, WikiRepair, WikiSnapshot } from "./wiki-read.js";
import type { WikiOutlineIndex } from "../knowledge/wiki.js";
import type { WikiAccessSnapshot } from "../knowledge/wiki-access.js";

/** Only server-created, parameterized read statements may be sent to this worker. */
export interface KnowledgeReadStatement {
  sql: string;
  params?: unknown[];
  mode: "get" | "all";
  fallback?: unknown;
}

const resolve = createRequire(import.meta.url).resolve;
const sqliteModule = resolve("better-sqlite3");
const source = import.meta.url.endsWith(".ts");
const wikiModule = new URL(source ? "./wiki-read.ts" : "./wiki-read.js", import.meta.url).href;
// The last reader can terminate a planner up to the atomic handoff to
// persistence. Once writing, let the worker roll the transaction back.
const planning = 0, writing = 1, cancelled = 2;
const workerSource = `
  const { parentPort, workerData } = require('node:worker_threads');
  const Database = require(workerData.sqliteModule);
  (async () => {
  let db;
  try {
    let wiki;
    if (!Array.isArray(workerData.statements)) {
      if (workerData.tsx) require(workerData.tsx).register();
      wiki = await import(workerData.wikiModule);
    }
    let results;
    if (wiki && workerData.statements.kind === 'directoryRepair' && workerData.phase) {
      const check = () => {
        if (Atomics.load(workerData.phase, 0) === ${cancelled}) throw new Error('Directory repair cancelled');
      };
      check();
      // Keep the five-second contention budget but let an abandoned repair
      // release its slot between short lock attempts.
      db = new Database(workerData.path, { fileMustExist: true, timeout: 75 });
      db.pragma('foreign_keys = ON');
      db.pragma('recursive_triggers = ON');
      const deadline = performance.now() + 5000;
      let apply;
      for (;;) {
        check();
        try {
          // Reuse the same plan while waiting for SQLite's writer lock.
          // apply() checks the epoch again under the lock.
          if (!apply) {
            apply = wiki.prepareWikiDirectoryRepair(db, workerData.statements, check);
            Atomics.compareExchange(workerData.phase, 0, ${planning}, ${writing});
            check();
          }
          results = [apply()];
          break;
        } catch (error) {
          if (error.code !== 'SQLITE_BUSY' || db.inTransaction) throw error;
          if (performance.now() >= deadline) { results = [false]; break; }
        }
      }
    } else {
      db = new Database(workerData.path, { readonly: true, fileMustExist: true, timeout: 5000 });
      db.pragma('query_only = ON');
      results = db.transaction(() => wiki ? [wiki.readWikiSnapshot(db, workerData.statements)] : workerData.statements.map(statement => {
        try { return db.prepare(statement.sql)[statement.mode](...(statement.params || [])); }
        catch (error) { if ('fallback' in statement) return statement.fallback; throw error; }
      }))();
    }
    db.close();
    parentPort.postMessage({ ok: true, results });
  } catch (error) {
    parentPort.postMessage({ ok: false, message: String(error.message || error) });
  } finally { if (db?.open) db.close(); }
  })();
`;

interface Job {
  path: string;
  statements: KnowledgeReadStatement[] | WikiRead | WikiRepair;
  signal?: AbortSignal;
  resolve: (value: unknown[]) => void;
  reject: (reason: Error) => void;
  abort?: () => void;
}

// Limit concurrent scans so navigation or repeated refreshes cannot start an
// unbounded number of SQLite readers on a large database.
const maxWorkers = 2;
const queue: Job[] = [];
let active = 0;
let repairing = false;

function isRepair(job: Job): boolean {
  return !Array.isArray(job.statements) && job.statements.kind === "directoryRepair";
}

function aborted(): Error { return Object.assign(new Error("Knowledge read cancelled"), { name: "AbortError" }); }

function startNext(): void {
  while (active < maxWorkers && queue.length) {
    // SQLite has one writer. Let reads pass a waiting repair while another
    // writer owns a slot. A disconnected writer keeps it until rollback.
    const index = repairing ? queue.findIndex(candidate => !isRepair(candidate)) : 0;
    if (index < 0) return;
    const [job] = queue.splice(index, 1);
    if (job.signal?.aborted) { job.signal.removeEventListener("abort", job.abort!); job.reject(aborted()); continue; }
    job.signal?.removeEventListener("abort", job.abort!);
    active++;
    let worker: Worker;
    const phase = isRepair(job)
      ? new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)) : undefined;
    // The worker uses plain CommonJS and needs no loader flags. Inheriting
    // --input-type=module breaks require on Node 20; some parent flags are not
    // even permitted in worker execArgv.
    try {
      const tsx = source && !Array.isArray(job.statements) ? resolve("tsx/esm/api") : undefined;
      worker = new Worker(workerSource, { eval: true, execArgv: [], workerData: { sqliteModule, wikiModule, tsx, phase, path: job.path, statements: job.statements } });
    }
    catch (error) { active--; job.reject(error instanceof Error ? error : new Error("Knowledge read worker could not start")); continue; }
    if (phase) repairing = true;
    let settled = false;
    const finish = (error?: Error, value?: unknown[]) => {
      if (settled) return;
      settled = true;
      job.signal?.removeEventListener("abort", job.abort!);
      if (error) job.reject(error); else job.resolve(value!);
    };
    job.abort = () => {
      // Let a writer unwind and roll back instead of terminating inside SQLite.
      if (!phase || Atomics.exchange(phase, 0, cancelled) === planning) void worker.terminate();
      finish(aborted());
    };
    job.signal?.addEventListener("abort", job.abort, { once: true });
    worker.once("message", (message: { ok: boolean; results?: unknown[]; message?: string }) => {
      if (message.ok) finish(undefined, message.results);
      else finish(new Error(message.message ?? "Knowledge read failed"));
    });
    worker.once("error", error => finish(error));
    worker.once("exit", code => {
      if (!settled) finish(new Error(`Knowledge read worker exited (${code})`));
      active--;
      if (phase) repairing = false;
      startNext();
    });
  }
}

// Only IDs, counts and ordering survive a request. Never cache article bodies,
// credentials or an unchecked HTTP response. Bound the LRU per open database.
type Outline = { access: WikiAccessSnapshot; index: WikiOutlineIndex };
const outlines = new WeakMap<Database.Database, Map<string, Outline>>();

export async function readKnowledgeInWorker(db: Database.Database, statements: KnowledgeReadStatement[] | WikiRead, signal?: AbortSignal): Promise<unknown[]> {
  if (Array.isArray(statements) || statements.kind !== "navigation" || db.memory)
    return enqueue(db, statements, signal);
  const {input, canProduct} = statements;
  const {actorId, projectId, environment, isAdmin, productVersion, status, topicId, topicGroupId, solution, module, search} = input;
  // Search queries can contain sensitive text and are typically single use.
  if (search || input.visiblePageIds) return enqueue(db, {kind:"navigation",input,canProduct}, signal);
  const key = JSON.stringify([actorId,isAdmin,canProduct,projectId,environment,productVersion,status,topicId,topicGroupId,solution,module]);
  const path = (input.path ?? "").split(/[\\/]+/).map(part => part.trim()).filter(Boolean).join("/");
  const cache = outlines.get(db) ?? new Map<string, Outline>();
  outlines.set(db, cache);
  const entry = cache.get(key);
  const level = entry?.index.get(path);
  const [result] = await enqueue(db, {
    kind:"navigation",input,canProduct,buildIndex:true,
    cached: entry && level ? {access:entry.access,level} : undefined,
  },signal) as [WikiSnapshot];
  if ("navigation" in result) {
    const updated = result.index ? {index:result.index, access:result.access}
      : level && entry?.access.epoch === result.access.epoch ? entry : undefined;
    if (updated) {
      cache.delete(key);
      cache.set(key,updated);
      if (cache.size > 4) cache.delete(cache.keys().next().value!);
    } else if (cache.get(key) === entry) cache.delete(key);
    return [{access:result.access, navigation:result.navigation}];
  }
  return [result];
}

interface PendingRepair {
  controller: AbortController;
  waiters: Set<(error?: Error) => void>;
}
const repairs = new Map<string, PendingRepair>();

export function repairWikiDirectoryInWorker(db: Database.Database, repair: WikiRepair, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(aborted());
  if (db.memory) return enqueue(db, repair, signal).then(() => {});
  const key = JSON.stringify([db.name, repair.scope.projectId?.trim() ?? "", repair.scope.environment?.trim() ?? "", repair.directoryEpoch]);
  const existing = repairs.get(key);
  const pending: PendingRepair = existing ?? { controller: new AbortController(), waiters: new Set() };
  if (!existing) {
    repairs.set(key, pending);
    const settle = (error?: Error) => {
      if (repairs.get(key) === pending) repairs.delete(key);
      for (const finish of pending.waiters) finish(error);
    };
    void enqueue(db, repair, pending.controller.signal).then(() => settle(), settle);
  }
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      signal.removeEventListener("abort", cancel);
      pending.waiters.delete(finish);
      if (error) reject(error); else resolve();
    };
    const cancel = () => {
      finish(aborted());
      if (!pending.waiters.size) {
        repairs.delete(key);
        pending.controller.abort();
      }
    };
    pending.waiters.add(finish);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

function enqueue(db: Database.Database, statements: Job["statements"], signal?: AbortSignal): Promise<unknown[]> {
  if (signal?.aborted) return Promise.reject(aborted());
  // In-memory databases are connection-local; a second connection cannot see
  // them. This path is useful for small tests and preserves their semantics.
  if (db.memory) {
    if (!Array.isArray(statements)) return import("./wiki-read.js").then(({ readWikiSnapshot, prepareWikiDirectoryRepair }) => {
      if (signal?.aborted) throw aborted();
      if (statements.kind === "directoryRepair") return [prepareWikiDirectoryRepair(db, statements, () => signal?.throwIfAborted())()];
      return db.transaction(() => [readWikiSnapshot(db, statements)])();
    });
    try {
      return Promise.resolve(db.transaction(() => statements.map(statement => {
        try { return db.prepare(statement.sql)[statement.mode](...(statement.params ?? [])); }
        catch (error) { if ("fallback" in statement) return statement.fallback; throw error; }
      }))());
    } catch (error) { return Promise.reject(error); }
  }
  return new Promise((resolve, reject) => {
    const job: Job = { path: db.name, statements, signal, resolve, reject };
    job.abort = () => {
      const index = queue.indexOf(job);
      if (index >= 0) queue.splice(index, 1);
      signal?.removeEventListener("abort", job.abort!);
      reject(aborted());
    };
    signal?.addEventListener("abort", job.abort, { once: true });
    queue.push(job);
    // Replace the queued abort handler when the job starts.
    startNext();
  });
}
