import { type CSSProperties, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowDown, ArrowRight, ArrowUp, ArrowUpRight, ChevronDown, MessagesSquare } from "lucide-react";
import { api, type RelayJob } from "../api/client";
import { StatusPill } from "../components/ui";
import { useAuth } from "../context/AuthContext";
import { useRequestSteps } from "./useRequestSteps";
import network from "./relay-network.webp";
import mobileNetwork from "./relay-network-mobile.webp";
import "@fontsource-variable/bricolage-grotesque";
import "./landing-v3.css";

const stages = [
  {
    label: "Access", title: "Check what the agent can reach",
    body: "Your client sends an MCP Access Token with each request. Relay checks which projects, servers and tools the token allows.",
    example: "Example request", result: "“Why did the latest Atlas deployment fail?”",
  },
  {
    label: "Context", title: "Find the deployment guide",
    body: "The agent can search the product docs and reviewed memory you’ve shared with it to find the steps for this deployment.",
    example: "Example from the guide", result: "“Atlas needs a database connection before it can start.”",
  },
  {
    label: "Logs", title: "Check what happened on the server",
    body: "The agent uses fetch_logs to read the deployment log on the authorized server. It can now point you to the cause of the failure.",
    example: "Example log entry", result: "“Missing required environment variable DATABASE_URL.”",
  },
  {
    label: "Memory", title: "Keep the fix for next time",
    body: "After you verify the fix, the agent can submit it with memory_capture. It becomes searchable only after an administrator confirms it.",
    example: "Example submission", result: "“Check that DATABASE_URL is set before deploying Atlas.”",
  },
] as const;

const setup = [
  ["Request access", "Create an account and sign in once an administrator approves it."],
  ["Create an MCP Access Token", "Choose the projects, servers and knowledge your client can use. Copy the token when it appears."],
  ["Connect your client", "Add your Relay endpoint and token to the MCP settings in your client."],
] as const;

const faqs = [
  ["Which token do I need?", "Use an MCP Access Token to connect a client such as Codex. Use a Relay Agent Token to connect a Windows agent to Relay."],
  ["Do I need a project to use Knowledge?", "Your account permissions govern access to Product Knowledge and General Memory. For Project Memory, you also need access to that project."],
  ["When does a finding become searchable?", "An agent can submit a finding with memory_capture. An administrator must review and confirm it before it appears in memory searches."],
  ["Do Windows agents require an inbound port?", "No. The Relay Agent runs as a Windows service and makes outbound connections to Relay."],
] as const;

function Brand() {
  return <a className="landing-brand" href="#top" aria-label="Relay MCP home">
    <img src="/relay-mcp-logo.svg" alt="" width="40" height="40" />Relay MCP
  </a>;
}

function RecentJob({ accountId }: { accountId: number }) {
  const [recent, setRecent] = useState<{ accountId: number; job: RelayJob }>();
  useEffect(() => {
    let active = true;
    api.listJobs(1).then(({ jobs }) => {
      if (active && jobs[0]) setRecent({ accountId, job: jobs[0] });
    }).catch(() => undefined);
    return () => { active = false; };
  }, [accountId]);

  if (!recent || recent.accountId !== accountId) return null;
  return (
    <Link className="landing-recent-job" to={"/activity?job=" + encodeURIComponent(recent.job.id)}>
      <span>Latest job · {recent.job.kind.replaceAll("_", " ")}</span>
      <StatusPill status={recent.job.status} />
      <ArrowRight size={16} aria-hidden="true" />
    </Link>
  );
}

function NetworkScene() {
  return (
    <div className="landing-scene" aria-hidden="true">
      <picture>
        <source media="(max-width: 600px) and (max-aspect-ratio: 3/4)" srcSet={mobileNetwork} />
        <img src={network} alt="" width="2172" height="724" />
      </picture>
      {/* The light traces use the same coordinates as the network artwork. */}
      <svg className="landing-portrait" viewBox="0 0 1254 1254" fill="none" stroke="white" strokeWidth="9" strokeLinecap="round">
        <path pathLength="1000" d="M-20 520 C164 540 252 618 141 665 S146 825 424 819" />
        <path pathLength="1000" d="M-20 550 C171 566 186 629 82 667 S32 800 124 863 S305 842 408 890" />
        <path pathLength="1000" d="M830 829 C923 818 906 795 1108 751 S1068 660 1126 584 Q1160 540 1274 528" />
        <path pathLength="1000" d="M840 888 C963 799 1063 983 1274 944" />
      </svg>
      <svg className="landing-landscape" viewBox="0 0 2172 724" fill="none" stroke="white" strokeWidth="6" strokeLinecap="round">
        <path pathLength="1000" d="M-30 252 C210 276 285 282 361 398 S505 537 660 520 S793 497 911 510" />
        <path pathLength="1000" d="M-30 290 C237 304 272 352 334 454 S484 609 647 568 S801 529 900 554" />
        <path pathLength="1000" d="M1265 505 C1470 530 1495 402 1685 418 S1913 400 1948 324 S2058 233 2202 213" />
        <path pathLength="1000" d="M1277 540 C1445 471 1605 576 1780 592 S1990 566 2202 596" />
      </svg>
      <div className="landing-ripple" />
    </div>
  );
}

function FlowPreview() {
  const { trackRef, panelRef, stage, manual, selectStage } = useRequestSteps(stages.length);
  const detail = stages[stage];

  return (
    <section ref={trackRef} className="landing-flow" id="how" aria-labelledby="flow-title">
      <div ref={panelRef} className="landing-flow-panel">
        <div className="landing-wrap landing-flow-grid" style={{ "--step": stage } as CSSProperties}>
          <h2 id="flow-title">How it works</h2>
          <div className="landing-steps" role="group" aria-label="Example request steps">
            <span className="landing-selection" aria-hidden="true" />
            {stages.map(({ label }, index) => (
              <button key={label} type="button" aria-pressed={index === stage}
                aria-controls="flow-detail" onClick={() => selectStage(index)}>{label}</button>
            ))}
          </div>
          <div className="landing-illustration" aria-hidden="true">
            <svg className="landing-dial" viewBox="0 0 240 240" fill="none">
              <circle cx="120" cy="120" r="110" stroke="#cbdaf2" strokeWidth=".6" />
              <circle className="landing-arc" cx="120" cy="120" r="110" pathLength="1"
                stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" transform="rotate(-90 120 120)" />
              <circle className="landing-signal" cx="120" cy="10" r="4" fill="currentColor" stroke="white" strokeWidth="1.5" />
            </svg>
            <div key={stage} className="landing-object" data-stage={stage} />
          </div>
          <div className="sr-only" role="status">{manual ? detail.title : ""}</div>
          <div className="landing-detail" id="flow-detail">
            {stages.map((step, index) => (
              <div key={step.label} aria-hidden={stage !== index}>
                <h3>{step.title}</h3>
                <p>{step.body}</p>
                <div className="landing-example"><MessagesSquare size={18} aria-hidden="true" />{step.example}</div>
                <blockquote>{step.result}</blockquote>
              </div>
            ))}
          </div>
          <a href="#start" className="landing-next">Get started<ArrowDown size={16} aria-hidden="true" /></a>
        </div>
      </div>
    </section>
  );
}

export default function Landing() {
  const { user } = useAuth();
  // The public sections mount after the initial session check and native fragment lookup.
  useEffect(() => {
    const { hash } = window.location;
    if (hash) document.getElementById(hash.slice(1))?.scrollIntoView();
  }, []);

  const action = (
    <Link className="landing-cta" to={user ? "/workspace" : "/apply"}>
      {user ? "Open workspace" : "Request access"}<ArrowRight size={19} aria-hidden="true" />
    </Link>
  );

  return (
    <div className="relay-landing" id="top">
      <a className="skip-link" href="#main">Skip to content</a>
      <header className="landing-wrap landing-header">
        <Brand />
        <nav aria-label="Public navigation">
          <a href="#how">How it works</a>
          <a href="#start">Get started</a>
          <a href="#faq">FAQ</a>
        </nav>
        <Link className="landing-signin" to={user ? "/account" : "/login"}>
          {user ? "Account" : "Sign in"}<ArrowUpRight size={17} aria-hidden="true" />
        </Link>
      </header>

      <main id="main" tabIndex={-1}>
        <section className="landing-hero" aria-labelledby="landing-title">
          <div className="landing-intro">
            <h1 id="landing-title">Connect your agent. <span>Keep the context.</span></h1>
            <p>Give your MCP client a single connection to the project files, servers and knowledge you choose.</p>
            {action}
            {user?.id !== undefined
              ? <RecentJob accountId={user.id} />
              : <a className="landing-jump" href="#how">How it works<ArrowDown size={16} aria-hidden="true" /></a>}
          </div>
          <NetworkScene />
        </section>

        <FlowPreview />

        <section className="landing-wrap landing-section" id="start" aria-labelledby="start-title">
          <div>
            <h2 id="start-title">Get started</h2>
            {action}
          </div>
          <ol>
            {setup.map(([title, body]) => (
              <li key={title}><h3>{title}</h3><p>{body}</p></li>
            ))}
          </ol>
        </section>

        <section className="landing-wrap landing-section landing-faq" id="faq" aria-labelledby="faq-title">
          <h2 id="faq-title">Common questions</h2>
          <div>
            {faqs.map(([question, answer]) => (
              <details key={question}>
                <summary>{question}<ChevronDown size={19} aria-hidden="true" /></summary>
                <p>{answer}</p>
              </details>
            ))}
          </div>
        </section>
      </main>

      <footer className="landing-wrap landing-footer">
        <Brand />
        <a href="#top">Back to top<ArrowUp size={16} aria-hidden="true" /></a>
      </footer>
    </div>
  );
}
