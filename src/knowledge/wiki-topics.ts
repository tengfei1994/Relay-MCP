import { sourceHierarchyPrefix } from "./wiki-directory.js";

// Source paths retain the help system, headings and API member names. Only a
// product, area and shared subject belong in the reading outline.
const wrappers = /^(?:dev|user|admin|ds[ _-]html5|content|topic families|other topics|unassigned|properties|methods|events|members|constructors|overview|reference|属性|方法|事件|概述)$/i;

function key(label: string): string {
  return label.normalize("NFKC").toLowerCase().replace(/[\s_-]+/g, "");
}

export function topicKey(label: string): string {
  // Match regular guide nouns (Reports / Report settings, Batches / Batch)
  // without stemming product IDs, uppercase acronyms or API identifiers.
  if (!/\b[A-Z]?[a-z]{3,}s$/.test(label) || /(?:ss|is|us)$/.test(label)) return key(label);
  return key(label.slice(0, label.endsWith("ches") ? -2 : -1));
}

function subject(value: string): string {
  return value.trim()
    .replace(/^(?:how to |about |introduction to |overview of )/i, "")
    .replace(/^(?:creat(?:e|ing)|edit(?:ing)?|add(?:ing)?|delet(?:e|ing)|configur(?:e|ing)|us(?:e|ing)|manag(?:e|ing))\s+(?:(?:a|an|the)\s+)?/i, "")
    .replace(/^(?:如何)?(?:创建|编辑|删除|使用|配置|管理)(?=.{2})/u, "")
    .replace(/\s+(?:overview|introduction|properties|methods|events|members|settings|configuration|options|parameters|setup|guide)$/i, "")
    .replace(/(?<=.{2})(?:概述|简介|属性|设置|配置|参数|操作指南)$/u, "")
    .replace(/([a-z0-9])(?:Parameters?|Pool|Collection|Options|Settings|Properties|Methods|Events)$/, "$1")
    .trim();
}

export function titleSubject(title: string): string {
  const owner = title.match(/^(?:[^\s.]+\.)*([^\s.]+)\.[^\s.]+\s+(?:method|property|event)\b/i)?.[1];
  const base = owner ?? title.split(/\s+(?:—|–|-)\s+|[:：]/u, 1)[0].replace(/\s+(?:property|method|event|class)$/i, "");
  return subject(base);
}

export function sourceArea(parts: string[]): string[] {
  return parts.filter(part => !wrappers.test(part) && !/^sm$/i.test(part)).map(subject).filter(Boolean);
}

export function wikiSourceContext(path:string, solution?:string) {
  const hierarchy = sourceHierarchyPrefix(path,solution);
  const [product,...areas] = hierarchy ??
    ["",...path.split(/[\\/]+/).slice(0,-1).filter(area => !/^v?\d+(?:\.\d+)+(?:[-_ ]+docs?)?$/i.test(area))];
  const labels = sourceArea(areas);
  // These are sections of an API type. Leave legacy guide keys untouched.
  const apiLabels = labels.filter(label=>!/^(?:fields|字段|成员|构造函数|构造方法|事件)$/i.test(label));
  // Unrecognized paths can be local file names. Use them only for grouping.
  return {product,labels,apiArea:apiLabels.map(topicKey),areaLabel:hierarchy ? apiLabels.join(" › ") : ""};
}

interface Branch {
  label: string;
  count: number;
  children: Map<string, Branch>;
}

/** Choose labels across the whole scope, before filtering or pagination.
 * A shared prefix of arbitrary identifiers is insufficient evidence of a
 * relationship (e.g. CertJob and CertSample are distinct classes).
 */
export function readingPaths(items: { base: string[]; title: string }[]): string[][] {
  const roots = new Map<string, Branch>();
  const paths = items.map(({ base, title }) => {
    const [product, ...source] = base;
    const root = product && !wrappers.test(product) ? product : "";
    const labels = new Map<string, string>();
    if (root) labels.set(key(root), root);
    for (const part of source) {
      if (wrappers.test(part) || (key(root) === "samplemanager" && /^(?:sm|SampleManager LIMS Documentation)$/i.test(part))) continue;
      const label = subject(part);
      if (label && !wrappers.test(label) && !labels.has(topicKey(label))) labels.set(topicKey(label), label);
      if (labels.size >= 3) break;
    }
    const topic = titleSubject(title);
    if (topic && !wrappers.test(topic) && !/^SampleManager LIMS Documentation$/i.test(topic) &&
        !labels.has(topicKey(topic)) && labels.size < 3) labels.set(topicKey(topic), topic);
    let siblings = roots;
    const path: Branch[] = [];
    for (const [id, label] of labels) {
      let branch = siblings.get(id);
      if (!branch) {
        branch = { label, count: 0, children: new Map() };
        siblings.set(id, branch);
      }
      // Independent of import order. Prefer spelled-out labels to slugs.
      if (label.includes(" ") === branch.label.includes(" ") ? label < branch.label : label.includes(" ")) branch.label = label;
      branch.count++;
      path.push(branch);
      siblings = branch.children;
    }
    return path;
  });
  return paths.map(path => path.filter(branch => branch.count > 1).map(branch => branch.label));
}

export function readingOrder(title: string, topic: string): number {
  if (/\b(?:class|interface|structure|enumeration)$/i.test(title)) return 0;
  if (/\b(?:class|interface|structure) members$|\bconstructor\b/i.test(title)) return 1;
  if (/\b(?:class|interface|structure) (?:properties|methods|fields|events)$/i.test(title)) return 2;
  if (key(title) === key(topic) || /(?:\boverview\b|\bintroduction\b|^about |概述|简介)/i.test(title)) return 0;
  if (/(?:getting started|quick start|prerequisites|入门|准备工作)/i.test(title)) return 1;
  if (/(?:\b(?:property|properties|method|event|reference|members?)\b|属性|方法|参考)/i.test(title)) return 3;
  if (/(?:troubleshooting|faq|故障排除|常见问题)/i.test(title)) return 4;
  return 2;
}
