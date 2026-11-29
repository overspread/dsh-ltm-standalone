const textOutput={schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]};
const json=value=>JSON.stringify(value);
const checkSignal=exec=>{if(exec?.signal?.aborted)throw new Error('Memory operation cancelled.');};

export function registerMemoryTools(ctx,store,defineTool){
  const disposers=[];
  const add=definition=>disposers.push(ctx.tools.register(defineTool(definition)));
  try{
    add({
      name:'ltm_search',
      description:'Search local long-term memory by literal text. Results are bounded summaries; use ltm_read for a full entry.',
      parameters:{query:{type:'string',required:true,description:'Literal text to find; maximum 200 characters.'},limit:{type:'integer',description:'Maximum results, from 1 to 20; defaults to 8.'},tier:{type:'string',enum:['core','archive'],description:'Optionally restrict results to one tier.'}},
      output:textOutput,isConcurrencySafe:()=>true,
      async execute(args,exec){checkSignal(exec);return json(store.search(args.query,args.limit??8,args.tier));},
    });
    add({
      name:'ltm_read',
      description:'Read one active local memory entry by id.',
      parameters:{id:{type:'string',required:true,description:'Memory id returned by ltm_search or ltm_save.'}},
      output:textOutput,isConcurrencySafe:()=>true,
      async execute(args,exec){checkSignal(exec);const result=store.get(args.id);return result?json(result):'No active memory exists with that id.';},
    });
    add({
      name:'ltm_save',
      description:'Create a local memory entry or replace an existing entry using its current expected revision. Updates must include id and expectedRevision; provide the complete title and content for each saved revision.',
      parameters:{id:{type:'string',description:'Omit to create a new entry; include to update.'},expectedRevision:{type:'integer',description:'Required for updates; must match the current revision.'},title:{type:'string',required:true,description:'Short memory title, up to 240 characters.'},content:{type:'string',required:true,description:'Memory content, up to 20000 characters.'},tier:{type:'string',enum:['core','archive'],description:'core entries may be recalled in the prompt; archive entries are never automatically recalled.'}},
      output:textOutput,
      async execute(args,exec){checkSignal(exec);const saved=store.save(args);return json({id:saved.id,title:saved.title,tier:saved.tier,revision:saved.revision,createdAt:saved.createdAt,updatedAt:saved.updatedAt});},
    });
    add({
      name:'ltm_delete',
      description:'Retire a memory entry only if its current revision matches. Deleted entries disappear from search and prompt recall; prior revisions remain available in history.',
      parameters:{id:{type:'string',required:true,description:'Memory id.'},expectedRevision:{type:'integer',required:true,description:'Current revision required to retire this entry.'}},
      output:textOutput,
      async execute(args,exec){checkSignal(exec);return json(store.delete(args.id,args.expectedRevision));},
    });
    add({
      name:'ltm_history',
      description:'Read a bounded list of recent revisions for an active or retired memory entry.',
      parameters:{id:{type:'string',required:true,description:'Memory id.'},limit:{type:'integer',description:'Revisions to return, 1 to 10; defaults to 5.'}},
      output:textOutput,isConcurrencySafe:()=>true,
      async execute(args,exec){checkSignal(exec);return json(store.history(args.id,args.limit??5));},
    });
    return disposers;
  }catch(error){for(const dispose of disposers.reverse())dispose();throw error;}
}