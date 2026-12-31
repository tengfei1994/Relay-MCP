import { MigrationController } from "../../../knowledge/migration-control.js";
import { productCatalogVisibility, getProductBackend } from "../../../knowledge/product-backend.js";
import { WeKnoraError } from "../../../knowledge/weknora.js";
import { getKnowledgeStore } from "../../knowledge-context.js";
import { knowledgeReadAllowed } from "./access.js";
import { parseBoundedInt, queryValue, sendError, type KnowledgeRow, safeRows } from "./http.js";
import { type FastifyInstance } from "fastify";
import { z } from "zod";

export function registerTopics(app: FastifyInstance) {

  // Logical Product Knowledge topics. These sit above the legacy
  // product-document APIs: one topic can bind the same immutable revision to
  // multiple product versions without duplicating its content.
  app.get("/api/knowledge/product-topics", { onRequest: [app.authenticate] }, async (request, reply) => {
    const store = getKnowledgeStore();
    const query = request.query as Record<string, unknown>;
    const limit = parseBoundedInt(query.limit, 100, 1, 500);
    const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
    const version = queryValue(query, "productVersion") ?? queryValue(query, "sampleManagerVersion");
    const search = queryValue(query, "q");
    const includeReview = request.user.isAdmin && queryValue(query, "includeReview") === "true";
    const requestedProject: string | undefined = undefined;
    const requestedEnvironment: string | undefined = undefined;
    let visibility;
    try {
      if (requestedEnvironment && !requestedProject) return reply.status(400).send({ error: "environment requires projectId" });
      const provider = new MigrationController(store).activeProductProvider();
      if (provider === "relay_local") {
        if (!request.user.isAdmin && !knowledgeReadAllowed(store, request.user.id)) return reply.status(403).send({ error: "Knowledge access denied" });
        if (requestedProject && !request.user.isAdmin && !store.canRead(request.user.id, requestedProject)) return reply.status(403).send({ error: "Knowledge access denied" });
        visibility = { provider: "relay_local" as const, documents: [] };
      } else visibility = await productCatalogVisibility(store, { userId: request.user.id, isAdmin: request.user.isAdmin, projectId: requestedProject, environment: requestedEnvironment });
    }
    catch (error) { return sendError(reply, error, error instanceof WeKnoraError ? 503 : 403); }
    // The local provider has an explicit scope predicate, avoiding a JSON scan
    // over every binding. Engine visibility still carries product-version
    // mappings and therefore uses the authorized JSON projection.
    const documentKindWhere = "d.kind = 'product_document' AND d.lifecycle IN ('approved','verified')";
    const visibilityWhere = visibility.provider === "relay_local"
      ? `${documentKindWhere} AND EXISTS (SELECT 1 FROM knowledge_product_classifications pc WHERE pc.document_id=d.id AND pc.classification='product')`
      : `${documentKindWhere} AND EXISTS (SELECT 1 FROM json_each(?) visible WHERE json_extract(visible.value,'$.documentId')=d.id AND json_extract(visible.value,'$.productVersion') IS b.product_version)`;
    const visibilityParams: unknown[] = visibility.provider === "relay_local"
      ? []
      : [JSON.stringify(visibility.documents)];
    const where = [visibilityWhere];
    const params: unknown[] = [...visibilityParams];
    const aggregateWhere = [visibilityWhere];
    const aggregateParams: unknown[] = [...visibilityParams];
    if (!includeReview) {
      where.push("b.status = 'active'");
      aggregateWhere.push("b.status = 'active'");
    }
    if (version) {
      where.push("b.product_version = ?");
      params.push(version);
      aggregateWhere.push("b.product_version = ?");
      aggregateParams.push(version);
    }
    if (search) { where.push("(lower(t.canonical_title) LIKE ? OR lower(t.canonical_key) LIKE ?)"); params.push(`%${search.toLowerCase()}%`, `%${search.toLowerCase()}%`); }
    let rows: KnowledgeRow[];
    let total = 0;
    if (visibility.provider === "relay_local") {
      // Walk the title index to find the requested page, then aggregate only
      // the bindings for those topic ids. The old grouped query had to join
      // and distinct all visible bindings before LIMIT could be applied.
      const matchingBinding = `EXISTS (
        SELECT 1
        FROM knowledge_product_document_bindings b INDEXED BY idx_product_bindings_topic_version_document
        JOIN knowledge_product_documents p ON p.id=b.document_id
        JOIN knowledge_documents d ON d.id=b.document_id
        WHERE b.topic_id=t.id AND ${where.join(" AND ")}
      )`;
      rows = store.db.prepare(`SELECT t.id,t.canonical_key,t.canonical_title,t.kind,t.domain,t.metadata_json
        FROM knowledge_topics t
        WHERE ${matchingBinding}
        ORDER BY t.canonical_title,t.id LIMIT ? OFFSET ?`).all(...params, limit, offset) as KnowledgeRow[];
      const count = store.db.prepare(`SELECT COUNT(*) AS count
        FROM knowledge_topics t
        WHERE ${matchingBinding}`).get(...params) as { count?: number };
      total = Number(count.count ?? 0);
      const topicIds = rows.map((row) => String(row.id));
      if (topicIds.length) {
        const placeholders = topicIds.map(() => "?").join(",");
        const aggregateRows = store.db.prepare(`SELECT b.topic_id,
          COUNT(DISTINCT b.product_version) AS version_count,
          COUNT(DISTINCT COALESCE(json_extract(p.metadata_json, '$.normalizedContentSha256'), b.document_id)) AS revision_count,
          MAX(b.updated_at) AS updated_at
          FROM knowledge_product_document_bindings b
          JOIN knowledge_product_documents p ON p.id=b.document_id
          JOIN knowledge_documents d ON d.id=b.document_id
          WHERE b.topic_id IN (${placeholders}) AND ${aggregateWhere.join(" AND ")}
          GROUP BY b.topic_id`).all(...topicIds, ...aggregateParams) as Array<{ topic_id: string; version_count?: number; revision_count?: number; updated_at?: string }>;
        const aggregatesByTopic = new Map(aggregateRows.map((row) => [row.topic_id, row]));
        rows = rows.map((row) => {
          const aggregate = aggregatesByTopic.get(String(row.id));
          return { ...row, version_count: aggregate?.version_count ?? 0, revision_count: aggregate?.revision_count ?? 0, updated_at: aggregate?.updated_at };
        });
      }
    } else {
      rows = store.db.prepare(`SELECT t.id,t.canonical_key,t.canonical_title,t.kind,t.domain,t.metadata_json,
        COUNT(DISTINCT b.product_version) AS version_count, COUNT(DISTINCT COALESCE(json_extract(p.metadata_json, '$.normalizedContentSha256'), b.document_id)) AS revision_count,
        MAX(b.updated_at) AS updated_at, COUNT(*) OVER() AS total_count
        FROM knowledge_topics t JOIN knowledge_product_document_bindings b ON b.topic_id=t.id JOIN knowledge_product_documents p ON p.id=b.document_id JOIN knowledge_documents d ON d.id=b.document_id
        WHERE ${where.join(" AND ")} GROUP BY t.id ORDER BY t.canonical_title,t.id LIMIT ? OFFSET ?`).all(...params, limit, offset) as KnowledgeRow[];
      total = Number(rows[0]?.total_count ?? 0);
      if (!rows.length && offset > 0) {
        const count = store.db.prepare(`SELECT COUNT(DISTINCT t.id) AS count FROM knowledge_topics t JOIN knowledge_product_document_bindings b ON b.topic_id=t.id JOIN knowledge_product_documents p ON p.id=b.document_id JOIN knowledge_documents d ON d.id=b.document_id WHERE ${where.join(" AND ")}`).get(...params) as { count?: number };
        total = Number(count.count ?? 0);
      }
    }
    const topicIds = rows.map((row) => String(row.id));
    const versionsByTopic = new Map<string, string[]>();
    if (topicIds.length) {
      const placeholders = topicIds.map(() => "?").join(",");
      const versionRows = store.db.prepare(`SELECT topic_id,product_version FROM (
        SELECT b.topic_id,b.product_version,ROW_NUMBER() OVER (PARTITION BY b.topic_id ORDER BY b.product_version) AS version_rank
        FROM knowledge_product_document_bindings b JOIN knowledge_documents d ON d.id=b.document_id JOIN knowledge_product_documents p ON p.id=b.document_id
        WHERE b.topic_id IN (${placeholders}) AND ${visibilityWhere}${version ? " AND b.product_version=?" : ""}${includeReview ? "" : " AND b.status='active'"}
      ) WHERE version_rank<=? ORDER BY topic_id,product_version`).all(...topicIds, ...visibilityParams, ...(version ? [version] : []), 100) as Array<{ topic_id: string; product_version: string }>;
      for (const row of versionRows) (versionsByTopic.get(row.topic_id) ?? (versionsByTopic.set(row.topic_id, []), versionsByTopic.get(row.topic_id)!)).push(row.product_version);
    }
    return reply.send({ topics: rows.map(({ total_count: _total, ...row }) => {
      const versionCount = Number(row.version_count ?? 0);
      return { ...row, versions: versionsByTopic.get(String(row.id)) ?? [], versionsTruncated: versionCount > 100, versionCount, revisionCount: Number(row.revision_count ?? 0), metadata: safeRows(() => JSON.parse(String(row.metadata_json ?? "{}")), {}) };
    }), page: { limit, offset, total } });
  });

  app.get("/api/knowledge/product-topics/:id", { onRequest: [app.authenticate] }, async (request, reply) => {
    const id = String((request.params as { id: string }).id);
    const store = getKnowledgeStore();
    const topic = store.db.prepare("SELECT * FROM knowledge_topics WHERE id=?").get(id) as KnowledgeRow | undefined;
    if (!topic) return reply.status(404).send({ error: "Product topic not found" });
    const query = request.query as Record<string, unknown>;
    const limit = parseBoundedInt(query.limit, 100, 1, 200);
    const offset = parseBoundedInt(query.offset, 0, 0, 1_000_000);
    const requestedProject: string | undefined = undefined;
    const requestedEnvironment: string | undefined = undefined;
    const includeReview = request.user.isAdmin && queryValue(query, "includeReview") === "true";
    let visibility;
    try {
      if (requestedEnvironment && !requestedProject) return reply.status(400).send({ error: "environment requires projectId" });
      const provider = new MigrationController(store).activeProductProvider();
      if (provider === "relay_local") {
        if (!request.user.isAdmin && !knowledgeReadAllowed(store, request.user.id)) return reply.status(403).send({ error: "Knowledge access denied" });
        if (requestedProject && !request.user.isAdmin && !store.canRead(request.user.id, requestedProject)) return reply.status(403).send({ error: "Knowledge access denied" });
        visibility = { provider: "relay_local" as const, documents: [] };
      } else visibility = await productCatalogVisibility(store, { userId: request.user.id, isAdmin: request.user.isAdmin, projectId: requestedProject, environment: requestedEnvironment });
    }
    catch (error) { return sendError(reply, error, error instanceof WeKnoraError ? 503 : 403); }
    const documentKindWhere = "d.kind = 'product_document' AND d.lifecycle IN ('approved','verified')";
    const visibilityWhere = visibility.provider === "relay_local"
      ? `${documentKindWhere} AND EXISTS (SELECT 1 FROM knowledge_product_classifications pc WHERE pc.document_id=d.id AND pc.classification='product')`
      : `${documentKindWhere} AND EXISTS (SELECT 1 FROM json_each(?) visible WHERE json_extract(visible.value,'$.documentId')=d.id AND json_extract(visible.value,'$.productVersion') IS b.product_version)`;
    const visibilityParams: unknown[] = visibility.provider === "relay_local"
      ? []
      : [JSON.stringify(visibility.documents)];
    const statusWhere = includeReview ? "" : " AND b.status='active'";
    const rows = store.db.prepare(`SELECT b.*,d.title,d.body,d.lifecycle,d.source_locator,d.source_sha256,d.project_id AS document_project_id,d.updated_at AS document_updated_at,
      p.document_family_id,p.document_type,p.language,p.authority,p.sections_json,p.metadata_json,COUNT(*) OVER() AS total_count
      FROM knowledge_product_document_bindings b JOIN knowledge_documents d ON d.id=b.document_id
      JOIN knowledge_product_documents p ON p.id=d.id WHERE b.topic_id=? AND ${visibilityWhere}${statusWhere} ORDER BY b.product_version LIMIT ? OFFSET ?`).all(id, ...visibilityParams, limit, offset) as KnowledgeRow[];
    let total = Number(rows[0]?.total_count ?? 0);
    if (!rows.length && offset > 0) {
      const count = store.db.prepare(`SELECT COUNT(*) AS count FROM knowledge_product_document_bindings b JOIN knowledge_documents d ON d.id=b.document_id JOIN knowledge_product_documents p ON p.id=b.document_id WHERE b.topic_id=? AND ${visibilityWhere}${statusWhere}`).get(id, ...visibilityParams) as { count?: number };
      total = Number(count.count ?? 0);
    }
    if (!request.user.isAdmin && !rows.length) return reply.status(403).send({ error: "Knowledge access denied" });
    if(visibility.provider==="weknora") {
      const versions=await Promise.all(rows.map(async ({ total_count: _total, ...row })=>({topic_id:row.topic_id,document_id:row.document_id,product_version:row.product_version,match_method:row.match_method,match_confidence:row.match_confidence,...await getProductBackend(store,{documentId:String(row.document_id),userId:request.user.id,isAdmin:request.user.isAdmin,projectId:requestedProject,environment:requestedEnvironment})})));
      return reply.send({topic,versions,page:{limit,offset,total}});
    }
    return reply.send({ topic: { ...topic, metadata: safeRows(() => JSON.parse(String(topic.metadata_json ?? "{}")), {}) }, versions: rows.map(({ document_project_id: _project, total_count: _total, ...row }) => ({ ...row, metadata: safeRows(() => JSON.parse(String(row.metadata_json ?? "{}")), {}), sections: safeRows(() => JSON.parse(String(row.sections_json ?? "[]")), []) })), page: { limit, offset, total } });
  });
  app.post("/api/knowledge/product-topic-bindings/:id/review", { onRequest: [app.authenticate] }, async (request, reply) => {
    if (!request.user.isAdmin) return reply.status(403).send({ error: "Administrator access is required" });
    const body = z.object({ status: z.enum(["active", "rejected"]), reason: z.string().trim().min(1).max(2000) }).safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "Invalid topic binding review", details: body.error.issues });
    const id = String((request.params as { id: string }).id); const store = getKnowledgeStore();
    const binding = store.db.prepare("SELECT id,topic_id,document_id,product_version,status FROM knowledge_product_document_bindings WHERE id=?").get(id) as KnowledgeRow | undefined;
    if (!binding) return reply.status(404).send({ error: "Product topic binding not found" });
    const now = new Date().toISOString();
    store.db.prepare("UPDATE knowledge_product_document_bindings SET status=?,updated_at=? WHERE id=?").run(body.data.status, now, id);
    store.audit({ actorId: request.user.id, action: "knowledge.product_topic_binding.review", entityType: "product_topic_binding", entityId: id, details: { topicId: binding.topic_id, documentId: binding.document_id, productVersion: binding.product_version, previousStatus: binding.status, status: body.data.status, reason: body.data.reason } });
    return reply.send({ ok: true, id, status: body.data.status, reviewedAt: now });
  });
}
