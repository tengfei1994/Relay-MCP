import { wikiListService } from "../../../knowledge/engine-service.js";
import { type WikiAccessSnapshot, type WikiEngineSnapshot, assertWikiWindowAccess, WikiReadConflict, wikiReadEpoch } from "../../../knowledge/wiki-access.js";
import { WIKI_DIRECTORY_TAXONOMY_VERSION } from "../../../knowledge/wiki-directory-assignments.js";
import { attachWikiFigures } from "../../../knowledge/wiki-figures.js";
import { WIKI_PAGE_STATUSES } from "../../../knowledge/wiki.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { repairWikiDirectoryInWorker } from "../../knowledge-read-worker.js";
import { type WikiRead } from "../../wiki-read.js";
import { knowledgeUserEnabled } from "./access.js";
import { queryValue, parseBoundedInt, sendError } from "./http.js";
import { readCancellation, wikiRead, assertWikiActor } from "./reads.js";
import { type FastifyRequest, type FastifyReply, type FastifyInstance } from "fastify";

export function registerWikiDirectory(app: FastifyInstance) {

  app.get("/api/knowledge/wiki", { onRequest: [app.authenticate] }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const projectId = queryValue(query, "projectId");
    const environment = queryValue(query, "environment");
    if (!projectId && environment) return reply.status(400).send({ error: "environment requires projectId" });
    const status = typeof query.status === "string" && WIKI_PAGE_STATUSES.includes(query.status as never) ? query.status as never : undefined;
    const read = readCancellation(reply);
    try {
      const store = getKnowledgeStore();
      const canProduct = knowledgeUserEnabled(request.user.id);
      const input = {
        actorId: request.user.id, isAdmin: request.user.isAdmin, projectId, environment, status,
        productVersion: queryValue(query, "productVersion"), topicId: queryValue(query, "topicId"), topicGroupId: queryValue(query, "topicGroupId"),
        solution: queryValue(query, "solution"), module: queryValue(query, "module"), search: queryValue(query, "search"),
        limit: parseBoundedInt(query.limit, 50, 1, 200), offset: parseBoundedInt(query.offset, 0, 0, 1_000_000),
      };
      let access: WikiAccessSnapshot | undefined;
      let engine: WikiEngineSnapshot | undefined;
      const provider = wikiListService(store);
      const result = await provider.service.list(input, async merge => {
        const snapshot = await wikiRead(read.signal, store, { kind: "list", input, canProduct, merge });
        provider.assertCurrent();
        if (!("local" in snapshot)) throw new Error("Invalid Wiki list result");
        access = snapshot.access;
        return {
          ...snapshot,
          onEngineRead: async (check, rejected) => {
            const validation = await wikiRead(read.signal, store, { kind: "engine", input, canProduct, check, rejected, initial: snapshot.access });
            if (!("allowed" in validation)) throw new Error("Missing Wiki citation snapshot");
            engine = validation.engine;
            return validation.allowed;
          },
        };
      }, read.signal);
      read.signal.throwIfAborted();
      assertWikiActor(input, canProduct);
      provider.assertCurrent();
      if (!access) throw new Error("Missing Wiki access snapshot");
      assertWikiWindowAccess(store, input, canProduct, result.items, access, engine);
      return reply.send(result);
    } catch (error) { if (!read.signal.aborted) return sendError(reply, error, error instanceof WikiReadConflict ? 409 : 403); }
    finally { read.dispose(); }
  });

  const wikiOutline = (directory: boolean) => async (request: FastifyRequest, reply: FastifyReply) => {
    const query = request.query as Record<string, unknown>;
    const projectId = queryValue(query, "projectId"), environment = queryValue(query, "environment");
    if (!projectId && environment) return reply.status(400).send({ error: "environment requires projectId" });
    const status = typeof query.status === "string" && WIKI_PAGE_STATUSES.includes(query.status as never) ? query.status as never : undefined;
    const read = readCancellation(reply);
    try {
      const store = getKnowledgeStore();
      const canProduct = knowledgeUserEnabled(request.user.id);
      const job: WikiRead = { kind: "navigation", canProduct, input: {
        actorId: request.user.id, isAdmin: request.user.isAdmin, projectId, environment, path: queryValue(query, "path"),
        readTopic: !directory && query.view === "reader",
        status, productVersion: queryValue(query, "productVersion"), topicId: queryValue(query, "topicId"), topicGroupId: queryValue(query, "topicGroupId"),
        solution: queryValue(query, "solution"), module: queryValue(query, "module"), search: queryValue(query, "search"),
        limit: parseBoundedInt(query.limit, 50, 1, 100), offset: parseBoundedInt(query.offset, 0, 0, 1_000_000),
      } };
      let result = await wikiRead(read.signal, store, job);
      if ("directoryEpoch" in result) {
        const { directoryEpoch } = result;
        if (directoryEpoch === wikiReadEpoch(store, job.input, true)) {
          await repairWikiDirectoryInWorker(store.db, {
            kind: "directoryRepair", scope: {projectId, environment}, directoryEpoch,
          }, read.signal);
        }
        result = await wikiRead(read.signal, store, job);
      }
      if (!("navigation" in result)) throw new WikiReadConflict("Wiki directory changed. Refresh the page.");
      const { navigation } = result;
      const pages = navigation.articles ?? navigation.pages;
      assertWikiWindowAccess(store, job.input, canProduct, pages, result.access);
      if (canProduct) for (const article of navigation.articles ?? []) attachWikiFigures(store, article);
      return reply.send(directory ? {
        ...navigation, items: navigation.pages, directoryVersion: WIKI_DIRECTORY_TAXONOMY_VERSION, directory: navigation.nodes,
      } : navigation);
    } catch (error) { if (!read.signal.aborted) return sendError(reply, error, error instanceof WikiReadConflict ? 409 : 403); }
    finally { read.dispose(); }
  };
  app.get("/api/knowledge/wiki/navigation", { onRequest: [app.authenticate] }, wikiOutline(false));
  app.get("/api/knowledge/wiki/directory", { onRequest: [app.authenticate] }, wikiOutline(true));
}
