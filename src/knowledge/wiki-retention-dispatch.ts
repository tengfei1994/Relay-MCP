import { fork } from "node:child_process";
import { setPriority } from "node:os";
import { fileURLToPath } from "node:url";
import type { KnowledgeStore } from "./store.js";
import { dueWikiRetention, wikiRetentionPolicy, type RetentionPolicy, type previewWikiRetention, type prepareRetentionLinks } from "./wiki-retention.js";

type Preview = Pick<RetentionPolicy,"scope"|"rules">;
export type RetentionRequest = {file:string} & ({mode:"index"} | ({mode:"preview"} & Preview) |
  ({mode:"run"} & Pick<RetentionPolicy,"scope"|"version"|"nextRun">));
type Results = {
  preview: ReturnType<typeof previewWikiRetention> | {needsIndex:true};
  index: ReturnType<typeof prepareRetentionLinks>;
  run: true;
};

// Keep both scans and compression off the Web process, including manual
// previews. Permit just one child per DB per server instance.
const active = new Set<string>();
export class RetentionWorkerError extends Error {
  constructor(readonly mode: RetentionRequest["mode"], readonly reason: string, readonly exitCode: number | null) {
    super(`Wiki retention worker failed (${mode}, ${reason}, exit ${exitCode})`);
  }
}

export function retentionDiagnostic(error: unknown) {
  return error instanceof RetentionWorkerError
    ? {mode:error.mode, reason:error.reason, exitCode:error.exitCode}
    : {reason:"unavailable"};
}

function dispatch<T extends RetentionRequest>(request:T) {
  type Report = Results[T["mode"]];
  if (active.has(request.file)) return Promise.reject(Error("Wiki retention busy"));
  active.add(request.file);
  return new Promise<Report>((resolve,reject) => {
    const source = import.meta.url.endsWith(".ts");
    const child = fork(fileURLToPath(new URL(source ? "./wiki-retention-process.ts" : "./wiki-retention-process.js",import.meta.url)),[],{
      execArgv:["--max-old-space-size=256",...(source ? ["--import","tsx"] : [])],
      stdio:["ignore","ignore","ignore","ipc"],
    });
    if (child.pid) { try { setPriority(child.pid,10); } catch { /* best effort */ } }
    let failure: string | undefined;
    const timer = setTimeout(()=>{ failure = "timeout"; child.kill("SIGKILL"); },120_000);
    let result: Report | undefined;
    child.once("message", message=>{
      const report = message as {result?:Report; failure?:unknown};
      if (report.failure === "archive" || report.failure === "database" || report.failure === "processing") {
        failure ??= report.failure;
      }
      result=report.result;
    });
    child.once("error",()=>{ failure ??= child.pid ? "ipc" : "startup"; child.kill(); });
    child.once("close",code=>{
      clearTimeout(timer);
      if (code===0 && result && !failure) resolve(result);
      else reject(new RetentionWorkerError(request.mode, failure ?? "exit", code));
    });
    child.send(request,error=>{ if (error) { failure ??= child.pid ? "ipc" : "startup"; child.kill(); } });
  }).finally(()=>active.delete(request.file));
}

export function wikiRetentionPreview(store: KnowledgeStore, input: Preview) {
  return dispatch({file:store.db.name,mode:"preview",scope:input.scope,rules:input.rules});
}

export function prepareWikiRetentionIndex(store:KnowledgeStore) {
  return dispatch({file:store.db.name,mode:"index"});
}

export async function dispatchDueWikiRetention(store: KnowledgeStore) {
  if (!store.db.open || active.has(store.db.name)) return;
  const scope = dueWikiRetention(store);
  if (!scope) return;
  const {version,nextRun,enabled} = wikiRetentionPolicy(store,scope);
  if (!enabled || !nextRun || nextRun>new Date().toISOString()) return;
  try {
    await dispatch({file:store.db.name,mode:"run",scope,version,nextRun});
  } catch (error) {
    // Covers spawn failures, timeouts and OOMs as well as normal errors.
    // Never postpone another worker's run or a newly configured policy.
    if (store.db.open) store.db.prepare(`UPDATE knowledge_wiki_retention
      SET last_result_json=?,last_run_at=?,next_run_at=?
      WHERE project_id=? AND environment=? AND enabled=1 AND version=? AND next_run_at=?`)
      .run(JSON.stringify({status:"failed",drafts:0,revisions:0,jobs:0}),new Date().toISOString(),
        new Date(Date.now()+900_000).toISOString(),scope.projectId??"",scope.environment??"",version,nextRun);
    throw error;
  }
}

export function startWikiRetention(store: KnowledgeStore, onError: (error: unknown) => void, intervalMs=60_000) {
  let running: Promise<void> | undefined;
  const timer = setInterval(()=>{
    if (!running) running = dispatchDueWikiRetention(store).catch(onError).finally(()=>{running=undefined;});
  },intervalMs);
  timer.unref();
  return async () => { clearInterval(timer); await running; };
}
