import { createHash } from "node:crypto";
import type { ArticlePlan, ArticleSource } from "./wiki-plans.js";
import { wikiSourceContext } from "./wiki-topics.js";
import type { SourceOutline } from "./wiki-source-outline.js";

const versions = new Intl.Collator("en", {numeric:true});
type Positioned = {plan:ArticlePlan; entry:SourceOutline};
const maxPlans=12, maxDocuments=40;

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

function sourceBoundary(source:ArticleSource) {
  const product=wikiSourceContext(source.sourcePath,source.solution ?? undefined).product;
  return JSON.stringify([source.publicSource,source.language,source.product,product,source.solution,source.module]);
}

function sectionPrefix(sources:ArticleSource[],entry:SourceOutline) {
  const key=[sourceBoundary(sources[0]),entry.archive,outlineVolume(entry.book,latestEdition(sources)),entry.library,entry.parent,entry.path];
  return "outline:"+createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0,32)+":";
}

export function reviewedChapter(sources:ArticleSource[],entries:Map<string,SourceOutline>,reservations:Map<string,string[]>) {
  const owners=reservations.get(sources[0].member);
  if (!owners) return;
  const entry=sharedSection(sources,s=>entries.get(s.id));
  if (!entry) return;
  const prefix=sectionPrefix(sources,entry);
  return owners.find(id=>id.startsWith(prefix));
}

// Group the editions of a family at its latest publication position, even
// when a previous subject already contains several families in title order.
function orderedSources(plans:ArticlePlan[],entries:Map<string,SourceOutline>) {
  const families=new Map<string,ArticleSource[]>();
  for(const plan of plans) for(const source of plan.sources) {
    if (!families.has(source.member)) families.set(source.member,[]);
    families.get(source.member)!.push(source);
  }
  // Attach earlier editions to their family's first current entry. A
  // second current entry can follow other families in the same book.
  return [...families.values()].flatMap(sources=>{
    sources.sort((a,b)=>versions.compare(a.version,b.version) || entries.get(a.id)!.order-entries.get(b.id)!.order);
    const first=sources.findIndex(s=>s.version===sources.at(-1)!.version);
    return sources.slice(first).map((source,i)=>({
      sources:i===0 ? sources.slice(0,first+1) : [source], order:entries.get(source.id)!.order,
    }));
  }).sort((a,b)=>a.order-b.order).flatMap(item=>item.sources);
}

/** Keep the existing subject planner and exact API owners intact. Partition
 * whole multi-version subjects in the order used by the publisher. */
export function groupOutlinePlans(
  plans:ArticlePlan[], entries:Map<string,SourceOutline>, byId:Map<string,ArticlePlan>,
  aliases:Map<string,Set<string>>, owners:Map<string,string>, legacy:Map<string,Set<string>>,
  chunkCounts:Map<string,number>, protectedChapters:Map<string,Set<string>>,
) {
  const groups=new Map<string,Positioned[]>();
  const replacement=new Map<string,ArticlePlan>();
  for (const plan of plans) {
    if (plan.apiParent || !plan.guideMembers || plan.sources.length>maxDocuments ||
        plan.sources.some(source=>!chunkCounts.get(source.id))) continue;
    const source=plan.sources[0];
    const entry=sharedSection(plan.sources,s=>entries.get(s.id));
    if (!entry) continue;
    // Never turn the generated namespace/type index into a product guide.
    if (entry.library==="Form Designer" && / Assembly$/i.test(entry.path[0])) continue;
    const context=sourceBoundary(source);
    if (plan.sources.some(s=>sourceBoundary(s)!==context)) continue;
    const key=sectionPrefix(plan.sources,entry);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key)!.push({plan,entry});
  }
  const joined:ArticlePlan[]=[];
  for(const [prefix,items] of groups) {
    // Normalized edition folders make persistent IDs stable. Distinct
    // physical books inside one edition are still ambiguous for generation.
    const books=new Map<string,string>();
    let ambiguous=false;
    for (const {plan} of items) for (const source of plan.sources) {
      const book=entries.get(source.id)!.book;
      if (books.has(source.version) && books.get(source.version)!==book) ambiguous=true;
      books.set(source.version,book);
    }
    if (ambiguous) continue;
    items.sort((a,b)=>a.entry.order-b.entry.order || a.plan.topicGroupId.localeCompare(b.plan.topicGroupId));
    const reserved=[...protectedChapters].filter(([id])=>id.startsWith(prefix));
    const batches=new Map<string,ArticlePlan[]>();
    let size=0,passages=0,maxCost=0,slot=0;
    let active:ArticlePlan[]=[];
    for(const {plan} of items) {
      // Reserve the reviewed members before counting toward any new batch.
      // An insertion ahead of a full reviewed chapter must not push its
      // last member into an automatically generated article.
      const locked=reserved.find(([,members])=>plan.memberTopics.every(id=>members.has(id)));
      if (locked) {
        // The next unreviewed subject belongs after this chapter.
        active=[];
        const id=locked[0];
        if (!batches.has(id)) batches.set(id,[]);
        batches.get(id)!.push(plan);
        continue;
      }
      // localChunkRanges emits at most 2,000 characters per passage.
      // Bound the same 12 × (48,000 characters or 80 passages) evidence
      // windows as condenseSources even at the longest title in the batch.
      const count=plan.sources.reduce((n,s)=>n+(chunkCounts.get(s.id) ?? 1),0);
      const cost=Math.max(...plan.sources.map(s=>2100+s.title.length));
      const limit=12*Math.min(80,Math.floor(48_000/Math.max(maxCost,cost)));
      if (!active.length || active.length>=maxPlans || size+plan.sources.length>maxDocuments || passages+count>limit) {
        while (protectedChapters.has(prefix+slot)) slot++;
        active=[];
        batches.set(prefix+slot++,active);
        size=0;
        passages=0;
        maxCost=0;
      }
      active.push(plan);
      size+=plan.sources.length;
      passages+=count;
      maxCost=Math.max(maxCost,cost);
    }
    const path=readingSection(items[0].entry);
    // Subjects are indivisible. Keep one independent if its latest-edition
    // entries straddle a batch boundary, instead of moving the later entry
    // into the preceding chapter. Reviewed chapters keep their membership.
    const positions=new Map(items.map(({plan,entry})=>[plan,entry]));
    const slots=[...batches];
    for (const [index,[slotKey,plansInSlot]] of slots.entries()) {
      const next=slots[index+1]?.[1][0];
      const end=next ? positions.get(next)!.order : Infinity;
      const batch=protectedChapters.has(slotKey) || !next ? plansInSlot : plansInSlot.filter(plan=>{
        const latest=new Map<string,string>();
        for (const s of plan.sources) if (versions.compare(s.version,latest.get(s.member) ?? "")>0) latest.set(s.member,s.version);
        if (!plan.sources.some(s=>s.version===latest.get(s.member) && entries.get(s.id)!.order>=end)) return true;
        plan.outlinePath=path;
        plan.sources=orderedSources([plan],entries);
        return false;
      });
      if (!batch.length) continue;
      if (batch.length===1 && !protectedChapters.has(slotKey)) {
        batch[0].outlinePath=path;
        batch[0].sources=orderedSources(batch,entries);
        continue;
      }
      // A slot can lose members when the publisher inserts a subject. Keep
      // that draft intact until its reader can access replacement coverage.
      const guideMembers=batch.flatMap(p=>p.guideMembers!);
      const topicGroupId=protectedChapters.has(slotKey) ? slotKey :
        prefix+createHash("sha256").update(JSON.stringify([...guideMembers].sort())).digest("hex").slice(0,32);
      const ids=batch.map(p=>p.topicGroupId);
      const heading=items[0].entry.path.at(-1)!;
      const short=(p:ArticlePlan)=>p.title.trim().replace(/\s+/g," ").slice(0,48);
      const range=[short(batch[0]),short(batch.at(-1)!)].filter(Boolean).join(" … ");
      const title=batches.size===1 ? heading : heading+" — "+(index+1)+(range ? " · "+range : "");
      const plan:ArticlePlan={
        title,topicGroupId,outlinePath:path,previousTopics:ids,guideKey:topicGroupId,
        guideMembers,
        memberTopics:[...new Set(batch.flatMap(p=>p.memberTopics))].sort(),
        sources:orderedSources(batch,entries),
      };
      joined.push(plan);
      for(const member of plan.guideMembers!) owners.set(member,topicGroupId);
      for(const previous of batch) {
        replacement.set(previous.topicGroupId,plan);
        // A request for a pre-merge article pins only that article's sources.
        for(const id of [previous.topicGroupId,previous.guideKey!])
          if (!legacy.has(id)) legacy.set(id,new Set(previous.sources.map(s=>s.id)));
      }
    }
  }
  if (!joined.length) return plans;
  // Capture the requested subjects before redirecting legacy aliases,
  // including the synthesis parent of a formerly single-family guide.
  for (const [id,targets] of aliases) {
    if (legacy.has(id) || ![...targets].some(target=>replacement.has(target))) continue;
    const sources=[...targets].flatMap(target=>byId.get(target)?.sources ?? []);
    const member=sources.filter(source=>source.member===id);
    legacy.set(id,new Set((member.length ? member : sources).map(source=>source.id)));
  }
  for(const [key,plan] of byId) {
    const next=replacement.get(plan.topicGroupId);
    if(next) byId.set(key,next);
  }
  for(const plan of joined) byId.set(plan.topicGroupId,plan);
  for(const [id,targets] of aliases)
    aliases.set(id,new Set([...targets].map(t=>replacement.get(t)?.topicGroupId ?? t)));
  return plans.filter(plan=>!replacement.has(plan.topicGroupId)).concat(joined);
}
