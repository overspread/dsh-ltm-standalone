import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { APPLICATION_ID, MemoryStore } from '../lib/store.js';
import { executeCli, parseCliArguments, runDoctor } from '../lib/cli.js';
import { V2_SCHEMA_SQL } from '../lib/migration.js';
import { createHash } from 'node:crypto';

function fixture(t){const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-cli-'));const resources=[];t.after(()=>{for(const resource of resources.reverse())resource.close();rmSync(dir,{recursive:true,force:true});});return{dir,db:join(dir,'memory.sqlite'),track:resource=>{resources.push(resource);return resource;}};}
async function invoke(args){let out='';let err='';const status=await executeCli(args,{stdout:{write:text=>{out+=text;}},stderr:{write:text=>{err+=text;}}});return{status,out:out?JSON.parse(out):null,err:err?JSON.parse(err):null};}

test('requires an explicit database path and rejects unknown commands and options',()=>{
  assert.throws(()=>parseCliArguments(['list']),/explicit database path/);
  assert.throws(()=>parseCliArguments(['--db','x','list','--limti','3']),/Unknown option/);
  assert.throws(()=>parseCliArguments(['--db','x','drop']),/Unknown command/);
});

test('CLI help and version read package metadata without accessing a database',async t=>{
  const{dir,db}=fixture(t);
  const manifest=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'));
  for(const args of [['--help'],['-h'],['help'],['--version'],['-v'],['version'],['--db',db,'--help'],['--db',db,'--version']]){
    let out='';let err='';let opened=0;
    const status=await executeCli(args,{stdout:{write:value=>{out+=value;}},stderr:{write:value=>{err+=value;}},storeFactory:()=>{opened++;throw new Error('metadata must not open a store');}});
    assert.equal(status,0,JSON.stringify(args));assert.equal(err,'');assert.equal(opened,0);
    assert.ok(out.startsWith(manifest.name+' '+manifest.version+'\n'));
    if(args.some(arg=>['--help','-h','help'].includes(arg))){assert.match(out,/Usage:/);assert.match(out,/explicit --db/);assert.match(out,/memory|history/);}
    else assert.equal(out,manifest.name+' '+manifest.version+'\n');
    assert.deepEqual(readdirSync(dir),[]);
  }
});

test('CLI command help lists supported options and rejects ambiguous metadata arguments',async()=>{
  for(const args of [['edit','--help'],['edit','-h'],['help','edit']]){
    assert.deepEqual(parseCliArguments(args),{command:'help',options:{topic:'edit'}});
    let out='';
    assert.equal(await executeCli(args,{stdout:{write:value=>{out+=value;}}}),0);
    assert.match(out,/Command: edit/);assert.match(out,/--expected-revision <value>/);
  }
  assert.throws(()=>parseCliArguments(['--version','extra']),/extra options/);
  assert.throws(()=>parseCliArguments(['--help','unknown']),/extra options/);
  assert.throws(()=>parseCliArguments(['--version','--help']),/extra options/);
  assert.throws(()=>parseCliArguments(['list']),/explicit database path/);
  assert.throws(()=>parseCliArguments(['doctor']),/explicit database path/);
  assert.throws(()=>parseCliArguments(['edit','--id','1']),/explicit database path/);
});

test('supports JSON list/search/show and CAS-protected edit, tag, pin, confirm, and forget',async t=>{
  const{db}=fixture(t);const store=new MemoryStore(db);const first=store.writeMemory({text:'用户偏好：使用简体中文。',tags:['prefs']}).record;store.close();
  assert.equal((await invoke(['--db',db,'list','--tag','prefs'])).out.length,1);
  assert.equal((await invoke(['--db',db,'search','--query','简体中文'])).out[0].id,first.id);
  assert.equal((await invoke(['--db',db,'show','--id',String(first.id)])).out.content,'用户偏好：使用简体中文。');
  assert.equal((await invoke(['--db',db,'edit','--id',String(first.id),'--text','用户偏好：使用简体中文交流。','--expected-revision','1'])).out.revision,2);
  assert.equal((await invoke(['--db',db,'tag','--id',String(first.id),'--tags','daily,preference','--expected-revision','2'])).out.revision,3);
  assert.equal((await invoke(['--db',db,'pin','--id',String(first.id),'--pinned','true','--expected-revision','3'])).out.pinned,true);
  const conflict=(await invoke(['--db',db,'edit','--id',String(first.id),'--text','过期写入','--expected-revision','1']));assert.equal(conflict.status,1);assert.match(conflict.err.error.message,/Revision conflict/);
  assert.equal((await invoke(['--db',db,'confirm','--id',String(first.id),'--expected-revision','4','--sources',JSON.stringify([{type:'user_message',ref:'test:confirmed-chinese'}])])).out.revision,5);
  assert.equal((await invoke(['--db',db,'forget','--id',String(first.id),'--expected-revision','5'])).out.deleted,true);
});

test('merges records only with explicit current revision guards',async t=>{
  const{db}=fixture(t);const store=new MemoryStore(db);const target=store.writeMemory({text:'目标记录',force:true}).record;const source=store.writeMemory({text:'来源记录',force:true}).record;store.close();
  const merged=(await invoke(['--db',db,'merge','--target-id',String(target.id),'--source-ids',String(source.id),'--text','目标记录；来源记录','--expected-revision','1','--expected-source-revisions',JSON.stringify([{id:source.id,revision:1}])]));
  assert.equal(merged.status,0);assert.deepEqual(merged.out.mergedIds,[source.id]);assert.equal(merged.out.record.revision,2);assert.match(merged.out.record.content,/目标记录/);assert.match(merged.out.record.content,/来源记录/);
  const noGuard=(await invoke(['--db',db,'merge','--target-id',String(target.id),'--source-ids',String(source.id),'--expected-revision','2','--expected-source-revisions','[]']));assert.equal(noGuard.status,1);
});

test('doctor is read-only and does not create a missing database',async t=>{
  const{dir,db}=fixture(t);assert.equal(runDoctor(db).exists,false);assert.throws(()=>readFileSync(db));
  const store=new MemoryStore(db);store.save({title:'健康检查',content:'只读诊断'});store.close();const before=readFileSync(db);
  const result=(await invoke(['--db',db,'doctor']));assert.equal(result.status,0);assert.equal(result.out.readOnly,true);assert.equal(result.out.counts.active,1);assert.deepEqual(readFileSync(db),before);
  const unknown=join(dir,'unknown.sqlite');writeFileSync(unknown,'not a sqlite database');assert.equal(runDoctor(unknown).ok,false);
});

test('schema exports read-only SQLite metadata without exposing records or creating missing files',async t=>{
  const{dir}=fixture(t);const db=join(dir,'legacy.sqlite');const writer=new DatabaseSync(db);
  writer.exec("CREATE TABLE \"memory entries\" (id INTEGER PRIMARY KEY, body TEXT NOT NULL, labels TEXT DEFAULT '[]');CREATE INDEX \"body index\" ON \"memory entries\" (body);CREATE TRIGGER \"entry audit\" AFTER INSERT ON \"memory entries\" BEGIN SELECT 1; END;INSERT INTO \"memory entries\" VALUES (1,'RECORD_SECRET_MUST_NOT_APPEAR','[\"tag\"]');PRAGMA user_version=17;");writer.exec('CREATE TABLE "odd""table" (value TEXT);CREATE INDEX "idx""odd" ON "odd""table" (value)');writer.close();const before=readFileSync(db);
  const result=(await invoke(['--db',db,'schema']));assert.equal(result.status,0);assert.equal(result.out.ok,true);assert.equal(result.out.readOnly,true);assert.equal(result.out.schemaVersion,17);assert.equal(result.out.path,undefined);
  const table=result.out.tables.find(item=>item.name==='memory entries');assert.ok(table);assert.deepEqual(table.columns.map(column=>column.name),['id','body','labels']);assert.equal(table.columns[1].notNull,true);assert.equal(table.columns[2].defaultValue,"'[]'");assert.ok(table.indexes.some(index=>index.name==='body index'&&index.columns[0].name==='body'));assert.ok(result.out.objects.some(object=>object.type==='trigger'&&object.name==='entry audit'));const quoted=result.out.tables.find(item=>item.name==='odd"table');assert.ok(quoted);assert.ok(quoted.indexes.some(index=>index.name==='idx"odd'&&index.columns[0].name==='value'));
  assert.doesNotMatch(JSON.stringify(result.out),/RECORD_SECRET_MUST_NOT_APPEAR/);assert.deepEqual(readFileSync(db),before);
  const missing=join(dir,'missing.sqlite');const absent=(await invoke(['--db',missing,'schema']));assert.equal(absent.status,1);assert.equal(absent.out.exists,false);assert.equal(absent.out.path,undefined);assert.throws(()=>readFileSync(missing));
});

test('schema reads WAL-backed DDL without changing the database or WAL',async t=>{
  const{dir}=fixture(t);const db=join(dir,'wal-schema.sqlite');const writer=new DatabaseSync(db);writer.exec("PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0;CREATE TABLE records(id INTEGER PRIMARY KEY, content TEXT);INSERT INTO records VALUES(1,'WAL_SECRET_MUST_NOT_APPEAR');PRAGMA user_version=2;");
  const wal=db+'-wal';assert.equal(existsSync(wal),true);const beforeDb=readFileSync(db);const beforeWal=readFileSync(wal);
  const result=(await invoke(['--db',db,'schema']));assert.equal(result.status,0);assert.equal(result.out.schemaVersion,2);assert.ok(result.out.tables.some(table=>table.name==='records'));assert.doesNotMatch(JSON.stringify(result.out),/WAL_SECRET_MUST_NOT_APPEAR/);
  assert.deepEqual(readFileSync(db),beforeDb);assert.deepEqual(readFileSync(wal),beforeWal);writer.close();
});

test('exports full revision history without overwriting and imports without ID conflicts',async t=>{
  const{dir,db:source}=fixture(t);const original=new MemoryStore(source);const first=original.save({title:'历史条目',content:'第一版正文'});original.update(first.id,{content:'第二版正文',tags:['history']},1);original.close();
  const exportFile=join(dir,'backup.json');assert.equal((await invoke(['--db',source,'export','--file',exportFile])).status,0);
  const existing=(await invoke(['--db',source,'export','--file',exportFile]));assert.equal(existing.status,1);assert.match(existing.err.error.message,/refusing to overwrite/);
  const snapshot=JSON.parse(readFileSync(exportFile,'utf8'));assert.equal(snapshot.memories.length,1);assert.equal(snapshot.revisions.length,2);
  const target=join(dir,'target.sqlite');new MemoryStore(target).close();const imported=(await invoke(['--db',target,'import','--file',exportFile]));assert.deepEqual(imported.out,{imported:1,revisionCount:2,maintenanceBatchCount:0});
  const restored=new MemoryStore(target);assert.equal(restored.get(first.id).content,'第二版正文');assert.equal(restored.history(first.id).length,2);assert.equal(restored.search('第二版正文').length,1);restored.close();
  const conflict=(await invoke(['--db',target,'import','--file',exportFile]));assert.equal(conflict.status,1);assert.match(conflict.err.error.message,/conflicts with existing memory id/);
  const unchanged=new MemoryStore(target);assert.equal(unchanged.list().length,1);assert.equal(unchanged.get(first.id).content,'第二版正文');unchanged.close();
});

test('rejects malformed snapshots and rolls back an import with any conflict',async t=>{
  const{dir,db}=fixture(t);const store=new MemoryStore(db);const entry=store.save({title:'已有',content:'现存'});const snapshot=store.exportData();store.close();snapshot.revisions=[];
  const file=join(dir,'bad.json');writeFileSync(file,JSON.stringify(snapshot));const result=(await invoke(['--db',db,'import','--file',file]));assert.equal(result.status,1);assert.match(result.err.error.message,/history must contain/);
  const verify=new MemoryStore(db);assert.equal(verify.list().length,1);assert.equal(verify.get(entry.id).content,'现存');verify.close();
});

test('requires evidence and CAS for confirmation and rejects bulk confirmation',async t=>{
  const{db}=fixture(t);const store=new MemoryStore(db);const first=store.writeMemory({text:'需要独立验证的事实。'}).record;store.close();
  const noEvidence=await invoke(['--db',db,'confirm','--id',String(first.id),'--expected-revision','1']);assert.equal(noEvidence.status,1);assert.match(noEvidence.err.error.message,/sources/);
  const noCas=await invoke(['--db',db,'forget','--id',String(first.id)]);assert.equal(noCas.status,1);assert.match(noCas.err.error.message,/expected-revision/);
  const bulk=await invoke(['--db',db,'confirm','--id','*']);assert.equal(bulk.status,1);assert.match(bulk.err.error.message,/Bulk confirmation is disabled/);
  const check=new MemoryStore(db,{readOnly:true});assert.equal(check.get(first.id).revision,1);assert.equal(check.get(first.id).verifiedAt,null);check.close();
});

test('maintenance previews read-only, applies only explicitly, and survives exact export restore',async t=>{
  const{dir,db}=fixture(t);const store=new MemoryStore(db);const first=store.writeMemory({text:'项目部署：入口固定；测试过程只是历史。'}).record;store.close();
  const plan={batchId:'cli-maintenance-1',items:[{id:first.id,expectedRevision:1,expectedContentHash:createHash('sha256').update(first.content).digest('hex'),action:'update',text:'项目部署入口固定。'}]};
  const file=join(dir,'maintenance.json');writeFileSync(file,JSON.stringify(plan));
  const before=readFileSync(db);const preview=await invoke(['--db',db,'maintenance','--plan',file]);assert.equal(preview.status,0);assert.equal(preview.out.batchId,plan.batchId);assert.deepEqual(readFileSync(db),before);
  const check=new MemoryStore(db,{readOnly:true});assert.equal(check.get(first.id).revision,1);check.close();
  const applied=await invoke(['--db',db,'maintenance','--plan',file,'--apply']);assert.equal(applied.status,0);assert.equal(applied.out.batchId,plan.batchId);
  const exportFile=join(dir,'maintained.json');assert.equal((await invoke(['--db',db,'export','--file',exportFile])).status,0);const snapshot=JSON.parse(readFileSync(exportFile,'utf8'));assert.equal(snapshot.formatVersion,2);assert.equal(snapshot.schemaVersion,3);assert.equal(snapshot.maintenanceBatches.length,1);
  const restorePath=join(dir,'restored.sqlite');new MemoryStore(restorePath).close();const restored=await invoke(['--db',restorePath,'import','--file',exportFile]);assert.equal(restored.status,0);
  const read=new MemoryStore(restorePath,{readOnly:true});assert.equal(read.get(first.id).content,plan.items[0].text);assert.deepEqual(read.exportData().maintenanceBatches,snapshot.maintenanceBatches);assert.equal(read.history(first.id).length,2);read.close();
});

test('read-only CLI commands and maintenance preview never create missing databases',async t=>{
  const{dir}=fixture(t);for(const command of ['list','search','show','history','export','maintenance','migrate']){
    const missing=join(dir,command+'.sqlite');const result=await invoke(['--db',missing,command]);assert.equal(result.status,1);assert.equal(existsSync(missing),false);
  }
});

test('maintenance preview leaves a live WAL source byte-for-byte unchanged',async t=>{
  const{dir,db,track}=fixture(t);const writer=track(new MemoryStore(db));const record=writer.writeMemory({text:'WAL 中的旧事实及其例外条件。'}).record;
  const plan={batchId:'wal-preview',items:[{id:record.id,expectedRevision:1,expectedContentHash:createHash('sha256').update(record.content).digest('hex'),action:'update',text:'WAL 事实与例外条件均保留。'}]};
  const planFile=join(dir,'wal-plan.json');writeFileSync(planFile,JSON.stringify(plan));const before=readFileSync(db),walBefore=readFileSync(db+'-wal');
  const result=await invoke(['--db',db,'maintenance','--plan',planFile]);assert.equal(result.status,0);assert.equal(result.out.readOnly,true);assert.deepEqual(readFileSync(db),before);assert.deepEqual(readFileSync(db+'-wal'),walBefore);assert.equal(writer.get(record.id).revision,1);
});

test('CLI migration requires explicit apply and backup and preserves a v2 backup',async t=>{
  const{dir}=fixture(t);const path=join(dir,'v2.sqlite');const db=new DatabaseSync(path);for(const sql of V2_SCHEMA_SQL)db.exec(sql);db.exec('PRAGMA application_id='+APPLICATION_ID+';PRAGMA user_version=2;');db.close();
  const preview=await invoke(['--db',path,'migrate']);assert.equal(preview.status,0);assert.equal(preview.out.applied,false);assert.equal(preview.out.readOnly,true);
  const missingBackup=await invoke(['--db',path,'migrate','--apply']);assert.equal(missingBackup.status,1);assert.match(missingBackup.err.error.message,/backup/);
  const conflicting=await invoke(['--db',path,'migrate','--apply','--dry-run']);assert.equal(conflicting.status,1);
  const backup=join(dir,'legacy-backup.sqlite');const applied=await invoke(['--db',path,'migrate','--apply','--backup',backup]);assert.equal(applied.status,0);assert.equal(applied.out.applied,true);assert.equal(applied.out.backup.destination,backup);
  const backupDb=new DatabaseSync(backup,{readOnly:true});assert.equal(backupDb.prepare('PRAGMA user_version').get().user_version,2);backupDb.close();
});

test('CLI lifecycle and history options expose retired records only explicitly',async t=>{
  const{db}=fixture(t);const store=new MemoryStore(db);const record=store.writeMemory({text:'查历史专用记录。'}).record;store.forget(record.id,record.revision);store.close();
  assert.equal((await invoke(['--db',db,'list'])).out.length,0);
  assert.equal((await invoke(['--db',db,'list','--lifecycle','retired'])).out[0].id,record.id);
  assert.equal((await invoke(['--db',db,'search','--query','历史','--lifecycle','retired'])).out[0].id,record.id);
  assert.equal((await invoke(['--db',db,'history','--id',String(record.id)])).out.length,2);
});
