import { useEffect, useState } from "react";
import { api, type EngineStatus, type PendingReindex, type ProviderConnection, type ProviderSummary } from "../../api/client";
import { assignmentIds, type IntakeSettings, type RuntimeModel } from "../../knowledge/provider-models";
import { StatePanel } from "../KnowledgePrimitives";
import { ProviderConnections } from "./ProviderConnections";
import { ModelLibrary } from "./ModelLibrary";
import { EngineAssignments } from "./EngineAssignments";

type Section = "providers" | "models" | "engines";
interface Settings {
  summaries: ProviderSummary[];
  connections: ProviderConnection[];
  providers: RuntimeModel[];
  jobs: PendingReindex[];
  engine?: EngineStatus;
  intake?: IntakeSettings;
}

export function ProviderSettings({ tab, isAdmin }: { tab: Section; isAdmin: boolean }) {
  const [data, setData] = useState<Settings>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const reload = () => setRevision(n => n + 1);
  useEffect(() => {
    let live = true;
    setError("");
    void Promise.all([
      api.knowledgeManagedProviders(),
      isAdmin && tab === "providers" ? api.knowledgeProviderSummaries() : undefined,
      isAdmin && tab !== "providers" ? api.knowledgeConnections(tab === "engines" ? "selected" : "catalog") : undefined,
      tab === "models" ? api.knowledgeManagedProvidersReindex() : undefined,
      // A missing external engine must not block Memory or Vision.
      isAdmin && tab !== "providers" ? api.knowledgeEngine().catch(() => undefined) : undefined,
    ]).then(([runtime, summary, catalog, reindex, engine]) => {
      if (live) setData({
        summaries: summary?.connections ?? [], connections: catalog?.connections ?? [], providers: runtime.providers as RuntimeModel[],
        jobs: reindex?.jobs ?? [], engine, intake: runtime.intake,
      });
    }).catch(reason => { if (live) setError(reason instanceof Error ? reason.message : "Unable to load settings."); });
    return () => { live = false; };
  }, [revision, tab, isAdmin]);
  if (error) return <StatePanel state="error" message={error} onRetry={reload}/>;
  if (!data) return <StatePanel state="loading" message="Loading settings…"/>;
  const { providers, connections, intake, engine, jobs } = data;
  const shared = { providers, connections, reload, isAdmin };
  if (tab === "providers") return <ProviderConnections {...shared} connections={data.summaries}/>;
  if (tab === "models") return <ModelLibrary {...shared} jobs={jobs} bound={assignmentIds(engine, intake)} engineKnown={!!engine}/>;
  if (!isAdmin || !intake) return <p className="text-sm text-muted">Only administrators can view and change engine assignments.</p>;
  return <EngineAssignments {...shared} engine={engine} intake={intake}/>;
}
