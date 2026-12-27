import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryStore } from '../lib/store.js';
import { registerMemoryTools } from '../lib/tools.js';
import { defineTool } from '@deepseek-ai/dsh-tools';

function fixture(t){const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-tools-'));let store;t.after(()=>{store?.close();rmSync(dir,{recursive:true,force:true});});store=new MemoryStore(join(dir,'memory.sqlite'));const definitions=new Map();const ctx={tools:{register(definition){definitions.set(definition.name,definition);return()=>definitions.delete(definition.name);}}};const dispose=registerMemoryTools(ctx,store,definition=>definition,{scopeForExec:exec=>exec.scope??''});return{store,definitions,dispose,exec:{signal:new AbortController().signal}};}

test('registers the supported ltm tools',async t=>{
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
  assert.equal(first.written,true);assert.equal(first.record.pinned,true);assert.deepEqual(new Set(first.record.tags),new Set(['中文','preference']));
  const duplicate=JSON.parse(await write.execute({text:'用户偏好：在项目范围内使用简体中文进行技术交流。',tags:['中文','preference']},exec));assert.equal(duplicate.written,false);assert.equal(duplicate.dedupeHits.length,1);
  const second=JSON.parse(await write.execute({text:'构建约定：每次改动都运行对应测试。',tags:['build'],force:true},exec));assert.equal(second.written,true);
  const search=JSON.parse(await definitions.get('memory_search').execute({query:'项目范围内'},exec));assert.equal(search[0].id,first.record.id);assert.match(search[0].text,/项目范围内/);assert.equal(search[0].content,undefined);
  const updated=JSON.parse(await definitions.get('memory_update').execute({id:first.record.id,text:'用户偏好：使用简体中文进行代码审查。',expectedRevision:1},exec));assert.equal(updated.revision,2);assert.deepEqual(new Set(updated.tags),new Set(['中文','preference']));
  const confirmed=JSON.parse(await definitions.get('memory_confirm').execute({id:first.record.id,expectedRevision:2,sources:[{type:'user_confirmation',ref:'test:confirmed-wording'}]},exec));assert.equal(confirmed.revision,3);
  await assert.rejects(definitions.get('memory_confirm').execute({id:'*',sources:[{type:'user_confirmation',ref:'test:bulk-not-valid'}]},exec),/id|integer/i);
  const listed=JSON.parse(await definitions.get('memory_list').execute({tags:['preference'],limit:10},exec));assert.equal(listed.length,1);assert.equal(listed[0].text,'用户偏好：使用简体中文进行代码审查。');
  const page=JSON.parse(await definitions.get('memory_list_page').execute({limit:1},exec));assert.equal(page.records.length,1);assert.equal(page.hasMore,true);assert.ok(page.nextCursor);const page2=JSON.parse(await definitions.get('memory_list_page').execute({limit:1,cursor:page.nextCursor},exec));assert.equal(page2.records.length,1);assert.notEqual(page2.records[0].id,page.records[0].id);assert.equal(page2.hasMore,false);
  await assert.rejects(definitions.get('memory_merge').execute({targetId:first.record.id,sourceIds:[second.record.id],expectedRevision:3},exec),/revision|guard/i);const merged=JSON.parse(await definitions.get('memory_merge').execute({targetId:first.record.id,sourceIds:[second.record.id],text:'用户偏好：使用简体中文进行代码审查。构建约定：每次改动都运行对应测试。',expectedRevision:3,expectedSourceRevisions:[{id:second.record.id,revision:1}]},exec));assert.deepEqual(merged.mergedIds,[second.record.id]);assert.equal(merged.record.revision,4);
  await assert.rejects(definitions.get('memory_forget').execute({id:first.record.id,expectedRevision:1},exec),/Revision conflict/);const forgotten=JSON.parse(await definitions.get('memory_forget').execute({id:first.record.id,expectedRevision:4},exec));assert.equal(forgotten.deleted,true);assert.equal(forgotten.revision,5);
  assert.equal(store.history(first.record.id,10).length,5);for(const remove of dispose.reverse())remove();assert.equal(definitions.size,0);store.close();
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
  const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-tools-scope-'));let store;t.after(()=>{store?.close();rmSync(dir,{recursive:true,force:true});});
  store=new MemoryStore(join(dir,'memory.sqlite'));
  const definitions=new Map();const ctx={tools:{register(definition){definitions.set(definition.name,definition);return()=>definitions.delete(definition.name);}}};
  const dispose=registerMemoryTools(ctx,store,definition=>definition,{scopeForExec:exec=>exec.scope??''});
  const signal=new AbortController().signal;const globalExec={signal,scope:''};const aExec={signal,scope:'project-a'};const bExec={signal,scope:'project-b'};
  const write=definitions.get('memory_write');
  const global=JSON.parse(await write.execute({text:'全局记忆',tier:'core'},globalExec));
  const a=JSON.parse(await write.execute({text:'项目 A 记忆',tier:'core'},aExec));
  const b=JSON.parse(await write.execute({text:'项目 B 记忆',tier:'core'},bExec));
  const search=definitions.get('memory_search');
  const aResults=JSON.parse(await search.execute({query:'记忆'},aExec));
  const bResults=JSON.parse(await search.execute({query:'记忆'},bExec));
  assert.deepEqual(new Set(aResults.map(item=>item.id)),new Set([global.record.id,a.record.id]));
  assert.deepEqual(new Set(bResults.map(item=>item.id)),new Set([global.record.id,b.record.id]));
  const page=JSON.parse(await definitions.get('memory_list_page').execute({limit:10},aExec));
  assert.deepEqual(new Set(page.records.map(item=>item.scope)),new Set(['','project-a']));
  const management=JSON.parse(await definitions.get('memory_list').execute({limit:10},aExec));
  assert.equal(management.length,3);
  const sameElsewhere=JSON.parse(await write.execute({text:'项目 A 记忆',tier:'core'}, {signal,scope:'project-c'}));
  assert.equal(sameElsewhere.written,true);
  const prompt=store.promptText({scopes:['','project-a'],itemLimit:10,charLimit:1000});
  assert.match(prompt,/全局记忆/);assert.match(prompt,/项目 A 记忆/);assert.doesNotMatch(prompt,/项目 B 记忆/);
  for(const remove of dispose.reverse())remove();
});

test('save alias preserves a managed entry scope and participates in duplicate screening',async t=>{
  const {store,definitions,exec}=fixture(t);t.after(()=>store.close());
  const global=store.save({title:'范围边界',content:'全局偏好：涉及删除的报告必须注明已核验范围。',scope:'',tier:'core'});
  const managed=JSON.parse(await definitions.get('ltm_save').execute({id:global.id,expectedRevision:1,title:'范围边界',content:'全局偏好：涉及删除的报告必须注明已核验范围。'}, {...exec,scope:'project-b'}));
  assert.equal(managed.scope,'');
  const first=JSON.parse(await definitions.get('ltm_save').execute({title:'唯一约束',content:'此项目只更新用户指定的侧栏布局。'},exec));
  await assert.rejects(definitions.get('ltm_save').execute({title:'同义标题不绕过',content:'此项目只更新用户指定的侧栏布局。'},exec),/duplicate|similar/i);
  assert.equal(store.get(first.id).revision,1);
});

test('tools distinguish recording, editing and evidence-backed confirmation',async t=>{
  const {store,definitions,exec}=fixture(t);t.after(()=>store.close());
  const written=JSON.parse(await definitions.get('memory_write').execute({text:'环境快照：该项目配置入口是config.json。',sources:[{type:'file_observation',ref:'test:config.json'}]},exec));
  assert.equal(written.record.tier,'archive');assert.equal(written.record.verifiedAt,null);
  await assert.rejects(definitions.get('memory_update').execute({id:written.record.id,text:'环境快照：配置入口变为settings.json。'},exec),/revision/i);
  await assert.rejects(definitions.get('memory_confirm').execute({id:written.record.id,expectedRevision:1},exec),/source|evidence/i);
  const checked=JSON.parse(await definitions.get('memory_confirm').execute({id:written.record.id,expectedRevision:1,sources:[{type:'file_observation',ref:'test:config-observed'}]},exec));
  assert.ok(checked.verifiedAt);
  const edited=JSON.parse(await definitions.get('memory_update').execute({id:written.record.id,expectedRevision:2,text:'环境快照：配置入口变为settings.json。'},exec));
  assert.equal(edited.verifiedAt,null);assert.equal(edited.lastConfirmedAt,checked.lastConfirmedAt);
});

test('compiles all tool contracts with the installed DSH SDK',()=>{
  const definitions=[];const ctx={tools:{register(d){definitions.push(d);return()=>{};}}};
  const dispose=registerMemoryTools(ctx,{},defineTool);
  assert.equal(definitions.length,13);
  for(const remove of dispose.reverse())remove();
});

test('ordinary writes normalize validity, inherit omitted endpoints and clear explicit nulls',async t=>{
  const {store,definitions,exec}=fixture(t);t.after(()=>store.close());
  const call=async(name,args)=>JSON.parse(await definitions.get(name).execute(args,exec));
  const start='2026-12-01T00:00:00.000Z',end='2026-12-10T00:00:00.000Z';
  const saved=await call('ltm_save',{title:'阶段约束',content:'迁移阶段使用只读验收。',validFrom:'2026-12-01T08:00:00+08:00',validUntil:end});
  assert.equal(saved.validFrom,start);assert.equal(saved.validUntil,end);
  const read=await call('ltm_read',{id:saved.id});assert.equal(read.content,saved.content);assert.equal(read.validUntil,end);
  const duplicate=await call('memory_write',{text:saved.content,validFrom:start,validUntil:end});
  assert.equal(duplicate.written,false);assert.equal(duplicate.dedupeHits[0].validFrom,start);assert.equal(duplicate.dedupeHits[0].validUntil,end);
  const confirmed=await call('memory_confirm',{id:saved.id,expectedRevision:1,sources:[{type:'file_observation',ref:'test:checked'}]});
  const clearedStart=await call('memory_update',{id:saved.id,expectedRevision:confirmed.revision,validFrom:null});
  assert.equal(clearedStart.validFrom,null);assert.equal(clearedStart.validUntil,end);assert.equal(clearedStart.verifiedAt,null);
  const clearedEnd=await call('ltm_save',{id:saved.id,expectedRevision:clearedStart.revision,title:saved.title,content:saved.content,validUntil:null});
  assert.equal(clearedEnd.validFrom,null);assert.equal(clearedEnd.validUntil,null);
  const created=await call('memory_write',{text:'下一阶段单独使用灰度发布。',validFrom:'2026-12-10T08:00:00+08:00',validUntil:null});
  assert.equal(created.record.validFrom,end);assert.equal(created.record.validUntil,null);
  await assert.rejects(definitions.get('memory_update').execute({id:saved.id,expectedRevision:clearedEnd.revision,validFrom:'2026-02-30T00:00:00Z'},exec),/invalid calendar/);
  assert.equal(store.get(saved.id).revision,clearedEnd.revision);
});

test('ordinary searches and paginated lists forward time filters without changing scope visibility',async t=>{
  const {store,definitions,exec}=fixture(t);t.after(()=>store.close());
  const start='2026-12-01T00:00:00.000Z',at='2026-12-05T00:00:00.000Z',end='2026-12-10T00:00:00.000Z';
  const current=store.save({text:'时段测试：当前使用方案 A。',scope:'project-a',validFrom:start,validUntil:end});
  const expired=store.save({text:'时段测试：历史使用方案 B。',validUntil:start});
  const future=store.save({text:'时段测试：未来使用方案 C。',scope:'project-a',validFrom:end});
  store.save({text:'时段测试：其他项目的方案 D。',scope:'project-b'});
  const scoped={...exec,scope:'project-a'};
  const call=async(name,args)=>JSON.parse(await definitions.get(name).execute(args,scoped));
  for(const name of ['ltm_search','memory_search']){
    const found=await call(name,{query:'时段测试',at});assert.deepEqual(found.map(item=>item.id),[current.id]);assert.equal(found[0].validFrom,start);assert.equal(found[0].content,undefined);
    const all=await call(name,{query:'时段测试',at,includeNonCurrent:true});assert.deepEqual(new Set(all.map(item=>item.id)),new Set([current.id,expired.id,future.id]));
    const boundary=await call(name,{query:'时段测试',at:end});assert.deepEqual(boundary.map(item=>item.id),[future.id]);
  }
  assert.equal((await call('memory_list',{limit:10,at})).length,4);
  assert.deepEqual(new Set((await call('memory_list',{scope:'project-a',currentOnly:true,at})).map(item=>item.id)),new Set([current.id]));
  const page=await call('memory_list_page',{limit:1,currentOnly:true,at});assert.equal(page.hasMore,false);assert.deepEqual(page.records.map(item=>item.id),[current.id]);
  const first=await call('memory_list_page',{limit:1,at});assert.equal(first.hasMore,true);
  const second=await call('memory_list_page',{limit:1,at,cursor:first.nextCursor});assert.notEqual(first.records[0].id,second.records[0].id);
  const visible=await call('memory_list_page',{limit:10,at});assert.deepEqual(new Set(visible.records.map(item=>item.id)),new Set([current.id,expired.id,future.id]));
});

test('real SDK validates nullable validity endpoints and temporal query argument types',async t=>{
  const {store,exec}=fixture(t);t.after(()=>store.close());
  const definitions=new Map();const ctx={tools:{register(d){definitions.set(d.name,d);return()=>{};}}};
  registerMemoryTools(ctx,store,defineTool);
  for(const name of ['ltm_save','memory_write','memory_update']){
    assert.deepEqual(definitions.get(name).parameters.properties.validFrom.oneOf,[{type:'string'},{type:'null'}]);
    assert.deepEqual(definitions.get(name).parameters.properties.validUntil.oneOf,[{type:'string'},{type:'null'}]);
  }
  const written=JSON.parse(await definitions.get('memory_write').execute({text:'SDK空值有效期检查。',validFrom:null,validUntil:null},exec));assert.equal(written.record.validUntil,null);
  await assert.rejects(definitions.get('memory_write').execute({text:'不接受数字时间。',validFrom:123},exec),/validFrom|oneOf|schema/i);
  await assert.rejects(definitions.get('memory_search').execute({query:'SDK',includeNonCurrent:'true'},exec),/boolean|includeNonCurrent/i);
  await assert.rejects(definitions.get('memory_list_page').execute({currentOnly:'true'},exec),/boolean|currentOnly/i);
});

test('write guards accept sequence provenance only from the actual current session',async()=>{
  const definitions=new Map(),checks=[];
  const ctx={tools:{register(d){definitions.set(d.name,d);return()=>{};}}};
  const store={get(){},save(args){return{...args,id:1,sources:args.sources??[]};}};
  registerMemoryTools(ctx,store,d=>d,{beforeWrite:(_exec,context)=>checks.push(context)});
  const sources=[
    {type:'user_message',ref:'session:active@nested@42',observedAt:'2026-12-03T01:00:00Z'},
    {type:'user_message',ref:'session:other@99'},
    {type:'user_message',ref:'session:active@nested@9007199254740992'},
    {type:'user_message',ref:'session:active@nested@42-suffix'},
  ];
  await definitions.get('ltm_save').execute({title:'来源',content:'只按当前会话来源检查。',sources},{sessionId:'wrong',agent:{session:{id:'active@nested'}}});
  assert.deepEqual(checks[0].sources,[{at:sources[0].observedAt,seq:42},{at:undefined},{at:undefined},{at:undefined}]);
  checks.length=0;
  await definitions.get('ltm_save').execute({title:'来源',content:'缺少会话标识时不能使用序号。',sources},{});
  assert.ok(checks[0].sources.every(source=>!Object.hasOwn(source,'seq')));
});
