# Relay-managed Product Knowledge engine

Relay runs the pinned WeKnora Lite engine as a private child service in the existing deployment. Users configure models, import and publish documents, retrieve sources, and review Wiki pages in Relay. There is no separate WeKnora UI, public port, operator login, Docker stack, or second model credential store to maintain.

## Storage and trust boundaries

- Relay `knowledge.db` owns the canonical Product Document (`knowledge_documents` + `knowledge_product_documents`), Project/Environment ACLs, topic/version bindings, Wiki sections/citations, generation state and audit. Engine IDs, chunk IDs, parser/model provenance and failure state are projection fields on the same Product Document.
- The private engine remains a runtime index/search service. `knowledge_weknora_documents` and `knowledge_migrations` are retained compatibility/audit records, not separate user-facing Product objects. The browser no longer exposes a manual Product migration workflow.
- HTML/CHM normalization, source manifests, local Product bodies and Wiki generation inputs remain in Relay. Source/code baselines stay Relay-owned.
- Model credentials remain encrypted by Relay's existing Provider Registry. The engine uses purpose-bound model aliases and an internal gateway token, not the Bailian/OpenAI token. Live registry resolution makes token rotation effective on subsequent calls.
- Knowledge/Memory access is controlled by the application user's `knowledge_enabled` flag. It is not granted or removed per Project; Project and Environment fields remain provenance metadata only.
- The engine binds to `127.0.0.1`. Its runtime directories are mode 0700 and configuration/key files mode 0600. Never publish `engine.json`, `control.json`, the provider encryption key, `.env`, backups or test auth files.

## Build and normal deployment

The engine is pinned to Tencent/WeKnora v0.8.3, commit `3e22822c1d2397be730c458c7539d0eb8c113a24`. Build the immutable Linux amd64 bundle on a compatible Linux build worker with GCC/G++, SQLite development headers, Python, Node and network access:

```sh
bash scripts/knowledge-engine/build.sh /absolute/dedicated/build-root
```

The script verifies the source and Go archive hashes, applies the hash-locked Relay model-log safety patch, runs the upstream model API regression suite, and builds Lite. The bundle includes SQLite migrations, configuration, prompts, licenses, Jieba dictionaries and a verified 7-Zip executable. `bundle/manifest.json` records every file hash; `relay-upstream-lock.json` and `relay-log-safety-proof.json` bind the source, patch and test evidence to the compiled binary. Installation and startup reject a bundle missing this security proof. The deployment host only consumes the verified bundle; it does not need Go or a compiler. Match the worker's libc/ABI to the deployment host.

CHM extraction in a managed deployment uses `tools/7zip/7zz` from the active engine release. The installer pins 7-Zip 26.05 Linux amd64 by both archive and executable SHA-256, includes its license files, and preserves executable permissions. Relay validates that the release is inside the managed home and verifies the executable hash before use. A missing or invalid managed tool fails explicitly; `PATH` lookup is only available when no managed runtime is configured. `7zip-install.mjs --archive` supports a predownloaded archive with the same pinned hash; it does not bypass verification.

Use the existing `deploy.sh` with `KNOWLEDGE_ENGINE_BUNDLE` set to that bundle path. `ecosystem.config.cjs` manages the engine alongside `remote-ops-web` and `remote-ops-mcp`. Subsequent deployments can retain an already installed engine. Set `KNOWLEDGE_ENGINE_ENABLED=false` only when intentionally running without this backend. `npm run build` remains the standard application build and does not download or compile Go.

Runtime state defaults to `runtime/knowledge-engine`, or the absolute directory in `KNOWLEDGE_ENGINE_HOME`. Nonstandard Web ports require the installer `--gateway-url http://127.0.0.1:<port>/internal/knowledge-engine/v1`; `--port` sets the private engine port. The browser and MCP clients still connect only to Relay.

## Configure and use

1. In Relay **Knowledge → Integrated control plane → Providers**, configure an embedding provider and optionally Wiki/Rerank providers. Existing **Index & Providers** manages the same encrypted registry.
2. Test the remote model. Embeddings must return the configured dimension. Select the providers for the Product engine and initialize/reconcile. Web startup also retries bounded initialization when the private engine starts more slowly.
3. Import Product source data through Relay. The importer creates/updates the canonical Product Document, assigns a stable `topic_group_id`, chunks the local source and automatically queues `wiki_generation`; no operator-created migration is required for Wiki generation.
4. The background generator groups related sources into one article, validates section citations and saves a draft. In **Knowledge → Operations → Wiki generation**, choose **Preview topics** and then **Generate**, **Update** or **Retry** on a single row. The selected job stays at the top with the article title, status and a link to the available page. **Retry this article** queues only that topic. To do the same via HTTP, post `{"topicGroupIds":["<topic-id>"],"retryFailed":true}` to `/api/knowledge/wiki/generation`. Use `GET /api/knowledge/wiki/generation?view=jobs&jobId=<job-id>` to follow it. **Generate new and changed topics** processes all eligible topics in the current scope.
   The evidence and writing steps each allow at least 180 seconds per model attempt by default. Set `WIKI_GENERATION_TIMEOUT_MS` to change this minimum, up to 600000 ms. A longer configured provider timeout takes precedence. Health probes and other model calls keep their own timeouts. The ingestion worker still has its overall time limit.
5. Open **Knowledge → Wiki** to browse the persisted multi-dimensional directory. The display groups pages by product area and stable content family (for example API or Documentation). Families with multiple Wiki topics appear under **Topic families**; one-off topics remain under **Other topics** without an artificial alphabet bucket. The original graph-derived path remains stored as page context. This keeps high-cardinality API namespaces and pages without a Solution value aggregated without merging their Wiki identities. The desktop reader keeps the expandable directory beside the selected page; on narrow screens it stacks the directory above the reader. Directory assignments are persisted in Relay and refreshed for the affected topic family when a new generated page or version arrives, so adding documents does not reshuffle unrelated folders. Wiki search is debounced in the browser and filtered server-side. Select a version, inspect differences, follow the page TOC, inspect the graph-derived path, and open section-level source citations. Once a local generated page exists, its verified Product topic hides the corresponding legacy engine pages from the directory. Review and publish the draft separately.

Candidate HTTP, MCP and worker calls share the managed adapter and the same provider policy within one Node process. Cancellation and the compiler request deadline cover queue waiting and retries as well as the active request. Provider quota counts admitted logical calls; retries are not charged as separate quota entries, while a call that times out after entering the queue still consumes its entry. The counters are not shared between Web, MCP and other processes and reset on process restart. Treat configured limits as local operational controls, not a global HTTP-call or monetary spending cap.

Normalized local Product bodies may already be Markdown even when their original source path ends in `.html`. The engine ingest normalizer preserves fenced/inline code and canonical anchors. Parser version and raw source hash remain part of the Product Document and engine projection identity; re-importing a changed source automatically creates a new generation fingerprint and queues Wiki regeneration. Historical engine mappings remain auditable and are not a second Product domain object.
When the Product graph extraction version changes, rebuild existing projections before validating new directory paths: `KNOWLEDGE_DB_PATH=... DB_PATH=... npm exec tsx scripts/rebuild-product-graph.ts`. The rebuild is bounded, idempotent and resumable; without it, only newly imported Product documents receive the updated heading ancestry.

## Model logs and retained historical logs

The pinned upstream v0.8.3 `LogRequest` originally wrote complete chat messages at INFO. Turning off `LLM_DEBUG_LOG` alone did not disable that path. Relay's patch replaces it with fixed numeric/boolean request statistics (`body_bytes`, `message_count`, `stream`, `body_logged=false`) and removes provider response bodies and transport details from model error strings. Private response bodies remain available in memory for capability detection; they must not be formatted into logs or reports. This patch is part of the managed bundle, not a manual edit on the deployment host.

The launcher also forces `LOG_LEVEL=warn`, `LLM_DEBUG_LOG=false` and `WEKNORA_LLM_STREAM_RAW_DUMP=false`. It uses an environment allowlist rather than inheriting provider tokens or raw-dump settings, and restricts `engine.log` to mode 0600. Keep these settings in place when investigating a failure. Do not enable prompt/completion dumps; use request IDs, status, latency, usage and fixed error categories for diagnostics. Changes to the pinned source require renewed patch review, regression tests and a real call with an incremental log scan.

The 2026-10-25 nonproduction audit found original messages in the old engine log, although the approved provider token values were absent from the scanned files and database fields. Those original log records were preserved, with access restricted to mode 0600. Installing the patch does not sanitize old logs or backups. Keep them out of Git, support bundles, shared search and public reports; preserve private forensic copies under the deployment's retention policy. Redaction, rotation or deletion of historical records is a separate authorized operation. This verification performed none of those operations and made no production changes.

The [log-safety acceptance report](verification/model-log-safety-acceptance.md) distinguishes the actual patched-binary call at WARN from the upstream regression tests at INFO. A zero-match snapshot is bounded evidence: it does not certify every future model response, every application logger, Candidate queue isolation, or unscanned storage. Model output and audit scans must be repeated for the actual feature acceptance run.

## Recovery and backup

```sh
node scripts/knowledge-engine.mjs status
node scripts/knowledge-engine.mjs wait
```

PM2 owns normal lifecycle. Stop its engine process before using manual `stop`, `backup`, `restore` or `install`; do not run a second launcher alongside PM2. The launcher verifies PID, executable and start identity before signaling processes.

For a consistent release backup, stop writes and all Relay/engine processes, create SQLite backups of Relay's application and Knowledge databases, preserve Evidence files and the provider encryption key, then run `node scripts/knowledge-engine.mjs backup`. The engine backup includes source files, SQLite state and private engine/control configuration. Keep these components from the same checkpoint. Backups contain secrets and private documents and require private storage.

`restore <backup-directory>` requires an empty installed runtime data directory and a matching pinned engine version; it refuses to overwrite existing data. Restore the corresponding Relay databases, Evidence and keys as part of the same recovery. Recheck health, publication routing, source citations, Memory and Evidence before reopening traffic.

A migration rollback switches routing to `relay_local` and stages affected engine mappings; it preserves both stores. Engine reindex completion requires a ready current binding, an actually published migration, verified chunks/source manifests and coverage of all previously published sources, including migrations subsequently rolled back. Cleanup remains a dry run; no local Product index is removed by this integration.

## Acceptance limits

See the verification report for measured results. Provider probes, synthetic protocol tests, or five normalized samples do not prove raw CHM/ZIP ingestion, a 5372-page migration, full-corpus recall, or release load/recovery requirements. Issues stay open until their own acceptance criteria have evidence. Real test artifacts contain IDs, hashes, status, latency and counts; exclude raw prompts, document text, credentials and hidden model reasoning.

## Candidate scope upgrade and review

Migration041 stores a trusted scope snapshot for newly compiled Candidates. It does not infer scopes for old records. An old or mismatched Candidate-derived Case remains stored, with its original text, Evidence and lifecycle, but cannot participate in default confirmed-memory retrieval until a reviewer opens the Candidate, checks the displayed current Session scope and submits **Review current Session scope** with an audit reason. The request includes the displayed Session timestamp; reload if it changed. Rejected Candidates remain terminal and require a new Candidate.

A newly promoted Case is a draft. Open its Case link, review the Evidence, then use **Mark reproduced** and **Mark verified** only when those checks actually occurred in the displayed scope. Verification enables scoped reuse; it does not authorize cross-project reuse. Existing global bindings cannot widen a Candidate-derived Case beyond its trusted project.

## MCP compatibility and fault behavior

The public Knowledge MCP surface consists of `knowledge_search`, `knowledge_get`, `memory_search`, `knowledge_confirmed_memory_get`, and `memory_capture`. Older Knowledge tools and Resources are removed. Product document IDs remain subject to publication, classification, and user authorization. Knowledge responses retain structured JSON/citations with a 16 MiB bound; oversized payloads fail explicitly.

`knowledge_search` and the corresponding HTTP search combine Product citations with Relay confirmed memory. On Product availability/timeout/rate-limit/upstream-authentication failure, `references` and authoritativeDocs are empty and `contextPack.degraded.productKnowledge` identifies the category; authorized Relay Memory remains available. A Relay ACL violation or malformed/unverified source reference still fails closed. Product-only reads fail explicitly during an outage and never silently use stale local content.


## Durable Candidate jobs

The web worker processes administrator-approved historical batches and optional extraction for new work. Automatic intake is disabled by default. Capture records observations and evidence without making model requests. Local agents can submit curated lessons through `memory_capture` even without a model. Every publication requires human review. See [Knowledge access and migration](knowledge-access.md).

A worker claims a bounded lease and heartbeats it; model calls run outside SQLite write transactions. A persisted result can recover without another model call. If a process disappears after a remote call but before persistence, an expired uncertain job is failed for explicit reviewer retry. It cannot guarantee exactly-once model billing. Capture/outbox/dead-letter paths remain independent and must be covered by their own deployment acceptance.

## Withdrawing migrated sources

Migration043 adds `withdrawn` mappings and their reason/time. Formal source deprecation atomically withdraws linked migration mappings, including late links, without rewriting the historical report, source manifest, external IDs or rollback evidence. Current `mappingCounts` show withdrawn records separately. Historical published reports describe their original checkpoint; they are not a claim that every source is still active.

A withdrawn mapping is terminal and cannot be republished or retried through its old migration. Correct the source/parser version, stage a new migration, validate actual stored content/chunks and publish it. This preserves the failed/retired evidence and prevents an old migration from silently reactivating a deprecated source.


## Local test execution

`npm test` runs every test file with a maximum of4 concurrent test processes. On a20-logical-CPU workstation, the default test-runner parallelism caused an MCP subprocess to receive no ready response within the existing15-second limit, while the isolated5-test MCP suite passed with the first scenario completing in2.54 seconds. The concurrency bound prevents excessive simultaneous TypeScript/server startup; it does not skip tests or enlarge the server readiness timeout.

Wiki review mutations use an immediate local transaction to reload authorization, publication state, revision and source snapshots after the upstream request. A concurrent review or withdrawal returns a conflict and requires reload. An upstream edit/revert may already have created a new upstream revision before a local conflict is detected; the conflict does not publish it or record a successful local review. Deprecated pages retain sources/history and have no editing/publication controls.

## Full-corpus migration and provider admission

Migration044 records logical provider admissions in SQLite before each invocation, including existing-provider configuration and token replacement probes. Calls from separate processes and after restarts share the same allowance; failed or ambiguous calls are not refunded. Retries within one invocation remain part of that logical call, so physical HTTP requests can exceed the logical count. Initial probes for a new, unsaved provider have no existing provider quota. Existing quota-bearing providers receive one pre-upgrade window of cooldown because earlier successful calls were not durably counted. Never clear the ledger to resume work.

Migration045 records each ingestion attempt's ownership token and parent PID before dispatch. Competing Web/MCP dispatchers cannot fail each other's work; stale attempts cannot overwrite newer progress. Startup preserves a still-live owner's job. PID reuse is conservatively treated as live and may require operator inspection. Interrupted attempts keep their accepted external document IDs and require an explicit retry; retries poll those IDs rather than uploading them again. An upstream terminal parse failure is not automatically reparsed or billed again.

Async Product migration processes at most25 documents or five minutes in a pass. The persisted source manifest remains immutable across passes. A yielded job stays queued with its next eligible time, and the migration stays created until every source has a terminal result. Publication still requires exact source, chunk, scope, hash and model-generation validation. A failed source is retried only when explicitly requested; a normal continuation does not repeatedly retry failures.

The optional `ingestionProfile: "bulk"` initialization setting retains the current KB and models, enables real vector/keyword indexing and defers optional summary/question synthesis. Wiki indexing is disabled during this profile. The pinned engine also makes existing Wiki pages temporarily inaccessible while disabled; their pages and revisions remain stored. Restore `ingestionProfile: "standard"` after the migration. This does not backfill Wiki for every imported document; full-corpus indexing and Wiki generation are separate acceptance claims. Initialization is rejected while a Product migration is queued or running.

For bulk ingestion, the source's `engineAcceptance` metadata supplies a content-bound estimate of the logical embedding sub-batches. The worker waits until the provider has enough window capacity for that document. This is a forecast, not a reservation: concurrent consumers can cause a hard gateway denial, but cannot bypass the durable quota. A changed source body, missing estimate or document larger than a whole allowance fails explicitly. Provider disable/model/index changes during ingestion invalidate verification while preserving the accepted external ID.

Use the current provider concurrency/retry policy and actual admission counters in acceptance reports. Do not silently raise limits, reset counters by restarting, call synthetic vectors an actual migration, or count uploaded-but-unverified documents as published. Any temporary acceptance quota increase needs explicit authorization and a recorded restoration boundary.

Each logical provider invocation freezes its model generation and endpoint. Queued requests, retries and asynchronous credential resolution recheck that identity before HTTP; a changed binding returns `model_binding_stale` without another admission or upstream circuit failure. A credential reference changed during resolution returns `provider_credentials_changed` before transmitting the retired secret. Later invocations resolve the current credential normally. Already transmitted requests cannot be recalled by a subsequent rotation.

Reindex completion can combine separately published project/environment migrations for one model generation. Every supplemental migration must pass the same complete manifest, source-body, scope, parser, chunk and model proof as the active migration. Staged replacements do not count, and all previously published source aliases still require coverage. Completion records the validated migration IDs, leaves routing unchanged and preserves both old and new index rows.

## Browser source and Wiki verification

Open **Knowledge → Integrated control plane → Providers** for managed model configuration and provenance, **Product engine** for staged/published/deprecated documents, and **Wiki** for source-backed pages and revisions. Keep the project/environment selector on the intended scope. Product Documents also exposes version, Solution, module, language and status filters, with server-side pagination.

Open a Wiki page before following an internal `[[slug|label]]` reference. Relay resolves the target only when it already has an authorized binding in the selected scope; an unavailable binding returns a scoped not-found result. Back and refresh preserve the selected page. Source-document links retain that scope and open the hash-verified original normalized body. Check tables/code/anchors in **Document content**, and actual indexed fragments separately in **Source sections and chunks**. Relative source-file and image references do not imply an authorized asset-download endpoint.

Generated Wiki pages remain drafts until source statements are reviewed. Successful generation, valid citations and a green provider status do not establish factual support. Use the [current acceptance checkpoint](verification/knowledge-acceptance-20261026.md) for observed quality gaps and issue decisions. Do not publish the failed-quality acceptance drafts merely to complete a UI checklist.
