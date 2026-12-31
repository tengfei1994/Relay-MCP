import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { knowledgeNavigation, knowledgeRouteScope, primaryNavigation, managePages, manageHome, managePage, routeLabel } from "../frontend/src/components/shell/navigation.js";

const root = join(process.cwd(), "frontend", "src");
const read = (...parts: string[]) => readFileSync(join(root, ...parts), "utf8");

test("Knowledge pages use shared standard and workspace frames", () => {
  const frame = read("components", "knowledge", "KnowledgeFrame.tsx");
  assert.match(frame, /AppPageFrame as StandardPage/);
  assert.match(frame, /AppPageFrame as WorkspacePage/);
  for (const file of ["KnowledgeOverview.tsx", "KnowledgeMemory.tsx", "KnowledgeProject.tsx", "KnowledgeSource.tsx"]) {
    assert.match(read("pages", file), /StandardPage/);
  }
  for (const file of ["KnowledgeOperations.tsx", "KnowledgeIntegrated.tsx", "KnowledgeWikiGeneration.tsx"]) {
    assert.match(read("pages", file), /<ManageFrame>/);
  }
  assert.match(read("components","knowledge","ManageFrame.tsx"), /<StandardPage/);
  assert.match(read("pages", "KnowledgeProduct.tsx"), /WorkspacePage/);
  assert.match(read("pages", "KnowledgeWiki.tsx"), /WorkspacePage/);
});

test("Knowledge navigation gives every capability one canonical visible owner", () => {
  const integrated = read("pages", "KnowledgeIntegrated.tsx");
  const operations = read("pages", "KnowledgeOperations.tsx");
  assert.match(integrated, /legacyTabRedirects/);
  assert.doesNotMatch(integrated, /\[\"sessions\", \"Sessions\"/);
  assert.doesNotMatch(integrated, /\[\"candidates\", \"Candidates\"/);
  assert.doesNotMatch(integrated, /\[\"wiki\", \"Wiki\"/);
  const panes = ["ProviderSettings", "ProviderConnections", "ModelLibrary", "EngineAssignments", "Intake"]
    .map(name => read("components", "knowledge", name + ".tsx"));
  assert.doesNotMatch([integrated, ...panes].join("\n"), /Configured models|Configure standalone model|Model connections|Processing defaults|IntakeDefaults|ProviderSetupForm/);
  assert.doesNotMatch(panes[1], /Combobox|Refresh catalog|knowledgePrepareModel|knowledgeEngineInitialize/);
  assert.doesNotMatch(panes[2], /knowledgeConnectionCreate|knowledgeConnectionEdit|intakeConfigure|knowledgeEngineInitialize/);
  assert.match(panes[3], /knowledgeEngineInitialize/);
  assert.match(panes[3], /intakeConfigure/);
  assert.doesNotMatch(operations, /ProviderSetupForm/);
  assert.doesNotMatch(operations, /Modify<\/|Delete provider/);
  assert.deepEqual(managePages.filter(page => !page.adminOnly).map(p => p.label), ["Connections","Models"]);
  assert.deepEqual(managePages.filter(page => page.group === "Operations").map(p => p.label),
    ["Capture","Ingest","Search index","Wiki generation","Release checks"]);
  assert.deepEqual(managePages.filter(page => page.group === "Configuration").map(p => p.label),
    ["Connections","Models","Engine assignments"]);
  for (const page of managePages) {
    assert.deepEqual(knowledgeNavigation.filter(item => item.matches(page.path)).map(item => item.label), ["Manage"]);
    assert.equal(managePage(page.path + "/"), page);
    assert.equal(routeLabel(page.path, ""), page.label + " · Manage");
    assert.equal(manageHome(true, page.path), page.path);
    assert.equal(manageHome(false, page.path), page.adminOnly ? "/knowledge/integrated/providers" : page.path);
  }
  assert.equal(manageHome(true,"https://other.example"), "/knowledge/operations/index");
  assert.equal(managePage("/knowledge/integrated/gates/extra"), undefined);
  assert.equal(managePage("/knowledge/integrated/GATES")?.adminOnly, true);
  assert.equal(managePage("/knowledge/operations/%69ndex")?.adminOnly, true);
  assert.equal(managePage("/knowledge/%6fperations/capture")?.id, "capture");
  assert.equal(managePage("/knowledge/operations%2Findex"), undefined);
  assert.equal(managePage("/knowledge/operations/%"), undefined);
});

test("Manage and Wiki keep the explicit project together with its environment", () => {
  const scope = (query: string) => knowledgeRouteScope(new URLSearchParams(query));
  assert.deepEqual(scope("projectId=17&environment=Staging&jobId=123"), {projectId:"17", environment:"Staging"});
  assert.deepEqual(scope("projectId=17"), {projectId:"17", environment:undefined});
  assert.deepEqual(scope("environment=QA"), scope(""));
  assert.deepEqual(scope("projectId=%20&environment=QA"), scope(""));
});

test("Knowledge sub-navigation uses exact matching for Overview", () => {
  const overview = knowledgeNavigation.find((item) => item.path === "/knowledge");
  assert.ok(overview?.matches("/knowledge"));
  assert.equal(overview?.matches("/knowledge/wiki"), false);
  assert.deepEqual(knowledgeNavigation.filter((item) => item.matches("/knowledge/wiki")).map((item) => item.label), ["Wiki"]);
});

test("Console content, top bar and Knowledge navigation share one responsive gutter", () => {
  const shell = read("components", "shell", "shell.css");
  for (const selector of [".shell-content-column > main", ".shell-topbar", ".knowledge-section-nav"]) {
    const rule = shell.slice(shell.indexOf(selector)).split("}")[0];
    assert.match(rule, /padding:[^;]*var\(--page-gutter\)/, selector);
  }
  assert.match(shell, /scrollbar-gutter:\s*stable/);
  assert.doesNotMatch(shell, /--page-max|shell-footer/);
  const styles = [shell, read("components", "knowledge", "knowledge-frame.css"), read("components", "knowledge", "manage.css"),
    ...["project-files.css", "wiki.css", "tools.css"].map(file => read("pages", file))].join("\n");
  const frames = styles.match(/\.(?:app-page-frame[\w-]*|knowledge-page-frame[\w-]*|knowledge-section-nav-inner|project-workbench|wiki-route-shell|catalog-frame|km-frame)\s*\{[^}]*\}/g);
  assert.ok(frames?.length);
  for (const rule of frames) assert.doesNotMatch(rule, /max-width\s*:|margin-inline:\s*auto|padding(?:-inline)?\s*:/);
});

test("Activity and Servers each have one entry and preserve legacy links", () => {
  const app = read("App.tsx");
  assert.match(app, /<Route path="activity" element=\{<ActivityPage \/>\} \/>/);
  assert.match(app, /<LegacyConsoleRoute page="jobs"/);
  assert.match(app, /<LegacyConsoleRoute page="instances"/);
  assert.deepEqual(primaryNavigation.filter((item) => item.label === "Activity").map((item) => item.path), ["/activity"]);
  assert.deepEqual(primaryNavigation.filter(item => item.label === "Servers").map(item => item.path), ["/servers"]);
  assert.ok(!primaryNavigation.some(item => item.path === "/jobs" || item.path === "/instances"));
});
