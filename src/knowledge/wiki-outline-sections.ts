import type { SourceOutline } from "./wiki-source-outline.js";

export const versions = new Intl.Collator("en", {numeric:true});

export function outlineVolume(book:string,version:string) {
  // Strip only the leading release wrapper for this edition. A nested
  // version may identify a protocol or a separate product manual.
  const parts=book.split("/");
  const wrapper=parts[0].match(/^v?(\d+(?:\.\d+)+)(?:[-_ ]+docs?)?$/i);
  return (wrapper?.[1]===version ? parts.slice(1).join("/") : book) || ".";
}

export function latestEdition(sources:{version:string}[]) {
  return sources.reduce((latest,s)=>versions.compare(s.version,latest)>0 ? s.version : latest,"");
}

/** Use the latest edition's entire set of links. A guide covering several
 * branches, an unlinked document or an ambiguous link keeps its own plan. */
export function sharedSection<T extends {version:string;member?:string}>(sources:T[], lookup:(source:T)=>SourceOutline|undefined) {
  const version=latestEdition(sources);
  const latestByMember=new Map<string,string>();
  for(const source of sources) {
    const member=source.member ?? "";
    if (versions.compare(source.version,latestByMember.get(member) ?? "")>0) latestByMember.set(member,source.version);
  }
  let entry:SourceOutline|undefined;
  for(const source of sources) {
    if (source.version!==version) continue;
    const item=lookup(source);
    if (!item || (entry && (entry.archive!==item.archive || entry.book!==item.book || entry.library!==item.library || entry.parent!==item.parent ||
        JSON.stringify(entry.path)!==JSON.stringify(item.path)))) return;
    if (!entry || item.order<entry.order) entry=item;
  }
  if (!entry) return;
  // A reused title in another volume is insufficient evidence. Older
  // editions may have moved the chapter within the same volume.
  for(const source of sources) {
    if (source.version===version) continue;
    const older=lookup(source);
    if (!older || older.archive!==entry.archive || older.library!==entry.library || outlineVolume(older.book,source.version)!==outlineVolume(entry.book,version)) return;
    // A family absent from the newest edition has not demonstrably moved.
    if (source.version===latestByMember.get(source.member ?? "")) {
      if (older.parent!==entry.parent || JSON.stringify(older.path)!==JSON.stringify(entry.path)) return;
      if (older.order<entry.order) entry={...entry,order:older.order};
    }
  }
  return entry;
}

export function readingSection(entry:SourceOutline) {
  const {library,path}=entry;
  if (library) {
    const section=path.length>1 ? path.slice(0,-1).join(" · ") : "";
    return ["Developer reference",library,[section,path.at(-1)].filter(Boolean).join(" › ")];
  }
  return path.length<=3 ? [...path] : [...path.slice(0,2),path.slice(2).join(" › ")];
}
