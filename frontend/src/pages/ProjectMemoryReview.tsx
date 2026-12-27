import { useState } from "react";
import { api } from "../api/client";
import type { ChangeReview, MemoryItem, MemoryTopic, TopicChange, TopicSource } from "../api/project-memory";
import { Badge, Button, Input, Textarea } from "../components/ui";

function Scope({ stage, version, environment }: Pick<MemoryItem, "stage" | "version" | "environment">) {
  return <div className="pm-meta">
    <Badge tone={stage === "verified" ? "mint" : stage === "open" || stage === "proposed" ? "sun" : "neutral"}>{stage || "Stage unspecified"}</Badge>
    <span>{version ? "Version " + version : "Version unspecified"}</span>
    {environment && <span>{environment}</span>}
  </div>;
}

export function Conclusions({ items }: { items: MemoryItem[] }) {
  return <>{items.map(item => <div key={item.id} className="pm-section">
    <Scope {...item}/>
    {item.objective && <p><strong>Goal</strong> · {item.objective}</p>}
    <p>{item.statement}</p>
    {item.rationale && <p><strong>Reason</strong> · {item.rationale}</p>}
    {item.applicability && <p><strong>Applies to</strong> · {item.applicability}</p>}
    {item.recommendation && <p><strong>Next step</strong> · {item.recommendation}</p>}
    {item.unknowns.map(question => <p key={question}><strong>Open question</strong> · {question}</p>)}
  </div>)}</>;
}

export function Sources({ sources, ignored = [] }: { sources: TopicSource[]; ignored?: string[] }) {
  if (!sources.length) return null;
  return <details className="pm-sources">
    <summary>{sources.length} {sources.length === 1 ? "source" : "sources"}{ignored.length > 0 && " · " + ignored.length + " excluded"}</summary>
    {sources.map(({ id, context, title, createdAt, statement, evidenceCount }, index) =>
      <section className="pm-section" key={id}>
        <strong>{index + 1}. {title}</strong>
        {ignored.includes(id) && <Badge tone="sun">Excluded from proposal</Badge>}
        <Scope {...context}/>
        {context.objective && <p>Goal · {context.objective}</p>}
        <p>{statement}</p>
        {context.rationale && <p>Reason · {context.rationale}</p>}
        {context.outcome && <p>Outcome · {context.outcome}</p>}
        {context.applicability && <p>Applies to · {context.applicability}</p>}
        {context.recommendation && <p>Next step · {context.recommendation}</p>}
        {context.unknowns?.map((text, i) => <p key={i}>Open question · {text}</p>)}
        {!!context.sourceRefs?.length && <p>Agent references · {context.sourceRefs.join(" · ")}</p>}
        <p className="pm-note">{evidenceCount} linked evidence records · {new Date(createdAt).toLocaleString()} · {id}</p>
      </section>)}
  </details>;
}

const errors: Record<string, string> = {
  interrupted: "Processing was interrupted. The previous request may have been billed.",
  access_or_binding: "Project access or the model binding changed.",
  invalid_input: "The input is too large or contains sensitive material.",
  invalid_output: "The model returned a proposal that failed validation.",
  provider_error: "The model request failed or timed out.",
};

type Props = { project: number; change: TopicChange; current?: MemoryTopic; enabled: boolean; refresh: () => void };

export function ChangePanel({ project, change, current, enabled, refresh }: Props) {
  const { proposal, sources, changeId } = change;
  const [summary, setSummary] = useState(proposal?.summary ?? "");
  const [aliases, setAliases] = useState(current?.aliases.join(", ") ?? "");
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [edits, setEdits] = useState<NonNullable<ChangeReview["edits"]>>(() =>
    (proposal?.updates ?? []).map(update => ({
      statement: update.statement, objective: update.objective ?? "", rationale: update.rationale ?? "",
      applicability: update.applicability ?? "", recommendation: update.recommendation ?? "",
    })));
  function edit(index: number, value: Partial<(typeof edits)[number]>) {
    setEdits(previous => previous.map((row, i) => i === index ? { ...row, ...value } : row));
  }
  async function apply(action: "approve" | "reject" | "retry") {
    setBusy(true);
    setError("");
    try {
      if (action === "retry") await api.topicRetry(project, change.topicId);
      else if (changeId) await api.topicReview(project, change.topicId, {
        changeId, baseRevision: change.revision, action,
        reason: reason.trim() || (action === "approve" ? "Confirmed the proposed project changes" : "No change to the current project conclusions"),
        ...(action === "approve" ? { edits, summary, aliases: aliases.split(/[,，]/).map(v => v.trim()).filter(Boolean) } : {}),
      });
      if (action === "retry") setBusy(false);
      refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update this topic.");
      setBusy(false);
    }
  }
  const blocked = !summary.trim() || edits.some((entry, i) =>
    !entry.statement.trim() || (proposal?.updates[i].conflict && !entry.resolveConflict));
  return <article className="pm-change">
    <div className="pm-row">
      <div><div className="pm-meta">{change.module && <Badge tone="iris">{change.module}</Badge>}
        {current ? "Revision " + current.revision : "New topic"}</div>
        <h2>{change.name}</h2>
      </div>
      <Badge tone={proposal ? "mint" : "sun"}>{proposal ? "Ready for review" : change.restricted ? "Restricted" :
        !enabled ? "Paused" : change.state}</Badge>
    </div>
    {change.restricted ? <p>Source access changed. Restore access and refresh to review this topic.</p> :
      !proposal ? <>
        {change.state === "failed" && <div className="pm-row"><p>{errors[change.error ?? ""] ?? "Consolidation failed."} Retrying may incur charges.</p>
          <Button variant="ghost" size="sm" disabled={!enabled} loading={busy} onClick={() => void apply("retry")}>Retry</Button>
        </div>}
        <Sources sources={sources}/>
      </> : <>
        <div className="pm-compare">
          <section>
            <h3>{current ? "Current" : "Submitted by agents"}</h3>
            {current ? <><p>{current.summary}</p><Conclusions items={current.items}/></> :
              sources.map((source, index) => <div key={source.id} className="pm-section">
                <strong>{index + 1}. {source.title}</strong>
                {source.context.objective && <p>Goal · {source.context.objective}</p>}
                <p>{source.statement}</p>
                {source.context.rationale && <p>Reason · {source.context.rationale}</p>}
                {proposal.ignored.includes(source.id) && <Badge tone="sun">Excluded from proposal</Badge>}
              </div>)}
          </section>
          <section>
            <h3>Suggested changes</h3>
            <label>Topic summary<Textarea value={summary} maxLength={1600} onChange={e => setSummary(e.target.value)}/></label>
            {proposal.updates.map((update, i) => {
              const related = sources.filter(s => update.sources.includes(s.id));
              const previous = current?.items.filter(item => update.replaces.includes(item.id)) ?? [];
              const questions = [...new Set([...related.flatMap(s => s.context.unknowns ?? []), ...previous.flatMap(i => i.unknowns)])];
              const open = edits[i].unknowns ?? questions;
              return <div className="pm-section" key={i}>
                <Scope {...related[0]?.context}/>
                <p className="pm-note">{previous.length ? "Replaces " + previous.map(item => item.statement).join(" · ") : "Adds a conclusion"}
                  {" · Sources " + related.map(s => sources.indexOf(s) + 1).join(", ")}</p>
                <label>Goal<Input maxLength={4000} value={edits[i].objective} onChange={e => edit(i, { objective: e.target.value })}/></label>
                <label>Conclusion<Textarea maxLength={3000} value={edits[i].statement} onChange={e => edit(i, { statement: e.target.value })}/></label>
                {update.rationale && <label>Reason<Input maxLength={2000} value={edits[i].rationale} onChange={e => edit(i, { rationale: e.target.value })}/></label>}
                {update.applicability && <label>Applies to<Input maxLength={2000} value={edits[i].applicability} onChange={e => edit(i, { applicability: e.target.value })}/></label>}
                <label>Next step<Input maxLength={2000} value={edits[i].recommendation} onChange={e => edit(i, { recommendation: e.target.value })}/></label>
                {!!questions.length && <fieldset><legend>Keep open questions</legend>
                  {questions.map(q => <label key={q}><input type="checkbox" checked={open.includes(q)}
                    onChange={e => edit(i, { unknowns: e.target.checked ? [...open, q] : open.filter(value => value !== q) })}/> {q}</label>)}
                </fieldset>}
                {update.conflict && <div className="pm-conflict">
                  <p>{update.conflict}</p>
                  <label><input type="checkbox" checked={!!edits[i].resolveConflict} onChange={e => edit(i, { resolveConflict: e.target.checked })}/> I resolved this conflict</label>
                </div>}
              </div>;
            })}
          </section>
        </div>
        <Sources sources={sources} ignored={proposal.ignored}/>
        <div className="pm-fields">
          <label>Topic aliases<Input value={aliases} placeholder="Separate names with commas" onChange={e => setAliases(e.target.value)}/></label>
          <label>Review note<Input value={reason} placeholder="Optional reason for this decision" maxLength={1500} onChange={e => setReason(e.target.value)}/></label>
        </div>
        <div className="pm-meta">
          <Button disabled={blocked || busy} onClick={() => void apply("approve")}>Approve changes</Button>
          <Button variant="ghost" disabled={busy} onClick={() => void apply("reject")}>Dismiss proposal</Button>
        </div>
      </>}
    {error && <p role="alert" className="text-coral">{error}</p>}
  </article>;
}
