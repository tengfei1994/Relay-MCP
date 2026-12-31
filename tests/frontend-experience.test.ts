import assert from "node:assert/strict";
import test from "node:test";
import { activityView, legacyConsolePath, returnPath } from "../frontend/src/lib/consoleRoute.js";
import { applyDocumentQuery, readDocumentQuery } from "../frontend/src/knowledge/document-filters.js";
import { jobTimeline, sameJobProject } from "../frontend/src/lib/job-timeline.js";

test("login restores only local console paths with their query and fragment", () => {
  const link = "/knowledge/confirmed-memory?q=release#entry";
  assert.equal(returnPath(link, "/admin"), link);
  for (const value of [undefined, {}, "//example.com", "https://example.com", "/login", "/jobs/..//example.com", "/jobs/../apply", "/jobs/%2e%2e/unknown"]) {
    assert.equal(returnPath(value, "/workspace"), "/workspace");
  }
});

test("one Activity entry keeps old session views, filters and job bookmarks", () => {
  assert.equal(activityView(""), "jobs");
  assert.equal(activityView("?view=history&status=completed"), "sessions");
  assert.equal(activityView("?view=sessions"), "sessions");
  assert.equal(activityView("?view=jobs"), "jobs");
  assert.equal(activityView("?view=sessions&job=123"), "jobs");
  assert.equal(legacyConsolePath("jobs", "?job=a%2Fb&q=run%2B1&status=failed&sort=oldest", "#log"),
    "/activity?job=a%2Fb&q=run%2B1&status=failed&sort=oldest#log");
  assert.equal(legacyConsolePath("instances", "", ""), "/servers?expand=windows");
  assert.equal(legacyConsolePath("instances", "?serverId=42", ""), "/servers?serverId=42&expand=42");
});

test("document list keeps the scope and resets pagination on a new search", () => {
  const current = new URLSearchParams("environment=qa&product=Old&offset=50&language=zh");
  const updated = applyDocumentQuery(current, { product: " LIMS ", documentType: "pdf", q: " A+B ", status: "verified" }, false);
  assert.equal(updated.get("environment"), "qa");
  assert.equal(current.get("offset"), "50");
  assert.ok(!updated.has("offset") && !updated.has("language"));
  assert.deepEqual(readDocumentQuery(new URLSearchParams(updated.toString()), false), {
    product: "LIMS", documentType: "pdf", q: "A+B", status: "verified",
  });
});

test("passage filters survive refresh and exclude unsupported list filters", () => {
  const current = new URLSearchParams("projectId=2&offset=25&documentType=pdf&product=LIMS");
  const draft = { q: " release ", documentType: "pdf", sampleManagerVersion: "21.3", language: "en", solution: "QA", module: "Lab" };
  const passages = applyDocumentQuery(current, draft, true);
  assert.equal(passages.get("projectId"), "2");
  assert.equal(passages.has("offset"), false);
  assert.equal(passages.has("documentType"), false);
  assert.equal(passages.has("product"), false);
  const expected = { q: "release", sampleManagerVersion: "21.3", language: "en", solution: "QA", module: "Lab" };
  assert.deepEqual(readDocumentQuery(new URLSearchParams(passages.toString()), true), expected);
  assert.deepEqual(readDocumentQuery(applyDocumentQuery(current, draft, false), false), { ...expected, documentType: "pdf" });
  assert.equal(applyDocumentQuery(passages, {}, true).toString(), "projectId=2");
});

const job = {
  id: "snapshot", projectId: "12", project: "Lab", kind: "snapshot", retrySafe: false,
  status: "failed", startedAt: "2026-01-01T10:00:00Z", finishedAt: "2026-01-01T10:00:02Z",
  logs: [0, 1, 2].map(t => ({ at: "2026-01-01T10:00:0" + t + "Z", message: "event", level: "info" as const })),
};

test("matching jobs use IDs even when names are identical, with a fallback for legacy rows", () => {
  assert.equal(sameJobProject(job, { id: 13, name: "Lab" }), false);
  assert.equal(sameJobProject(job, { id: 12, name: "Renamed" }), true);
  assert.equal(sameJobProject({ ...job, projectId: undefined }, { id: 13, name: "Lab" }), true);
});

test("timeline counts each event once, including an exact boundary and finish", () => {
  const parts = jobTimeline(job);
  assert.deepEqual(parts.map(p => p.logs.length), [1, 2]);
  assert.deepEqual(parts.flatMap(p => p.logs), job.logs);
  assert.deepEqual(jobTimeline({ ...job, startedAt: "unknown" }), []);
  assert.deepEqual(jobTimeline({ ...job, finishedAt: job.startedAt }), []);
  assert.equal(jobTimeline({ ...job, finishedAt: undefined }).at(-1)?.end, 2000);
});

test("live timeline extends to the most recent heartbeat and ignores invalid times", () => {
  const parts = jobTimeline({
    ...job, finishedAt: undefined, lastHeartbeatAt: "2026-01-01T10:00:12Z",
    logs: [...job.logs, { at: "unknown", level: "stderr", message: "no timestamp" }],
  });
  assert.equal(parts.length, 6);
  assert.equal(parts.at(-1)?.end, 12000);
  assert.deepEqual(parts.flatMap(p => p.logs), job.logs);
});
