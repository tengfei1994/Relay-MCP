import { wikiReadEpoch, WikiReadConflict } from "../../../knowledge/wiki-access.js";
import { db } from "../../db/index.js";
import { users, projects } from "../../db/schema.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { type KnowledgeReadStatement, readKnowledgeInWorker } from "../../knowledge-read-worker.js";
import { type WikiRead, type WikiSnapshot } from "../../wiki-read.js";
import { eq } from "drizzle-orm";
import { type FastifyReply } from "fastify";

export function readCancellation(reply: FastifyReply) {
  const controller = new AbortController();
  const onClose = () => { if (!reply.raw.writableFinished) controller.abort(); };
  if (reply.raw.destroyed) controller.abort();
  reply.raw.once("close", onClose);
  return { signal: controller.signal, dispose: () => reply.raw.removeListener("close", onClose) };
}

export async function knowledgeRead(reply: FastifyReply, store: ReturnType<typeof getKnowledgeStore>, statements: KnowledgeReadStatement[] | WikiRead): Promise<unknown[]> {
  const read = readCancellation(reply);
  try { return await readKnowledgeInWorker(store.db, statements, read.signal); }
  finally { read.dispose(); }
}

export function assertWikiActor({ actorId, projectId, isAdmin }: WikiRead["input"], canProduct: boolean) {
  const actor = db.select({ status: users.accountStatus, enabled: users.knowledgeEnabled, admin: users.isAdmin })
    .from(users).where(eq(users.id, actorId)).get();
  if (actor?.status !== "active" || (isAdmin && !actor.admin)) throw new Error("Wiki access changed");
  if ((canProduct || !projectId) && !actor.enabled && !actor.admin) throw new Error("Product Knowledge access denied");
  if (projectId) {
    // The pre-handler already mirrored ownership. Revalidation must not grant access.
    const project = db.select({ owner: projects.userId }).from(projects).where(eq(projects.id, Number(projectId))).get();
    if (!project || (!actor.admin && project.owner !== actorId)) throw new Error("Project access denied");
  }
}

export async function wikiRead(signal: AbortSignal, store: ReturnType<typeof getKnowledgeStore>, job: WikiRead) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const [result] = await readKnowledgeInWorker(store.db, job, signal) as [WikiSnapshot];
    signal.throwIfAborted();
    assertWikiActor(job.input, job.canProduct);
    // A source update may change aggregate folder names and counts beyond
    // the returned page window. Retry once, never classify catalog churn as a denial.
    if (result.access.epoch === wikiReadEpoch(store, job.input, job.canProduct, result.access.includeEngine))
      return result;
  }
  throw new WikiReadConflict("Wiki sources are changing. Refresh the page.");
}
