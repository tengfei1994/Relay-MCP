import { CONFIRMED_MEMORY_TYPES } from "../../../knowledge/confirmed-memory.js";
import { searchConfirmedMemories } from "../../../knowledge/memory-v2.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { webMemoryAccess } from "./access.js";
import { queryValue, parseBoundedInt, sendError } from "./http.js";
import { type FastifyInstance } from "fastify";
import { z } from "zod";

export function registerMemorySearch(app: FastifyInstance) {
  app.get("/api/memory/search", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    try {
      const scope = z.enum(["project", "general", "both"]).optional().parse(queryValue(query, "scope"));
      const type = z.enum(CONFIRMED_MEMORY_TYPES).optional().parse(queryValue(query, "type"));
      const result = searchConfirmedMemories(getKnowledgeStore(), webMemoryAccess(request.user), { query: queryValue(query, "q") ?? queryValue(query, "query"), scope, projectId: queryValue(query, "projectId"), type, environment: queryValue(query, "environment"),version:queryValue(query,"version"),module:queryValue(query,"module"), limit: parseBoundedInt(query.limit, 20, 1, 100), offset: parseBoundedInt(query.offset, 0, 0, 1000000) });
      return reply.send(result);
    } catch (error) { return sendError(reply, error, error instanceof Error && /access denied|Project not found/i.test(error.message) ? 403 : 400); }
  });
}
