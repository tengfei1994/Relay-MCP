import { wikiRetentionPreview, retentionDiagnostic, prepareWikiRetentionIndex } from "../../../knowledge/wiki-retention-dispatch.js";
import { retentionScope, wikiRetentionPolicy, retentionRules, retentionUpdate, setWikiRetention } from "../../../knowledge/wiki-retention.js";
import { db } from "../../db/index.js";
import { users } from "../../db/schema.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { canReadProject } from "./access.js";
import { eq } from "drizzle-orm";
import { type FastifyInstance } from "fastify";
import { z } from "zod";

export function registerWikiRetention(app: FastifyInstance) {

  const canConfigureRetention = (userId:number, projectId?:string) => {
    const actor = db.select({admin:users.isAdmin,status:users.accountStatus}).from(users).where(eq(users.id,userId)).get();
    return actor?.status==="active" && actor.admin && (!projectId || canReadProject(userId,projectId));
  };
  app.get("/api/knowledge/wiki/retention", { onRequest:[app.authenticate] }, async (request,reply) => {
    const scope = retentionScope.safeParse(request.query);
    if (!scope.success) return reply.status(400).send({error:"Invalid Wiki scope"});
    if (!request.user.isAdmin || !canConfigureRetention(request.user.id,scope.data.projectId))
      return reply.status(403).send({error:"Administrator access required"});
    return wikiRetentionPolicy(getKnowledgeStore(),scope.data);
  });
  app.post("/api/knowledge/wiki/retention/preview", { onRequest:[app.authenticate] }, async (request,reply) => {
    const input = z.object({scope:retentionScope,rules:retentionRules}).strict().safeParse(request.body);
    if (!input.success) return reply.status(400).send({error:"Invalid Wiki cleanup policy"});
    if (!request.user.isAdmin || !canConfigureRetention(request.user.id,input.data.scope.projectId))
      return reply.status(403).send({error:"Administrator access required"});
    try {
      const report = await wikiRetentionPreview(getKnowledgeStore(),input.data);
      if (!canConfigureRetention(request.user.id,input.data.scope.projectId))
        return reply.status(403).send({error:"Administrator access required"});
      return report;
    } catch (error) {
      app.log.warn(retentionDiagnostic(error), "Wiki retention preview failed");
      return reply.status(503).send({error:"Wiki cleanup preview unavailable. Retry shortly."});
    }
  });
  app.post("/api/knowledge/wiki/retention/index", { onRequest:[app.authenticate] }, async (request,reply) => {
    if (!request.user.isAdmin || !canConfigureRetention(request.user.id))
      return reply.status(403).send({error:"Administrator access required"});
    try {
      return await prepareWikiRetentionIndex(getKnowledgeStore());
    } catch (error) {
      app.log.warn(retentionDiagnostic(error), "Wiki link indexing failed");
      return reply.status(503).send({error:"Wiki link indexing unavailable. Retry shortly."});
    }
  });
  app.put("/api/knowledge/wiki/retention", { onRequest:[app.authenticate] }, async (request,reply) => {
    const input = retentionUpdate.safeParse(request.body);
    if (!input.success) return reply.status(400).send({error:"Invalid Wiki cleanup policy"});
    if (!request.user.isAdmin || !canConfigureRetention(request.user.id,input.data.scope.projectId))
      return reply.status(403).send({error:"Administrator access required"});
    const saved = setWikiRetention(getKnowledgeStore(),input.data,request.user.id);
    if (!saved) return reply.status(409).send({error:"Cleanup policy changed. Reload before saving."});
    return saved;
  });
}
