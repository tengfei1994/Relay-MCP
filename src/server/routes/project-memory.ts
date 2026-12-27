import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { KnowledgeStore } from "../../knowledge/store.js";
import { configureProjectMemory } from "../../knowledge/memory-consolidation.js";
import { projectMemoryView, reviewTopic, retryTopic, topicHistory, topicReviewSchema } from "../../knowledge/memory-topic-review.js";
import type { IntakeAccess } from "../../knowledge/intake-settings.js";

type Params = { project:string; topic:string };
export function projectMemoryRoutes(app:FastifyInstance,getStore:()=>KnowledgeStore,access:IntakeAccess) {
  const root="/api/knowledge/project-memory/:project";
  const auth={onRequest:[app.authenticate]};
  app.get<{Params:Params}>(root+"/counts",auth,async(request,reply)=>{
    const project=request.params.project, actor=request.user.id;
    if(!access.isAdmin(actor)||!access.canRead(actor,project))return reply.status(403).send({error:"Project unavailable"});
    return getStore().db.prepare(`SELECT count(*) AS pending FROM knowledge_memory_changes c
      JOIN knowledge_memory_topics t ON t.id=c.topic_id WHERE t.project_id=?`).get(project);
  });
  app.get<{Params:Params;Querystring:{view?:string}}>(root,auth,async(request,reply)=>{
    try {
      const store=getStore();
      return store.db.transaction(()=>projectMemoryView(store,access,request.user.id,
        request.params.project,request.query.view!=="topics"))();
    }
    catch{return reply.status(403).send({error:"Project unavailable"});}
  });
  app.get<{Params:Params}>(root+"/topics/:topic/history",auth,async(request,reply)=>{
    try{return topicHistory(getStore(),access,request.user.id,request.params.project,request.params.topic);}
    catch{return reply.status(404).send({error:"Topic unavailable"});}
  });
  app.post<{Params:Params}>(root+"/settings",auth,async(request,reply)=>{
    if(!request.user.isAdmin || !access.isAdmin(request.user.id))return reply.status(403).send({error:"Administrator required"});
    const parsed=z.object({enabled:z.boolean()}).strict().safeParse(request.body);
    if(!parsed.success)return reply.status(400).send({error:"Expected a project setting"});
    try{
      await configureProjectMemory(getStore(),access,request.user.id,request.params.project,parsed.data.enabled);
      return {ok:true};
    }catch(error){
      const message=error instanceof Error?error.message:"";
      return reply.status(400).send({error:/^(Bind a tested|Memory consolidation test failed|Settings changed)/.test(message)?message:"Could not update project settings"});
    }
  });
  app.post<{Params:Params}>(root+"/topics/:topic/review",auth,async(request,reply)=>{
    if(!request.user.isAdmin || !access.isAdmin(request.user.id))return reply.status(403).send({error:"Administrator required"});
    const parsed=topicReviewSchema.safeParse(request.body);
    if(!parsed.success)return reply.status(400).send({error:"Check the review decision, reason and edits"});
    try{return reviewTopic(getStore(),access,request.user.id,request.params.project,request.params.topic,parsed.data);}
    catch(error){
      const message=error instanceof Error?error.message:"";
      return reply.status(409).send({error:/^(This proposal changed|Resolve conflicts|Duplicate or ambiguous|Sensitive review|Project source access)/.test(message)?message:"Could not apply this change. Refresh and check the sources."});
    }
  });
  app.post<{Params:Params}>(root+"/topics/:topic/retry",auth,async(request,reply)=>{
    if(!request.user.isAdmin || !access.isAdmin(request.user.id))return reply.status(403).send({error:"Administrator required"});
    try{retryTopic(getStore(),access,request.user.id,request.params.project,request.params.topic);return {ok:true};}
    catch{return reply.status(409).send({error:"Check project access, model binding and job status."});}
  });
}
