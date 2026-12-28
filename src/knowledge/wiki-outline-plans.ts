import { createHash } from "node:crypto";
import type { ArticlePlan, ArticleSource } from "./wiki-plans.js";
import { wikiSourceContext } from "./wiki-topics.js";
import type { SourceOutline } from "./wiki-source-outline.js";

const versions = new Intl.Collator("en", {numeric:true});
type Positioned = {plan:ArticlePlan; entry:SourceOutline};
const maxPlans=12, maxDocuments=40;

export function outlineVolume(book:string) {
  return book.split("/").filter(part=>!/^v?\d+(?:\.\d+)+(?:[-_ ]+docs?)?$/i.test(part)).join("/") || ".";
}

/** Use the latest edition's entire set of links. A guide covering several
 * branches, an unlinked document or an ambiguous link keeps its own plan. */
export function sharedSection<T extends {version:string}>(sources:T[], lookup:(source:T)=>SourceOutline|undefined) {
  const version=sources.reduce((latest,s)=>versions.compare(s.version,latest)>0 ? s.version : latest,"");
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
    if (!older || older.archive!==entry.archive || older.library!==entry.library || outlineVolume(older.book)!==outlineVolume(entry.book)) return;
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

// Group the editions of a family at its latest publication position, even
// when a previous subject already contains several families in title order.
function orderedSources(plans:ArticlePlan[],entries:Map<string,SourceOutline>) {
  const families=new Map<string,ArticleSource[]>();
  for(const plan of plans) for(const source of plan.sources) {
    if (!families.has(source.member)) families.set(source.member,[]);
    families.get(source.member)!.push(source);
  }
  return [...families.values()].map(sources=>({
    sources, order:sharedSection(sources,s=>entries.get(s.id))?.order ?? Infinity,
  })).sort((a,b)=>a.order-b.order).flatMap(family=>family.sources);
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
    if (plan.apiParent || !plan.guideMembers || plan.sources.length>maxDocuments) continue;
    const source=plan.sources[0];
    const entry=sharedSection(plan.sources,s=>entries.get(s.id));
    if (!entry) continue;
    // Never turn the generated namespace/type index into a product guide.
    if (entry.library==="Form Designer" && / Assembly$/i.test(entry.path[0])) continue;
    const context=sourceBoundary(source);
    if (plan.sources.some(s=>sourceBoundary(s)!==context)) continue;
    const key=JSON.stringify([context,entry.archive,entry.book,entry.library,entry.parent,entry.path]);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key)!.push({plan,entry});
  }
  const joined:ArticlePlan[]=[];
  for(const [key,items] of groups) {
    items.sort((a,b)=>a.entry.order-b.entry.order || a.plan.topicGroupId.localeCompare(b.plan.topicGroupId));
    const batches:ArticlePlan[][]=[];
    let size=0,passages=0,maxCost=0;
    for(const {plan} of items) {
      // localChunkRanges emits at most 2,000 characters per passage.
      // Bound the same 12 × (48,000 characters or 80 passages) evidence
      // windows as condenseSources even at the longest title in the batch.
      const count=plan.sources.reduce((n,s)=>n+(chunkCounts.get(s.id) ?? 1),0);
      const cost=Math.max(...plan.sources.map(s=>2100+s.title.length));
      const limit=12*Math.min(80,Math.floor(48_000/Math.max(maxCost,cost)));
      if (!batches.length || batches.at(-1)!.length>=maxPlans || size+plan.sources.length>maxDocuments || passages+count>limit) {
        batches.push([]);
        size=0;
        passages=0;
        maxCost=0;
      }
      batches.at(-1)!.push(plan);
      size+=plan.sources.length;
      passages+=count;
      maxCost=Math.max(maxCost,cost);
    }
    const path=readingSection(items[0].entry);
    for (const [index,proposed] of batches.entries()) {
      const topicGroupId="outline:"+createHash("sha256").update(JSON.stringify([key,index])).digest("hex").slice(0,32);
      // A reviewed article keeps its original members. New subjects retain
      // their own generation targets rather than inheriting protected status.
      const reserved=protectedChapters.get(topicGroupId);
      const batch:ArticlePlan[]=[];
      for (const plan of proposed) {
        if (reserved ? plan.memberTopics.every(id=>reserved.has(id)) : proposed.length>1) batch.push(plan);
        else {
          plan.outlinePath=path;
          plan.sources=orderedSources([plan],entries);
        }
      }
      if (!batch.length) continue;
      const ids=batch.map(p=>p.topicGroupId);
      const heading=items[0].entry.path.at(-1)!;
      const short=(p:ArticlePlan)=>p.title.trim().replace(/\s+/g," ").slice(0,48);
      const range=[short(batch[0]),short(batch.at(-1)!)].filter(Boolean).join(" … ");
      const title=batches.length===1 ? heading : heading+" — "+(index+1)+(range ? " · "+range : "");
      const plan:ArticlePlan={
        title,topicGroupId,outlinePath:path,previousTopics:ids,guideKey:topicGroupId,
        guideMembers:batch.flatMap(p=>p.guideMembers!),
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
  for(const [key,plan] of byId) {
    const next=replacement.get(plan.topicGroupId);
    if(next) byId.set(key,next);
  }
  for(const plan of joined) byId.set(plan.topicGroupId,plan);
  for(const [id,targets] of aliases)
    aliases.set(id,new Set([...targets].map(t=>replacement.get(t)?.topicGroupId ?? t)));
  return plans.filter(plan=>!replacement.has(plan.topicGroupId)).concat(joined);
}
