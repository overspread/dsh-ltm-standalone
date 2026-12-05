import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { DEFAULT_DATABASE_PATH, DuplicateMemoryError, MemoryStore, RevisionConflictError, UnsupportedDatabaseError } from '../lib/store.js';

function tempStore(t){const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-test-'));let store;t.after(()=>{store?.close();rmSync(dir,{recursive:true,force:true});});store=new MemoryStore(join(dir,'memory.sqlite'));return{dir,store};}

test('uses the default DSH memory database path',()=>{
  assert.equal(DEFAULT_DATABASE_PATH,join(homedir(),'.dsh','memory','ltm.db'));
});

test('creates isolated core/archive entries and searches CJK substrings',t=>{
  const {store}=tempStore(t);
  const core=store.save({title:'交流偏好',content:'用户希望用中文进行技术交流与代码审查。',tier:'core'});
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
  const {store}=tempStore(t);const large=store.save({title:'核心偏好',content:'甲'.repeat(2000),tier:'core'});store.save({title:'封存笔记',content:'不应自动召回',tier:'archive'});
  const result=store.promptResult({itemLimit:2,charLimit:256});
  assert.equal(result.text,'');assert.deepEqual(result.omittedIds,[large.id]);assert.deepEqual(result.truncatedIds,[]);
  store.close();
});

test('confirms stale records and gives pinned records prompt precedence',t=>{
  const {store}=tempStore(t);
  const ordinary=store.save({title:'普通记录',content:'普通内容',pinned:false,tier:'core'});
  const pinned=store.save({title:'置顶记录',content:'置顶内容',pinned:true});
  const staleNow=Date.parse(ordinary.lastConfirmedAt)+91*86400000;
  assert.equal(store.list({stale:true,now:staleNow}).some(row=>row.id===ordinary.id),true);
  const confirmed=store.confirm(ordinary.id,ordinary.revision,{sources:[{type:'user',ref:'test:current-confirmation'}]});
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
  const {store}=tempStore(t);store.save({title:'模板字符',content:'正文含 {{not_a_prompt_variable}}，应保持原样。',tier:'core'});
  assert.match(store.promptText(),/\{\{not_a_prompt_variable\}\}/);store.close();
});

test('defaults to on-demand, never verifies new facts, and shares creation dedupe',t=>{
  const {store}=tempStore(t);t.after(()=>store.close());
  const first=store.writeMemory({text:'用户偏好在说明中保留必要的上下文。',sources:[{type:'user',ref:'test:message-1'}]}).record;
  assert.equal(first.tier,'archive');assert.equal(first.lifecycle,'active');assert.equal(first.verifiedAt,null);assert.equal(first.kind,'fact');
  assert.equal(store.promptText(),'');
  const duplicate=store.writeMemory({text:first.content});assert.equal(duplicate.written,false);assert.equal(duplicate.dedupeHits[0].record.id,first.id);
  assert.throws(()=>store.save({content:first.content}),error=>error instanceof DuplicateMemoryError&&error.dedupeHits[0].record.id===first.id);
  const otherScope=store.save({content:first.content,scope:'project:b'});assert.notEqual(otherScope.id,first.id);
  const pinned=store.writeMemory({text:'部署变更前须核对当前运行路径。',pinned:true}).record;assert.equal(pinned.tier,'core');
});

test('generated titles include their ellipsis within the 240 code-point bound',t=>{
  const {store}=tempStore(t);t.after(()=>store.close());
  for(const [i,count] of [239,240,241,300].entries()){
    const value=store.writeMemory({text:'😀'.repeat(count),scope:'case:'+i}).record;
    assert.equal(Array.from(value.title).length,Math.min(count,240));assert.equal(Array.from(value.content).length,count);
    if(count>240)assert.equal(value.title.endsWith('…'),true);
  }
});

test('ordinary edits preserve confirmation history while fact or scope changes clear verification',t=>{
  const {store}=tempStore(t);t.after(()=>store.close());
  const first=store.save({content:'默认部署目标是测试环境。',scope:'project:a'});
  assert.throws(()=>store.confirm(first.id,1),/requires non-empty sources/);
  const confirmed=store.confirm(first.id,1,{sources:[{type:'tool',ref:'test:inspection'}]});
  assert.ok(confirmed.verifiedAt);assert.equal(confirmed.verifiedAt,confirmed.lastConfirmedAt);
  const tagged=store.update(first.id,{tags:['reviewed'],tier:'core'},2);
  assert.equal(tagged.verifiedAt,confirmed.verifiedAt);assert.equal(tagged.lastConfirmedAt,confirmed.lastConfirmedAt);
  const changed=store.update(first.id,{content:'默认部署目标是预览环境。'},3);
  assert.equal(changed.verifiedAt,null);assert.equal(changed.lastConfirmedAt,confirmed.lastConfirmedAt);
  assert.equal(changed.scope,'project:a');
  const reconfirmed=store.confirm(first.id,4,{sources:[{type:'user',ref:'test:new-decision'}]});
  const rescoped=store.update(first.id,{scope:'project:b'},5);assert.equal(rescoped.verifiedAt,null);assert.equal(rescoped.lastConfirmedAt,reconfirmed.lastConfirmedAt);
  assert.equal(store.history(first.id)[1].verifiedAt,reconfirmed.verifiedAt);
});

test('all mutations of existing records require CAS and updates exclude themselves from dedupe',t=>{
  const {store}=tempStore(t);t.after(()=>store.close());const a=store.save({content:'当前项目构建脚本只处理桌面端。'}),b=store.save({content:'服务运行日志的位置需要单独核对。'});
  assert.throws(()=>store.update(a.id,{tags:['x']}),/expectedRevision/);
  assert.throws(()=>store.forget(a.id),/expectedRevision/);
  assert.throws(()=>store.confirm(a.id,undefined,{sources:[{type:'user',ref:'test:x'}]}),/expectedRevision/);
  assert.throws(()=>store.merge(a.id,[b.id],{text:'完整合并正文'}),/expectedRevision/);
  assert.throws(()=>store.confirmAll(),/Bulk confirmation is disabled/);
  const same=store.update(a.id,{content:a.content},1);assert.equal(same.revision,2);
  assert.throws(()=>store.update(a.id,{content:b.content},2),DuplicateMemoryError);
  assert.equal(store.get(a.id).revision,2);
});

test('merge requires explicit content and every source CAS, preserving all source references',t=>{
  const {store}=tempStore(t);t.after(()=>store.close());const a=store.save({content:'项目甲需要保留原主题配色。'}),b=store.save({content:'项目甲侧栏折叠图标位于顶部。'});
  assert.throws(()=>store.merge(a.id,[b.id],{expectedRevision:1,expectedSourceRevisions:[{id:b.id,revision:1}]}),/complete replacement text/);
  assert.throws(()=>store.merge(a.id,[b.id],{text:a.content+' '+b.content,expectedRevision:1,expectedSourceRevisions:[]}),/every source/);
  assert.throws(()=>store.merge(a.id,[b.id],{text:a.content+' '+b.content,expectedRevision:1,expectedSourceRevisions:[{id:b.id,revision:2}]}),RevisionConflictError);
  const result=store.merge(a.id,[b.id],{text:a.content+' '+b.content,expectedRevision:1,expectedSourceRevisions:[{id:b.id,revision:1}]});
  assert.equal(result.record.verifiedAt,null);assert.equal(result.record.sources.some(s=>s.memoryId===a.id&&s.revision===1),true);assert.equal(result.record.sources.some(s=>s.memoryId===b.id&&s.revision===1),true);
  assert.equal(store.get(b.id).lifecycle,'superseded');assert.equal(store.list().some(row=>row.id===b.id),false);
  assert.equal(store.search('折叠图标',8,undefined,{lifecycle:'superseded'})[0].id,b.id);
  assert.equal(store.history(b.id).length,2);
});

test('merge optionally preserves every participant importance while defaults remain target-owned',t=>{
  const {store}=tempStore(t);t.after(()=>store.close());
  const a=store.save({content:'普通目标保留历史。',scope:'importance'}),b=store.save({content:'重要来源保留约束。',scope:'importance',pinned:true,tags:['important']});
  const options={text:'普通目标保留历史，重要来源保留约束。',expectedRevision:1,expectedSourceRevisions:[{id:b.id,revision:1}]};
  assert.throws(()=>store.merge(a.id,[b.id],{...options,preserveImportance:'yes'}),/preserveImportance/);
  const promoted=store.merge(a.id,[b.id],{...options,preserveImportance:true,kind:'project_decision'});
  assert.equal(promoted.record.tier,'core');assert.equal(promoted.record.pinned,true);assert.equal(promoted.record.kind,'project_decision');assert.deepEqual(promoted.record.tags,['important']);assert.equal(promoted.record.verifiedAt,null);
  const c=store.save({content:'第二个普通目标。',scope:'default-importance'}),d=store.save({content:'第二个重要来源。',scope:'default-importance',pinned:true});
  const legacy=store.merge(c.id,[d.id],{text:'第二个普通目标与重要来源的完整文本。',expectedRevision:1,expectedSourceRevisions:[{id:d.id,revision:1}]});
  assert.equal(legacy.record.tier,'archive');assert.equal(legacy.record.pinned,false);assert.equal(legacy.record.kind,'fact');
  const foreign=store.save({content:'其他范围来源不能合并。',scope:'foreign'});
  assert.throws(()=>store.merge(c.id,[foreign.id],{text:'不能跨范围。',expectedRevision:2,expectedSourceRevisions:[{id:foreign.id,revision:1}],preserveImportance:true}),/same scope/);
  assert.equal(store.get(c.id).revision,2);assert.equal(store.get(foreign.id).revision,1);
});

test('keyset pages preserve timestamp ties, applicability and visible cursor validation',t=>{
  const {store}=tempStore(t);t.after(()=>store.close());
  const at='2026-12-05T00:00:00.000Z';
  for(let id=1;id<=12;id++)store.writeMemory({text:'Equal-time scoped pagination fixture.',scope:'pages',force:true,...(id%3===0?{validFrom:'2026-12-09T00:00:00.000Z'}:{})});
  store.writeMemory({text:'Equal-time scoped pagination fixture.',scope:'other',force:true});
  const raw=new DatabaseSync(store.path);try{raw.prepare('UPDATE memories SET updated_at=?').run(at);}finally{raw.close();}
  const options={scopes:['pages'],currentOnly:true,at,limit:2},seen=[];let cursor;
  do{
    const page=store.listPage({...options,cursor});seen.push(...page.records.map(row=>row.id));
    assert.equal(page.hasMore,seen.length<8);cursor=page.nextCursor;
  }while(cursor);
  assert.deepEqual(seen,[11,10,8,7,5,4,2,1]);
  const first=store.listPage(options).nextCursor;
  for(const changed of [{...first,updatedAt:'wrong'},{...first,id:String(first.id)},{id:12,updatedAt:at}])assert.throws(()=>store.listPage({...options,cursor:changed}),/visible record/);
  assert.throws(()=>store.listPage({...options,scopes:['other'],cursor:first}),/visible record/);
  store.update(first.id,{lifecycle:'retired'},1);
  assert.throws(()=>store.listPage({...options,cursor:first}),/visible record/);
  assert.equal(store.listPage(options).records[0].id,11,'a failed cursor read must release its transaction');
  assert.equal(store.writeMemory({text:'A separate write after completed page iteration.',scope:'fresh'}).written,true);
});

test('pagination keeps stored-text timestamp ordering rather than normalizing imported offsets',t=>{
  const {store}=tempStore(t);t.after(()=>store.close());
  const one=store.writeMemory({text:'Offset timestamp fixture one.',scope:'offset',force:true}).record;
  const two=store.writeMemory({text:'Offset timestamp fixture two.',scope:'offset',force:true}).record;
  const three=store.writeMemory({text:'Offset timestamp fixture three.',scope:'offset',force:true}).record;
  const raw=new DatabaseSync(store.path);
  try{const update=raw.prepare('UPDATE memories SET updated_at=? WHERE id=?');update.run('2026-12-04T23:30:00-01:00',one.id);update.run('2026-12-05T00:00:00Z',two.id);update.run('2026-12-05T00:00:00Z',three.id);}finally{raw.close();}
  const options={scope:'offset',limit:1};const first=store.listPage(options),second=store.listPage({...options,cursor:first.nextCursor}),last=store.listPage({...options,cursor:second.nextCursor});
  assert.deepEqual([first,second,last].flatMap(page=>page.records.map(row=>row.id)),[three.id,two.id,one.id]);assert.equal(last.hasMore,false);
});

test('failed streamed applicability reads release statements and read transactions',t=>{
  const {store}=tempStore(t);t.after(()=>store.close());const record=store.save({content:'Stream failure fixture.'});
  const raw=new DatabaseSync(store.path);
  try{
    raw.prepare('UPDATE memories SET sources=? WHERE id=?').run('malformed-json',record.id);
    assert.throws(()=>store.listPage({currentOnly:true}),SyntaxError);
    assert.throws(()=>store.list({currentOnly:true,limit:1}),SyntaxError);
    assert.throws(()=>store.search('Stream'),SyntaxError);
    raw.prepare('UPDATE memories SET sources=? WHERE id=?').run('[]',record.id);
    assert.equal(store.listPage({currentOnly:true}).records[0].id,record.id);
    assert.equal(store.update(record.id,{tags:['recovered']},1).revision,2);
  }finally{raw.close();}
});
