import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryStore } from '../lib/store.js';
import { registerMemoryTools } from '../lib/tools.js';

function fixture(t){const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-tools-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const store=new MemoryStore(join(dir,'memory.sqlite'));const definitions=new Map();const ctx={tools:{register(definition){definitions.set(definition.name,definition);return()=>definitions.delete(definition.name);}}};const dispose=registerMemoryTools(ctx,store,definition=>definition);return{store,definitions,dispose,exec:{signal:new AbortController().signal}};}

test('keeps the original standalone tools available',async t=>{
  const{store,definitions,dispose,exec}=fixture(t);
  assert.deepEqual([...definitions.keys()].slice(0,5),['ltm_search','ltm_read','ltm_save','ltm_delete','ltm_history']);
  const created=JSON.parse(await definitions.get('ltm_save').execute({title:'接口偏好',content:'用简体中文说明代码改动。',tier:'core'},exec));assert.equal(created.revision,1);
  const found=JSON.parse(await definitions.get('ltm_search').execute({query:'简体中文'},exec));assert.equal(found[0].id,created.id);assert.equal(found[0].content,undefined);
  const read=JSON.parse(await definitions.get('ltm_read').execute({id:created.id},exec));assert.equal(read.content,'用简体中文说明代码改动。');
  const revisions=JSON.parse(await definitions.get('ltm_history').execute({id:created.id},exec));assert.equal(revisions[0].revision,1);
  const removed=JSON.parse(await definitions.get('ltm_delete').execute({id:created.id,expectedRevision:1},exec));assert.equal(removed.deleted,true);
  assert.equal(definitions.size,13);for(const remove of dispose.reverse())remove();assert.equal(definitions.size,0);store.close();
});

test('registers all eight memory_* contracts and runs their lifecycle',async t=>{
  const{store,definitions,dispose,exec}=fixture(t);
  assert.deepEqual([...definitions.keys()].slice(5),['memory_write','memory_search','memory_forget','memory_update','memory_confirm','memory_list','memory_list_page','memory_merge']);
  const write=definitions.get('memory_write');const first=JSON.parse(await write.execute({text:'用户偏好：在项目范围内使用简体中文进行技术交流。',tags:['中文','preference'],pinned:true},exec));
  assert.equal(first.written,true);assert.equal(first.record.pinned,true);assert.deepEqual(first.record.tags,['中文','preference']);
  const duplicate=JSON.parse(await write.execute({text:'用户偏好：在项目范围内使用简体中文进行技术交流。',tags:['中文','preference']},exec));assert.equal(duplicate.written,false);assert.equal(duplicate.dedupeHits.length,1);
  const second=JSON.parse(await write.execute({text:'构建约定：每次改动都运行对应测试。',tags:['build'],force:true},exec));assert.equal(second.written,true);
  const search=JSON.parse(await definitions.get('memory_search').execute({query:'项目范围内'},exec));assert.equal(search[0].id,first.record.id);assert.match(search[0].text,/项目范围内/);assert.equal(search[0].content,undefined);
  const updated=JSON.parse(await definitions.get('memory_update').execute({id:first.record.id,text:'用户偏好：使用简体中文进行代码审查。',expectedRevision:1},exec));assert.equal(updated.revision,2);assert.deepEqual(updated.tags,['中文','preference']);
  const confirmed=JSON.parse(await definitions.get('memory_confirm').execute({id:first.record.id,expectedRevision:2},exec));assert.equal(confirmed.revision,3);
  const all=JSON.parse(await definitions.get('memory_confirm').execute({id:'*'},exec));assert.equal(all.confirmed,2);
  const listed=JSON.parse(await definitions.get('memory_list').execute({tags:['preference'],limit:10},exec));assert.equal(listed.length,1);assert.equal(listed[0].text,'用户偏好：使用简体中文进行代码审查。');
  const page=JSON.parse(await definitions.get('memory_list_page').execute({limit:1},exec));assert.equal(page.records.length,1);assert.equal(page.hasMore,true);assert.ok(page.nextCursor);const page2=JSON.parse(await definitions.get('memory_list_page').execute({limit:1,cursor:page.nextCursor},exec));assert.equal(page2.records.length,1);assert.notEqual(page2.records[0].id,page.records[0].id);assert.equal(page2.hasMore,false);
  await assert.rejects(definitions.get('memory_merge').execute({targetId:first.record.id,sourceIds:[second.record.id],expectedRevision:4},exec),/guards must be provided together/);const merged=JSON.parse(await definitions.get('memory_merge').execute({targetId:first.record.id,sourceIds:[second.record.id],expectedRevision:4,expectedSourceRevisions:[{id:second.record.id,revision:2}]},exec));assert.deepEqual(merged.mergedIds,[second.record.id]);assert.equal(merged.record.revision,5);
  await assert.rejects(definitions.get('memory_forget').execute({id:first.record.id,expectedRevision:1},exec),/Revision conflict/);const forgotten=JSON.parse(await definitions.get('memory_forget').execute({id:first.record.id},exec));assert.equal(forgotten.deleted,true);assert.equal(forgotten.revision,6);
  assert.equal(store.history(first.record.id,10).length,6);for(const remove of dispose.reverse())remove();assert.equal(definitions.size,0);store.close();
});

test('applies configured search defaults and maximum results',async()=>{
  const definitions=new Map();const calls=[];const ctx={tools:{register(definition){definitions.set(definition.name,definition);return()=>{};}}};const store={search(...args){calls.push(args);return[];},get(){},save(){},delete(){},history(){},writeMemory(){}};
  const dispose=registerMemoryTools(ctx,store,definition=>definition,{searchLimitDefault:2,searchLimitMax:2});const exec={signal:new AbortController().signal};
  await definitions.get('memory_search').execute({query:'limit'},exec);assert.equal(calls.at(-1)[1],2);
  await definitions.get('ltm_search').execute({query:'limit'},exec);assert.equal(calls.at(-1)[1],2);
  await assert.rejects(definitions.get('memory_search').execute({query:'limit',limit:3},exec),/search limit/);
  for(const remove of dispose.reverse())remove();
});

test('honors tool-call cancellation before local work',async()=>{
  const definitions=new Map();const ctx={tools:{register(definition){definitions.set(definition.name,definition);return()=>{};}}};const store={search(){throw Error('must not run');},get(){},save(){},delete(){},history(){},writeMemory(){throw Error('must not run');}};
  registerMemoryTools(ctx,store,definition=>definition);const controller=new AbortController();controller.abort();
  await assert.rejects(definitions.get('memory_search').execute({query:'x'}, {signal:controller.signal}),/cancelled/);
});

test('keeps global and current-project memories visible while isolating other projects',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-tools-scope-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=new MemoryStore(join(dir,'memory.sqlite'));t.after(()=>store.close());
  const definitions=new Map();const ctx={tools:{register(definition){definitions.set(definition.name,definition);return()=>definitions.delete(definition.name);}}};
  const dispose=registerMemoryTools(ctx,store,definition=>definition,{scopeForExec:exec=>exec.scope??''});
  const signal=new AbortController().signal;const globalExec={signal,scope:''};const aExec={signal,scope:'project-a'};const bExec={signal,scope:'project-b'};
  const write=definitions.get('memory_write');
  const global=JSON.parse(await write.execute({text:'全局记忆'},globalExec));
  const a=JSON.parse(await write.execute({text:'项目 A 记忆'},aExec));
  const b=JSON.parse(await write.execute({text:'项目 B 记忆'},bExec));
  const search=definitions.get('memory_search');
  const aResults=JSON.parse(await search.execute({query:'记忆'},aExec));
  const bResults=JSON.parse(await search.execute({query:'记忆'},bExec));
  assert.deepEqual(new Set(aResults.map(item=>item.id)),new Set([global.record.id,a.record.id]));
  assert.deepEqual(new Set(bResults.map(item=>item.id)),new Set([global.record.id,b.record.id]));
  const page=JSON.parse(await definitions.get('memory_list_page').execute({limit:10},aExec));
  assert.deepEqual(new Set(page.records.map(item=>item.scope)),new Set(['','project-a']));
  const management=JSON.parse(await definitions.get('memory_list').execute({limit:10},aExec));
  assert.equal(management.length,3);
  const sameElsewhere=JSON.parse(await write.execute({text:'项目 A 记忆'}, {signal,scope:'project-c'}));
  assert.equal(sameElsewhere.written,true);
  const prompt=store.promptText({scopes:['','project-a'],itemLimit:10,charLimit:1000});
  assert.match(prompt,/全局记忆/);assert.match(prompt,/项目 A 记忆/);assert.doesNotMatch(prompt,/项目 B 记忆/);
  for(const remove of dispose.reverse())remove();
});
