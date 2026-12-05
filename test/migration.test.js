import assert from 'node:assert/strict';
import fs, { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { APPLICATION_ID, MemoryStore } from '../lib/store.js';
import { classifyDatabase, createConsistentBackup, migrateV2ToV3, V2_SCHEMA_SQL } from '../lib/migration.js';

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-migration-'));const resources=[];
  t.after(()=>{for(const resource of resources.reverse())if(resource.isOpen!==false)resource.close();rmSync(dir,{recursive:true,force:true});});
  return{dir,track:resource=>{resources.push(resource);return resource;}};
}

test('classifies own development schema without modifying unknown or future databases',t=>{
  const{dir,track}=fixture(t);const current=join(dir,'current.sqlite');new MemoryStore(current).close();assert.equal(classifyDatabase(current).classification,'development-current');
  const legacyCandidate=join(dir,'candidate.sqlite');const db=track(new DatabaseSync(legacyCandidate));db.exec('CREATE TABLE sample(value TEXT);PRAGMA application_id='+APPLICATION_ID+';PRAGMA user_version=1');db.close();const before=readFileSync(legacyCandidate);
  assert.equal(classifyDatabase(legacyCandidate).classification,'versioned-unverified');assert.deepEqual(readFileSync(legacyCandidate),before);
  const future=join(dir,'future.sqlite');const futureDb=track(new DatabaseSync(future));futureDb.exec('PRAGMA user_version=99');futureDb.close();assert.equal(classifyDatabase(future).classification,'future');
  assert.equal(classifyDatabase(join(dir,'missing.sqlite')).classification,'missing');
});

test('creates a consistent SQLite backup containing committed WAL data',async t=>{
  const{dir,track}=fixture(t);const source=join(dir,'source.sqlite');const destination=join(dir,'backup.sqlite');const writer=track(new DatabaseSync(source));
  writer.exec("PRAGMA journal_mode=WAL;CREATE TABLE data(value TEXT);INSERT INTO data VALUES('committed in WAL');");
  const sourceBefore=readFileSync(source);const walBefore=readFileSync(source+'-wal');
  const result=await createConsistentBackup(source,destination);assert.equal(result.consistent,true);assert.match(result.sha256,/^[a-f0-9]{64}$/);assert.ok(result.bytes>0);
  assert.deepEqual(readdirSync(dir).filter(name=>name.startsWith('.backup.sqlite.')),[]);
  assert.deepEqual(readFileSync(source),sourceBefore);assert.deepEqual(readFileSync(source+'-wal'),walBefore);assert.equal(existsSync(source+'-shm'),true);
  const backupDb=track(new DatabaseSync(destination,{readOnly:true}));assert.equal(backupDb.prepare('SELECT value FROM data').get().value,'committed in WAL');backupDb.close();writer.close();
});

test('cleans only owned temporary backup files when the final destination cannot be created',async t=>{
  const{dir,track}=fixture(t);const source=join(dir,'source.sqlite');const destination=join(dir,'backup.sqlite');const writer=track(new DatabaseSync(source));
  writer.exec("PRAGMA journal_mode=WAL;CREATE TABLE data(value TEXT);INSERT INTO data VALUES('keep source');");
  const sourceBefore=readFileSync(source);const walBefore=readFileSync(source+'-wal');
  const pending=createConsistentBackup(source,destination);
  // A dangling link passes existsSync but must still be preserved after async backup work.
  const linkTarget=join(dir,'absent.sqlite');symlinkSync(linkTarget,destination);
  writeFileSync(destination+'-wal','preserve destination WAL');writeFileSync(destination+'-shm','preserve destination SHM');
  await assert.rejects(pending,/already exists/);
  assert.deepEqual(readdirSync(dir).filter(name=>name.startsWith('.backup.sqlite.')),[]);
  assert.equal(lstatSync(destination).isSymbolicLink(),true);assert.equal(readlinkSync(destination),linkTarget);assert.equal(existsSync(linkTarget),false);
  assert.equal(readFileSync(destination+'-wal','utf8'),'preserve destination WAL');assert.equal(readFileSync(destination+'-shm','utf8'),'preserve destination SHM');
  assert.deepEqual(readFileSync(source),sourceBefore);assert.deepEqual(readFileSync(source+'-wal'),walBefore);assert.equal(existsSync(source+'-shm'),true);
  assert.equal(writer.prepare('SELECT value FROM data').get().value,'keep source');
});

test('partial backup writes close and remove only their own destination and allow a clean retry',async t=>{
  const{dir}=fixture(t);const source=join(dir,'source.sqlite');const destination=join(dir,'backup.sqlite');new MemoryStore(source).close();
  const sourceBefore=readFileSync(source);writeFileSync(destination+'-wal','preserve destination WAL');writeFileSync(destination+'-shm','preserve destination SHM');
  const originalWrite=fs.writeSync;let writes=0;
  fs.writeSync=function(fd,buffer,offset,length,...args){
    if(writes++===0)return originalWrite.call(this,fd,buffer,offset,Math.min(length,16),...args);
    throw Object.assign(new Error('simulated backup copy failure'),{code:'EIO'});
  };
  syncBuiltinESMExports();
  try{await assert.rejects(createConsistentBackup(source,destination),/simulated backup copy failure/);}
  finally{fs.writeSync=originalWrite;syncBuiltinESMExports();}
  assert.equal(writes,2);assert.equal(existsSync(destination),false);assert.deepEqual(readdirSync(dir).filter(name=>name.startsWith('.backup.sqlite.')),[]);
  assert.equal(readFileSync(destination+'-wal','utf8'),'preserve destination WAL');assert.equal(readFileSync(destination+'-shm','utf8'),'preserve destination SHM');
  assert.deepEqual(readFileSync(source),sourceBefore);
  const retried=await createConsistentBackup(source,destination);assert.equal(retried.consistent,true);assert.equal(retried.bytes,readFileSync(destination).length);assert.equal(retried.sha256,createHash('sha256').update(readFileSync(destination)).digest('hex'));
});

test('backup close failure removes its destination and allows a clean retry',async t=>{
  const{dir}=fixture(t);const source=join(dir,'source.sqlite');const destination=join(dir,'backup.sqlite');new MemoryStore(source).close();
  const sourceBefore=readFileSync(source);writeFileSync(destination+'-wal','preserve destination WAL');writeFileSync(destination+'-shm','preserve destination SHM');
  const originalOpen=fs.openSync,originalClose=fs.closeSync;let destinationFd;let closes=0;
  fs.openSync=function(path,...args){const fd=originalOpen.call(this,path,...args);if(path===destination)destinationFd=fd;return fd;};
  fs.closeSync=function(fd){
    const result=originalClose.call(this,fd);
    if(fd===destinationFd){closes++;throw Object.assign(new Error('simulated backup close failure'),{code:'EIO'});}
    return result;
  };
  syncBuiltinESMExports();
  try{await assert.rejects(createConsistentBackup(source,destination),/simulated backup close failure/);}
  finally{fs.openSync=originalOpen;fs.closeSync=originalClose;syncBuiltinESMExports();}
  assert.equal(closes,1);assert.equal(existsSync(destination),false);assert.deepEqual(readdirSync(dir).filter(name=>name.startsWith('.backup.sqlite.')),[]);
  assert.equal(readFileSync(destination+'-wal','utf8'),'preserve destination WAL');assert.equal(readFileSync(destination+'-shm','utf8'),'preserve destination SHM');
  assert.deepEqual(readFileSync(source),sourceBefore);
  const retried=await createConsistentBackup(source,destination);assert.equal(retried.consistent,true);assert.equal(retried.bytes,readFileSync(destination).length);assert.equal(retried.sha256,createHash('sha256').update(readFileSync(destination)).digest('hex'));
});

test('refuses source alias and existing backup destination without replacing data',async t=>{
  const{dir}=fixture(t);const source=join(dir,'source.sqlite');new MemoryStore(source).close();const existing=join(dir,'existing.sqlite');writeFileSync(existing,'preserve');const before=readFileSync(existing);
  await assert.rejects(createConsistentBackup(source,source),/must differ/);await assert.rejects(createConsistentBackup(source,existing),/already exists/);assert.deepEqual(readFileSync(existing),before);
});

test('refuses an existing dangling backup link without creating its target or changing sidecars',async t=>{
  const{dir}=fixture(t);const source=join(dir,'source.sqlite');new MemoryStore(source).close();
  const destination=join(dir,'backup.sqlite');const linkTarget=join(dir,'absent.sqlite');symlinkSync(linkTarget,destination);
  writeFileSync(destination+'-wal','preserve destination WAL');writeFileSync(destination+'-shm','preserve destination SHM');
  const sourceBefore=readFileSync(source);
  await assert.rejects(createConsistentBackup(source,destination),/already exists/);
  assert.equal(lstatSync(destination).isSymbolicLink(),true);assert.equal(readlinkSync(destination),linkTarget);assert.equal(existsSync(linkTarget),false);
  assert.equal(readFileSync(destination+'-wal','utf8'),'preserve destination WAL');assert.equal(readFileSync(destination+'-shm','utf8'),'preserve destination SHM');
  assert.deepEqual(readFileSync(source),sourceBefore);assert.deepEqual(readdirSync(dir).filter(name=>name.startsWith('.backup.sqlite.')),[]);
});

function legacyFixture(path,{wal=false}={}){
  const db=new DatabaseSync(path);db.exec('PRAGMA foreign_keys=ON;'+(wal?'PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0;':''));
  // Independently frozen v2 DDL: table constraints must not be generated by the migration under test.
  const originalTables=[
    "CREATE TABLE memories (id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 240),content TEXT NOT NULL CHECK(length(content) BETWEEN 1 AND 20000),tier TEXT NOT NULL CHECK(tier IN ('core','archive')),revision INTEGER NOT NULL CHECK(revision>=1),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT,tags TEXT NOT NULL DEFAULT '[]',scope TEXT NOT NULL DEFAULT '',pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),last_confirmed_at TEXT NOT NULL)",
    "CREATE TABLE revisions (memory_id INTEGER NOT NULL REFERENCES memories(id),revision INTEGER NOT NULL CHECK(revision>=1),title TEXT NOT NULL,content TEXT NOT NULL,tier TEXT NOT NULL CHECK(tier IN ('core','archive')),deleted INTEGER NOT NULL CHECK(deleted IN (0,1)),changed_at TEXT NOT NULL,tags TEXT NOT NULL,scope TEXT NOT NULL,pinned INTEGER NOT NULL CHECK(pinned IN (0,1)),last_confirmed_at TEXT NOT NULL,PRIMARY KEY(memory_id,revision))",
  ];
  for(const sql of [...originalTables,...V2_SCHEMA_SQL.slice(2)])db.exec(sql);db.exec('PRAGMA application_id='+APPLICATION_ID+';PRAGMA user_version=2;');
  const first='2026-10-01T01:02:03.000Z';const second='2026-10-02T04:05:06.000Z';
  const insertMemory=db.prepare('INSERT INTO memories VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  insertMemory.run(7,'历史标题','第二版正文：保留条件与例外。','archive',2,first,second,null,'["project","历史"]','project-a',0,first);
  insertMemory.run(13,'退役记录','已退役原文','core',1,first,second,second,'[]','',1,first);
  const insertRevision=db.prepare('INSERT INTO revisions VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  insertRevision.run(7,1,'历史标题','第一版正文','archive',0,first,'["project","历史"]','project-a',0,first);
  insertRevision.run(7,2,'历史标题','第二版正文：保留条件与例外。','archive',0,second,'["project","历史"]','project-a',0,first);
  insertRevision.run(13,1,'退役记录','已退役原文','core',1,second,'[]','',1,first);
  return db;
}
function legacyFields(db){
  const all={memories:db.prepare('SELECT * FROM memories ORDER BY id').all(),revisions:db.prepare('SELECT * FROM revisions ORDER BY memory_id,revision').all()};
  for(const rows of Object.values(all))for(const row of rows)for(const key of ['lifecycle','verified_at','review_due_at','kind','sources'])delete row[key];
  return all;
}

test('migration dry-run is read-only, requires exact v2, and does not create missing files',async t=>{
  const{dir,track}=fixture(t);const path=join(dir,'legacy.sqlite');const writer=track(legacyFixture(path,{wal:true}));
  const before=readFileSync(path);const walBefore=readFileSync(path+'-wal');
  const preview=await migrateV2ToV3(path);assert.equal(preview.applied,false);assert.equal(preview.readOnly,true);assert.deepEqual(preview.counts,{memories:2,revisions:3});
  assert.equal(classifyDatabase(path).classification,'legacy-v2');assert.deepEqual(readFileSync(path),before);assert.deepEqual(readFileSync(path+'-wal'),walBefore);
  await assert.rejects(migrateV2ToV3(join(dir,'missing.sqlite')),/existing regular file/);assert.equal(existsSync(join(dir,'missing.sqlite')),false);
  const forged=join(dir,'forged.sqlite');const bad=track(new DatabaseSync(forged));for(const sql of V2_SCHEMA_SQL)bad.exec(sql);bad.exec('PRAGMA user_version=2;PRAGMA application_id='+APPLICATION_ID+';ALTER TABLE memories ADD COLUMN surprise TEXT');bad.close();
  await assert.rejects(migrateV2ToV3(forged),/exact supported v2 layout/);
});

test('v2 to v3 preserves all legacy values and histories without inventing verification',async t=>{
  const{dir,track}=fixture(t);const path=join(dir,'legacy.sqlite');const old=track(legacyFixture(path));const before=legacyFields(old);old.close();
  await assert.rejects(migrateV2ToV3(path,{apply:true}),/backupPath/);assert.equal(classifyDatabase(path).schemaVersion,2);
  const backupPath=join(dir,'v2-backup.sqlite');const phases=[];
  const result=await migrateV2ToV3(path,{apply:true,backupPath,onProgress:event=>phases.push(event.phase)});
  assert.equal(result.applied,true);assert.equal(result.backup.consistent,true);assert.deepEqual(phases,['validated','backed_up','migrated']);
  const backupDb=track(new DatabaseSync(backupPath,{readOnly:true}));assert.equal(backupDb.prepare('PRAGMA user_version').get().user_version,2);assert.deepEqual(legacyFields(backupDb),before);backupDb.close();
  const db=track(new DatabaseSync(path,{readOnly:true}));assert.equal(db.prepare('PRAGMA user_version').get().user_version,3);assert.deepEqual(legacyFields(db),before);
  for(const row of db.prepare('SELECT * FROM memories').all()){
    assert.equal(row.verified_at,null);assert.equal(row.review_due_at,null);assert.equal(row.kind,'fact');assert.equal(row.lifecycle,row.deleted_at?'retired':'active');
    assert.deepEqual(JSON.parse(row.sources),[{type:'legacy_memory_revision',ref:'memory:'+row.id+'@'+row.revision,memoryId:row.id,revision:row.revision,hash:createHash('sha256').update(row.content).digest('hex')}]);
  }
  for(const row of db.prepare('SELECT * FROM revisions').all()){
    assert.equal(row.verified_at,null);assert.equal(row.review_due_at,null);assert.equal(row.lifecycle,row.deleted?'retired':'active');
    const source=JSON.parse(row.sources)[0];assert.equal(source.ref,'memory:'+row.memory_id+'@'+row.revision);assert.equal(source.hash,createHash('sha256').update(row.content).digest('hex'));
  }
  assert.equal(db.prepare('SELECT count(*) AS count FROM maintenance_batches').get().count,0);db.close();
  assert.equal(classifyDatabase(path).classification,'development-current');
  const store=track(new MemoryStore(path,{readOnly:true}));const exported=store.exportData();assert.deepEqual(exported.maintenanceBatches,[]);assert.equal(store.get(7).content,before.memories[0].content);store.close();
  const restored=track(new MemoryStore(join(dir,'restored.sqlite')));restored.importData(exported);const restoredExport=restored.exportData();assert.deepEqual(restoredExport.memories,exported.memories);assert.deepEqual(restoredExport.revisions,exported.revisions);assert.deepEqual(restoredExport.maintenanceBatches,exported.maintenanceBatches);restored.close();
  await assert.rejects(migrateV2ToV3(path),/exact supported v2/);
});

test('migration rollback retains v2 data and backup after a transaction failure',async t=>{
  const{dir,track}=fixture(t);const path=join(dir,'legacy.sqlite');const db=track(legacyFixture(path));const before=legacyFields(db);db.close();const backupPath=join(dir,'backup.sqlite');
  await assert.rejects(migrateV2ToV3(path,{apply:true,backupPath,onProgress:({phase})=>{if(phase==='migrated')throw new Error('simulated observer failure before commit');}}),/simulated observer failure/);
  const check=track(new DatabaseSync(path,{readOnly:true}));assert.equal(check.prepare('PRAGMA user_version').get().user_version,2);assert.deepEqual(legacyFields(check),before);assert.equal(check.prepare("SELECT count(*) AS count FROM sqlite_master WHERE name='maintenance_batches'").get().count,0);check.close();
  assert.equal(existsSync(backupPath),true);assert.equal(classifyDatabase(path).classification,'legacy-v2');
});

test('migration refuses concurrent writers before backup or schema changes',async t=>{
  const{dir,track}=fixture(t);const path=join(dir,'legacy.sqlite');const writer=track(legacyFixture(path));const before=legacyFields(writer);writer.exec('BEGIN IMMEDIATE');
  try{await assert.rejects(migrateV2ToV3(path,{apply:true,backupPath:join(dir,'no-backup.sqlite'),busyTimeoutMs:5}),/locked|busy/u);}
  finally{writer.exec('ROLLBACK');}
  assert.deepEqual(legacyFields(writer),before);assert.equal(writer.prepare('PRAGMA user_version').get().user_version,2);writer.close();assert.equal(existsSync(join(dir,'no-backup.sqlite')),false);
});

test('migration refuses incomplete legacy history and unexpected schema objects',async t=>{
  const{dir,track}=fixture(t);const path=join(dir,'legacy.sqlite');const writer=track(legacyFixture(path));writer.exec('DELETE FROM revisions WHERE memory_id=7 AND revision=1');writer.close();
  await assert.rejects(migrateV2ToV3(path),/every revision/);
  const extraPath=join(dir,'extra.sqlite');const extra=track(legacyFixture(extraPath));extra.exec('CREATE TABLE unrelated(value TEXT)');extra.close();
  await assert.rejects(migrateV2ToV3(extraPath),/exact supported v2/);
});
