# Product document imports

Both product import HTTP routes and product retry routes return HTTP 202 with a durable ingest job ID. Importing runs in one forked Node process per Web server, outside the HTTP event loop. Poll `/api/knowledge/ingest-jobs/:id` for status and progress. The product page retains the active job ID across refreshes.

ZIP files are read in 64 KiB chunks and entries are written directly to disk, including nested ZIPs, rather than retaining entire archives in memory. The importer reports progress every 100 source files and commits each document atomically. Knowledge SQLite uses WAL so readers can continue during short write transactions. Existing content hashes remain unchanged on retry. A failed or interrupted batch may contain completed documents; retry uses a new operation key and skips those documents.

Workers default to a 30-minute deadline (`RELAY_INGEST_TIMEOUT_MS` can override it), a 512 MiB V8 heap limit, and a 900 MiB resident-memory limit on Linux. Nested archives are limited to five levels, 150,000 entries and 2 GiB expanded bytes per extraction budget. Timeout/crash is recorded as a failed job. Startup marks interrupted running jobs failed instead of automatically replaying them. Queued jobs are drained serially. Graceful shutdown stops the worker; a watchdog stops orphaned workers after abrupt parent death.

Only deploy the importer modules, store changes, Web routes/entry point and built frontend for this fix. No table rebuild or destructive schema migration is required. Before deployment use SQLite backup, then verify `/api/health` and the public homepage. A PM2 `online` label alone does not prove that the HTTP event loop is responsive.

For the complete Developer manifest, current managed-engine coverage and native CPU-only embedding forecast, see [source control and Developer scale acceptance](verification/source-control-developer-scale-20261027.md). A completed raw archive import is not evidence of managed-engine indexing. Retry recovery re-scans and skips unchanged documents; it is not a file-level checkpoint. Source baseline/snapshot lists and Source files use server-side pagination for large collections.

For controlled migration batches, `CreateFromLocalInput.localDocumentIds` selects exact source IDs and is preserved by the durable job payload. This avoids repeating the first 10,000 ordered rows across independent operations; it does not change the existing mapping-based idempotent recovery model.


## Sharing a Product index across releases

Migration `067-product-rag` adds source fingerprints and explicit links to verified WeKnora indexes. Relay retains every original, version, local full-text record, image and citation. Existing vectors are left intact. New Product imports calculate fingerprints from local source bytes. Raw engine uploads retain their separate source identities.

Innovasys uses the page title, breadcrumb and article. MadCap uses the title, stable book path and main article. Generated navigation and page numbers can move between editions. Code literals, values, parameters, tables and figure references remain significant. Other formats require an exact match of source bytes, title and extracted text. Review unmatched sources separately.

For an existing collection, use the original archive or source directory for each version. The first command checks the archive against the local database. The second stores only verified matches. Both commands run offline and leave retrieval routing unchanged.

```sh
npm run knowledge:rag-backfill -- /path/to/knowledge.db "/path/to/21.3 Docs.zip" 21.3
npm run knowledge:rag-backfill -- /path/to/knowledge.db "/path/to/21.3 Docs.zip" 21.3 --apply
```

Use the existing CHM extractor for compiled help. A changed source path, ambiguous match or edited body requires review. The backfill checks HTML and Markdown. PDF fingerprints are recorded on import.

For reconciliation without paid uploads, pass `reuseOnly: true` in the execution options of `MigrationController.createFromLocal` with exact local IDs. A missing match stops that pass. The owner must have an intact source mapping and verified chunks in the same knowledge base, provider, model, dimension and index generation. Both editions must be approved public Product documents with matching product, solution, module, language and authority. Publish an owner batch before a dependent batch. The controller checks both sources again before publishing. Rolling back a dependent batch preserves an independently published owner.

Count `report.mapped` as covered sources, `report.reused` as shared mappings and `report.uniqueIndexes` as distinct targets within the batch. For totals across batches, count distinct physical target IDs across direct and shared mappings. The shared checkpoint deliberately has no direct engine document or external ID. Its target is recorded separately in `knowledge_product_rag_reuse`. Older scripts that require one upload per source cannot resume a shared batch safely.

Normal searches return the preferred or latest numeric edition with `availableVersions` and `versionSources` when multiple authorized matches collapse. Use the returned document ID and chunk ID together. To read another edition, use its document ID or search with `productVersion`. Explicit version comparisons and visually different screenshots can show separate results. Admin listings keep every source.

Each shared edition records the exact migration that supplied its index. Roll back dependent batches before that migration, even if a later batch also holds the same index. Withdrawal of a shared edition is audited with the original index and local source IDs. When multiple physical publications cover a source, search prefers the highest embedding generation and then the latest publication within it. An unambiguous article-level match without a specific passage may cite the document without a chunk ID.

## Wiki source grounding

Managed Wiki generation supplies only resolved original source chunks as factual evidence. Generated descriptions and Details are not fallback evidence. Missing or partially unresolved source citations fail before the reducer calls a model or changes a stored page. Legacy extraction still passes through the citation stage; provider retry policy is unchanged.

Short sources no longer receive a minimum summary word target or mandatory invented section hierarchy. This constrains generation; it does not prove factual accuracy. Retain generated drafts, immutable source hashes, failed quality reports and reviewer decisions.

Wiki citations expose actual page chunk references. A document-level reference does not imply that every permitted chunk was cited. Do not fill missing page citations from the entire source mapping or equate referential integrity with claim support.

Before publication, review complete source coverage, factual support and the actual revision. Runtime/readiness checks and a valid source identity alone do not satisfy release-quality acceptance. See the dated nonproduction verification packet and keep unresolved semantic relevance, factual review and agreed performance gates open.
