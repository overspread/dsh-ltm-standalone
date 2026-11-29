import { DEFAULT_DATABASE_PATH, MemoryStore, PROMPT_CHAR_LIMIT, PROMPT_ITEM_LIMIT } from './lib/store.js';
import { registerMemoryTools } from './lib/tools.js';
import { defineTool } from '@deepseek-ai/dsh-tools';

export const inject=['tools','systemPrompt'];

export function apply(ctx,config={}){
  return ctx.effect(()=>{
    const store=new MemoryStore(config.path??DEFAULT_DATABASE_PATH,{staleAfterDays:config.staleAfterDays??90,maxTextChars:config.maxTextChars??2000,dedupeThreshold:config.dedupeThreshold??0.8,dedupeCosineThreshold:config.dedupeCosineThreshold??0.92});
    let removePrompt;
    let removeTools=[];
    try{
      const activeScope=config.defaultScope??'';
      const visibleScopes=config.autoProjectScope===false?[activeScope]:[...new Set(['',activeScope])];
      removeTools=registerMemoryTools(ctx,store,defineTool,{activeScope,visibleScopes});
      removePrompt=ctx.systemPrompt.section({
        name:'plugin:dsh-ltm-standalone:core-recall',
        order:config.promptOrder??ctx.systemPrompt.getSectionOrder('FILE_REFERENCE')+10,
        interpolate:false,
        text:()=>store.promptText({itemLimit:config.promptRecentCount??PROMPT_ITEM_LIMIT,charLimit:config.promptMaxChars??PROMPT_CHAR_LIMIT}),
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