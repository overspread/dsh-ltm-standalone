import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryStore } from '../lib/store.js';
import { executeCli, parseCliArguments, runDoctor } from '../lib/cli.js';

function fixture(t){const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-cli-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return{dir,db:join(dir,'memory.sqlite')};}
function invoke(args){let out='';let err='';const status=executeCli(args,{stdout:{write:text=>{out+=text;}},stderr:{write:text=>{err+=text;}}});return{status,out:out?JSON.parse(out):null,err:err?JSON.parse(err):null};}

test('requires an explicit database path and rejects unknown commands and options',()=>{
  assert.throws(()=>parseCliArguments(['list']),/explicit database path/);
  assert.throws(()=>parseCliArguments(['--db','x','list','--limti','3']),/Unknown option/);
  assert.throws(()=>parseCliArguments(['--db','x','drop']),/Unknown command/);
});

test('supports JSON list/search/show and CAS-protected edit, tag, pin, confirm, and forget',t=>{
  const{db}=fixture(t);const store=new MemoryStore(db);const first=store.writeMemory({text:'用户偏好：使用简体中文。',tags:['prefs']}).record;store.close();
  assert.equal(invoke(['--db',db,'list','--tag','prefs']).out.length,1);
  assert.equal(invoke(['--db',db,'search','--query','简体中文']).out[0].id,first.id);
  assert.equal(invoke(['--db',db,'show','--id',String(first.id)]).out.content,'用户偏好：使用简体中文。');
  assert.equal(invoke(['--db',db,'edit','--id',String(first.id),'--text','用户偏好：使用简体中文交流。','--expected-revision','1']).out.revision,2);
  assert.equal(invoke(['--db',db,'tag','--id',String(first.id),'--tags','daily,preference','--expected-revision','2']).out.revision,3);
  assert.equal(invoke(['--db',db,'pin','--id',String(first.id),'--pinned','true','--expected-revision','3']).out.pinned,true);
  const conflict=invoke(['--db',db,'edit','--id',String(first.id),'--text','过期写入','--expected-revision','1']);assert.equal(conflict.status,1);assert.match(conflict.err.error.message,/Revision conflict/);
  assert.equal(invoke(['--db',db,'confirm','--id',String(first.id),'--expected-revision','4']).out.revision,5);
  assert.equal(invoke(['--db',db,'forget','--id',String(first.id),'--expected-revision','5']).out.deleted,true);
});

test('merges records only with explicit current revision guards',t=>{
  const{db}=fixture(t);const store=new MemoryStore(db);const target=store.writeMemory({text:'目标记录',force:true}).record;const source=store.writeMemory({text:'来源记录',force:true}).record;store.close();
  const merged=invoke(['--db',db,'merge','--target-id',String(target.id),'--source-ids',String(source.id),'--expected-revision','1','--expected-source-revisions',JSON.stringify([{id:source.id,revision:1}])]);
  assert.equal(merged.status,0);assert.deepEqual(merged.out.mergedIds,[source.id]);assert.equal(merged.out.record.revision,2);
  const noGuard=invoke(['--db',db,'merge','--target-id',String(target.id),'--source-ids',String(source.id),'--expected-revision','2','--expected-source-revisions','[]']);assert.equal(noGuard.status,1);
});

test('doctor is read-only and does not create a missing database',t=>{
  const{dir,db}=fixture(t);assert.equal(runDoctor(db).exists,false);assert.throws(()=>readFileSync(db));
  const store=new MemoryStore(db);store.save({title:'健康检查',content:'只读诊断'});store.close();const before=readFileSync(db);
  const result=invoke(['--db',db,'doctor']);assert.equal(result.status,0);assert.equal(result.out.readOnly,true);assert.equal(result.out.counts.active,1);assert.deepEqual(readFileSync(db),before);
  const unknown=join(dir,'unknown.sqlite');writeFileSync(unknown,'not a sqlite database');assert.equal(runDoctor(unknown).ok,false);
});

test('exports full revision history without overwriting and imports without ID conflicts',t=>{
  const{dir,db:source}=fixture(t);const original=new MemoryStore(source);const first=original.save({title:'历史条目',content:'第一版正文'});original.update(first.id,{content:'第二版正文',tags:['history']},1);original.close();
  const exportFile=join(dir,'backup.json');assert.equal(invoke(['--db',source,'export','--file',exportFile]).status,0);
  const existing=invoke(['--db',source,'export','--file',exportFile]);assert.equal(existing.status,1);assert.match(existing.err.error.message,/refusing to overwrite/);
  const snapshot=JSON.parse(readFileSync(exportFile,'utf8'));assert.equal(snapshot.memories.length,1);assert.equal(snapshot.revisions.length,2);
  const target=join(dir,'target.sqlite');new MemoryStore(target).close();const imported=invoke(['--db',target,'import','--file',exportFile]);assert.deepEqual(imported.out,{imported:1,revisionCount:2});
  const restored=new MemoryStore(target);assert.equal(restored.get(first.id).content,'第二版正文');assert.equal(restored.history(first.id).length,2);assert.equal(restored.search('第二版正文').length,1);restored.close();
  const conflict=invoke(['--db',target,'import','--file',exportFile]);assert.equal(conflict.status,1);assert.match(conflict.err.error.message,/conflicts with existing memory id/);
  const unchanged=new MemoryStore(target);assert.equal(unchanged.list().length,1);assert.equal(unchanged.get(first.id).content,'第二版正文');unchanged.close();
});

test('rejects malformed snapshots and rolls back an import with any conflict',t=>{
  const{dir,db}=fixture(t);const store=new MemoryStore(db);const entry=store.save({title:'已有',content:'现存'});store.close();
  const snapshot={format:'dsh-ltm-export',formatVersion:1,schemaVersion:2,exportedAt:new Date().toISOString(),memories:[{id:entry.id,title:'冲突',content:'不得覆盖',tier:'core',revision:1,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),deletedAt:null,tags:[],scope:'',pinned:false,lastConfirmedAt:new Date().toISOString()},{id:999,title:'新记录',content:'不能部分导入',tier:'core',revision:1,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),deletedAt:null,tags:[],scope:'',pinned:false,lastConfirmedAt:new Date().toISOString()}],revisions:[]};
  const file=join(dir,'bad.json');writeFileSync(file,JSON.stringify(snapshot));const result=invoke(['--db',db,'import','--file',file]);assert.equal(result.status,1);assert.match(result.err.error.message,/history must contain/);
  const verify=new MemoryStore(db);assert.equal(verify.list().length,1);assert.equal(verify.get(entry.id).content,'现存');verify.close();
});
