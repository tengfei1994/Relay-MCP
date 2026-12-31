import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { posix } from "node:path";

import { isOutlineScript, madcap, innovasys, outlineSourcePath, type OutlineScript } from "./wiki-outline-index.js";
export { isOutlineScript, outlineSourcePath, type OutlineScript } from "./wiki-outline-index.js";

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

function label(value:string) {
  return value.replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&amp;","&")
    .replaceAll("&quot;",'"').replaceAll("&#39;","'").replaceAll("&nbsp;"," ")
    .replace(/[\x00-\x1f\\/]+/g," ").replace(/\s+/g," ").trim().slice(0,180);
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
