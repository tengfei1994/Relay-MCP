type BusinessContext = {
  objective?: string; rationale?: string; applicability?: string; recommendation?: string;
};
export type MemoryItem = BusinessContext & {
  id:string; title:string; statement:string; version?:string; stage?:string; environment?:string;
  unknowns:string[]; sourceIds:string[];
};
export type MemoryTopic = {
  id:string; name:string; module:string; summary:string; revision:number; updatedAt:string;
  aliases:string[]; items:MemoryItem[];
};
export type TopicSource = {
  id:string; title:string; statement:string; createdAt:string; evidenceCount:number;
  context:{objective?:string; rationale?:string; outcome?:string; applicability?:string;
    environment?:string; stage?:string; version?:string; recommendation?:string; sourceRefs?:string[]; unknowns?:string[]};
};
export type TopicChange = {
  topicId:string; name:string; module:string; revision:number; state:"proposed"|"failed"|"queued"|"running";
  sources:TopicSource[]; restricted:boolean; error?:string; changeId?:string;
  proposal?:{summary:string;ignored:string[];updates:(BusinessContext & {
    statement:string; sources:string[]; replaces:string[]; conflict?:string;
  })[]};
};
export type ProjectMemory = {
  progress?:{total:number;pending:number;processing:boolean};
  topics:MemoryTopic[]; changes?:TopicChange[]; enabled?:boolean; ready?:boolean; stale?:boolean; model?:string;
};
export type TopicHistory = {
  versions:{revision:number;reason?:string;summary:string;createdAt:string;items:MemoryItem[]}[]; sources:TopicSource[];
};
export type ChangeReview = {
  changeId:string; baseRevision:number; action:"approve"|"reject"; reason:string;
  summary?:string; aliases?:string[];
  edits?:(BusinessContext & {statement:string;unknowns?:string[];resolveConflict?:boolean})[];
};
