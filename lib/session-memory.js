import { codePointLength } from './text.js';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, resolve } from 'node:path';

const output={schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]};
const MAX_PENDING=32;const CANDIDATE_TTL_MS=60*60*1000;const MAX_CANDIDATE_CHARS=2000;const MAX_TAGS=32;
const json=value=>JSON.stringify(value);
const checkSignal=exec=>{if(exec?.signal?.aborted)throw new Error('Memory operation cancelled.');};
const asMemory=record=>record?{id:record.id,text:record.content,tags:record.tags,scope:record.scope,pinned:record.pinned,createdAt:record.createdAt,updatedAt:record.updatedAt,lastConfirmedAt:record.lastConfirmedAt,verifiedAt:record.verifiedAt,lifecycle:record.lifecycle,tier:record.tier,sources:record.sources,revision:record.revision}:null;
const pad=value=>String(value).padStart(2,'0');
const localDate=now=>now.getFullYear()+'-'+pad(now.getMonth()+1)+'-'+pad(now.getDate());
const localTime=now=>pad(now.getHours())+':'+pad(now.getMinutes());
const escapeInline=value=>String(value).replace(/\s+/gu,' ').trim().replace(/([\\`*_{}\[\]()#+.!|>~-])/gu,'\\$1');

function insertRecord(content,date,entry){
  const lines=content?content.replace(/\r\n/gu,'\n').split('\n'):[];
  const datePattern=/^## (\d{4}-\d{2}-\d{2})$/u;
  const dateIndices=[];for(let i=0;i<lines.length;i++)if(datePattern.test(lines[i]))dateIndices.push(i);
  const dateIndex=dateIndices.find(index=>lines[index]===`## ${date}`);
  if(dateIndex!==undefined){
    const end=dateIndices.find(index=>index>dateIndex)??lines.length;
    let topic=-1;for(let i=dateIndex+1;i<end;i++)if(lines[i]==='### 自动会话记忆'){topic=i;break;}
    if(topic>=0){let at=topic+1;while(at<end&&lines[at]==='')at++;lines.splice(at,0,entry);}
    else{let at=end;while(at>dateIndex+1&&lines[at-1]==='')at--;lines.splice(at,0,'','### 自动会话记忆','',entry,'');}
  }else{
    let at=lines.length;for(const index of dateIndices){const existing=lines[index].slice(3);if(existing<date){at=index;break;}}
    const section=['## '+date,'','### 自动会话记忆','',entry,''];
    if(at>0&&lines.slice(0,at).some(line=>line.trim()))section.unshift('');
    lines.splice(at,0,...section);
  }
  return lines.join('\n').replace(/\n*$/u,'\n');
}

function validateCandidate(text, tags) {
  if(typeof text!=='string'||!text.trim()||codePointLength(text.trim())>MAX_CANDIDATE_CHARS)throw new TypeError('text must be non-empty and at most '+MAX_CANDIDATE_CHARS+' characters.');
  if(!Array.isArray(tags)||tags.length>MAX_TAGS||tags.some(tag=>typeof tag!=='string'||!tag.trim()||codePointLength(tag.trim())>64))throw new TypeError('tags must contain at most '+MAX_TAGS+' non-empty strings of at most 64 characters.');
}

export function appendSessionMemoryMarkdown(filePath,{text,tags=[],entryKey=null},now=new Date()){
  if(typeof filePath!=='string'||!isAbsolute(filePath)||extname(filePath).toLocaleLowerCase()!=='.md')throw new TypeError('sessionMemoryMarkdownPath must be an absolute Markdown file path.');
  if(!(now instanceof Date)||Number.isNaN(now.valueOf()))throw new TypeError('now must be a valid Date.');
  validateCandidate(text, tags);
  if(entryKey!==null&&(typeof entryKey!=='string'||!/^[a-f0-9]{64}$/u.test(entryKey)))throw new TypeError('entryKey must be a SHA256 digest or null.');
  const path=resolve(filePath);let original='';let mode=0o600;
  try{const stat=lstatSync(path);if(stat.isSymbolicLink()||!stat.isFile())throw new TypeError('session memory Markdown path must be a regular file.');mode=stat.mode&0o777;original=readFileSync(path,'utf8');}
  catch(error){if(error?.code!=='ENOENT')throw error;}
  const marker=entryKey===null?'':`<!-- dsh-ltm-memory:${entryKey} -->`;
  if(marker&&original.includes(marker))return {written:false};
  const safeText=escapeInline(text);const safeTags=tags.length?tags.map(escapeInline).join(', '):'session';
  const entry=`- ${localTime(now)} [${safeTags}] ${safeText}${marker?' '+marker:''}`;const updated=insertRecord(original,localDate(now),entry);
  mkdirSync(dirname(path),{recursive:true,mode:0o700});const temporary=path+'.tmp-'+randomUUID();
  try{writeFileSync(temporary,updated,{encoding:'utf8',flag:'wx',mode});renameSync(temporary,path);}
  catch(error){try{unlinkSync(temporary);}catch{}throw error;}
  return {written:true};
}

export const SESSION_MEMORY_PROMPT='在当前会话中，仅当用户明确表达了未来仍有用的偏好、约束或决定时，才可提出一条简洁、独立的记忆候选。调用 memory_session_propose 后，将候选原文展示给用户并等待明确同意；只有用户在后续消息明确批准后才能以 approved=true 调用 memory_session_confirm。用户拒绝时以 approved=false 丢弃。不得保存整段会话、凭据、密钥或他人隐私；不要把候选生成等同于同意写入。';

export function registerSessionMemoryTools(ctx,store,defineTool,{scopeForExec=()=>'',markdownPath=null,markdownEnabled=()=>true,now=()=>Date.now(),beforeWrite=()=>{}}={}){
  if(typeof markdownEnabled!=='function')throw new TypeError('markdownEnabled must be a function.');
  const sessionFor=exec=>exec?.agent?.session?.id??exec?.sessionId??'';
  const disposers = [], pending = new Map();
  const add = definition => disposers.push(ctx.tools.register(defineTool(definition)));
  const expire=()=>{const time=now();for(const [id,candidate] of pending)if(time-candidate.createdAt>CANDIDATE_TTL_MS)pending.delete(id);};
  try{
    add({name:'memory_session_propose',description:'Offer one durable fact from this conversation as a pending memory candidate. This does not write anything. Show the exact wording to the user and wait for explicit approval before calling memory_session_confirm. Never include credentials, secrets, another person’s private information, or a transcript.',parameters:{text:{type:'string',required:true,description:'One concise, self-contained durable fact, up to 2000 characters.'},tags:{type:'array',description:'Optional labels for later retrieval.',items:{type:'string'}}},output,
      execute(args, exec) {
        checkSignal(exec);
        beforeWrite(exec);
        checkSignal(exec);
        expire();
        const tags = args.tags ?? [];
        validateCandidate(args.text, tags);
        if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value);
        const id = randomUUID();
        const candidate = {
          text: args.text.trim(), tags: [...new Set(tags.map(tag => tag.trim().toLocaleLowerCase()))].sort(),
          scope: scopeForExec(exec), sessionId: sessionFor(exec), createdAt: now(),
        };
        pending.set(id, candidate);
        return json({ status: 'awaiting_user_approval', candidateId: id, text: candidate.text, tags: candidate.tags });
      },
    });
    add({name:'memory_session_confirm',description:'Persist or discard one pending session-memory candidate. Call approved=true only after the user explicitly approved the exact proposed wording in a separate message; approved=false discards it.',parameters:{candidateId:{type:'string',required:true,description:'Candidate id returned by memory_session_propose.'},approved:{type:'boolean',required:true,description:'True only after explicit user approval; false to discard without writing.'}},output,
      execute(args, exec) {
        checkSignal(exec);
        const candidate = pending.get(args.candidateId);
        const missing = () => json({ status: 'candidate_not_found_or_expired' });
        if (candidate && candidate.sessionId !== sessionFor(exec)) return missing();
        if (args.approved === true) {
          beforeWrite(exec, { scope: candidate?.scope, sources: candidate ? [{ at: new Date(candidate.createdAt).toISOString() }] : undefined });
          checkSignal(exec);
        }
        expire();
        if (!candidate || !pending.has(args.candidateId)) return missing();
        if (scopeForExec(exec) !== candidate.scope) return json({ status: 'scope_changed' });
        if (args.approved !== true) {
          pending.delete(args.candidateId);
          return json({ status: 'discarded', written: false });
        }
        const result = store.writeMemory({
          text: candidate.text, tags: candidate.tags, scope: candidate.scope, tier: 'archive',
          sources: [{ type: 'session_candidate_approval', ref: 'candidate:' + args.candidateId, observedAt: new Date(now()).toISOString() }],
        });
        pending.delete(args.candidateId);
        let markdown = { status: 'not_written' };
        if (result.written) {
          if (!markdownEnabled()) markdown = { status: 'disabled' };
          else {
            try {
              const path = typeof markdownPath === 'function' ? markdownPath() : markdownPath;
              if (path) appendSessionMemoryMarkdown(path, candidate, new Date(now()));
              markdown = { status: path ? 'written' : 'not_configured' };
            } catch { markdown = { status: 'failed' }; }
          }
        }
        return json({
          status: result.written ? 'saved' : 'duplicate_not_saved', written: result.written, record: asMemory(result.record),
          dedupeHits: result.dedupeHits.map(({ record, similarity, measure }) => ({
            id: record.id, text: record.content, tags: record.tags, scope: record.scope, similarity, measure, revision: record.revision,
          })), markdown,
        });
      },
    });
    return disposers;
  }catch(error){for(const dispose of disposers.reverse())dispose();throw error;}
}
