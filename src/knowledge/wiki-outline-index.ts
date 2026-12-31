import { posix } from "node:path";

interface Node { id: string; title: string; url?: string; children: string[] }
export interface OutlineScript { path: string; read(): string }
const MAX_NODES = 150_000;

export function outlineSourcePath(path: string) {
  return path.replaceAll("\\","/").replace(/(\.(?:zip|chm))\.expanded-[0-9a-f]{12}\//gi, "$1/");
}
export const isOutlineScript = (path:string) =>
  /(?:^|\/)(?:Data\/Tocs\/toc(?:_Chunk\d+)?|_toc\/c\d+)\.js$/i.test(path.replaceAll("\\","/"));

// Only accept simple data literals. Never execute vendor scripts.
function madcapString(literal:string) {
  const simple:Record<string,string>={"'":"'","\\":"\\",'"':'"',"/":"/",r:"\r",n:"\n",t:"\t",b:"\b",f:"\f",v:"\v"};
  return literal.replace(/\\(u\{[0-9a-f]+\}|u[0-9a-f]{4}|x[0-9a-f]{2}|[\s\S])/gi,(_,escape:string)=>{
    if (Object.hasOwn(simple,escape)) return simple[escape];
    if (/^[ux].+/.test(escape)) return String.fromCodePoint(parseInt(escape.slice(1).replace(/[{}]/g,""),16));
    throw Error("Unsupported MadCap escape");
  });
}

export function madcap(files:OutlineScript[]) {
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

export function innovasys(files:OutlineScript[]) {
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
