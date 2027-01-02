import { createHash } from "node:crypto";
import { parse, serialize, type DefaultTreeAdapterTypes as Tree } from "parse5";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const compact = (s: string) => s.replace(/\s+/g, " ").trim();
const attr = (node: Tree.Element, name: string) => node.attrs.find(a => a.name === name)?.value ?? "";
const hasClass = (node: Tree.Element, name: string) => attr(node,"class").split(/\s+/).includes(name);
const text = (node: Tree.Node): string => "value" in node ? node.value : "childNodes" in node ? node.childNodes.map(text).join("") : "";
const structure = new Set(["table","caption","colgroup","col","thead","tbody","tfoot","tr","th","td","ol","ul","li","dl","dt","dd","sup","sub","del","s","strike","ins","br","h1","h2","h3","h4","h5","h6"]);
const controls = new Set(["input","select","textarea","button","option","optgroup","output","progress","meter","object","embed","svg","math","audio","video","iframe"]);
// Restrict presentation-only classes to known export wrappers. A custom
// class may change visibility through a linked stylesheet.
const layoutClasses = new Set(["i-body-content","i-page-title","i-page-title-text","i-description-content",
  "i-section-heading","i-section-heading-icon","i-section-heading-text","i-section-content","i-sub-heading","i-tab-container"]);
function helpLink(node:Tree.Element, href:string) {
  return compact(text(node)) ? href.replace(/^(?:\.\/)?topic\d+\.html?(?=#|$)/i,"<topic>") : href;
}
// The parsed DOM is private to this calculation. Preserve all markup in a
// code sample except for the same generated link numbers ignored in prose.
function normalizeExampleLinks(node:Tree.Element) {
  if (node.tagName === "a") {
    const link = node.attrs.find(a => a.name === "href");
    if (link) link.value = helpLink(node,link.value);
  }
  for (const child of node.childNodes) if ("tagName" in child) normalizeExampleLinks(child);
}

/** Compare known Innovasys and MadCap exports at the source, before html-2 and
 * html-3 produce different Markdown. Never guess identity from topicNNN.html.
 * Keep the original source, links, figures and edition outside this text key. */
export function helpContentIdentity(html: string, sourcePath = "") {
  const madcap = html.includes("mc-main-content");
  const rootId = madcap ? "mc-main-content" : "i-body-content";
  if (!html.includes(rootId) || html.includes("\ufffd")) return;
  const roots: Tree.Element[] = [], titles: string[] = [], trails: string[] = [];
  let customStyles = false, usesNewBadge = false, customBase = false;
  if (madcap) {
    // Many Flare topics are called "Overview". Require the entire stable
    // path inside the book as well as a matching title and article.
    const path = sourcePath.replaceAll("\\", "/").match(/(?:^|\/)(DS_HTML5\/Content\/.+\.html?)$/i)?.[1];
    if (!path) return;
    trails.push(path);
  }
  function find(node: Tree.Node) {
    if ("tagName" in node) {
      if (attr(node,"id") === rootId && (!madcap || attr(node,"role") === "main")) roots.push(node);
      if (node.tagName === "title") titles.push(compact(text(node)));
      if (node.tagName === "base") customBase=true;
      if (node.tagName === "style" && compact(text(node)) &&
          compact(text(node)) !== '.i-is-new .i-page-title-text::after, ul#i-dt-root li.i-is-new>a::after { content: "New" }')
        customStyles = true;
      if (hasClass(node,"i-is-new")) usesNewBadge = true;
      if (hasClass(node,"i-breadcrumbs-container")) trails.push(compact(text(node)).replace(/\s+(?:>|:|\/)\s+/g," / "));
    }
    if ("childNodes" in node) node.childNodes.forEach(find);
  }
  find(parse(html));
  if (roots.length !== 1 || titles.length !== 1 || !titles[0] || trails.length !== 1 || !trails[0]) return;
  // Do not attempt CSS cascading. The standard, unused Innovasys New badge
  // is the only known inline stylesheet difference between supported exports.
  if (customStyles || usesNewBadge || customBase) return;
  const tokens: unknown[] = [];
  let pending = "", hasText = false, hasImage = false, afterInline = false;
  const flush = (inline = false) => {
    const value = compact(pending);
    if (value) {
      const leading = afterInline && /^\s/.test(pending) ? " " : "";
      const trailing = inline && /\s$/.test(pending) ? " " : "";
      tokens.push(leading + value + trailing);
      hasText = true;
    } else if (afterInline && inline && pending) tokens.push(" ");
    afterInline = inline;
    pending = "";
  };
  function visit(node: Tree.Node) {
    if ("value" in node) { pending += node.value; return; }
    if (!("tagName" in node)) return;
    const tag = node.tagName;
    if (["script","style","template","noscript"].includes(tag) || hasClass(node,"i-in-this-topic-container")) return;
    if (attr(node,"id") === "i-footer-content") return;
    // Both forms identify the same Innovasys C# sample wrapper.
    const syntax = tag==="div" && attr(node,"id")==="i-syntax-CS" && /^(?:i-code )?i-filtered-content-CS$/.test(attr(node,"class"));
    const customClass = !syntax && attr(node,"class").split(/\s+/).some(c=>c && !layoutClasses.has(c));
    if (customClass || node.attrs.some(a => ["hidden","inert","style","title","lang","dir","role","translate","value","label","abbr","datetime"].includes(a.name) ||
        a.name.startsWith("aria-") || a.name.startsWith("data-"))) {
      flush(true);
      if (!madcap) normalizeExampleLinks(node);
      tokens.push(["attributes",tag,node.attrs,serialize(node)]);
      hasText ||= !!compact(text(node));
      hasImage ||= tag==="img";
      return;
    }
    if (hasClass(node,"i-page-title") && compact(text(node)) === titles[0] &&
        node.childNodes.every(child=>child.nodeName==="#text" || ("tagName" in child &&
          child.tagName==="div" && child.attrs.length===1 && attr(child,"class")==="i-page-title-text" &&
          child.childNodes.every(part=>part.nodeName==="#text")))) return;
    if (controls.has(tag) || ["picture","source","map","area","track","canvas"].includes(tag)) {
      // Values, selected options and embedded examples need their complete
      // markup, including Boolean attributes absent from descendant text.
      flush(true);
      tokens.push([tag,node.attrs,serialize(node)]);
      hasText ||= !!compact(text(node));
      return;
    }
    const unwrappedSyntax = syntax && node.childNodes.some(child =>
      "tagName" in child ? child.tagName!=="pre" && child.tagName!=="code" : !!compact(text(child)));
    if (tag === "pre" || tag === "code" || hasClass(node,"codeSnippetBody") || unwrappedSyntax) {
      flush(!["pre","div","section","article","p"].includes(tag));
      const literal = text(node);
      // Text alone erases <br>, block boundaries and nested markup in examples.
      const nested = node.childNodes.some(child => "tagName" in child);
      if (nested && !madcap) normalizeExampleLinks(node);
      tokens.push([tag,literal,node.attrs,nested ? serialize(node) : null]);
      hasText ||= !!literal.trim();
      return;
    }
    if (tag === "img") {
      const src = attr(node, "src");
      hasImage = true;
      flush(true);
      tokens.push(["image",src,attr(node,"alt"),attr(node,"title"),attr(node,"srcset"),attr(node,"sizes"),attr(node,"usemap")]);
      return;
    }
    if (tag === "a") {
      const href = attr(node,"href");
      // Numbered sibling links move between releases. Keep their visible label
      // and fragment; other destinations, including external URLs, are evidence.
      if (href) {
        flush(true);
        tokens.push(["link",madcap ? href : helpLink(node,href)]);
      }
    }
    const block = ["div","p","section","article"].includes(tag);
    const boundary = structure.has(tag) || (block && node!==roots[0] &&
      !(tag==="div" && (syntax || attr(node,"class").split(/\s+/).some(c=>layoutClasses.has(c)))));
    const inline = ["a","del","s","strike","ins","sub","sup"].includes(tag);
    // Treat unknown elements as opaque. Ignoring a horizontal rule, form
    // boundary or a new vendor widget can silently join neighboring values.
    if (!block && !structure.has(tag) && !["a","span","b","i","em","strong","u","small","font"].includes(tag)) {
      flush(true);
      tokens.push(["element",tag,node.attrs,serialize(node)]);
      hasText ||= !!compact(text(node));
      return;
    }
    if (block) pending += " ";
    if (boundary) {
      flush(inline);
      tokens.push([tag,attr(node,"start"),attr(node,"rowspan"),attr(node,"colspan"),attr(node,"value"),
        attr(node,"type"),node.attrs.some(a=>a.name==="reversed"),attr(node,"scope"),attr(node,"headers")]);
    }
    node.childNodes.forEach(visit);
    if (boundary || (tag === "a" && attr(node,"href"))) { flush(inline); tokens.push(["end",tag]); }
    if (block) pending += " ";
  }
  visit(roots[0]); flush();
  // Some exports put the vendor feedback notice inside the body. Only
  // strip the fixed, terminal notice, including its own contact link.
  const contact = "https://resource.digital.thermofisher.com/contacts";
  if (/^© \d{4} Thermo Fisher Scientific\. All rights reserved\. Thermo Fisher Scientific is interested in receiving any comments you have regarding this documentation\. Contact details can be found at:$/.test(String(tokens.at(-5)).trim()) &&
      JSON.stringify(tokens.slice(-4)) === JSON.stringify([["link",contact],contact,["end","a"],"."])) tokens.splice(-5);
  // A generated field label can repeat the C# attribute verbatim. Keep a
  // missing or conflicting identifier, and never edit the declaration.
  const field = typeof tokens[0] === "string" && /^Structure Field ([A-Z_][A-Z_0-9]*) Syntax$/.exec(tokens[0]);
  if (field) {
    const declarations = tokens.flatMap(t => Array.isArray(t) && t[0]==="pre"
      ? String(t[1]).split("\n").filter(line=>line.includes("StructureFieldName")) : []);
    if (declarations.length===1 && declarations[0].trim()==='[StructureFieldName("' + field[1] + '")]') tokens[0] = "Syntax";
  }
  if (!hasText || !tokens.length) return;
  const topic = digest([madcap ? "flare-topic-v1" : "help-topic-v1",titles[0],trails[0]]);
  return { topic, key: digest(["help-content-v2",topic,tokens]), hasImage };
}

export function productContentKey(input: { title: string; sourcePath: string; html?: string; sourceSha: string; bodySha: string }) {
  const help = input.html && helpContentIdentity(input.html, input.sourcePath);
  if (help) return help.key;
  // For unknown markup a lossy parser can discard code, links or attributes.
  // Only allow reuse of identical source bytes and identical extracted text.
  return digest(["exact-product-v1",input.title,input.bodySha,input.sourceSha]);
}
