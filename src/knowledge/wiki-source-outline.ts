import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { posix } from "node:path";

/** The parent is scoped to a specific help book. Keep its full breadcrumb
 * for matching even when the reader shows a shorter version. */
export interface SourceOutline {
  book: string;
  archive?: string;
  library: string;
  parent: string;
  ancestors?: string[];
  path: string[];
  order: number;
}

interface Node { id: string; title: string; url?: string; children: string[] }
export interface OutlineScript { path: string; read(): string }
const MAX_NODES = 150_000;

export function outlineSourcePath(path: string) {
  return path.replaceAll("\\","/").replace(/(\.(?:zip|chm))\.expanded-[0-9a-f]{12}\//gi, "$1/");
}
export const isOutlineScript = (path:string) =>
  /(?:^|\/)(?:Data\/Tocs\/toc(?:_Chunk\d+)?|_toc\/c\d+)\.js$/i.test(path.replaceAll("\\","/"));

function label(value:string) {
  return value.replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&amp;","&")
    .replaceAll("&quot;",'"').replaceAll("&#39;","'").replaceAll("&nbsp;"," ")
    .replace(/[\x00-\x1f\\/]+/g," ").replace(/\s+/g," ").trim().slice(0,180);
}

// Only accept simple data literals. Never execute vendor scripts.
function madcapString(literal:string) {
  const simple:Record<string,string>={"'":"'","\\":"\\",'"':'"',"/":"/",r:"\r",n:"\n",t:"\t",b:"\b",f:"\f",v:"\v"};
  return literal.replace(/\\(u\{[0-9a-f]+\}|u[0-9a-f]{4}|x[0-9a-f]{2}|[\s\S])/gi,(_,escape:string)=>{
    if (Object.hasOwn(simple,escape)) return simple[escape];
    if (/^[ux].+/.test(escape)) return String.fromCodePoint(parseInt(escape.slice(1).replace(/[{}]/g,""),16));
    throw Error("Unsupported MadCap escape");
  });
}

function madcap(files:OutlineScript[]) {
  const main = files.find(file=>/toc\.js$/i.test(file.path));
  if (!main) throw Error("Missing MadCap tree");
  const text = main.read().trim();
  const count=Number(/\bnumchunks\s*:\s*(\d+)\s*,/.exec(text)?.[1]);
  if (!Number.isSafeInteger(count) || count<1 || count!==files.length-1) throw Error("Incomplete MadCap inventory");
  const chunks=new Set<number>();
  const start = text.indexOf("tree:");
  if (start === -1 || !text.endsWith("});")) throw Error("Invalid MadCap tree");
  const tree = JSON.parse(text.slice(start+5,-3).replace(/([{,])\s*([inc])\s*:/g,'$1"$2":'));
  const entries = new Map<string,{title:string;url:string;chunk:number}>();
  for (const file of files) {
    if (file === main) continue;
    const chunkId=Number(file.path.match(/_Chunk(\d+)\.js$/i)?.[1]);
    if (!Number.isInteger(chunkId) || chunkId>=count || chunks.has(chunkId)) throw Error("Invalid MadCap chunk ID");
    chunks.add(chunkId);
    const chunk = file.read().trim();
    if (!chunk.startsWith("define({") || !chunk.endsWith("});")) throw Error("Incomplete MadCap chunk");
    const rows=chunk.slice(8,-3).trim();
    if (!rows) throw Error("Empty MadCap chunk");
    const literalPattern=String.raw`'(?:\\.|[^'\\\r\n])*'`;
    const arrayPattern=literalPattern+String.raw`(?:\s*,\s*${literalPattern})*\s*,?\s*`;
    const record=new RegExp(String.raw`'((?:\\.|[^'\\\r\n])+)':\{i:\[(\d+(?:,\s*\d+)*)\],t:\[(${arrayPattern})\],b:\[(?:${arrayPattern})?\]\}(?:,\s*|$)`,"y");
    while (record.lastIndex<rows.length) {
      const match=record.exec(rows);
      if (!match) throw Error("Invalid MadCap chunk entry");
      const [,literal,ids,titles]=match;
      const url=madcapString(literal);
      const names = Array.from(titles.matchAll(/'((?:\\.|[^'\\])*)'/g), m=>madcapString(m[1]));
      ids.split(",").forEach((id,index)=>{
        if (entries.has(id.trim()) || entries.size>=MAX_NODES) throw Error("Invalid MadCap index");
        entries.set(id.trim(),{url,title:names[index] ?? names[0],chunk:chunkId});
      });
    }
  }
  const nodes = new Map<string,Node>();
  type Branch = {i:number;c?:number;n?:Branch[]};
  function visit(branch:Branch, depth:number):string {
    const id=String(branch.i), entry=entries.get(id);
    if (!entry || (branch.c!=null && branch.c!==entry.chunk) || depth>24 || nodes.has(id)) throw Error("Incomplete MadCap tree");
    const node = {id,...entry,children:[] as string[]};
    nodes.set(id,node);
    node.children=(branch.n ?? []).map(child=>visit(child,depth+1));
    return id;
  }
  const roots = (tree.n as Branch[]).map(child=>visit(child,1));
  if (nodes.size!==entries.size) throw Error("Unreachable MadCap entries");
  return {roots,nodes};
}

function innovasys(files:OutlineScript[]) {
  const nodes = new Map<string,Node>(), groups = new Map<string,string[]>();
  const required=new Map<string,{file:string;parent:string}>();
  const locations=new Map<string,{file:string;link:string|null}>();
  let root: string | undefined;
  for (const file of files) {
    const name=posix.basename(outlineSourcePath(file.path)).replace(/\.js$/i,"").toLowerCase();
    const text=file.read();
    let count=0;
    for (const [,id,chunk,rows] of text.matchAll(/injectNodeInfo\(\s*"([^"]+)",\s*(null|"[^"]+"),\s*\[([\s\S]*?)\]\s*\)\s*}/g)) {
      if (groups.has(id) || (chunk==="null" && root!==undefined)) throw Error("Duplicate TOC root or group");
      count++;
      if (chunk==="null") {
        if (name!=="c0") throw Error("Misplaced Innovasys root");
        root=id;
      }
      locations.set(id,{file:name,link:JSON.parse(chunk)?.toLowerCase() ?? null});
      const children:string[]=[];
      groups.set(id,children);
      for (const item of JSON.parse("["+rows.trim().replace(/,$/,"")+"]")) {
        if (typeof item.id!=="string" || !item.id.trim() || typeof item.t!=="string" ||
            (item.u!=null && typeof item.u!=="string") ||
            (item.cc!=null && (typeof item.cc!=="string" || !/^c\d+$/i.test(item.cc))) ||
            nodes.has(item.id) || nodes.size>=MAX_NODES)
          throw Error("Invalid Innovasys node");
        if (item.cc) required.set(item.id,{file:item.cc.toLowerCase(),parent:name});
        children.push(item.id);
        nodes.set(item.id,{id:item.id,title:item.t,url:item.u,children:[]});
      }
    }
    if (!count || count!==text.split("injectNodeInfo").length-1) throw Error("Invalid Innovasys chunk");
  }
  if (root===undefined || nodes.has(root)) throw Error("Missing Innovasys root");
  // cc identifies the file that defines this group. The second argument
  // to injectNodeInfo can name the declaring file, e.g. c0 inside c1.js.
  for (const [id,expected] of required) {
    const actual=locations.get(id);
    if (!groups.get(id)?.length || actual?.file!==expected.file || (actual.link!==expected.parent && actual.link!==expected.file))
      throw Error("Missing or misplaced Innovasys child chunk");
  }
  if (locations.size!==required.size+1) throw Error("Unexpected Innovasys group");
  for (const node of nodes.values()) node.children=groups.get(node.id) ?? [];
  return {roots:groups.get(root)!,nodes};
}

function localPath(book:string,url:string) {
  let path:string;
  try { path=decodeURIComponent(url.split(/[?#]/,1)[0]).replaceAll("\\","/"); }
  catch { return null; }
  if (path.startsWith("//")) return null;
  if (path.startsWith("/")) path=path.slice(1);
  if (!/\.html?$/i.test(path)) return null;
  // Normalize within the book before adding its archive prefix. A broken
  // link cannot establish that another page was deliberately unlisted.
  if (/[:\0]/.test(path)) return null;
  const relative=posix.normalize(path);
  if (relative.startsWith("../")) return null;
  return posix.join(book,relative);
}

// A book can be at the archive root. Use the logical archive name without
// temporary extraction directories or version tokens, never an absolute path.
function archiveIdentity(source:string,version?:string) {
  const name=posix.basename(outlineSourcePath(source));
  const suffix=name.match(/\.zip$/i)?.[0] ?? "";
  // Mark the edition's position instead of dropping it. In one edition
  // the key retains an injective representation of the whole basename.
  const parts=name.slice(0,name.length-suffix.length).split(/([ _-]+)/).map(token=>{
    if (!version) return token;
    if (token===version) return [""];
    if (/^v/i.test(token) && token.slice(1)===version) return [token[0]];
    return token;
  });
  return createHash("sha256").update(JSON.stringify([parts,suffix])).digest("hex").slice(0,32);
}

export function outlineBookKey(entry:Pick<SourceOutline,"archive"|"book"|"library">) {
  // The TOC format is stable even when its publisher corrects the label.
  return JSON.stringify([entry.archive,entry.book,entry.library ? "innovasys" : "madcap"]);
}

function developerLibrary(book:string,heading:string) {
  const manuals=["Form Designer","REST API","VGL"];
  const named=label(heading).match(/^(?:Thermo Scientific )?(?:SampleManager (?:LIMS )?)?(.+) Documentation$/i)?.[1];
  const recognized=manuals.find(name=>name.toLowerCase()===named?.toLowerCase());
  // Only publish well-known library labels. A wrapper name may be private.
  const folder=posix.basename(book).replace(/^SampleManager/i,"").replace(/\s/g,"").toLowerCase();
  return recognized ?? manuals.find(name=>name.replace(/\s/g,"").toLowerCase()===folder) ?? "Reference";
}

/** Resolve once per import. Duplicate targets under different branches are
 * deliberately left unassigned. Corrupt books never affect other books. */
export function parseHelpOutlines(files:OutlineScript[], warn:(message:string)=>void=()=>{}, scannedBooks=new Set<string>(), source?:string, version?:string) {
  const archive=source ? archiveIdentity(source,version) : undefined;
  const books=new Map<string,OutlineScript[]>(), targets=new Map<string,SourceOutline | null>();
  const ambiguous=new Map<string,Set<string>>();
  for(const file of files) {
    if (!isOutlineScript(file.path)) continue;
    const folder=posix.dirname(outlineSourcePath(file.path));
    if (!books.has(folder)) books.set(folder,[]);
    books.get(folder)!.push(file);
  }
  for (const [folder,scripts] of books) {
    try {
      const guide=/Data\/Tocs$/i.test(folder);
      const book=guide ? posix.dirname(posix.dirname(folder)) : posix.dirname(folder);
      const {roots,nodes}=guide ? madcap(scripts) : innovasys(scripts);
      if (!roots.length) throw Error("Empty book");
      const heading=nodes.get(roots[0])?.title ?? "";
      const library=guide ? "" : developerLibrary(book,heading);
      const seen=new Set<string>();
      const found:[string,SourceOutline][]=[];
      let unresolved=false;
      function walk(id:string,path:string[],ancestors:string[]) {
        const parent=ancestors.at(-1);
        const node=nodes.get(id);
        if (!node || seen.has(id) || path.length>=24) throw Error("Invalid TOC hierarchy");
        seen.add(id);
        const name=label(node.title);
        if (!name) throw Error("Empty TOC title");
        const branch=[...path,name];
        const owns=node.children.length>0 || parent===undefined;
        if (node.url) {
          const key=localPath(book,node.url);
          if (key===null) unresolved=true;
          if (key) found.push([key,{archive,book,library,parent:owns?id:parent!,ancestors:owns?[...ancestors,id]:ancestors,path:owns?branch:path,order:seen.size}]);
        }
        if (!node.url && !node.children.length) unresolved=true;
        for (const child of node.children) walk(child,branch,[...ancestors,id]);
      }
      roots.forEach(root=>walk(root,[],[]));
      if (seen.size!==nodes.size) throw Error("Unreachable TOC nodes");
      // A broken URL must not be interpreted as an intentional removal.
      if (!found.length) warn("No supported help links in "+folder+"; preserving unlisted mappings");
      else if (unresolved) warn("Unresolved help link in "+folder+"; preserving unlisted mappings");
      else scannedBooks.add(outlineBookKey({archive,book,library}));
      for(const [key,item] of found) {
        const old=targets.get(key);
        if (old===undefined) targets.set(key,item);
        else if (!old || old.parent!==item.parent || old.book!==item.book || old.library!==item.library ||
          JSON.stringify(old.path)!==JSON.stringify(item.path)) {
          const owners=ambiguous.get(key) ?? new Set<string>();
          if (old) owners.add(outlineBookKey(old));
          owners.add(outlineBookKey(item));
          ambiguous.set(key,owners);
          targets.set(key,null);
        }
      }
    } catch { warn("Ignored incomplete help outline in "+folder); }
  }
  const result=new Map<string,SourceOutline>();
  for(const [path,entry] of targets) if (entry) result.set(path,entry);
  return Object.assign(result,{ambiguous});
}

export function outlineWriter(db: Database.Database) {
  const write=db.prepare("INSERT INTO knowledge_wiki_source_outline(document_id,entry_json) VALUES (?,?) "+
    "ON CONFLICT(document_id) DO UPDATE SET entry_json=excluded.entry_json WHERE entry_json<>excluded.entry_json");
  const remove=db.prepare("DELETE FROM knowledge_wiki_source_outline WHERE document_id=?");
  return (id:string,entry?:SourceOutline) => (entry ? write.run(id,JSON.stringify(entry)) : remove.run(id)).changes;
}
