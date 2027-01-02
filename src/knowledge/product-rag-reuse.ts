import { createHash } from "node:crypto";
import type { KnowledgeStore } from "./store.js";
import type { SourceManifestDocument } from "./migration-control.js";
import { isVerifiedWeKnoraDocument, productIndexText, weKnoraDocumentFromRow, WeKnoraIngestError, type WeKnoraModelProvenance } from "./weknora-ingest.js";
import { isRenderedProductParser } from "./weknora-markdown.js";

type Row = Record<string, unknown>;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
// The first audited migration indexed some html-2 pages as Markdown. Reuse
// only those whose uploaded bytes were identical to the local extraction.
function compatibleParser(parser:string, owner:string, original:unknown, indexed:unknown) {
  return owner === parser || (isRenderedProductParser(parser) && (isRenderedProductParser(owner)
    || (owner === "relay-md-weknora-394b101-v1" && original === indexed)));
}

// Use a subquery so that older databases can still rebuild knowledge_documents
// without a persistent view referring to the temporarily absent table.
export const liveProductSources = `(
  SELECT s.*,d.title,d.project_name_snapshot AS product,d.solution,d.module,p.version,p.source_path,p.language,p.authority,
    p.document_type,p.document_family_id,p.diff_review_status,d.source_commit,d.source_locator
  FROM knowledge_product_rag_sources s
  JOIN knowledge_documents d ON d.id=s.document_id AND d.source_sha256=s.source_sha256
  JOIN knowledge_product_documents p ON p.id=s.document_id AND p.source_sha256=s.source_sha256 AND p.version=d.samplemanager_version
  JOIN knowledge_product_classifications c ON c.document_id=s.document_id AND c.classification='product'
  WHERE d.kind='product_document' AND d.lifecycle IN ('approved','verified') AND d.project_id IS NULL AND d.environment IS NULL
    AND NOT EXISTS (SELECT 1 FROM knowledge_scope_bindings b WHERE b.document_id=d.id
      AND (COALESCE(b.source_project_id,'')<>'' OR b.visibility<>'global'))
)`;

// Both endpoints are current, independently approved Product sources. A private
// scope, a new edition with changed content, or a retracted publication cannot
// authorize reuse. Never traverse an alias to find another alias.
function currentTopic(documentId: string, topicId: string) {
  return `${topicId} IS (SELECT topic_id FROM knowledge_product_document_bindings WHERE document_id=${documentId})
    AND (SELECT count(*) FROM knowledge_product_document_bindings WHERE document_id=${documentId})<=1`;
}
const pair = `
  JOIN ${liveProductSources} o ON o.content_key=a.content_key AND o.version<>a.version
    AND o.product IS a.product AND o.language=a.language AND o.authority=a.authority
    AND o.solution IS a.solution AND o.module IS a.module
  JOIN knowledge_migration_documents owner ON owner.local_document_id=o.document_id AND owner.content_sha256=o.body_sha256
  JOIN knowledge_migrations publication ON publication.id=owner.migration_id AND publication.kind='product_knowledge'
  JOIN knowledge_weknora_documents w ON w.id=owner.document_id AND w.external_document_id=owner.external_document_id
    AND w.raw_sha256=o.source_sha256 AND w.product_version=o.version AND w.source_path=o.source_path
    AND w.language=o.language AND w.solution IS o.solution AND w.module IS o.module
    AND w.project_id IS NULL AND w.environment IS NULL AND w.parser_version=owner.parser_version
    AND ${currentTopic("o.document_id","w.topic_id")}
    AND w.upstream_verified_at<>'' AND w.upstream_parse_status='completed'`;
const published = "publication.status='published' AND owner.status='published' AND w.status='published'";
const staged = "publication.status IN ('created','staged') AND owner.status='staged' AND w.status IN ('staged','published')";
// A broken direct index must not mask a usable shared publication. JSON
// functions throw on malformed input, so validate before inspecting its IDs.
export function readyIndex(w:"w"|"dw") {
  const chunks = w+".external_chunk_ids_json";
  // Timestamps are persisted as ISO dates. SQLite also accepts relative
  // dates such as 'now'. Match JS trim's whitespace set for chunk IDs.
  const whitespace = "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";
  return `${w}.upstream_parse_status='completed' AND ${w}.upstream_verified_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'
    AND julianday(${w}.upstream_verified_at) IS NOT NULL
    AND ${w}.external_document_id<>'' AND ${w}.external_document_id NOT LIKE 'pending:%'
    AND CASE WHEN json_valid(${chunks}) THEN json_array_length(${chunks})>0
      AND NOT EXISTS (SELECT 1 FROM json_each(${chunks}) j WHERE j.type<>'text' OR trim(j.value,${whitespace})='') ELSE 0 END`;
}
const proof = `
  FROM knowledge_product_rag_reuse r
  JOIN knowledge_migration_documents md ON md.migration_id=r.migration_id AND md.local_document_id=r.local_document_id
  JOIN knowledge_migrations m ON m.id=md.migration_id AND m.kind='product_knowledge'
  JOIN ${liveProductSources} a ON a.document_id=r.local_document_id AND a.content_key=r.content_key AND a.body_sha256=md.content_sha256
  ${pair}
  WHERE md.document_id IS NULL AND md.external_document_id IS NULL AND r.owner_local_id=o.document_id
    AND owner.migration_id=r.owner_migration_id
    AND ${currentTopic("a.document_id","r.topic_id")}
    AND r.owner_engine_id=w.id AND r.external_id=w.external_document_id AND r.index_sha256=w.normalized_content_sha256
    AND r.model_json=w.model_provenance_json AND json_extract(r.model_json,'$.knowledgeBaseId')=w.external_knowledge_base_id`;

/** Existing local citations survive retirement of the original shared owner
 * only when the exact edition is now independently published in this KB. */
export function republishedCitation(store:KnowledgeStore,kb:string,id:string,chunk:string) {
  const rows = store.db.prepare(`SELECT w.* FROM ${liveProductSources} a
    JOIN knowledge_chunks c ON c.document_id=a.document_id AND c.id=?
    JOIN knowledge_migration_documents owner ON owner.local_document_id=a.document_id AND owner.content_sha256=a.body_sha256
    JOIN knowledge_migrations publication ON publication.id=owner.migration_id AND publication.kind='product_knowledge'
    JOIN knowledge_weknora_documents w ON owner.document_id=w.id AND owner.external_document_id=w.external_document_id
      AND w.product_version=a.version AND w.source_path=a.source_path AND w.raw_sha256=a.source_sha256
      AND w.language=a.language AND w.module IS a.module AND w.solution IS a.solution
      AND w.project_id IS NULL AND w.environment IS NULL AND w.parser_version=owner.parser_version
    WHERE ${published} AND ${readyIndex("w")} AND a.document_id=? AND w.external_knowledge_base_id=?
      AND ${currentTopic("a.document_id","w.topic_id")}
      AND EXISTS (SELECT 1 FROM knowledge_product_rag_reuse r JOIN knowledge_migrations m ON r.migration_id=m.id
        WHERE r.local_document_id=a.document_id AND r.content_key=a.content_key AND m.published_at IS NOT NULL
        AND json_extract(r.model_json,'$.knowledgeBaseId')=w.external_knowledge_base_id)`).all(chunk,id,kb) as Row[];
  return rows.some(row=>isVerifiedWeKnoraDocument(weKnoraDocumentFromRow(row)));
}

export function publishedRagEditions(store: KnowledgeStore, knowledgeBaseId: string, id?: string, localChunkId?: string) {
  // The local source supplies every citation. Return no engine chunk metadata
  // for these editions, even when their raw text happens to be identical.
  return store.db.prepare(`SELECT DISTINCT a.*,r.topic_id,md.parser_version alias_parser,o.document_id owner_id,w.id engine_id,w.external_document_id,
        json_extract(r.model_json,'$.indexVersion') index_generation,m.published_at AS alias_published ${proof}
      AND m.status='published' AND md.status='published' AND ${published}
      AND ${readyIndex("w")}
      AND w.external_knowledge_base_id=? ${id ? "AND a.document_id=?" : ""}
      AND (EXISTS (SELECT 1 FROM knowledge_chunks chunk WHERE chunk.document_id=a.document_id AND chunk.id=?)
        OR NOT EXISTS (SELECT 1 FROM knowledge_migration_documents direct
        JOIN knowledge_migrations dm ON dm.id=direct.migration_id AND dm.status='published'
        JOIN knowledge_weknora_documents dw ON dw.id=direct.document_id AND dw.status='published'
        WHERE direct.local_document_id=a.document_id AND direct.status='published'
          AND dw.external_knowledge_base_id=w.external_knowledge_base_id AND dw.upstream_verified_at<>''
          AND dw.raw_sha256=a.source_sha256 AND direct.content_sha256=a.body_sha256
          AND dw.project_id IS NULL AND dw.environment IS NULL AND ${readyIndex("dw")}
          AND (json_extract(dw.model_provenance_json,'$.indexVersion'),COALESCE(dw.published_at,dm.published_at,'')) >=
              (json_extract(r.model_json,'$.indexVersion'),COALESCE(m.published_at,''))))
    ORDER BY index_generation DESC,alias_published DESC,engine_id`)
    .all(knowledgeBaseId, ...(id ? [id] : []), localChunkId ?? null) as Row[];
}

export function findSharedIndex(store: KnowledgeStore, doc: SourceManifestDocument & { body: string },
  parser: string, model: WeKnoraModelProvenance, migrationId: string) {
  if (doc.projectId || doc.environment || !doc.sourceSha256 || !doc.productVersion) return;
  // Unpublished dependencies can only point backwards in insertion order.
  // Parallel, resumable passes cannot stage aliases that wait on one another.
  const candidates = store.db.prepare(`SELECT w.*,owner.migration_id owner_migration_id,o.document_id owner_id,o.body_sha256 owner_sha,a.content_key
    FROM ${liveProductSources} a ${pair}
    WHERE a.document_id=? AND a.source_sha256=? AND a.body_sha256=? AND a.version=? AND a.source_path=?
      AND w.model_provenance_json=? AND ((${published}) OR
        (${staged} AND publication.rowid <= (SELECT rowid FROM knowledge_migrations WHERE id=?)
          AND NOT EXISTS (SELECT 1 FROM knowledge_migration_documents retired
            WHERE retired.migration_id=publication.id AND (retired.status='withdrawn' OR
              (retired.status='failed' AND publication.id<>?)))))
    ORDER BY (${published}) DESC,owner.migration_id=? DESC,publication.published_at DESC,w.id,publication.rowid`)
    .all(doc.localDocumentId,doc.sourceSha256,doc.bodySha256,doc.productVersion,doc.sourcePath,JSON.stringify(model),migrationId,migrationId,migrationId) as Row[];
  const owners = new Map<unknown,unknown>();
  for (const row of candidates) {
    if (owners.has(row.product_version) && owners.get(row.product_version) !== row.owner_id) return;
    owners.set(row.product_version,row.owner_id);
  }
  for (const row of candidates) {
    const record = weKnoraDocumentFromRow(row);
    if (!isVerifiedWeKnoraDocument(record)) continue;
    if (!compatibleParser(parser,record.parserVersion,row.owner_sha,record.normalizedContentSha256)) continue;
    const original=store.db.prepare("SELECT body FROM knowledge_documents WHERE id=?").pluck().get(row.owner_id);
    if (typeof original!=="string" || hash(original)!==row.owner_sha) continue;
    try {
      if (hash(productIndexText(store,String(row.owner_id),original,record))!==record.normalizedContentSha256) continue;
    } catch (error) {
      if (error instanceof WeKnoraIngestError) continue;
      throw error;
    }
    productIndexText(store,doc.localDocumentId,doc.body,{...doc,parserVersion:parser,rawSha256:doc.sourceSha256});
    return { ownerId: String(row.owner_id), ownerMigrationId:String(row.owner_migration_id), engineId: record.id, externalId: record.externalDocumentId,
      contentKey: String(row.content_key), model: JSON.stringify(model), indexSha: record.normalizedContentSha256 };
  }
}

/** Validate the original and the exact target independently at publication and
 * reindex. A staged owner in another batch must be published first. */
export function validateSharedIndex(store: KnowledgeStore, mapping: Row, manifest: Row, parser: unknown) {
  const row = store.db.prepare(`SELECT w.*,a.title source_title,a.source_sha256 source_sha,a.version source_version,
    a.source_path alias_path,a.body_sha256 alias_sha,o.document_id owner_id,o.body_sha256 owner_sha,
    r.topic_id alias_topic,
    (SELECT body FROM knowledge_documents WHERE id=o.document_id) owner_body,
    (SELECT body FROM knowledge_documents WHERE id=a.document_id) alias_body
    ${proof} AND md.migration_id=? AND md.local_document_id=?
    AND ((${published}) OR (owner.migration_id=md.migration_id AND ${staged})) LIMIT 1`)
    .get(mapping.migration_id,mapping.local_document_id) as Row | undefined;
  if (!row || mapping.parser_version !== parser || manifest.bodySha256 !== row.alias_sha ||
      manifest.sourceSha256 !== row.source_sha || manifest.productVersion !== row.source_version ||
      manifest.sourcePath !== row.alias_path || manifest.title !== row.source_title ||
      manifest.topicId !== (row.alias_topic ?? undefined) ||
      manifest.projectId || manifest.environment || manifest.module !== (row.module ?? undefined) ||
      manifest.solution !== (row.solution ?? undefined) || manifest.language !== row.language ||
      hash(String(row.alias_body)) !== row.alias_sha || hash(String(row.owner_body)) !== row.owner_sha)
    throw new Error("Shared Product source changed or owner is not published");
  const record = weKnoraDocumentFromRow(row);
  productIndexText(store,String(mapping.local_document_id),String(row.alias_body),{
    parserVersion:String(parser),rawSha256:String(row.source_sha),productVersion:String(row.source_version),sourcePath:String(row.alias_path),
  });
  if (!record.modelProvenance || !isVerifiedWeKnoraDocument(record) ||
      !compatibleParser(String(parser),record.parserVersion,row.owner_sha,record.normalizedContentSha256) ||
      hash(productIndexText(store,String(row.owner_id),String(row.owner_body),record)) !== record.normalizedContentSha256)
    throw new Error("Shared Product index proof failed");
  return record;
}
