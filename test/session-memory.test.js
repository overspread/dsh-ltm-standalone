import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryStore } from '../lib/store.js';
import { appendSessionMemoryMarkdown, registerSessionMemoryTools } from '../lib/session-memory.js';

test('session memories stay pending until explicit confirmation and append Markdown once',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-session-confirm-'));let store;let disposers=[];t.after(()=>{for(const remove of disposers.reverse())remove();store?.close();rmSync(dir,{recursive:true,force:true});});store=new MemoryStore(join(dir,'memory.sqlite'));const definitions=new Map();const ctx={tools:{register(definition){definitions.set(definition.name,definition);return()=>definitions.delete(definition.name);}}};const mdPath=join(dir,'entries.md');const fixedTime=new Date(2026,10,30,6,12).getTime();disposers=registerSessionMemoryTools(ctx,store,definition=>definition,{scopeForExec:exec=>exec.scope??'',markdownPath:mdPath,now:()=>fixedTime});const exec={signal:new AbortController().signal,scope:'project-a'};
  const propose=definitions.get('memory_session_propose');const confirm=definitions.get('memory_session_confirm');const first=JSON.parse(await propose.execute({text:'用户明确偏好：之后使用简体中文。',tags:['Preference']},exec));assert.equal(first.status,'awaiting_user_approval');assert.equal(store.list({scope:'project-a'}).length,0);assert.equal(existsSync(mdPath),false);
  const wrongScope=JSON.parse(await confirm.execute({candidateId:first.candidateId,approved:true},{...exec,scope:'project-b'}));assert.equal(wrongScope.status,'scope_changed');assert.equal(store.list({scope:'project-a'}).length,0);
  const rejected=JSON.parse(await confirm.execute({candidateId:first.candidateId,approved:false},exec));assert.equal(rejected.status,'discarded');assert.equal(store.list({scope:'project-a'}).length,0);assert.equal(JSON.parse(await confirm.execute({candidateId:first.candidateId,approved:true},exec)).status,'candidate_not_found_or_expired');
  const second=JSON.parse(await propose.execute({text:'用户明确偏好：之后使用简体中文。',tags:['Preference']},exec));const saved=JSON.parse(await confirm.execute({candidateId:second.candidateId,approved:true},exec));assert.equal(saved.status,'saved');assert.equal(saved.record.text,'用户明确偏好：之后使用简体中文。');assert.deepEqual(saved.record.tags,['preference']);assert.equal(saved.markdown.status,'written');assert.equal(store.list({scope:'project-a'}).length,1);
  const duplicate=JSON.parse(await propose.execute({text:'用户明确偏好：之后使用简体中文。',tags:['preference']},exec));const duplicateResult=JSON.parse(await confirm.execute({candidateId:duplicate.candidateId,approved:true},exec));assert.equal(duplicateResult.status,'duplicate_not_saved');const markdown=readFileSync(mdPath,'utf8');assert.equal((markdown.match(/用户明确偏好：之后使用简体中文。/gu)??[]).length,1);assert.match(markdown,/## 2026-11-30/);
});

test('Markdown recorder inserts dated entries and escapes content',t=>{
  const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-markdown-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'entries.md');
  appendSessionMemoryMarkdown(path,{text:'旧记忆',tags:['preference']},new Date(2026,10,29,13,0));
  appendSessionMemoryMarkdown(path,{text:'新'+String.fromCharCode(10)+'记忆 [x]',tags:['preference']},new Date(2026,10,29,14,0));
  appendSessionMemoryMarkdown(path,{text:'次日记忆',tags:['decision']},new Date(2026,10,30,8,0));
  const markdown=readFileSync(path,'utf8');assert.ok(markdown.indexOf('## 2026-11-30')<markdown.indexOf('## 2026-11-29'));assert.ok(markdown.indexOf('新 记忆')<markdown.indexOf('旧记忆'));assert.ok(markdown.includes('新 记忆 '+String.fromCharCode(92)+'[x'+String.fromCharCode(92)+']'));assert.equal((markdown.match(/### 自动会话记忆/gu)??[]).length,2);
});

test('bundle enables automatic mode and keeps manual candidate approval disabled by default',()=>{
  const patch=readFileSync(new URL('../cordis.patch.yml',import.meta.url),'utf8');assert.match(patch,/sessionMemoryEnabled:\s*false/u);assert.match(patch,/automaticMemoryEnabled:\s*true/u);assert.match(patch,/sessionMemoryMarkdownPath:.*memory\/entries-standalone\.md/u);
});

test('Markdown failure reports partial success and retry cannot duplicate the committed memory',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-session-mirror-fail-'));let store;let disposers=[];t.after(()=>{for(const remove of disposers.reverse())remove();store?.close();rmSync(dir,{recursive:true,force:true});});
  store=new MemoryStore(join(dir,'memory.sqlite'));
  const blocked=join(dir,'directory.md');mkdirSync(blocked);
  const definitions=new Map();const ctx={tools:{register(d){definitions.set(d.name,d);return()=>definitions.delete(d.name);}}};
  disposers=registerSessionMemoryTools(ctx,store,d=>d,{markdownPath:blocked});
  const exec={signal:new AbortController().signal};
  const candidate=JSON.parse(await definitions.get('memory_session_propose').execute({text:'用户希望示例包含必要的适用条件。'},exec));
  const result=JSON.parse(await definitions.get('memory_session_confirm').execute({candidateId:candidate.candidateId,approved:true},exec));
  assert.equal(result.written,true);assert.equal(result.markdown.status,'failed');assert.equal(result.record.verifiedAt,null);
  const retried=JSON.parse(await definitions.get('memory_session_confirm').execute({candidateId:candidate.candidateId,approved:true},exec));
  assert.equal(retried.status,'candidate_not_found_or_expired');assert.equal(store.list().length,1);
});
