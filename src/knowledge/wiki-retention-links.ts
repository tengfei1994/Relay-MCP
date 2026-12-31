import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { parseFragment, type DefaultTreeAdapterTypes as HTML } from "parse5";

// Use the same extensions as the reader's remark-gfm, including table cell
// boundaries, reference definitions and autolinks. No assets are requested.
const markdownOptions = {extensions:[gfm()],mdastExtensions:[gfmFromMarkdown()]};
function renderedLinks(body:string, record:(target:string)=>void) {
  const link = (value:string) => {
    let url:URL;
    try { url=new URL(value,"https://wiki.invalid/knowledge/wiki"); } catch { return; }
    const prefix = "/knowledge/wiki/";
    if (url.pathname.startsWith(prefix)) {
      const path = url.pathname.slice(prefix.length);
      try { record(decodeURIComponent(path)); } catch { record(path); }
    }
    for (const [name,target] of url.searchParams) {
      if (name==="wikiPage" || name==="wikiKey") record(target.trim());
    }
  };
  const html = (root:HTML.Node) => {
    const pending=[root];
    while (pending.length) {
      const node=pending.pop()!;
      if ("attrs" in node) for (const attr of node.attrs) if (attr.name==="href") link(attr.value);
      if ("childNodes" in node) for (const child of node.childNodes) pending.push(child);
    }
  };
  type MarkdownNode = { type:string; url?:string; value?:string; children?:MarkdownNode[] };
  if (!/[<\[]|https?:\/\/|www\./i.test(body)) return;
  const pending:MarkdownNode[]=[fromMarkdown(body,markdownOptions)];
  while (pending.length) {
    const node=pending.pop()!;
    if (node.url) link(node.url);
    if (node.type==="html" && node.value) html(parseFragment(node.value));
    if (node.type==="text" && node.value) {
      for (const match of node.value.matchAll(/\[\[([^|\]\r\n]+)(?:\|[^\]\r\n]+)?\]\]/gu)) record(match[1].trim());
      // Also protect informal URLs with trailing non-ASCII punctuation.
      for (const [literal] of node.value.matchAll(/(?:https?:\/\/|www\.)[^\s<>|]+/giu)) {
        const url=/^www\./i.test(literal) ? "http://"+literal : literal;
        link(url);
        let end=url.length;
        while (end>0 && /[!"&'),.:;<>?\]}*~。，、；：！？）】》”’]/u.test(url[end-1])) end--;
        if (end!==url.length) link(url.slice(0,end));
      }
    }
    if (node.children) for (const child of node.children) pending.push(child);
  }
}

export function scanBody(body:string,record:(target:string)=>void) {
  // Skip ordinary prose, including Markdown without potential destinations.
  if (!/[?&]|wiki|\[\[|\\\[/u.test(body)) return;
  renderedLinks(body,record);
  // Also protect raw URLs, legacy paths and Wiki-style text references.
  for (const match of body.matchAll(/(?:[?&]|\b(?=wiki(?:Page|Key)=))([^\s#\]"')<>]+)/gu)) {
    const params = new URLSearchParams(match[1].replaceAll("&amp;","&"));
    for (const [key,value] of params) {
      if (key==="wikiPage" || key==="wikiKey") record(value.trim());
    }
  }
  for (const match of body.matchAll(/(?:\/knowledge\/wiki\/|\[\[)([^\s&?#|\]"')<>]+)/gu)) {
    try { record(decodeURIComponent(match[1])); }
    catch { record(match[1]); }
  }
}
