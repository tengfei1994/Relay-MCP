// Keep project metadata out of the separately reviewed general projection.
export const confirmedRows = `(SELECT m.*,t.id AS topic_id,t.name AS topic_name,
  t.module AS topic_module,t.aliases_json,t.revision AS topic_revision,
  i.version AS topic_version,i.stage,i.objective,i.rationale,i.applicability,i.recommendation,i.unknowns_json
  FROM knowledge_confirmed_memories m
  LEFT JOIN knowledge_memory_topic_items i ON i.memory_id=m.id AND m.memory_scope='project'
  LEFT JOIN knowledge_memory_topics t ON t.id=i.topic_id AND t.project_id=m.project_id
  WHERE m.status='confirmed' AND m.memory_scope IN ('general','project')) AS cm`;

export function memoryConstraints(input:{module?:string;version?:string;environment?:string},
  conditions:string[],params:unknown[]){
  for(const [field,value] of [["topic_version",input.version],["topic_module",input.module],["environment",input.environment]] as const){
    if(!value)continue;
    conditions.push(`(memory_scope='general' OR ${field} IS NULL OR ${field}='' OR lower(${field})=lower(?))`);
    params.push(value);
  }
}

export function memoryMatch(query:string,params:unknown[],operator:"AND"|"OR"="AND"){
  const words=query.toLowerCase().trim().split(/\s+/u).filter(Boolean).slice(0,16);
  if(!words.length)return "1";
  const matches=words.map(word=>{
    params.push(word);
    return `instr(lower(title||' '||statement||' '||details_json||' '||coalesce(topic_name,'')||' '||
      coalesce(topic_module,'')||' '||coalesce(aliases_json,'')||' '||coalesce(objective,'')||' '||coalesce(rationale,'')||' '||
      coalesce(applicability,'')||' '||coalesce(recommendation,'')||' '||coalesce(unknowns_json,'')),?)>0`;
  });
  // Chinese requests often contain no spaces, e.g. 继续做复检审批.
  const phrase=query.toLowerCase().trim();
  params.push(phrase,phrase);
  return `((${matches.join(" "+operator+" ")}) OR (topic_id IS NOT NULL AND
    ((length(topic_name)>=2 AND instr(?,lower(topic_name))>0) OR
      EXISTS(SELECT 1 FROM json_each(aliases_json) WHERE length(value)>=2 AND instr(?,lower(value))>0))))`;
}

export function topicMetadata(row:Record<string,unknown>){
  if(!row.topic_id)return {};
  return {topic:{id:String(row.topic_id),name:String(row.topic_name),module:String(row.topic_module),
    revision:Number(row.topic_revision),version:row.topic_version??undefined,stage:row.stage??undefined,
    objective:row.objective??undefined,rationale:row.rationale??undefined,applicability:row.applicability??undefined,
    recommendation:row.recommendation??undefined,unknowns:JSON.parse(String(row.unknowns_json)) as string[]}};
}
