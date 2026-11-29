import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { DEFAULT_DATABASE_PATH, MemoryStore, RevisionConflictError, UnsupportedDatabaseError } from '../lib/store.js';

function tempStore(t){const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-test-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return{dir,store:new MemoryStore(join(dir,'memory.sqlite'))};}

test('uses the backwards-compatible DSH memory database path by default',()=>{
  assert.equal(DEFAULT_DATABASE_PATH,join(homedir(),'.dsh','memory','ltm.db'));
});

test('creates isolated core/archive entries and searches CJK substrings',t=>{
  const {store}=tempStore(t);
  const core=store.save({title:'交流偏好',content:'用户希望用中文进行技术交流与代码审查。'});
  const archive=store.save({title:'旧项目笔记',content:'曾记录旧项目的信息。',tier:'archive'});
  assert.equal(core.revision,1);assert.equal(archive.tier,'archive');
  const result=store.search('中文进行');assert.equal(result.length,1);assert.equal(result[0].id,core.id);assert.equal(result[0].content,undefined);assert.match(result[0].snippet,/中文进行/);
  assert.equal(store.search('旧项',5,'archive')[0].id,archive.id);
  assert.equal(store.search('旧项',5,'core').length,0);
  store.close();
});

test('requires revision CAS, preserves history, and retires by tombstone',t=>{
  const {store}=tempStore(t);const first=store.save({title:'编辑规则',content:'原始内容'});
  const second=store.save({id:first.id,expectedRevision:1,title:'编辑规则',content:'更新后的内容'});
  assert.equal(second.revision,2);
  assert.throws(()=>store.save({id:first.id,expectedRevision:1,title:'编辑规则',content:'不应覆盖'}),RevisionConflictError);
  assert.equal(store.get(first.id).content,'更新后的内容');
  assert.throws(()=>store.delete(first.id,1),RevisionConflictError);
  const retired=store.delete(first.id,2);assert.equal(retired.revision,3);assert.equal(store.get(first.id),null);
  assert.equal(store.search('更新后的内容').length,0);
  const history=store.history(first.id);assert.equal(history.length,3);assert.equal(history[0].deleted,true);assert.equal(history[2].excerpt,'原始内容');
  store.close();
});

test('recalls only core entries and obeys character budget',t=>{
  const {store}=tempStore(t);store.save({title:'核心偏好',content:'甲'.repeat(2000),tier:'core'});store.save({title:'封存笔记',content:'不应自动召回',tier:'archive'});
  const prompt=store.promptText({itemLimit:2,charLimit:256});
  assert.ok(prompt.length<=256);assert.match(prompt,/Curated long-term memory notes/);assert.match(prompt,/"truncated":true/);assert.doesNotMatch(prompt,/封存笔记/);
  store.close();
});

test('confirms stale records and gives pinned records prompt precedence',t=>{
  const {store}=tempStore(t);
  const ordinary=store.save({title:'普通记录',content:'普通内容',pinned:false});
  const pinned=store.save({title:'置顶记录',content:'置顶内容',pinned:true});
  const staleNow=Date.parse(ordinary.lastConfirmedAt)+91*86400000;
  assert.equal(store.list({stale:true,now:staleNow}).some(row=>row.id===ordinary.id),true);
  const confirmed=store.confirm(ordinary.id,ordinary.revision);
  assert.equal(confirmed.revision,2);
  assert.equal(store.list({stale:true,now:Date.now()}).some(row=>row.id===ordinary.id),false);
  const prompt=store.promptText({itemLimit:2,charLimit:1000});
  assert.ok(prompt.indexOf('置顶内容')<prompt.indexOf('普通内容'));
  assert.equal(store.get(pinned.id).pinned,true);
});

test('refuses unversioned existing databases without changing their bytes',t=>{
  const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-foreign-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'other.sqlite');
  const foreign=new DatabaseSync(path);foreign.exec("CREATE TABLE unrelated(value TEXT);INSERT INTO unrelated VALUES('keep');");foreign.close();
  const before=readFileSync(path);assert.throws(()=>new MemoryStore(path),UnsupportedDatabaseError);assert.deepEqual(readFileSync(path),before);
});

test('refuses a future schema before enabling journal changes',t=>{
  const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-future-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'future.sqlite');
  const future=new DatabaseSync(path);future.exec('PRAGMA user_version=99');future.close();const before=readFileSync(path);
  assert.throws(()=>new MemoryStore(path),UnsupportedDatabaseError);assert.deepEqual(readFileSync(path),before);
});

test('validates non-empty bounded fields and closes idempotently',t=>{
  const {store}=tempStore(t);assert.throws(()=>store.save({title:' ',content:'x'}),/title must not be empty/);assert.throws(()=>store.search('x'.repeat(201)),/exceeds 200/);store.close();store.close();assert.throws(()=>store.get('id'),/closed/);
});

test('rejects a forged v1 database with mismatched columns without changing it',t=>{
  const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-forged-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'forged.sqlite');
  const forged=new DatabaseSync(path);forged.exec('CREATE TABLE memories(id TEXT);PRAGMA application_id=1146309716;PRAGMA user_version=1');forged.close();const before=readFileSync(path);
  assert.throws(()=>new MemoryStore(path),UnsupportedDatabaseError);assert.deepEqual(readFileSync(path),before);
});

test('retains template-looking braces literally in recalled data',t=>{
  const {store}=tempStore(t);store.save({title:'模板字符',content:'正文含 {{not_a_prompt_variable}}，应保持原样。'});
  assert.match(store.promptText(),/\{\{not_a_prompt_variable\}\}/);store.close();
});