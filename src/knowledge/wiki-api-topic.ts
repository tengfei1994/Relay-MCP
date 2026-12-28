/** Innovasys stores an assembly, the declaring type and optionally a member
 * signature in microsoft.help.id. A method's argument types are not owners. */
export interface ApiTopic {
  assembly: string;
  type: string;
  name: string;
  kind: "Overview" | "Properties" | "Methods" | "Events" | "Fields";
}

const chineseKinds: Record<string,string> = {
  "类":"Class","接口":"Interface","结构":"Structure","结构体":"Structure","枚举":"Enumeration",
  "构造函数":"Constructor","构造方法":"Constructor","方法":"Method","属性":"Property","事件":"Event","字段":"Field",
};
const chineseIndexes: Record<string,string> = {
  "成员":"members","方法":"methods","属性":"properties","事件":"events","字段":"fields",
};

export function apiTopic(family: string, title: string): ApiTopic | undefined {
  const match = /^help:([\w.]+)~([\w.+`]+)(?:~(.+))?$/.exec(family);
  if (!match) return;
  const [, assembly, symbol, member] = match;
  // Chinese Help titles can omit the space before the member kind and
  // use full-width parentheses. Keep the exact symbol from the Help ID.
  const localized = title.normalize("NFKC").trim();
  const index = !member && localized.match(/(成员|方法|属性|事件|字段)$/u);
  const chineseIndex = index && chineseIndexes[index[1]];
  if (!member && /(?:命名空间|层次结构|继承层次)$/u.test(localized)) return;
  title = localized.replace(/(类|接口|结构体?|枚举|构造函数|构造方法|方法|属性|事件|字段)(?=\s*(?:\([^)]*\))?$)/u,
    kind => " " + chineseKinds[kind]);
  // Namespace hierarchies, web-service schemas and opaque Help GUIDs are
  // separate documents. Strip only the suffix of a typed member index.
  const group = title.match(/\b(?:class|interface|structure) (members|methods|properties|fields|events)$/i)?.[1] ??
    (chineseIndex && symbol.toLowerCase().endsWith("_" + chineseIndex) ? chineseIndex : undefined);
  const type = !member && group && symbol.toLowerCase().endsWith("_" + group.toLowerCase())
    ? symbol.slice(0, -group.length - 1) : symbol;
  if (!member && /\b(?:namespace|hierarchy)\s*$/i.test(title)) return;
  if (!type.includes(".") || (!group && !/(?:^|\s)(?:class|interface|structure|enumeration|constructor|method|property|event|field)\b/i.test(title))) return;
  const name = type.split(".").pop()!;
  if (!name || !/^[a-z_]/i.test(name)) return;
  // The marker follows the signature and can precede a parenthesized
  // declaring type. Words inside the signature are identifiers, not kinds.
  const marker = group ?? title.trim().match(/\b(property|method|event|field)(?:\s*\([^)]*\))?$/i)?.[1] ?? "";
  const kind = /^propert/i.test(marker) ? "Properties" : /^method/i.test(marker) ? "Methods"
    : /^event/i.test(marker) ? "Events" : /^field/i.test(marker) ? "Fields" : "Overview";
  return { assembly, type, name, kind };
}

export function apiTopicPath(owner: ApiTopic, language: string, product: string): string[] {
  const namespace = owner.type.slice(0, -(owner.name.length + 1));
  // Keep the assembly boundary reversible even for a namespace outside it.
  const assembly = /^samplemanager$/i.test(product) ? owner.assembly.replace(/^Thermo\.SampleManager\./, "SM › ") : owner.assembly;
  const area = namespace === owner.assembly ? assembly : namespace.startsWith(owner.assembly + ".")
    ? assembly + " · " + namespace.slice(owner.assembly.length + 1) : assembly + " ↦ " + namespace;
  const guide = language && language !== "en" ? "API reference (" + language + ")" : "API reference";
  return [product, guide, area, owner.name].filter(Boolean);
}

/** Preserve the area supplied by the documentation, grouping only known
 * SampleManager business areas. Unknown products keep their own taxonomy. */
export function guidePath(path: string[]): string[] {
  const [product, area] = path;
  if (!area || !/^samplemanager$/i.test(product)) return path;
  const categories: [RegExp, string][] = [
    [/^(samples?|samp|batches|batch|aliquots?|sampling|retain|barcode|plate|rack|lot)\b/i, "Sample management"],
    [/^(tests?|results?|analys[ei]s|lab methods?|specifications?|limits?|mlp|aqc|quality control|sqc|stb|incident|standard|list result|sequence|worksheet|notebook)\b/i, "Testing and results"],
    [/^(instruments?|equipment|chromeleon|chrom link|calibration|data|dm|remote device|pims|smidi|limsml|hl7|odata|import|file converter)\b/i, "Instruments and data"],
    [/^(workflow|tasks?|schedul(?:e|ing)|jobs?|approvals?|authori[sz]ation|lab ex|background|commit|esignature)\b/i, "Lab workflows"],
    [/^(reports?|reporting|dashboards?|dash|charts?|certificates?|statistics|export|ad hoc report|printer)\b/i, "Reporting"],
    [/^(users?|roles?|security|permissions?|config|configuration|install|installation|system|database|audit|locali[sz]e|personnel|deploy|deployment|registry|service|sweeper|version|oracle|log in|site)\b/i, "Administration"],
    [/^(form designer|vgl|expressions?|scripts?|web services?|integration|wcf|restapi|rest|api|parsing|mapping|statistical script|calculation func|syntax|plugin|auxiliary command)\b/i, "Development"],
    [/^(ui|menu|explorer|portal|widget|icon|browse|voice|select criteria|introduction|micro content)\b/i, "Using SampleManager"],
    [/^(stock|invoice|statement|price list|customer|contact|packaging|substance)\b/i, "Inventory and customers"],
    [/^(static data|lab table|parameter|entity|unit|alias|phrase|change identifier)\b/i, "Master data"],
  ];
  const category = categories.find(([pattern]) => pattern.test(area.replace(/[-_]/g, " ")))?.[1];
  if (!category || area.toLowerCase() === category.toLowerCase()) return path;
  return [product, category, ...path.slice(1)];
}

/** Keep reference libraries navigable even when the source help places
 * hundreds of commands at the same level. Unrecognised keys stay searchable
 * in the original library. These are reading groups, never generation IDs. */
export function referencePath(path: string[], title: string): string[] {
  if ((path.length !== 2 && path.length !== 3) || !/^samplemanager$/i.test(path[0])) return path;
  const area = path.at(-1)!;
  const label = title.replace(/([a-z])([A-Z])/g,"$1 $2").replace(/[_$-]+/g," ").trim();
  const groups: [RegExp,string][] = [];
  if (/^(vgl|expression|parsing script|mapping script)$/i.test(area)) {
    groups.push(
      [/\b(date|day|month|week|year|time|hour|minute|second|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|today|now)\b/i,"Dates and times"],
      [/\b(text|string|str|regex|character|char|trim|match|replace|concat|format|upper|lower|unicode|substring)\b/i,"Text and patterns"],
      [/\b(round|number|numeric|integer|decimal|float|abs|math|power|log|sqrt|sin|cos|tan|floor|ceil|sum|average|min|max|exp|random)\b/i,"Numbers and calculations"],
      [/\b(file|directory|folder|print|printer|path|read|write|stream|import|export)\b/i,"Files and output"],
      [/\b(sql|database|table|field|query|select|commit|transaction|record|lock|entity)\b/i,"Database operations"],
      [/\b(menu|window|form|screen|prompt|key|button|dialog|message|display|browse)\b/i,"User interaction"],
      [/\b(dde|socket|http|network|server|connect|client|port)\b/i,"Communications"],
    );
  } else if (/^config item$/i.test(area)) {
    groups.push(
      [/\b(user|group|role|license|login|password|audit|security)\b/i,"Access settings"],
      [/\b(explorer|labtable|menu|prompt|display|client|portal)\b/i,"Interface settings"],
      [/\b(restapi|server|wcf|limsml|smidi|email|mail|import|export)\b/i,"Integration settings"],
      [/\b(sample|job|batch|test|result|workflow|analysis)\b/i,"Laboratory settings"],
    );
  }
  const section = groups.find(([pattern]) => pattern.test(label))?.[1];
  return section ? [...path,section] : path;
}
