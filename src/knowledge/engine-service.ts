import type {KnowledgeStore} from "./store.js";
import {createManagedProviderRegistry} from "./provider-setup.js";
import {KnowledgeEngineManager} from "./engine-manager.js";
import {EngineError} from "./engine-config.js";
import {WeKnoraClient} from "./weknora.js";
import {WeKnoraClientDocumentWriter,WeKnoraIngestor} from "./weknora-ingest.js";
import {MigrationController} from "./migration-control.js";
import {WikiService} from "./wiki.js";
import {EngineWikiService} from "./engine-wiki.js";
import {ActiveWikiService} from "./active-wiki.js";
import {WikiReadConflict} from "./wiki-access.js";
/** Finalizing includes remote summary/Wiki jobs; a two-minute window can time out after successful indexing. */
export function engineReadinessTimeout(value=process.env.KNOWLEDGE_ENGINE_READINESS_TIMEOUT_MS):number {
  if(value===undefined||value.trim()==="")return 600_000;
  const parsed=Number(value);
  if(!Number.isInteger(parsed)||parsed<1_000||parsed>7_200_000)throw new EngineError("engine_readiness_timeout_invalid",400);
  return parsed;
}
const managers=new WeakMap<KnowledgeStore,KnowledgeEngineManager>();
export function getEngineManager(store:KnowledgeStore):KnowledgeEngineManager{
  let manager=managers.get(store);
  if(!manager){manager=new KnowledgeEngineManager({registry:createManagedProviderRegistry(store)});managers.set(store,manager);}
  return manager;
}
export function managedControlPlane(store:KnowledgeStore){
  const manager=getEngineManager(store),runtime=manager.runtime(),control=manager.control();
  if(!runtime){
    // Existing server installations may keep explicit configuration during migration.
    const baseUrl=process.env.WEKNORA_BASE_URL,knowledgeBaseId=process.env.WEKNORA_KNOWLEDGE_BASE_ID;
    if(!baseUrl||!knowledgeBaseId)throw new EngineError("engine_not_installed");
    const client=new WeKnoraClient({baseUrl,secretResolver:async()=>process.env.WEKNORA_API_TOKEN,authMode:process.env.WEKNORA_AUTH_MODE==="jwt"?"jwt":"api_key"});
    return {manager,client,knowledgeBaseId,ingestor:new WeKnoraIngestor(store,new WeKnoraClientDocumentWriter(client,knowledgeBaseId,{readiness:{timeoutMs:engineReadinessTimeout()}}))};
  }
  if(manager.status().phase!=="ready"||!control.knowledgeBaseId)throw new EngineError("engine_not_ready");
  const knowledgeBaseId=control.knowledgeBaseId;
  const binding=control.bindings.find(b=>b.kind==="embedding")!;
  const client=new WeKnoraClient({baseUrl:runtime.baseUrl,secretResolver:async()=>manager.control().apiKey,authMode:"api_key"});
  const modelProvenance={knowledgeBaseId,providerId:binding.providerId,modelId:binding.modelId,dimensions:binding.dimensions!,indexVersion:binding.indexVersion};
  const profile=control.ingestionProfile??"standard",bindingSnapshot=JSON.stringify(binding);
  const synthesisBinding=control.bindings.find(b=>b.kind==="wiki_llm"),synthesisSnapshot=JSON.stringify(synthesisBinding);
  const assertCurrentConfiguration=()=>{
    const current=manager.control(),status=manager.status();
    // Provider edits are persisted in SQLite before initialize updates control.
    // Recheck their live compatibility as well as the captured engine binding.
    if(status.phase!=="ready"||current.phase!=="ready"||current.knowledgeBaseId!==knowledgeBaseId||(current.ingestionProfile??"standard")!==profile||JSON.stringify(current.bindings.find(b=>b.kind==="embedding"))!==bindingSnapshot)throw new EngineError("engine_migration_binding_changed",409);
    // A configured standard-profile synthesis step needs its own frozen model.
    // Keep this write guard out of Product reads and embedding-only bulk work.
    if(profile==="standard"&&(JSON.stringify(current.bindings.find(b=>b.kind==="wiki_llm"))!==synthesisSnapshot||(synthesisBinding&&!status.wikiReady)))throw new EngineError("engine_synthesis_not_ready",409);
  };
  return {manager,client,knowledgeBaseId,ingestor:new WeKnoraIngestor(store,new WeKnoraClientDocumentWriter(client,knowledgeBaseId,{modelProvenance,deferSynthesis:profile==="bulk",assertCurrentConfiguration,readiness:{timeoutMs:engineReadinessTimeout(),...(profile==="bulk"?{pollIntervalMs:250}:{})}}))};
}
function wikiBinding(store: KnowledgeStore) {
  const provider = new MigrationController(store).activeProductProvider();
  const manager = getEngineManager(store);
  const runtime = manager.runtime();
  if (provider !== "relay_local") {
    const { knowledgeBaseId } = managedControlPlane(store);
    return { manager, provider, knowledgeBaseId, endpoint: runtime?.baseUrl ?? process.env.WEKNORA_BASE_URL, managed: !!runtime };
  }
  const knowledgeBaseId = manager.status().phase === "ready" ? manager.control().knowledgeBaseId : undefined;
  return { manager, provider, knowledgeBaseId, endpoint: runtime?.baseUrl, managed: !!runtime };
}

function wikiForBinding(store: KnowledgeStore, binding: ReturnType<typeof wikiBinding>, assertCurrent?: () => void, canProduct?: boolean) {
  const { manager, provider, knowledgeBaseId } = binding;
  const engine = knowledgeBaseId ? new EngineWikiService(store, {
    knowledgeBaseId, assertCurrent, canProduct,
    request: (method, path, body, signal) => manager.request(method, path, body, signal),
  }) : undefined;
  return new ActiveWikiService(store, new WikiService(store), engine, provider !== "relay_local");
}

export function activeWikiService(store: KnowledgeStore): ActiveWikiService {
  return wikiForBinding(store, wikiBinding(store));
}

/** A queued local snapshot and all remote windows must use one Wiki binding. */
export function wikiListService(store: KnowledgeStore, canProduct: boolean) {
  const binding = wikiBinding(store);
  const assertCurrent = () => {
    try {
      const current = wikiBinding(store);
      if (current.provider === binding.provider && current.knowledgeBaseId === binding.knowledgeBaseId &&
          current.endpoint === binding.endpoint && current.managed === binding.managed) return;
    } catch {
      // The engine can become unavailable during reconfiguration.
    }
    throw new WikiReadConflict("Wiki provider changed. Refresh the page.");
  };
  return { service: wikiForBinding(store, binding, assertCurrent, canProduct), assertCurrent };
}
