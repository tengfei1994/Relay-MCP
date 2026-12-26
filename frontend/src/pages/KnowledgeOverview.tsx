import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../App";
import { useProjectScope } from "../context/ProjectScope";
import { Button, ErrorState, PageHeader, Skeleton } from "../components/ui";
import AttentionList from "../components/knowledge/AttentionList";
import IngestRunList, { type IngestRun } from "../components/knowledge/IngestRunList";
import { StandardPage } from "../components/knowledge/KnowledgeFrame";

import "../components/knowledge/overview.css";

interface IndexData {
  documents: number;
  indexedDocuments: number;
  stale: boolean;
}
interface CaptureData {
  status?: string;
  deadLetterCount?: number;
}

interface OverviewSnapshot {
  projectId: number | undefined;
  index: IndexData;
  indexState: "loading" | "ready" | "error";
  reviewQueues: { label: string; to: string; value: number | string | undefined }[];
  capture: CaptureData | undefined;
  runs: IngestRun[] | undefined;
  runsState: "loading" | "ready" | "error";
  productDocumentCount: number | undefined;
  unlinkedEvidence: number | undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function numberValue(value: unknown, fallback = 0): number {
  const result = typeof value === "number" ? value : Number(value);
  return Number.isFinite(result) ? result : fallback;
}


function indexData(value: unknown): IndexData {
  const payload = record(value);
  const index = record(payload?.index) ?? payload ?? {};
  return {
    documents: numberValue(index.documents),
    indexedDocuments: numberValue(index.indexedDocuments),
    stale: index.stale === true,
  };
}

function captureData(value: unknown): CaptureData | undefined {
  const payload = record(value);
  if (!payload) return undefined;
  return {
    status: typeof payload.status === "string" ? payload.status : undefined,
    deadLetterCount: payload.deadLetterCount === undefined ? undefined : numberValue(payload.deadLetterCount),
  };
}

function runList(value: unknown): IngestRun[] | undefined {
  const payload = record(value);
  if (!Array.isArray(payload?.runs)) return undefined;
  const rawRuns: unknown[] = payload.runs;
  return rawRuns.flatMap((item) => {
    const run = record(item);
    if (!run || (typeof run.id !== "string" && typeof run.id !== "number")) return [];
    return [{
      id: String(run.id),
      sourceLocator: typeof run.source_locator === "string" ? run.source_locator : undefined,
      status: typeof run.status === "string" ? run.status : undefined,
      imported: numberValue(run.imported),
      skipped: numberValue(run.skipped),
      failed: numberValue(run.failed),
    }];
  });
}

function pageTotal(value: unknown): number | undefined {
  const payload = record(value);
  const page = record(payload?.page);
  return page?.total === undefined ? undefined : numberValue(page.total);
}

export default function KnowledgeOverview() {
  const { user } = useAuth();
  const { projectId, loading: scopeLoading, error: scopeError } = useProjectScope();
  const [snapshot, setSnapshot] = useState<OverviewSnapshot>();
  const [loading, setLoading] = useState(true);
  const hasKnowledge = Boolean(user?.knowledgeEnabled || user?.isAdmin);
  const isAdmin = user?.isAdmin === true;
  const requestRef = useRef<AbortController | undefined>(undefined);

  const load = useCallback(async () => {
    if (scopeLoading || !hasKnowledge) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    const candidateQueue = (status: "draft" | "edited") => ({
      label: (status === "draft" ? "Draft candidate insights" : "Edited candidate insights") + (projectId ? " (current project)" : " (all projects)"),
      to: "/knowledge/memory-submissions?" + new URLSearchParams({ source: "insights", status, ...(projectId ? { projectId: String(projectId) } : {}) }),
      value: undefined as number | string | undefined,
    });
    setSnapshot({ projectId, index: indexData(undefined), indexState: "loading", capture: undefined, runs: undefined, runsState: "loading", productDocumentCount: undefined, unlinkedEvidence: undefined,
      reviewQueues: [
        { label: isAdmin ? "Pending Memory submissions (all projects)" : "My pending Memory submissions", to: "/knowledge/memory-submissions?source=submissions&status=pending", value: undefined },
        ...(isAdmin ? [candidateQueue("draft"), candidateQueue("edited")] : []),
      ],
    });
    const update = (change: (current: OverviewSnapshot) => OverviewSnapshot) => {
      if (requestRef.current !== controller || controller.signal.aborted) return;
      setSnapshot(current => current && current.projectId === projectId ? change(current) : current);
    };
    const setQueue = (index: number, value: number | string | undefined) => update(current => ({
      ...current, reviewQueues: current.reviewQueues.map((queue, position) => position === index ? { ...queue, value } : queue),
    }));
    const options = { signal: controller.signal };
    const work: Promise<unknown>[] = [
      api.productDocumentsList({ limit: 1, countOnly: "true" }, options).then(result => update(current => ({ ...current, productDocumentCount: pageTotal(result) }))),
      api.memorySubmissions(0, "pending", 1, options).then(result => setQueue(0, result.page?.total)),
    ];
    if (isAdmin) work.push(
      api.knowledgeOperationsCapture(options).then(result => update(current => ({ ...current, capture: captureData(result) }))),
      api.knowledgeOperationsIndex(options).then(result => update(current => ({ ...current, index: indexData(result), indexState: "ready" })))
        .catch(() => update(current => ({ ...current, indexState: "error" }))),
      api.knowledgeOperationsIngestRuns(8, options).then(result => {
        const runs = runList(result);
        update(current => ({ ...current, runs, runsState: runs ? "ready" : "error" }));
      }).catch(() => update(current => ({ ...current, runsState: "error" }))),
    );
    if (isAdmin) for (const [index, status] of ([ [1, "draft"], [2, "edited"] ] as const)) {
      work.push(api.knowledgeCandidateInsights(projectId, { status, limit: 101 }, options).then(result => setQueue(index, result.insights.length === 101 ? "100+" : result.insights.length)));
    }
    if (projectId !== undefined) work.push(api.knowledgeEvidenceList(projectId, { unlinked: "true", limit: 1 }, options)
      .then(result => update(current => ({ ...current, unlinkedEvidence: pageTotal(result) }))));
    await Promise.allSettled(work);
    if (requestRef.current === controller && !controller.signal.aborted) setLoading(false);
  }, [projectId, scopeLoading, hasKnowledge, isAdmin]);

  useEffect(() => {
    if (!scopeLoading) void load();
    return () => requestRef.current?.abort();
  }, [load, scopeLoading]);

  const current = snapshot?.projectId === projectId ? snapshot : undefined;
  const failedRuns = current?.runs?.filter((run) => /failed|partial/i.test(String(run.status ?? ""))).length;
  const index = current?.indexState === "ready" ? current.index : undefined;
  const statusLabel = !current || current.indexState === "loading" ? "Checking" : !index ? "Unavailable" : index.stale
    ? "Stale" : index.documents === 0 ? "Empty" : "Ready";
  const coverage = index && index.documents > 0 ? Math.min(100, Math.round(index.indexedDocuments / index.documents * 100)) : undefined;
  const captureStatus = current?.capture?.status ? current.capture.status.toLowerCase() : "unknown";

  if (!hasKnowledge) return <StandardPage><ErrorState message="Knowledge access is off" description="Ask your Relay administrator to enable Knowledge for your account." /></StandardPage>;

  return (
    <StandardPage className="overview-page">
      <PageHeader
        title="Knowledge"
        actions={<Button variant="ghost" loading={loading && !current} onClick={() => void load()}><RefreshCw size={15} aria-hidden="true" />Refresh</Button>}
      />
      {scopeError && <p className="mb-3 text-sm text-coral" role="status">Project data is unavailable. Account-level Knowledge is shown below.</p>}
      <section className="knowledge-summary" aria-label="Knowledge overview">
        {isAdmin && <div className="knowledge-summary-index">
          <div className="knowledge-summary-section-heading"><h2>Index coverage</h2>
            <strong data-index={statusLabel.toLowerCase()} role="status">{statusLabel}</strong>
          </div>
          {!current || current.indexState === "loading" ? <Skeleton width="100%" height="46px" /> : index ? (
            <>
              <p>{index.indexedDocuments.toLocaleString()} of {index.documents.toLocaleString()} documents indexed</p>
              {coverage !== undefined && <progress value={coverage} max={100} aria-label="Document index coverage">{coverage}%</progress>}
              {index.stale && <Link className="section-link" to="/knowledge/operations/index">View index controls</Link>}
            </>
          ) : <p>Index coverage could not be checked. Use Refresh to try again.</p>}
        </div>}
        <div className="knowledge-summary-attention">
          <div className="knowledge-summary-section-heading"><h2>Review queues</h2></div>
          {current ? <AttentionList reviewQueues={current.reviewQueues} unlinkedEvidence={current.unlinkedEvidence} failedRuns={failedRuns} isAdmin={isAdmin} />
            : <Skeleton width="100%" height="46px" />}
        </div>
        <nav className="knowledge-summary-links" aria-label="Knowledge sections">
          <Link to="/knowledge/product-docs">Product docs{current?.productDocumentCount !== undefined ? " (" + current.productDocumentCount + ")" : ""}</Link>
          <Link to="/knowledge/memory">Memory</Link>
          {isAdmin ? <Link to="/knowledge/operations/capture">Capture · {captureStatus}</Link>
            : <Link to="/knowledge/product-docs/search">Search passages</Link>}
        </nav>
        {isAdmin && <div className="knowledge-summary-ingest">
          <div className="knowledge-summary-section-heading"><h2>Recent ingest runs</h2><Link className="section-link" to="/knowledge/operations/ingest">View all</Link></div>
          {current?.runsState === "error"
            ? <p role="status">Ingest history is unavailable. Use Refresh to try again.</p>
            : <IngestRunList runs={current?.runs ?? []} loading={!current || current.runsState === "loading"} isAdmin={isAdmin} />}
        </div>}
      </section>
    </StandardPage>
  );
}
