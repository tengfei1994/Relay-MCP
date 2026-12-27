import { CandidateInsightCompiler } from "./candidate-insight.js";
import { CandidateInsightWorker, type CandidateInsightJob } from "./candidate-worker.js";
import { createCandidateInsightProvider } from "./candidate-provider.js";
import type { KnowledgeStore } from "./store.js";
import { intakeStore, type IntakeAccess } from "./intake-settings.js";
import { assertIntakeJob, scheduleMemory } from "./memory-intake.js";
import { processVision } from "./vision-queue.js";
import { processProjectMemory } from "./memory-consolidation.js";

function compilerForJob(store: KnowledgeStore, job: CandidateInsightJob, guard?:()=>void): CandidateInsightCompiler {
  guard?.();
  return new CandidateInsightCompiler(store,createCandidateInsightProvider(store,job.providerId,guard));
}

/** A separate async consumer lane; no model call runs on capture/ingest handlers. */
export function startCandidateInsightDispatcher(getStore:()=>KnowledgeStore|undefined, options:{intervalMs?:number;onError?:()=>void;intake?:IntakeAccess}={}) {
  let stopping=false,worker:CandidateInsightWorker|undefined,current:KnowledgeStore|undefined,cycle:Promise<void>|undefined;
  let nextScan = 0, vision: Promise<unknown> | undefined;
  let consolidation: Promise<unknown> | undefined;
  const access = options.intake;
  const tick=()=>{
    if(stopping)return;
    const store=getStore();if(!store?.db.open)return;
    if (access && !consolidation) {
      consolidation = processProjectMemory(store,access).catch(()=>options.onError?.()).finally(()=>{consolidation=undefined;});
    }
    if (access && !vision) {
      vision = processVision(store,access).catch(()=>options.onError?.()).finally(()=>{vision=undefined;});
    }
    if (cycle) return;
    if (current!==store) {
      current=store;
      const scoped = access ? intakeStore(store,access) : store;
      worker = new CandidateInsightWorker(scoped,job=>{
        return compilerForJob(scoped,job,access ? ()=>assertIntakeJob(scoped,job,access) : undefined);
      },{allowIntake:!!access});
    }
    if (access && Date.now()>=nextScan) {
      nextScan = Date.now()+60_000;
      try { scheduleMemory(intakeStore(store,access),access); } catch { options.onError?.(); }
    }
    cycle=worker!.runOnce(5).then(()=>undefined).catch(()=>{options.onError?.();}).finally(()=>{cycle=undefined;});
  };
  const timer=setInterval(tick,Math.max(25,Math.min(60_000,options.intervalMs??1000)));
  timer.unref?.();queueMicrotask(tick);
  return {async stop(){stopping=true;clearInterval(timer);await worker?.stop();await Promise.all([cycle,vision,consolidation]);}};
}
