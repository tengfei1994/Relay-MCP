import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Maximize2 } from "lucide-react";
import { Link } from "react-router-dom";
import { api } from "../../api/client";
import { withKnowledgeScope, type KnowledgeScope } from "../../knowledge/integrated-search";
import { LazyKnowledgeMarkup as KnowledgeMarkup } from "../LazyKnowledgeMarkup";
import { Dialog } from "../ui";

export type WikiFigure = { documentId: string; imageId: string; caption: string; productVersion: string; afterBlock?: number; number?: number };
type Citation = { documentId: string; title?: string; productVersion?: string };
type Section = {
  id: string; title: string; body: string; kind: string; productVersion?: string;
  citations?: Citation[]; figures?: WikiFigure[];
};
export type ReadingArticle = {
  id: string; title: string; body: string; pageKey: string; status: string;
  sections?: Section[]; citations?: Citation[];
};

function sourceLink(documentId: string, scope: KnowledgeScope) {
  return withKnowledgeScope("/knowledge/product-docs?document=" + encodeURIComponent(documentId), scope);
}

export function IllustratedSection({ section, version, scope, linkScope = scope, pageKey, anchorScope }: {
  section: { body: string; figures?: WikiFigure[] }; version: string; scope: KnowledgeScope; linkScope?: KnowledgeScope; pageKey: string; anchorScope?: string;
}) {
  const images = (section.figures ?? []).filter(image => !version || image.productVersion === version);
  const render = (block?: number) => {
    const figures = images.filter(image => image.afterBlock === block);
    if (!figures.length) return null;
    return <div className="wiki-figures">{figures.map(image =>
      <ImageWithCaption key={JSON.stringify([scope.projectId,scope.environment,image.documentId,image.imageId])} image={image} scope={scope} />)}</div>;
  };
  return <>
    <KnowledgeMarkup source={section.body} wikiScope={linkScope} wikiPageKey={pageKey} anchorScope={anchorScope}
      afterBlock={images.some(image => image.afterBlock) ? render : undefined} />
    {render()}
  </>;
}

function ImageWithCaption({ image, scope }: { image: WikiFigure; scope: KnowledgeScope }) {
  const figure = useRef<HTMLElement>(null);
  const [url, setUrl] = useState<string>();
  const [zoom, setZoom] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let localUrl: string | undefined;
    const load = () => {
      api.productImagePreview(image.documentId, image.imageId, controller.signal).then(blob => {
        if (controller.signal.aborted) return;
        localUrl = URL.createObjectURL(blob);
        setUrl(localUrl);
      }).catch(() => { if (!controller.signal.aborted) setUrl(""); });
    };
    let observer: IntersectionObserver | undefined;
    if (typeof IntersectionObserver === "undefined" || !figure.current) load();
    else {
      observer = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        observer?.disconnect();
        load();
      }, { rootMargin: "400px" });
      observer.observe(figure.current);
    }
    return () => {
      controller.abort();
      observer?.disconnect();
      if (localUrl) URL.revokeObjectURL(localUrl);
    };
  }, [image.documentId, image.imageId]);
  if (url === "") return null;
  return <figure className="wiki-figure" ref={figure}>
    {!url ? <div className="h-36" aria-hidden="true" /> : <>
    <button type="button" aria-label={"Enlarge " + image.caption} onClick={() => setZoom(true)}>
      <img src={url} alt={image.caption} onError={() => setUrl("")} />
      <Maximize2 size={16} aria-hidden="true" />
    </button>
    <figcaption>{image.number && <strong>Fig. {image.number} · </strong>}{image.caption} · <Link to={sourceLink(image.documentId, scope)}>Source · {image.productVersion}</Link></figcaption>
    <Dialog wide open={zoom} title={image.caption} onClose={() => setZoom(false)}>
      <img className="mx-auto max-w-none" src={url} alt={image.caption} />
    </Dialog>
    </>}
  </figure>;
}

function articleSections(page: ReadingArticle, version: string): Section[] {
  if (!page.sections?.length) return [{ id: page.id, title: page.title, kind: "common", body: page.body, citations: page.citations }];
  return page.sections.filter(section => !version || section.kind !== "version" || section.productVersion === version);
}

export function WikiTopicReader({ articles, path, scope, version, onOpen, children }: {
  articles: ReadingArticle[]; path: string; scope: KnowledgeScope; version: string; onOpen: (page: ReadingArticle) => void;
  children?: ReactNode;
}) {
  const labels = path.split("/");
  const topic = labels.pop()!;
  const sources = new Map<string, Citation & { number: number }>();
  const chapters = articles.map((page, index) => {
    const sections = articleSections(page, version).map(section => {
      const references = (section.citations ?? []).filter(citation => citation.documentId).map(citation => {
        const key = citation.documentId;
        if (!sources.has(key)) sources.set(key, { ...citation, number: sources.size + 1 });
        return sources.get(key)!;
      });
      const first = section.body.match(/^#{1,6}\s+([^\n]+)\n+/);
      const body = !section.figures?.some(image => image.afterBlock) && first && [page.title, section.title].includes(first[1].trim()) ? section.body.slice(first[0].length) : section.body;
      return { ...section, body, references };
    });
    const isIntro = index === 0 && [topic, topic + " overview", topic + "概述"].some(value => value.toLowerCase() === page.title.toLowerCase());
    return { page, sections, heading: isIntro ? "Overview" : page.title, anchor: "wiki-chapter-" + page.id };
  });
  return <article className="wiki-composite" aria-labelledby="wiki-topic-title">
    {labels.length > 0 && <p className="wiki-reader-path">{labels.join(" / ")}</p>}
    <h2 id="wiki-topic-title">{topic}</h2>
    <div className="wiki-reader-body">
      <div className="wiki-article-column min-w-0">
        {chapters.map(({ page, sections, heading, anchor }) => <section key={page.id} id={anchor} className="wiki-chapter">
          <header>
            <h3>{heading}</h3>
            {page.status !== "published" && <span className="wiki-tree-status" data-status={page.status}>{page.status}</span>}
            <button type="button" onClick={() => onOpen(page)} aria-label={"Open article " + page.title} title="Open individual article">
              <ArrowUpRight size={17} aria-hidden="true" />
            </button>
          </header>
          {sections.map(section => <div key={section.id} className="wiki-chapter-section" id={"wiki-section-" + section.id}>
            {section.title !== page.title && section.title !== heading && !/^(common|overview|section)$/i.test(section.title) &&
              <h4>{section.title}</h4>}
            {section.productVersion && section.productVersion !== section.title && <span className="wiki-version">Version {section.productVersion}</span>}
            <IllustratedSection section={section} version={version} scope={scope} pageKey={page.pageKey} anchorScope={section.id} />
            {!!section.references.length && <div className="wiki-citation-links">
              {section.references.map(source => <a href={"#wiki-source-" + source.number} key={source.documentId}
                aria-label={"Source " + source.number + " " + source.title} title={source.title}>[{source.number}]</a>)}
            </div>}
          </div>)}
        </section>)}
        {children}
        {!!sources.size && <section className="wiki-references" id="wiki-sources">
          <h3>References</h3>
          <ol>{[...sources.values()].map(source => <li key={source.documentId} id={"wiki-source-" + source.number}>
            <Link to={sourceLink(source.documentId, scope)}>{source.title || "Source document"}</Link>
            {source.productVersion && " · " + source.productVersion}
          </li>)}</ol>
        </section>}
      </div>
      <nav className="wiki-reader-aside" aria-label="Topic contents">
        <strong>Contents</strong>
        {chapters.map(({ page, anchor, heading, sections }) => <div key={page.id}>
          <a href={"#" + anchor}>{heading}</a>
          {sections.length > 1 && sections.map(section => section.title !== page.title && section.title !== heading &&
            <a key={section.id} className="wiki-section-link" href={"#wiki-section-" + section.id}>{section.title}</a>)}
        </div>)}
        {!!sources.size && <a href="#wiki-sources">References</a>}
      </nav>
    </div>
  </article>;
}
