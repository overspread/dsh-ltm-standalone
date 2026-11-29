import { DEFAULT_DATABASE_PATH, MemoryStore, PROMPT_CHAR_LIMIT, PROMPT_ITEM_LIMIT, validateEscapeSequences } from './lib/store.js';
import { registerMemoryTools } from './lib/tools.js';
import { createScopeResolver } from './lib/scope.js';
import { defineTool } from '@deepseek-ai/dsh-tools';

export const inject=['tools','systemPrompt','workingDirectory'];

export function apply(ctx,config={}){
  const scopeResolver=createScopeResolver({defaultScope:config.defaultScope??'',autoProjectScope:config.autoProjectScope!==false,workingDirectory:ctx.workingDirectory});
  const promptRecentCount=config.promptRecentCount??PROMPT_ITEM_LIMIT;const promptMaxChars=config.promptMaxChars??PROMPT_CHAR_LIMIT;const promptMaxTokens=config.promptMaxTokens;const escapeSequences=config.escapeSequences??[];
  validateEscapeSequences(escapeSequences);
  if(!Number.isSafeInteger(promptRecentCount)||promptRecentCount<1||promptRecentCount>PROMPT_ITEM_LIMIT)throw new RangeError('promptRecentCount is out of range.');
  if(!Number.isSafeInteger(promptMaxChars)||promptMaxChars<256||promptMaxChars>PROMPT_CHAR_LIMIT)throw new RangeError('promptMaxChars is out of range.');
  if(promptMaxTokens!==undefined&&(!Number.isSafeInteger(promptMaxTokens)||promptMaxTokens<1||promptMaxTokens>100000))throw new RangeError('promptMaxTokens is out of range.');
  return ctx.effect(()=>{
    const store=new MemoryStore(config.path??DEFAULT_DATABASE_PATH,{staleAfterDays:config.staleAfterDays??90,maxTextChars:config.maxTextChars??2000,dedupeThreshold:config.dedupeThreshold??0.8,dedupeCosineThreshold:config.dedupeCosineThreshold??0.92,promptTokenizerPath:config.promptTokenizerPath});
    let removePrompt;
    let removeTools=[];
    try{
      removeTools=registerMemoryTools(ctx,store,defineTool,{scopeForExec:scopeResolver.scopeForExec,visibleScopesForExec:scopeResolver.visibleScopesForExec,searchLimitDefault:config.searchLimitDefault,searchLimitMax:config.searchLimitMax});
      removePrompt=ctx.systemPrompt.section({
        name:'plugin:dsh-ltm-standalone:core-recall',
        order:config.promptOrder??ctx.systemPrompt.getSectionOrder('FILE_REFERENCE')+10,
        interpolate:false,
        text:context=>store.promptText({itemLimit:promptRecentCount,charLimit:promptMaxChars,tokenLimit:promptMaxTokens,escapeSequences,scopes:scopeResolver.visibleScopesForContext(context)}),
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