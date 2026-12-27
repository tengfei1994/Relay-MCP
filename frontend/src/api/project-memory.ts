export type MemoryItem = {
  id:string; title:string; statement:string; version?:string; stage?:string; environment?:string;
  recommendation?:string; unknowns:string[]; sourceIds:string[];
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
  proposal?:{summary:string;ignored:string[];updates:{
    statement:string; recommendation?:string; sources:string[]; replaces:string[]; conflict?:string;
  }[]};
};
export type ProjectMemory = {
  topics:MemoryTopic[]; changes?:TopicChange[]; enabled?:boolean; ready?:boolean; stale?:boolean; model?:string;
};
export type TopicHistory = {
  versions:{revision:number;reason?:string;summary:string;createdAt:string;items:MemoryItem[]}[]; sources:TopicSource[];
};
export type ChangeReview = {
  changeId:string; baseRevision:number; action:"approve"|"reject"; reason:string;
  summary?:string; aliases?:string[]; edits?:{statement:string;recommendation?:string;resolveConflict?:boolean}[];
};
