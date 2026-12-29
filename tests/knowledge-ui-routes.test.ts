import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { modelLibraryStatus, modelTestStatus } from "../frontend/src/knowledge/provider-models.js";
import { pageTabNavigation } from "../frontend/src/components/shell/navigation.js";

const root = join(process.cwd(), "frontend", "src");

test("Model status distinguishes untested credentials from test results", () => {
  const model = { id: "rerank", kind: "rerank", status: "ready", modelId: "v2" };
  const lastTestAt = "2026-12-01T00:00:00.000Z";
  assert.equal(modelTestStatus({ ...model, connectionId: "one", status: "degraded" }), "Untested");
  assert.equal(modelTestStatus(model), "Untested");
  const disabled = { ...model, status: "disabled", lastErrorCode: "timeout" };
  assert.equal(modelLibraryStatus([]), "Untested");
  assert.equal(modelLibraryStatus([], true), "Missing from catalog");
  assert.equal(modelLibraryStatus([{ ...model, lastTestAt, lastErrorCode: "timeout", reindexRequired: true }], true),
    "Missing from catalog · Test failed · Reindex pending");
  assert.equal(modelLibraryStatus([disabled]), "Disabled");
  assert.equal(modelLibraryStatus([disabled, model]), "Untested · Partially disabled");
  assert.equal(modelLibraryStatus([{ ...model, reindexRequired: true }]), "Reindex pending · Untested");
  assert.equal(modelLibraryStatus([disabled, { ...model, id: "wiki", kind: "wiki_llm", lastTestAt }]), "Partially disabled");
  assert.equal(modelTestStatus({ ...model, lastTestAt }), "Test passed");
  assert.equal(modelTestStatus({ ...model, lastTestAt, reindexRequired: true }), "Reindex pending");
  assert.equal(modelTestStatus({ ...model, lastTestAt, lastErrorCode: "timeout" }), "Test failed");
});

test("Memory keeps two daily tabs and leaves historical job drafts out of overview counts", () => {
  assert.deepEqual(pageTabNavigation.memory.map(t => [t.label, t.path]), [
    ["Project memory", "/knowledge/memory"], ["Review", "/knowledge/memory-submissions"],
  ]);
  const overview = readFileSync(join(root, "pages", "KnowledgeOverview.tsx"), "utf8");
  assert.match(overview, /projectReviewCount/);
  assert.doesNotMatch(overview, /knowledgeCandidateInsights/);
});

test("Knowledge information architecture exposes every #37 route", () => {
  const app = readFileSync(join(root, "App.tsx"), "utf8");
  const navigation = readFileSync(join(root, "components", "shell", "navigation.ts"), "utf8");
  const requiredRoutes = [
    "knowledge", "knowledge/wiki", "knowledge/product-docs", "knowledge/product-docs/imports", "knowledge/product-docs/versions", "knowledge/product-docs/search",
    "knowledge/evidence", "knowledge/candidates", "knowledge/cases", "knowledge/patterns", "knowledge/playbooks",
    "knowledge/operations/capture", "knowledge/operations/ingest", "knowledge/operations/index",
    "knowledge/operations/wiki-generation",
  ];
  for (const route of requiredRoutes) assert.match(app, new RegExp(`path=\\"${route.replaceAll("/", "\\/")}\\"`));
  assert.match(app, /path="knowledge\/operations\/wiki-generation" element=\{user\?\.isAdmin \? <KnowledgeWikiGeneration \/> : <Navigate/);
  assert.match(navigation, /Product docs/);
  assert.match(navigation, /Capture/);
  assert.match(navigation, /Wiki/);
  assert.match(navigation, /adminOnly/);
});

test("top-level Server and Project pages use the shared adaptive page frame", () => {
  const frame = readFileSync(join(root, "components", "shell", "AppPageFrame.tsx"), "utf8");
  const shell = readFileSync(join(root, "components", "shell", "shell.css"), "utf8");
  const servers = readFileSync(join(root, "pages", "Servers.tsx"), "utf8");
  const projects = readFileSync(join(root, "pages", "Projects.tsx"), "utf8");
  assert.match(frame, /app-page-frame/);
  assert.match(shell, /app-page-frame-standard/);
  assert.match(shell, /app-page-frame-wide/);
  assert.match(shell, /app-project-sidebar/);
  assert.match(servers, /<AppPageFrame>/);
  assert.doesNotMatch(servers, /className="page max-w-3xl"/);
  assert.match(projects, /<AppPageFrame variant="wide"/);
  assert.match(projects, /app-workspace-panel/);
});

test("Project workspace exposes file preview, rename, and delete controls", () => {
  const client = readFileSync(join(root, "api", "client.ts"), "utf8");
  const projects = readFileSync(join(root, "pages", "Projects.tsx"), "utf8");
  assert.match(client, /previewFile/);
  assert.match(client, /renameFile/);
  assert.match(client, /deleteFile/);
  assert.match(projects, /Preview/);
  assert.match(projects, /Rename/);
  assert.match(projects, /Delete/);
  assert.match(projects, /<ConfirmDialog[\s\S]*?onConfirm=\{confirmDeleteFile\}/);
  assert.match(projects, /File preview/);
  assert.match(projects, /Delete \$\{deleteFileTarget/);
});

test("Knowledge planes keep global Product and project runtime scope distinct", () => {
  const product = readFileSync(join(root, "pages", "KnowledgeProduct.tsx"), "utf8");
  const project = readFileSync(join(root, "pages", "KnowledgeProject.tsx"), "utf8");
  const operations = readFileSync(join(root, "pages", "KnowledgeOperations.tsx"), "utf8");
  assert.match(product, /Versioned documentation/);
  assert.match(product, /sampleManagerVersion/);
  assert.match(product, /View search index/);
  assert.doesNotMatch(product, /knowledgeOperationsRebuildIndex/);
  assert.match(product, /Copy citation/);
  assert.match(product, /Batch-correct low-confidence/);
  assert.match(product, /useSearchParams/);
  assert.match(project, /ScopeBanner/);
  assert.match(project, /Accept & create Case/);
  assert.match(project, /Supporting Cases/);
  assert.match(project, /Proposed Skill diff|Skill diff proposal/);
  assert.match(project, /Runtime Observation/);
  assert.match(project, /Technical details/);
  assert.match(project, /Manage Evidence links/);
  assert.match(project, /Environment/);
  assert.match(operations, /dead-letter/i);
  const index = readFileSync(join(root, "components", "knowledge", "SearchIndex.tsx"), "utf8");
  assert.match(index, /Clear local embeddings/);
  assert.match(index, /external knowledge engine’s index stays unchanged/);
  assert.match(index, /Rebuild the text index/);
  assert.match(index, /all projects/);
  assert.doesNotMatch(index, /knowledgeOperationsProviders\(|knowledgeOperationsTestProvider\(/);
  assert.doesNotMatch(operations, /Stage timeline/);
  assert.match(operations, /Items and failure output/);
  assert.match(operations, /body\.eventIds = preview\.eventIds/);
  assert.match(operations, /eventLossRisk/);
  assert.match(index, /Last test/);
  assert.doesNotMatch(index, /Last call/);
});

test("Memory workspace is non-linear and separates Candidate Insights from Confirmed Memory", () => {
  const app = readFileSync(join(root, "App.tsx"), "utf8");
  const navigation = readFileSync(join(root, "components", "shell", "navigation.ts"), "utf8");
  const primitives = readFileSync(join(root, "components", "KnowledgePrimitives.tsx"), "utf8");
  const memory = readFileSync(join(root, "pages", "KnowledgeMemory.tsx"), "utf8");
  const overview = readFileSync(join(root, "pages", "KnowledgeOverview.tsx"), "utf8");
  for (const route of ["knowledge/memory", "knowledge/sessions", "knowledge/candidate-insights", "knowledge/confirmed-memory"]) assert.ok(app.includes(route), `missing ${route}`);
  assert.match(navigation, /Memory/);
  assert.match(navigation, /Candidate insights/);
  assert.match(navigation, /Confirmed memory/);
  assert.match(memory, /knowledgeCandidateInsights|knowledgeConfirmedMemories/);
  assert.match(memory, /reviewReason|reviewStatus|audit/i);
  assert.match(memory, /History|Reviewed/);
  assert.match(overview, /to="\/knowledge\/memory"/);
  assert.doesNotMatch(overview, /to="\/knowledge\/candidates"/);
  assert.doesNotMatch(primitives, /Evidence.*→.*Observation.*→.*Candidate.*→.*Case.*→.*Pattern.*→.*Playbook/);
});

test("all Memory sub-navigation tabs share the same PageTabs bar without conflicting local nav", () => {
  const app = readFileSync(join(root, "App.tsx"), "utf8");
  const memory = readFileSync(join(root, "pages", "KnowledgeMemory.tsx"), "utf8");
  const project = readFileSync(join(root, "pages", "KnowledgeProject.tsx"), "utf8");
  const memoryTabPaths = [
    "knowledge/memory",
    "knowledge/sessions",
    "knowledge/evidence",
    "knowledge/observations",
    "knowledge/candidate-insights",
    "knowledge/confirmed-memory",
    "knowledge/memory-submissions",
  ];
  for (const path of memoryTabPaths) {
    assert.match(app, new RegExp(`path="${path.replaceAll("/", "\\/")}" element=\\{<(KnowledgeMemory|KnowledgeProject) />\\}`));
  }
  assert.match(memory, /<PageTabs section="memory"/);
  assert.match(project, /<PageTabs section="memory"/);
  assert.doesNotMatch(project, /aria-label="Knowledge records"/);
  assert.doesNotMatch(project, /\[\s*"evidence",\s*"observations",\s*"candidates"/);
  assert.doesNotMatch(project, /item === "candidates" \? "Candidate insights"/);
  assert.match(project, /<ProjectList key=\{section\}/);
});

test("Wiki generation UI exposes normalized progress and job-scoped pause/resume controls", () => {
  const client = readFileSync(join(root, "api", "client.ts"), "utf8");
  const wiki = readFileSync(join(root, "pages", "KnowledgeIntegrated.tsx"), "utf8");
  const generation = readFileSync(join(root, "pages", "KnowledgeWikiGeneration.tsx"), "utf8");
  assert.match(client, /knowledgeWikiGenerationControl/);
  assert.match(generation, /setTimeout/);
  assert.match(generation, /processed/);
  assert.match(generation, /percent/);
  assert.match(generation, /triggerKind/);
  assert.match(generation, /Pause/);
  assert.match(generation, /Resume/);
  assert.match(generation, /controlState/);
  assert.match(generation, /jobsPage/);
  assert.match(generation, /topicsPage/);
  assert.match(generation, /Topic generation markers/);
  assert.match(generation, /generationStatus/);
  assert.match(generation, /Previous/);
  assert.match(generation, /Next/);
  assert.match(generation, /<ManageFrame>/);
  assert.doesNotMatch(wiki, /knowledgeWikiGeneration\(/);
  assert.doesNotMatch(wiki, /pausedGeneration/);
  assert.match(wiki, /Wiki topic outline/);
  assert.match(wiki, /WikiTopicReader/);
  assert.match(wiki, /knowledgeWikiNavigation/);
  assert.match(navigationText(), /label: "Wiki generation"[\s\S]*adminOnly: true/);
  assert.match(generation, /const isAdmin = Boolean\(user\?\.isAdmin\)/);
  assert.match(generation, /if \(!isAdmin \|\| !generation\)/);
  assert.match(generation, /Latest article update/);
  assert.match(generation, /Retry this article/);
  assert.match(generation, /topicGroupIds: \[selected.topicGroupId\]/);
  assert.match(generation, /withKnowledgeScope\("\/knowledge\/wiki\?wikiPage=/);
  assert.match(generation, /activeJobs.some\(job => job.controlState !== "paused"\)/);
  assert.match(generation, /view: "jobs"/);
});

function navigationText(): string {
  return readFileSync(join(root, "components", "shell", "navigation.ts"), "utf8");
}
