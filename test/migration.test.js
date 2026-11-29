import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { APPLICATION_ID, MemoryStore } from '../lib/store.js';
import { classifyDatabase, createConsistentBackup } from '../lib/migration.js';

function fixture(t){const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-migration-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir;}

test('classifies own development schema without modifying unknown or future databases',t=>{
  const dir=fixture(t);const current=join(dir,'current.sqlite');new MemoryStore(current).close();assert.equal(classifyDatabase(current).classification,'development-current');
  const legacyCandidate=join(dir,'candidate.sqlite');const db=new DatabaseSync(legacyCandidate);db.exec('CREATE TABLE sample(value TEXT);PRAGMA application_id='+APPLICATION_ID+';PRAGMA user_version=1');db.close();const before=readFileSync(legacyCandidate);
  assert.equal(classifyDatabase(legacyCandidate).classification,'versioned-unverified');assert.deepEqual(readFileSync(legacyCandidate),before);
  const future=join(dir,'future.sqlite');const futureDb=new DatabaseSync(future);futureDb.exec('PRAGMA user_version=99');futureDb.close();assert.equal(classifyDatabase(future).classification,'future');
  assert.equal(classifyDatabase(join(dir,'missing.sqlite')).classification,'missing');
});

test('creates a consistent SQLite backup containing committed WAL data',async t=>{
  const dir=fixture(t);const source=join(dir,'source.sqlite');const destination=join(dir,'backup.sqlite');const writer=new DatabaseSync(source);
  writer.exec("PRAGMA journal_mode=WAL;CREATE TABLE data(value TEXT);INSERT INTO data VALUES('committed in WAL');");
  const result=await createConsistentBackup(source,destination);assert.equal(result.consistent,true);assert.match(result.sha256,/^[a-f0-9]{64}$/);assert.ok(result.bytes>0);
  const backupDb=new DatabaseSync(destination,{readOnly:true});assert.equal(backupDb.prepare('SELECT value FROM data').get().value,'committed in WAL');backupDb.close();writer.close();
});

test('refuses source alias and existing backup destination without replacing data',async t=>{
  const dir=fixture(t);const source=join(dir,'source.sqlite');new MemoryStore(source).close();const existing=join(dir,'existing.sqlite');writeFileSync(existing,'preserve');const before=readFileSync(existing);
  await assert.rejects(createConsistentBackup(source,source),/must differ/);await assert.rejects(createConsistentBackup(source,existing),/already exists/);assert.deepEqual(readFileSync(existing),before);
});
