import { MemoryStore, PROMPT_CHAR_LIMIT, PROMPT_ITEM_LIMIT } from './lib/store.js';
import { registerMemoryTools } from './lib/tools.js';
import { defineTool } from '@deepseek-ai/dsh-tools';

export const inject=['tools','systemPrompt'];

export function apply(ctx){
  return ctx.effect(()=>{
    const store=new MemoryStore();
    let removePrompt;
    let removeTools=[];
    try{
      removeTools=registerMemoryTools(ctx,store,defineTool);
      removePrompt=ctx.systemPrompt.section({
        name:'plugin:dsh-ltm-standalone:core-recall',
        order:ctx.systemPrompt.getSectionOrder('FILE_REFERENCE')+10,
        interpolate:false,
        text:()=>store.promptText({itemLimit:PROMPT_ITEM_LIMIT,charLimit:PROMPT_CHAR_LIMIT}),
      });
    }catch(error){
      if(removePrompt)removePrompt();
      for(const dispose of removeTools.reverse())dispose();
      store.close();
      throw error;
    }
    return()=>{
      removePrompt();
      for(const dispose of removeTools.reverse())dispose();
      store.close();
    };
  });
}