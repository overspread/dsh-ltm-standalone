import { codePointLength } from './lib/text.js';
import { isAbsolute } from 'node:path';
import { DEFAULT_DATABASE_PATH, MemoryStore, PROMPT_CHAR_LIMIT, PROMPT_ITEM_LIMIT, validateEscapeSequences } from './lib/store.js';
import { registerMemoryTools } from './lib/tools.js';
import { createScopeResolver } from './lib/scope.js';
import { registerSessionMemoryTools, SESSION_MEMORY_PROMPT } from './lib/session-memory.js';
import { registerAutomaticMemoryTools, AUTOMATIC_MEMORY_PROMPT } from './lib/automatic-memory.js';
import { SESSION_EVIDENCE_LIMITS, SESSION_EVIDENCE_PROJECTION, createEvidenceForExec, evidenceForSession } from './lib/session-evidence.js';
import { AutomaticMemoryState, createMemoryWriteGuard } from './lib/automatic-state.js';
import { defineTool } from '@deepseek-ai/dsh-tools';
import Schema from '@deepseek-ai/schemastery';
import { isVolatile } from '@deepseek-ai/cosmokit';
import { planMemoryReview, validateMemoryModel } from './lib/memory-model.js';

export const inject=['tools','systemPrompt','workingDirectory','sessionProjections'];
export const Config=Schema.object({
  memoryMode:Schema.union([Schema.const(null),Schema.const('automatic'),Schema.const('review'),Schema.const('off')]).default(null).volatile(),
  sessionMemoryEnabled:Schema.boolean().volatile(),
  automaticMemoryEnabled:Schema.boolean().volatile(),
  sessionMemoryMarkdownEnabled:Schema.boolean().default(true).volatile(),
  sessionMemoryMarkdownPath:Schema.union([Schema.const(null),Schema.string()]).default(null).volatile(),
  memoryModel:Schema.transform(Schema.union([Schema.const(null),Schema.object({provider:Schema.string().required(),model:Schema.string().required()})]),validateMemoryModel).default(null).volatile(),
});
const live=value=>isVolatile(value)?value.get():value;
export function resolveMemoryMode(config={}){
  const mode=live(config.memoryMode);
  if(mode!==null&&mode!==undefined){
    if(!['automatic','review','off'].includes(mode))throw new TypeError('memoryMode must be automatic, review or off.');
    return mode;
  }
  const session=live(config.sessionMemoryEnabled)??false;
  const automatic=live(config.automaticMemoryEnabled)??!session;
  if(typeof session!=='boolean')throw new TypeError('sessionMemoryEnabled must be a boolean.');
  if(typeof automatic!=='boolean')throw new TypeError('automaticMemoryEnabled must be a boolean.');
  if(session&&automatic)throw new TypeError('Choose automaticMemoryEnabled or sessionMemoryEnabled, not both.');
  return automatic?'automatic':session?'review':'off';
}

// Historical omissions remain available in review after finish or a workspace change.
function evidenceWindowNotice(evidence) {
  const { events, omittedThroughSeq, lastReviewedSeq, scopeBarrierSeq } = evidence;
  if (!events.length) return '';
  if (omittedThroughSeq > Math.max(lastReviewedSeq, scopeBarrierSeq)) {
    return '较早的未处理来源已超出记忆窗口。审阅时请核对遗漏，不能声称已检查完整会话。';
  }
  const limits = SESSION_EVIDENCE_LIMITS;
  const characters = events.reduce((total, event) => total + codePointLength(event.text), 0);
  if (events.length >= limits.events - 1 || characters >= limits.characters - limits.eventCharacters) {
    return '记忆来源窗口接近上限。如有尚未处理的重要决定或纠正，请及时审阅。普通命令输出无需逐条整理。';
  }
  return '';
}

export async function apply(ctx,config={}){
  const memoryModelForExec=()=>validateMemoryModel(isVolatile(config.memoryModel)?config.memoryModel.get():config.memoryModel);
  memoryModelForExec();
  const scopeResolver=createScopeResolver({defaultScope:config.defaultScope??'',autoProjectScope:config.autoProjectScope!==false,workingDirectory:ctx.workingDirectory});
  const promptRecentCount=config.promptRecentCount??PROMPT_ITEM_LIMIT;const promptMaxChars=config.promptMaxChars??PROMPT_CHAR_LIMIT;const promptMaxTokens=config.promptMaxTokens;const escapeSequences=config.escapeSequences??[];
  validateEscapeSequences(escapeSequences);
  const memoryModeForExec=()=>resolveMemoryMode(config);
  const initialMode=memoryModeForExec();
  const sessionMemoryMarkdownPath=()=>{const path=live(config.sessionMemoryMarkdownPath)??null;if(path!==null&&(typeof path!=='string'||!isAbsolute(path)||!path.toLocaleLowerCase().endsWith('.md')))throw new TypeError('sessionMemoryMarkdownPath must be an absolute Markdown file path or null.');return path;};
  sessionMemoryMarkdownPath();
  const markdownEnabledForExec=()=>{const enabled=live(config.sessionMemoryMarkdownEnabled)??true;if(typeof enabled!=='boolean')throw new TypeError('sessionMemoryMarkdownEnabled must be a boolean.');return enabled;};
  markdownEnabledForExec();
  if(!Number.isSafeInteger(promptRecentCount)||promptRecentCount<1||promptRecentCount>PROMPT_ITEM_LIMIT)throw new RangeError('promptRecentCount is out of range.');
  if(!Number.isSafeInteger(promptMaxChars)||promptMaxChars<256||promptMaxChars>PROMPT_CHAR_LIMIT)throw new RangeError('promptMaxChars is out of range.');
  if(promptMaxTokens!==undefined&&(!Number.isSafeInteger(promptMaxTokens)||promptMaxTokens<1||promptMaxTokens>100000))throw new RangeError('promptMaxTokens is out of range.');
  ctx.inject(['settings'],settingsCtx=>settingsCtx.effect(()=>settingsCtx.settings.configure({auto:false},ctx.fiber)));
  return ctx.effect(async()=>{
    const store=new MemoryStore(config.path??DEFAULT_DATABASE_PATH,{staleAfterDays:config.staleAfterDays??90,maxTextChars:config.maxTextChars??2000,dedupeThreshold:config.dedupeThreshold??0.8,dedupeCosineThreshold:config.dedupeCosineThreshold??0.92,promptTokenizerPath:config.promptTokenizerPath});
    const controlState=new AutomaticMemoryState(store.path+'.automatic.sqlite');
    const beforeWrite=createMemoryWriteGuard(controlState,scopeResolver.scopeForExec);
    let removePrompt;let removeSessionPrompt;let removeWindowPrompt;let evidenceHandle;
    let removeTools=[];let removeSessionTools=[];let removeListener;
    let stopping=false;let generation=0;let requestedMode=initialMode;let modeController;let switching=Promise.resolve();let activationFailed=false;
    const clearMode=async()=>{
      modeController?.abort();
      if(removeWindowPrompt){removeWindowPrompt();removeWindowPrompt=undefined;}
      if(removeSessionPrompt){removeSessionPrompt();removeSessionPrompt=undefined;}
      for(const dispose of removeSessionTools.splice(0).reverse())dispose();
      const handle=evidenceHandle;evidenceHandle=undefined;
      if(handle)await handle.dispose();
    };
    const cleanup=async()=>{
      stopping=true;generation++;modeController?.abort();removeListener?.();
      await switching.catch(()=>{});
      await clearMode();
      removePrompt?.();
      for(const dispose of removeTools.splice(0).reverse())dispose();
      store.close();controlState.close();
    };
    try{
      removeTools=registerMemoryTools(ctx,store,defineTool,{scopeForExec:scopeResolver.scopeForExec,visibleScopesForExec:scopeResolver.visibleScopesForExec,searchLimitDefault:config.searchLimitDefault,searchLimitMax:config.searchLimitMax,beforeWrite});
      const promptOrder=config.promptOrder??ctx.systemPrompt.getSectionOrder('FILE_REFERENCE')+10;
      removePrompt=ctx.systemPrompt.section({
        name:'plugin:dsh-ltm-standalone:core-recall',
        order:promptOrder,
        interpolate:false,
        text:context=>store.promptText({itemLimit:promptRecentCount,charLimit:promptMaxChars,tokenLimit:promptMaxTokens,escapeSequences,scopes:scopeResolver.visibleScopesForContext(context)}),
      });
      const reconcile=async()=>{
        await clearMode();
        if(stopping)return;
        const epoch=generation;const mode=requestedMode;
        const controller=modeController=new AbortController();
        const current=()=>!stopping&&epoch===generation&&requestedMode===mode&&memoryModeForExec()===mode&&!controller.signal.aborted;
        const scopedDefine=definition=>{
          const execute=definition.execute;
          return defineTool({...definition,async execute(args,exec){
            if(!current())throw new Error('Memory mode changed; review again in the current mode.');
            const signal=exec?.signal?AbortSignal.any([exec.signal,controller.signal]):controller.signal;
            const result=await execute(args,{...exec,signal});
            if(!current())throw new Error('Memory mode changed; review again in the current mode.');
            return result;
          }});
        };
        if(mode==='review'){
        removeSessionTools=registerSessionMemoryTools(ctx,store,scopedDefine,{scopeForExec:scopeResolver.scopeForExec,markdownPath:sessionMemoryMarkdownPath,markdownEnabled:markdownEnabledForExec,beforeWrite});
        removeSessionPrompt=ctx.systemPrompt.section({name:'plugin:dsh-ltm-standalone:session-memory',order:promptOrder+1,interpolate:false,text:SESSION_MEMORY_PROMPT});
      }else if(mode==='automatic'){
        const handle=await ctx.sessionProjections.register(SESSION_EVIDENCE_PROJECTION);
        if(!current()){await handle.dispose();return;}
        evidenceHandle=handle;
        removeSessionTools=registerAutomaticMemoryTools(ctx,store,scopedDefine,{scopeForExec:scopeResolver.scopeForExec,markdownPath:sessionMemoryMarkdownPath,markdownEnabled:markdownEnabledForExec,evidenceForExec:createEvidenceForExec(handle,{
          sessionQueryForExec:()=>{try{return ctx.get('sessionQuery');}catch{return undefined;}},
          scopeForExec:scopeResolver.scopeForExec,
        }),controlState,memoryModelForExec,planForReview:(review,exec,selection)=>{
          let llm;try{llm=ctx.get('llm');}catch{}
          return planMemoryReview({llm,selection,review,signal:exec?.signal});
        }});
        removeSessionPrompt=ctx.systemPrompt.section({
          name:'plugin:dsh-ltm-standalone:automatic-memory',order:promptOrder+1,interpolate:false,
          text:()=>{
            if(!current())return '';
            const selected=memoryModelForExec();
            const modelNotice=selected?'\n已指定独立整理模型。memory_session_review 会将这次可见来源与已读候选发给该模型，并返回只读 modelPlan 建议。先核对建议，再使用本次 reviewId 经原 memory_session_apply/finish 流程执行；建议不是新授权，不能绕过来源、暂停、版本或查重。modelPlan.status 不是 ready 时应告知整理暂缓，不写入、不 finish，也不悄悄改用当前模型。设置变化后重新 review。':'';
            return AUTOMATIC_MEMORY_PROMPT+modelNotice;
          },
        });
        removeWindowPrompt=ctx.systemPrompt.section({
          name:'plugin:dsh-ltm-standalone:memory-window',order:promptOrder+2,interpolate:false,
          text:context=>{
            if(!current()||!context.session)return '';
            return evidenceWindowNotice(evidenceForSession(handle,context.session));
          },
        });
      }
      };
      removeListener=ctx.on('loader/volatile-update',paths=>{
        if(stopping||!paths.some(path=>['memoryMode','sessionMemoryEnabled','automaticMemoryEnabled'].includes(path[0])))return;
        let next;try{next=memoryModeForExec();}catch{next='off';}
        if(next===requestedMode&&!activationFailed)return;
        activationFailed=false;
        requestedMode=next;generation++;modeController?.abort();
        const epoch=generation;
        switching=switching.then(reconcile).catch(async()=>{
          try{await clearMode();}catch{}
          if(epoch===generation)activationFailed=true;
          ctx.logger.warn('Memory mode activation failed; session maintenance is disabled.');
        });
      });
      switching=reconcile();
      await switching;
    }catch(error){
      await cleanup();
      throw error;
    }
    return cleanup;
  });
}
