import React, {lazy, Suspense} from "react";
import type {KnowledgeScope} from "../knowledge/integrated-search";

const Reader=lazy(() => import("./KnowledgeMarkup").then(module => ({default: module.KnowledgeMarkup})));
export function LazyKnowledgeMarkup(props: {source:string;wikiScope?:KnowledgeScope;wikiPageKey?:string;anchorScope?:string;afterBlock?:(block:number)=>React.ReactNode}) {
  return <Suspense fallback={<p className="text-sm text-slate-500" role="status">Loading document content…</p>}><Reader {...props} /></Suspense>;
}
