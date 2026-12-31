/** Synthetic scope-contract evidence only. No live database, service or model is used. */
import { knowledgeRouteSources } from "./knowledge-route-sources.js";
import {createHash,randomBytes} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,join,dirname,basename} from 'node:path';
import {createServer,type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {isDeepStrictEqual} from 'node:util';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';

type Row=Record<string,any>;
const check=(value:unknown,code:string)=>{if(!value)throw new Error(code);};
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const arg=process.argv.indexOf('--report');
const reportPath=resolve(arg<0?join('runtime',`scope-contract-${Date.now()}.json`):process.argv[arg+1]);
check(!existsSync(reportPath),'report_exists');
const root=mkdtempSync(join(tmpdir(),'relay-scope-contract-'));
const credentials={dev:'synthetic-dev-'+randomBytes(16).toString('hex'),prod:'synthetic-prod-'+randomBytes(16).toString('hex'),foreign:'synthetic-foreign-'+randomBytes(16).toString('hex')};
const secret='synthetic-engine-'+randomBytes(16).toString('hex'),kb='synthetic-private-kb-'+randomBytes(8).toString('hex');
const queryCanary='PRIVATE_QUERY_'+randomBytes(12).toString('hex'),bodyCanary='PRIVATE_BODY_'+randomBytes(12).toString('hex');
const query='scopefixture '+queryCanary;
const counts={upstream:0,relay:0,mcp:0};let stage='setup',logs='',rogue=false,nonLoopbackRequests=0;
const allowedOrigins=new Set<string>(),originalFetch=globalThis.fetch;
globalThis.fetch=((input,init)=>{const url=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url);if(url.hostname!=='127.0.0.1'||!allowedOrigins.has(url.origin)){nonLoopbackRequests++;throw new Error('fixture_network_blocked');}return originalFetch(input,init);}) as typeof fetch;
const sources:Row[]=[
 {id:'a213',version:'21.3'},{id:'a211',version:'21.1'},{id:'solution-b',solution:'Synthetic Solution B'},
 {id:'inventory',module:'Inventory'},{id:'prod',environment:'prod'},{id:'foreign',projectId:'2'},
 {id:'staged',status:'staged'},{id:'deprecated',status:'deprecated'},{id:'unverified',verified:false},{id:'zh',language:'zh'},
].map(row=>({solution:'Synthetic Solution A',module:'Forms',version:'21.3',projectId:'1',environment:'dev',language:'en',status:'published',verified:true,...row,externalId:'ext-'+row.id,chunkId:'chunk-'+row.id,topicId:['a213','a211'].includes(row.id)?'topic-synthetic-forms':'topic-'+row.id,sourcePath:'synthetic/fixtures/'+row.id+'.md',rawSha256:hash('synthetic raw '+row.id)}));
const sourceByExternal=new Map(sources.map(row=>[row.externalId,row]));
const upstreamRequests:Row[]=[],mcpAudits:Row[]=[];
const sourceFiles=['scripts/knowledge-scope-contract-acceptance.ts','src/knowledge/context-pack.ts','src/knowledge/context-sources.ts','src/knowledge/weknora.ts','src/knowledge/product-backend.ts','src/knowledge/weknora-ingest.ts','src/knowledge/retriever.ts',...knowledgeRouteSources,'src/mcp/tools/knowledge.ts','src/mcp/register-tools.ts'];
const report:Row={schemaVersion:1,status:'running',syntheticSolutionMetadata:true,startedAt:new Date().toISOString(),scenarios:[],counts,sourceHashes:Object.fromEntries(sourceFiles.map(path=>[path,hash(readFileSync(path,'utf8'))])),limits:['Synthetic upstream responses and Solution labels; not real WeKnora ingestion, ranking, model success or semantic quality.','Actual HTTP routes, full MCP registration and SDK transport; synthetic auth hook rather than deployed JWT verification.','Only fresh temporary databases and dynamic loopback ports; no live config or migration changes.','Current facts in the existing domain are project-scoped; this fixture does not invent per-environment Fact metadata.']};
const listen=(server:Server)=>new Promise<string>((yes,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',()=>{const url=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;allowedOrigins.add(url);yes(url);});});
const close=(server:Server)=>new Promise<void>(yes=>{server.closeAllConnections();server.close(()=>yes());});
let app:any,store:any,appDb:any,registry:any,mcpHttp:Server|undefined;const clients:Client[]=[];
const hit=(row:Row)=>({id:row.chunkId,knowledge_id:row.externalId,content:'scopefixture '+bodyCanary,score:0.9,match_reason:'hybrid',metadata:{version:'99.9',solution:'Forged upstream Solution',module:'Forged',topicId:'forged-topic',projectId:'999',environment:'forged'},source_locators:[{type:'text',start:0,end:40}]});
const upstream=createServer(async(req,res)=>{
 counts.upstream++;res.setHeader('content-type','application/json');if(req.headers['x-api-key']!==secret){res.writeHead(401).end('{}');return;}
 if(req.method==='POST'&&req.url==='/api/v1/knowledge-search'){
  let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>32768){res.writeHead(413).end('{}');return;}}
  let body:Row;try{body=JSON.parse(raw);}catch{res.writeHead(400).end('{}');return;}
  const ids=Array.isArray(body.knowledge_ids)?body.knowledge_ids:[];
  upstreamRequests.push({ids:[...ids].sort(),noKnowledgeBaseScope:!body.knowledge_base_id&&!body.knowledge_base_ids,credentialValid:true});
  const rows=ids.map((id:string)=>sourceByExternal.get(id)).filter(Boolean) as Row[];
  res.end(JSON.stringify({success:true,data:[...rows.map(hit),...(rogue?[hit(sourceByExternal.get('ext-foreign')!)]:[])]}));return;
 }
 const path=(req.url??'').split('?')[0];
 if(req.method==='GET'&&path===`/api/v1/knowledge-bases/${encodeURIComponent(kb)}`){res.end(JSON.stringify({success:true,data:{id:kb}}));return;}
 const chunkMatch=path.match(/^\/api\/v1\/chunks\/by-id\/([^/]+)$/);
 if(req.method==='GET'&&chunkMatch){const source=sources.find(row=>row.chunkId===decodeURIComponent(chunkMatch[1]));if(source){res.end(JSON.stringify({success:true,data:{...hit(source),is_enabled:true,index_status:'ready'}}));return;}}
 const download=path.match(/^\/api\/v1\/knowledge\/([^/]+)\/download$/);
 if(req.method==='GET'&&download&&sourceByExternal.has(decodeURIComponent(download[1]))){res.setHeader('content-type','application/octet-stream');res.end('scopefixture '+bodyCanary);return;}
 const docId=decodeURIComponent(path.split('/').at(-1)??''),source=sourceByExternal.get(docId);
 if(req.method==='GET'&&source&&path.startsWith('/api/v1/knowledge/')){res.end(JSON.stringify({success:true,data:{id:docId,title:'Synthetic '+source.id,parse_status:'completed'}}));return;}
 if(req.method==='GET'&&source&&path.startsWith('/api/v1/chunks/')){res.end(JSON.stringify({success:true,data:[{...hit(source),chunk_type:'text',chunk_index:0,is_enabled:true}],total:1,page:1,page_size:100}));return;}
 res.writeHead(404).end('{}');
});
try{
 const upstreamUrl=await listen(upstream);
 Object.assign(process.env,{DB_PATH:join(root,'app.db'),KNOWLEDGE_DB_PATH:join(root,'knowledge.db'),KNOWLEDGE_ENGINE_HOME:join(root,'absent-engine'),RELAY_STATE_ROOT:join(root,'state'),WORKSPACE_ROOT:join(root,'workspace'),KNOWLEDGE_EVIDENCE_ROOT:join(root,'evidence'),KNOWLEDGE_CASEBOOK_ROOT:join(root,'casebook'),DOTENV_CONFIG_PATH:join(root,'absent.env'),WEKNORA_BASE_URL:upstreamUrl,WEKNORA_KNOWLEDGE_BASE_ID:kb,WEKNORA_API_TOKEN:secret,WEKNORA_AUTH_MODE:'api_key'});
 const [{default:Fastify},{default:express},{db,runMigrations},{users,projects},{knowledgeRoutes},{getKnowledgeStore},{KnowledgeRepository},{EvidenceStore},{ConfirmedMemoryService},{registerToolsForUser},{ProjectRegistry},{safeRequestLogSerializers,safeRequestLogHooks},{sanitizeToolAuditArguments}]=await Promise.all([
  import('fastify'),import('express'),import('../src/server/db/index.js'),import('../src/server/db/schema.js'),import('../src/server/routes/knowledge.js'),import('../src/server/knowledge-context.js'),import('../src/knowledge/repository.js'),import('../src/knowledge/evidence-store.js'),import('../src/knowledge/confirmed-memory.js'),import('../src/mcp/register-tools.js'),import('../src/mcp/project-registry.js'),import('../src/server/request-log.js'),import('../src/shared/retrieval-audit.js')]);
 appDb=(db as any).session.client;runMigrations();db.insert(users).values([{id:7,username:'scope-owner',passwordHash:'unused',knowledgeEnabled:true},{id:10,username:'scope-foreign',passwordHash:'unused',knowledgeEnabled:false}]).run();db.insert(projects).values([{id:1,userId:7,name:'Scope fixture',workspacePath:root},{id:2,userId:10,name:'Foreign fixture',workspacePath:root}]).run();
 store=getKnowledgeStore();store.grantAcl('1',7,true);store.grantAcl('2',10);registry=new ProjectRegistry();const now=new Date().toISOString();
 const repo=new KnowledgeRepository(store),base={title:'scopefixture memory',body:'scopefixture '+bodyCanary,lifecycle:'approved',projectId:'1',environment:'dev',sampleManagerVersion:'21.3',solution:'Synthetic Solution A',module:'Forms',createdAt:now,updatedAt:now};
 repo.saveCase({...base,id:'case-confirmed',kind:'case',locator:'fixture:case'} as any);repo.savePattern({...base,id:'pattern-confirmed',kind:'pattern',locator:'fixture:pattern'} as any);repo.savePlaybook({...base,id:'playbook-confirmed',kind:'playbook',locator:'fixture:playbook'} as any);
 repo.saveCandidate({...base,id:'candidate-draft',kind:'candidate',lifecycle:'draft',locator:'fixture:candidate'} as any);repo.saveCase({...base,id:'case-draft',kind:'case',lifecycle:'draft',locator:'fixture:draft'} as any);repo.saveCase({...base,id:'case-deprecated',kind:'case',lifecycle:'deprecated',locator:'fixture:deprecated'} as any);repo.saveCase({...base,id:'case-foreign',kind:'case',projectId:'2',locator:'fixture:foreign'} as any);
 repo.saveFact({id:'fact-current',userId:7,projectId:'1',text:'scopefixture project fact '+bodyCanary,tags:['fixture'],locator:'fixture:fact',status:'resolved',createdAt:now} as any);
 const memoryEvidence=new EvidenceStore(store,process.env.KNOWLEDGE_EVIDENCE_ROOT!).put({content:Buffer.from('scopefixture '+bodyCanary),mimeType:'text/plain',sourceKind:'log',projectId:'1',environment:'dev',locator:'fixture:memory'});
 const memories=new ConfirmedMemoryService(store);
 memories.save({id:'memory-case-confirmed',type:'Case',title:'scopefixture Case',statement:'scopefixture confirmed case '+bodyCanary,details:{symptoms:'scopefixture symptom',rootCause:'scopefixture cause',resolution:'scopefixture resolution',verification:'scopefixture verified'},scope:{projectId:'1',environment:'dev',scopeType:'environment',scopeKey:'dev',visibility:'project'},evidenceRefs:[memoryEvidence.id],source:{kind:'manual',locator:'fixture:case'},confirmedBy:7,confirmedAt:now,audit:{action:'manual',reason:'scope fixture'}});
 memories.save({id:'memory-pattern-confirmed',type:'Pattern',title:'scopefixture Pattern',statement:'scopefixture confirmed pattern '+bodyCanary,details:{statement:'scopefixture pattern',applicability:'Forms',signals:['scopefixture signal'],exceptions:[]},scope:{projectId:'1',environment:'dev',scopeType:'environment',scopeKey:'dev',visibility:'project'},evidenceRefs:[memoryEvidence.id],source:{kind:'manual',locator:'fixture:pattern'},confirmedBy:7,confirmedAt:now,audit:{action:'manual',reason:'scope fixture'}});
 store.upsertDocument({...base,id:'stale-local-product',kind:'product_document',locator:'fixture:stale-local'});
 const sql=`INSERT INTO knowledge_weknora_documents(id,external_document_id,external_knowledge_base_id,external_chunk_ids_json,title,normalized_content_sha256,raw_sha256,parser_version,product_version,source_path,project_id,environment,language,status,idempotency_key,created_at,updated_at,upstream_verified_at,upstream_parse_status,solution,module,topic_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;
 for(const row of sources)store.db.prepare(sql).run('mapping-'+row.id,row.externalId,kb,JSON.stringify([row.chunkId]),'Synthetic '+row.id,hash('scopefixture '+bodyCanary),row.rawSha256,'synthetic-scope-1',row.version,row.sourcePath,row.projectId,row.environment,row.language,row.status,'scope-'+row.id,now,now,row.verified?now:null,row.verified?'completed':'processing',row.solution,row.module,row.topicId);
 for(const row of sources)store.db.prepare('INSERT INTO knowledge_product_classifications(document_id,classification,updated_at) VALUES (?,?,?)').run('mapping-'+row.id,row.id==='foreign'?'project':'product',now);
 store.db.prepare("INSERT INTO knowledge_integration_settings(key,value,updated_at) VALUES('product_provider','weknora',?)").run(now);
 const frozen=()=>hash(JSON.stringify({sources:store.db.prepare('SELECT * FROM knowledge_weknora_documents ORDER BY id').all(),settings:store.db.prepare('SELECT * FROM knowledge_integration_settings ORDER BY key').all()}));const fixtureFreeze=frozen();
 const actorFor=(credential:unknown)=>credential==='Bearer '+credentials.dev||credential==='Bearer '+credentials.prod?7:credential==='Bearer '+credentials.foreign?10:undefined;
 app=Fastify({logger:{stream:{write(line:string){logs+=line;}},serializers:safeRequestLogSerializers,hooks:safeRequestLogHooks}});app.addHook('onRequest',async()=>{counts.relay++;});app.decorate('authenticate',async(req:any,reply:any)=>{const id=actorFor(req.headers.authorization);if(!id)return reply.code(401).send({error:'Unauthorized'});req.user={id,isAdmin:false};});await app.register(knowledgeRoutes);const relayUrl=await app.listen({host:'127.0.0.1',port:0});allowedOrigins.add(relayUrl);
 const mcpApp=express();mcpApp.use(express.json());mcpApp.post('/mcp',async(req,res)=>{counts.mcp++;const actor=actorFor(req.headers.authorization);if(!actor){res.status(401).json({error:'Unauthorized'});return;}if(req.body?.method==='tools/call')mcpAudits.push({tool:req.body.params.name,arguments:sanitizeToolAuditArguments(req.body.params.name,req.body.params.arguments)});const server=new McpServer({name:'scope-contract-fixture',version:'1.0.0'});registerToolsForUser({id:actor,username:actor===7?'scope-owner':'scope-foreign',defaultProject:actor===7?'Scope fixture':'Foreign fixture',defaultProjectId:actor===7?1:2,defaultEnvironment:req.headers.authorization==='Bearer '+credentials.prod?'prod':'dev',allowAllProjects:false},{server,registry,knowledge:store});const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined});try{await server.connect(transport);await transport.handleRequest(req,res,req.body);}catch{if(!res.headersSent)res.status(500).json({error:'Fixture transport failure'});}finally{await server.close();await transport.close();}});mcpApp.all('/mcp',(_req,res)=>{counts.mcp++;res.status(405).end();});mcpHttp=createServer(mcpApp);const mcpUrl=await listen(mcpHttp);
 const connect=async(token:string)=>{const client=new Client({name:'synthetic-scope-contract',version:'1.0.0'});await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl+'/mcp'),{requestInit:{headers:{authorization:'Bearer '+token}}}));clients.push(client);return client;};
 const owner=await connect(credentials.dev),prod=await connect(credentials.prod),foreign=await connect(credentials.foreign);
 const http=async(path:string,token=credentials.dev,body?:Row)=>{const response=await fetch(relayUrl+path,{method:body?'POST':'GET',headers:{authorization:'Bearer '+token,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});return {status:response.status,value:await response.json() as Row};};
 const call=async(client:Client,name:string,args:Row)=>{const result:any=await client.callTool({name,arguments:args},undefined,{timeout:15000});const text=result.content?.filter((x:any)=>x.type==='text').map((x:any)=>x.text).join('\n')??'';return {isError:result.isError===true,value:result.isError?undefined:JSON.parse(text),text};};
 const safeResponse=(value:unknown)=>{const raw=JSON.stringify(value);for(const privateValue of [secret,kb,upstreamUrl,...Object.values(credentials)])check(!raw.includes(privateValue),'internal_engine_detail_exposed');};
 stage='catalog';
 const catalog=(await owner.listTools()).tools,baseline=JSON.parse(readFileSync('tests/fixtures/mcp-tools-baseline.json','utf8'));
 const normal=(row:any)=>({name:row.name,description:row.description,inputSchema:row.inputSchema,annotations:row.annotations??null,execution:row.execution??null});
 check(catalog.length===91&&isDeepStrictEqual(catalog.map(normal).sort((a,b)=>a.name.localeCompare(b.name)),baseline.tools.map(normal).sort((a:any,b:any)=>a.name.localeCompare(b.name))),'catalog_changed');
 const expectedTools=['knowledge_search','knowledge_get','memory_search','knowledge_confirmed_memory_get','memory_capture'];
 check(expectedTools.every(name=>catalog.some((tool:any)=>tool.name===name))&&!catalog.some((tool:any)=>tool.name.startsWith('knowledge_work_session_')||tool.name==='context_search'),'knowledge_catalog_changed');
 report.catalog={tools:catalog.length,knowledgeTools:expectedTools,matchesBaseline:true};
 const common={query,productVersion:'21.3',solution:'Synthetic Solution A',module:'Forms',language:'en',limit:100};
 const ledgerFields=['provider','documentId','chunkId','version','citation','score','retrievalRunId','sourceSha256','solution','module','language'];
 const validate=(value:Row,ids:string[])=>{
  safeResponse(value);check(Array.isArray(value.references)&&!value.contextPack,'product_search_mixed_content');
  const actual=value.references.map((row:Row)=>row.externalDocumentId).sort();check(isDeepStrictEqual(actual,[...ids].sort()),'reference_scope_mismatch');
  for(const ref of value.references){const source=sourceByExternal.get(ref.externalDocumentId)!;check(ledgerFields.every(key=>ref[key]!==undefined),'reference_contract_field_missing');
   check(ref.documentId==='mapping-'+source.id&&ref.chunkId===source.chunkId&&ref.version===source.version&&ref.solution===source.solution&&ref.module===source.module&&ref.language===source.language&&ref.sourceSha256===source.rawSha256,'relay_source_metadata_mismatch');
   check(ref.title==='Synthetic '+source.id&&ref.snippet==='scopefixture '+bodyCanary&&ref.citation.documentId===ref.documentId&&ref.citation.chunkId===ref.chunkId,'citation_or_chunk_mismatch');
  }
 };
 const run=async(name:string,override:Row,expected:string[],client=owner,credential=credentials.dev)=>{
  stage=name;const input={...common,...override},before=upstreamRequests.length;
  const a=await http('/api/knowledge/search',credential,input),b=await call(client,'knowledge_search',input);
  check(a.status===200&&!b.isError,'scope_transport_failed');validate(a.value,expected);validate(b.value,expected);
  const observed=upstreamRequests.slice(before);check(observed.length===(expected.length?2:0),'scope_request_count_mismatch');
  check(observed.every(row=>isDeepStrictEqual(row.ids,[...expected].sort())&&row.noKnowledgeBaseScope),'upstream_allowlist_mismatch');
  report.scenarios.push({name,status:'passed',expectedIds:expected,httpStatus:a.status,mcpIsError:b.isError,upstreamRequests:observed.length});
 };
 await run('positive_solution_a',{},['ext-a213','ext-prod']);
 await run('positive_solution_b',{solution:'Synthetic Solution B'},['ext-solution-b']);
 await run('positive_21_1',{productVersion:'21.1'},['ext-a211']);
 await run('positive_module',{module:'Inventory'},['ext-inventory']);
 await run('positive_language',{language:'zh'},['ext-zh']);
 await run('absent_solution',{solution:'Synthetic absent'},[]);
 await run('absent_version',{productVersion:'999.9'},[]);
 await run('absent_module',{module:'Absent'},[]);
 await run('multiple_versions',{productVersion:undefined},['ext-a213','ext-a211','ext-prod']);
 await run('independent_of_project_environment',{},['ext-a213','ext-prod'],prod,credentials.prod);
 stage='memory';const memory=await call(owner,'memory_search',{scope:'project',projectId:'1',query:'scopefixture'});
 check(!memory.isError&&isDeepStrictEqual(memory.value.results.map((x:Row)=>x.type).sort(),['Case','Pattern']),'confirmed_memory_partition_invalid');
 check(!JSON.stringify(memory.value).includes('candidate-draft')&&!JSON.stringify(memory.value).includes('fact-current'),'unconfirmed_memory_leak');
 report.memory={confirmedKinds:memory.value.results.map((x:Row)=>x.type).sort(),candidateAndFactExcluded:true};
 report.scenarios.push({name:'confirmed_memory_separate',status:'passed'});
 stage='rogue_reference';rogue=true;const rogueHttp=await http('/api/knowledge/search',credentials.dev,common),rogueMcp=await call(owner,'knowledge_search',common);rogue=false;
 if(rogueHttp.status===200&&!rogueMcp.isError){validate(rogueHttp.value,['ext-a213','ext-prod']);validate(rogueMcp.value,['ext-a213','ext-prod']);}
 else check(rogueHttp.status===503&&rogueMcp.isError,'rogue_reference_not_rejected');
 report.scenarios.push({name:'rogue_reference_excluded',status:'passed'});
 stage='hidden_sources';for(const id of ['staged','deprecated','unverified','foreign']){const before=counts.upstream;const a=await http('/api/knowledge/product-documents/mapping-'+id),b=await call(owner,'knowledge_get',{documentId:'mapping-'+id});check([403,404].includes(a.status)&&b.isError&&before===counts.upstream,'hidden_source_read_allowed');report.scenarios.push({name:id+'_read_denied',status:'passed',httpStatus:a.status,mcpIsError:b.isError,upstreamRequests:0});}
 stage='source_read';const a=await http('/api/knowledge/product-documents/mapping-a213?chunkId=chunk-a213'),b=await call(owner,'knowledge_get',{documentId:'mapping-a213',chunkId:'chunk-a213'});
 check(a.status===200&&!b.isError,'published_source_read_failed');for(const value of [a.value.document,b.value]){safeResponse(value);check(value.body==='scopefixture '+bodyCanary&&value.citations[0].chunkId==='chunk-a213','source_read_citation_invalid');}
 report.scenarios.push({name:'published_source_read',status:'passed',httpStatus:a.status,mcpIsError:b.isError});
 stage='foreign_actor';const before=counts.upstream,deniedHttp=await http('/api/knowledge/search',credentials.foreign,common),deniedMcp=await call(foreign,'knowledge_search',common);
 check(deniedHttp.status===403&&deniedMcp.isError&&before===counts.upstream,'foreign_actor_reached_upstream');report.scenarios.push({name:'foreign_actor_denied',status:'passed',httpStatus:deniedHttp.status,mcpIsError:true,upstreamRequests:0});
 stage='privacy';const rows=store.db.prepare('SELECT query,results_json FROM knowledge_retrieval_runs').all(),audits=store.db.prepare('SELECT details_json FROM knowledge_audit').all();const telemetry=JSON.stringify({rows,audits,logs,mcpAudits});for(const value of [queryCanary,bodyCanary,secret,...Object.values(credentials)])for(const encoded of [value,encodeURIComponent(value),JSON.stringify(value).slice(1,-1)])check(!telemetry.includes(encoded),'privacy_canary_leaked');check(frozen()===fixtureFreeze,'fixture_source_or_config_mutated');report.referenceContract={fields:ledgerFields,metadataAuthority:'Relay mapping overrides deliberately forged upstream metadata',citation:'sourcePath plus verified text offset',internalEngineDetailsExposed:false};report.privacy={canaryMatches:0,retrievalRows:rows.length,auditRows:audits.length,mcpToolAudits:mcpAudits.length,logBytes:Buffer.byteLength(logs),telemetrySha256:hash(telemetry)};
 report.modelCalls=store.db.prepare('SELECT COUNT(*) n FROM knowledge_provider_admissions').get().n;report.providersConfigured=store.db.prepare('SELECT COUNT(*) n FROM knowledge_provider_configs').get().n;report.nonLoopbackRequests=nonLoopbackRequests;report.activeJobs=store.db.prepare("SELECT COUNT(*) n FROM knowledge_ingest_jobs WHERE status IN ('queued','running')").get().n;check(report.modelCalls===0&&report.providersConfigured===0&&nonLoopbackRequests===0&&report.activeJobs===0,'unexpected_model_or_network_activity');report.fixtureFreezeSha256=fixtureFreeze;report.sourceMetadata=sources;report.upstreamRequests=upstreamRequests;report.status='passed_synthetic_scope_contract';
}catch(error){report.status='failed';report.failure={stage,code:error instanceof Error&&/^[a-z0-9_]+$/.test(error.message)?error.message:'fixture_error',type:error instanceof Error?error.name:'unknown',frames:error instanceof Error?error.stack?.split('\n').slice(1,3):[]};process.exitCode=1;
}finally{
 await Promise.allSettled(clients.map(client=>client.close()));if(mcpHttp)await close(mcpHttp);if(app)await app.close();await close(upstream);registry?.close();store?.close();appDb?.close();globalThis.fetch=originalFetch;
 check(dirname(resolve(root))===resolve(tmpdir())&&basename(root).startsWith('relay-scope-contract-'),'cleanup_path_invalid');rmSync(root,{recursive:true,force:true});report.completedAt=new Date().toISOString();mkdirSync(dirname(reportPath),{recursive:true});writeFileSync(reportPath,JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});console.log(JSON.stringify({status:report.status,reportPath,scenarios:report.scenarios.length,counts,failure:report.failure}));
}
