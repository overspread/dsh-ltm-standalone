import { DEFAULT_DATABASE_PATH, MemoryStore, PROMPT_CHAR_LIMIT, PROMPT_ITEM_LIMIT } from './lib/store.js';
import { registerMemoryTools } from './lib/tools.js';
import { createScopeResolver } from './lib/scope.js';
import { defineTool } from '@deepseek-ai/dsh-tools';

export const inject=['tools','systemPrompt','workingDirectory'];

export function apply(ctx,config={}){
  const scopeResolver=createScopeResolver({defaultScope:config.defaultScope??'',autoProjectScope:config.autoProjectScope!==false,workingDirectory:ctx.workingDirectory});
  return ctx.effect(()=>{
    const store=new MemoryStore(config.path??DEFAULT_DATABASE_PATH,{staleAfterDays:config.staleAfterDays??90,maxTextChars:config.maxTextChars??2000,dedupeThreshold:config.dedupeThreshold??0.8,dedupeCosineThreshold:config.dedupeCosineThreshold??0.92});
    let removePrompt;
    let removeTools=[];
    try{
      removeTools=registerMemoryTools(ctx,store,defineTool,{scopeForExec:scopeResolver.scopeForExec,visibleScopesForExec:scopeResolver.visibleScopesForExec});
      removePrompt=ctx.systemPrompt.section({
        name:'plugin:dsh-ltm-standalone:core-recall',
        order:config.promptOrder??ctx.systemPrompt.getSectionOrder('FILE_REFERENCE')+10,
        interpolate:false,
        text:context=>store.promptText({itemLimit:config.promptRecentCount??PROMPT_ITEM_LIMIT,charLimit:config.promptMaxChars??PROMPT_CHAR_LIMIT,scopes:scopeResolver.visibleScopesForContext(context)}),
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