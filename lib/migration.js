import { existsSync, openSync, closeSync, writeSync, unlinkSync, statSync, lstatSync, createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, basename, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { APPLICATION_ID, SCHEMA_VERSION, SCHEMA_SQL, MAINTENANCE_BATCHES_SQL } from './store.js';

// The only legacy layout this migration accepts. Version numbers alone are insufficient.
export const V2_SCHEMA_SQL = [
  "CREATE TABLE memories (id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 240),content TEXT NOT NULL CHECK(length(content) BETWEEN 1 AND 20000),tier TEXT NOT NULL CHECK(tier IN ('core','archive')),revision INTEGER NOT NULL CHECK(revision>=1),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT,tags TEXT NOT NULL DEFAULT '[]',scope TEXT NOT NULL DEFAULT '',pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),last_confirmed_at TEXT NOT NULL)",
  "CREATE TABLE revisions (memory_id INTEGER NOT NULL REFERENCES memories(id),revision INTEGER NOT NULL CHECK(revision>=1),title TEXT NOT NULL,content TEXT NOT NULL,tier TEXT NOT NULL CHECK(tier IN ('core','archive')),deleted INTEGER NOT NULL CHECK(deleted IN (0,1)),changed_at TEXT NOT NULL,tags TEXT NOT NULL,scope TEXT NOT NULL,pinned INTEGER NOT NULL CHECK(pinned IN (0,1)),last_confirmed_at TEXT NOT NULL,PRIMARY KEY(memory_id,revision))",
  "CREATE VIRTUAL TABLE memory_fts USING fts5(title,content,tags,scope,content='memories',content_rowid='rowid',tokenize='trigram')",
  "CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN INSERT INTO memory_fts(rowid,title,content,tags,scope) VALUES(new.rowid,new.title,new.content,new.tags,new.scope); END",
  "CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories BEGIN INSERT INTO memory_fts(memory_fts,rowid,title,content,tags,scope) VALUES('delete',old.rowid,old.title,old.content,old.tags,old.scope); END",
  "CREATE TRIGGER memories_fts_update AFTER UPDATE OF title,content,tags,scope ON memories BEGIN INSERT INTO memory_fts(memory_fts,rowid,title,content,tags,scope) VALUES('delete',old.rowid,old.title,old.content,old.tags,old.scope); INSERT INTO memory_fts(rowid,title,content,tags,scope) VALUES(new.rowid,new.title,new.content,new.tags,new.scope); END",
  'CREATE INDEX memories_tier_updated ON memories(tier,deleted_at,updated_at DESC,id DESC)',
  'CREATE INDEX memories_scope_updated ON memories(scope,deleted_at,updated_at DESC,id DESC)',
  'CREATE INDEX revisions_changed ON revisions(memory_id,revision DESC)',
];
const v2Columns = {
  memories: ['id:INTEGER:1','title:TEXT:0','content:TEXT:0','tier:TEXT:0','revision:INTEGER:0','created_at:TEXT:0','updated_at:TEXT:0','deleted_at:TEXT:0','tags:TEXT:0','scope:TEXT:0','pinned:INTEGER:0','last_confirmed_at:TEXT:0'],
  revisions: ['memory_id:INTEGER:1','revision:INTEGER:2','title:TEXT:0','content:TEXT:0','tier:TEXT:0','deleted:INTEGER:0','changed_at:TEXT:0','tags:TEXT:0','scope:TEXT:0','pinned:INTEGER:0','last_confirmed_at:TEXT:0'],
};
const metadataColumns = ['lifecycle:TEXT:0','verified_at:TEXT:0','review_due_at:TEXT:0','kind:TEXT:0','sources:TEXT:0'];
const v3Columns = { memories: [...v2Columns.memories,...metadataColumns], revisions: [...v2Columns.revisions,...metadataColumns], maintenance_batches: ['batch_id:TEXT:1','plan_hash:TEXT:0','applied_at:TEXT:0','result_json:TEXT:0'] };
const requiredObjects = ['memories','revisions','memory_fts','memories_fts_insert','memories_fts_delete','memories_fts_update'];
const columnsFor = (db,table) => db.prepare('PRAGMA table_info('+table+')').all().map(column => column.name+':'+String(column.type).toUpperCase()+':'+column.pk);
const normalizeSql = sql => String(sql??'').replace(/\s+/gu,'').replace(/;$/u,'');
const hash = value => createHash('sha256').update(value).digest('hex');
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const sqlName = sql => sql.match(/^CREATE (?:VIRTUAL )?(?:TABLE|TRIGGER|INDEX) (\w+)/u)?.[1];
function metadata(db) {
  return { version: db.prepare('PRAGMA user_version').get().user_version, applicationId: db.prepare('PRAGMA application_id').get().application_id,
    objects: db.prepare("SELECT type,name,sql FROM sqlite_master WHERE type IN ('table','view','trigger','index') AND name NOT LIKE 'sqlite_%' ORDER BY type,name").all() };
}
function layoutMatches(db,expected) { return Object.entries(expected).every(([table,columns]) => JSON.stringify(columnsFor(db,table)) === JSON.stringify(columns)); }
function legacyLayoutMatches(db,info) {
  if(info.version!==2 || info.applicationId!==APPLICATION_ID || !layoutMatches(db,v2Columns)) return false;
  const expected = new Map(V2_SCHEMA_SQL.map(sql=>[sqlName(sql),normalizeSql(sql)]));
  const shadows = new Set(['memory_fts_data','memory_fts_idx','memory_fts_docsize','memory_fts_config']);
  return [...expected].every(([name,sql]) => normalizeSql(info.objects.find(item=>item.name===name)?.sql)===sql) &&
    info.objects.every(item=>expected.has(item.name)||shadows.has(item.name));
}
function checkIntegrity(db,full=false) {
  const check = db.prepare(full?'PRAGMA integrity_check':'PRAGMA quick_check').all().map(row=>Object.values(row)[0]);
  if(!check.length || check.some(result=>result!=='ok') || db.prepare('PRAGMA foreign_key_check').all().length) throw new TypeError('Database integrity or foreign-key check failed.');
  return check;
}
function legacySnapshot(db) {
  const memories=db.prepare('SELECT '+v2Columns.memories.map(c=>c.split(':')[0]).join(',')+' FROM memories ORDER BY id').all();
  const revisions=db.prepare('SELECT '+v2Columns.revisions.map(c=>c.split(':')[0]).join(',')+' FROM revisions ORDER BY memory_id,revision').all();
  return {memories,revisions};
}
function validateLegacyData(snapshot) {
  const ids=new Set(snapshot.memories.map(row=>row.id)); const byId=new Map();
  for(const row of snapshot.revisions) {
    if(!ids.has(row.memory_id)) throw new TypeError('Legacy revision references an unknown memory.');
    if(!validTime(row.changed_at)||!validTime(row.last_confirmed_at)) throw new TypeError('Legacy revision has invalid timestamps.');
    (byId.get(row.memory_id)??byId.set(row.memory_id,[]).get(row.memory_id)).push(row);
  }
  for(const row of snapshot.memories) {
    if(!validTime(row.created_at)||!validTime(row.updated_at)||!validTime(row.last_confirmed_at)||(row.deleted_at!==null&&!validTime(row.deleted_at))) throw new TypeError('Legacy memory has invalid timestamps.');
    const history=byId.get(row.id)??[];
    if(history.length!==row.revision || history.some((revision,index)=>revision.revision!==index+1)) throw new TypeError('Legacy history must contain every revision.');
    const latest=history.at(-1);
    for(const key of ['title','content','tier','tags','scope','pinned','last_confirmed_at']) if(latest[key]!==row[key]) throw new TypeError('Legacy latest revision does not match its memory.');
    if(Boolean(latest.deleted)!==(row.deleted_at!==null)) throw new TypeError('Legacy deletion history does not match its memory.');
  }
  for(const row of [...snapshot.memories,...snapshot.revisions]) {
    let tags;try{tags=JSON.parse(row.tags);}catch{throw new TypeError('Legacy tags must be a JSON array.');}
    if(!Array.isArray(tags)||tags.some(tag=>typeof tag!=='string')||typeof row.scope!=='string') throw new TypeError('Legacy metadata is invalid.');
  }
}
function inspectLegacy(db) {
  const info=metadata(db);
  if(!legacyLayoutMatches(db,info)) throw new TypeError('Migration requires the exact supported v2 layout and application id; database left unchanged.');
  checkIntegrity(db,true); const snapshot=legacySnapshot(db); validateLegacyData(snapshot);
  return {snapshot,fingerprint:hash(JSON.stringify(snapshot)),counts:{memories:snapshot.memories.length,revisions:snapshot.revisions.length}};
}

export function classifyDatabase(databasePath) {
  const path=resolve(databasePath);if(!existsSync(path))return{classification:'missing',path,exists:false};let db;
  try {
    if(!statSync(path).isFile())return{classification:'not-file',path,exists:true};
    db=new DatabaseSync(path,{readOnly:true});const info=metadata(db);const quickCheck=checkIntegrity(db);
    const names=new Set(info.objects.map(item=>item.name));const required=SCHEMA_VERSION===3?[...requiredObjects,'maintenance_batches']:requiredObjects;
    const missing=required.filter(name=>!names.has(name));const expected=SCHEMA_VERSION===3?v3Columns:v2Columns;
    const layoutMismatch=!layoutMatches(db,expected);const ftsSql=info.objects.find(item=>item.name==='memory_fts')?.sql??'';
    const ftsMismatch=!ftsSql.includes("tokenize='trigram'");const base={path,exists:true,applicationId:info.applicationId,schemaVersion:info.version,quickCheck};
    if(info.version===0&&info.applicationId===0&&!info.objects.length)return{classification:'empty',...base};
    if(info.applicationId===APPLICATION_ID&&info.version===SCHEMA_VERSION&&!missing.length&&!layoutMismatch&&!ftsMismatch)return{classification:'development-current',...base,requiredObjects:missing};
    if(legacyLayoutMatches(db,info))return{classification:'legacy-v2',...base,migrationAvailable:true};
    if(info.version>SCHEMA_VERSION)return{classification:'future',...base,missingObjects:missing};
    if(info.version>=1&&info.version<=3&&info.applicationId===APPLICATION_ID)return{classification:'versioned-unverified',...base,missingObjects:missing,layoutMismatch,ftsMismatch,reason:'Version metadata alone is not sufficient to identify a legacy migration layout.'};
    if(info.version===0)return{classification:'unversioned-data',...base,objectNames:info.objects.map(item=>item.name)};
    return{classification:'unknown',...base,missingObjects:missing,layoutMismatch,ftsMismatch};
  } catch(error) {return{classification:/integrity|foreign-key/u.test(error.message)?'corrupt':'unreadable',path,exists:true,error:String(error.message??error)};}
  finally{db?.close();}
}

function quoteIdentifier(value){return '"'+String(value).replaceAll('"','""')+'"';}
/** Schema-only inspection: no record selection, file creation, or writable connection. */
export function inspectDatabaseSchema(databasePath) {
  const path=resolve(databasePath);if(!existsSync(path))return{ok:false,readOnly:true,exists:false,error:'database file does not exist'};let db;let transaction=false;
  try {
    if(!statSync(path).isFile())return{ok:false,readOnly:true,exists:true,error:'database path is not a regular file'};
    db=new DatabaseSync(path,{readOnly:true});db.exec('BEGIN');transaction=true;
    const schemaVersion=db.prepare('PRAGMA user_version').get().user_version;const applicationId=db.prepare('PRAGMA application_id').get().application_id;
    const objects=db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE type IN ('table','index','view','trigger') AND name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
    const tables=objects.filter(object=>object.type==='table').map(table=>{
      const quotedTable=quoteIdentifier(table.name);
      const columns=db.prepare('PRAGMA table_xinfo('+quotedTable+')').all().map(column=>({cid:column.cid,name:column.name,type:column.type,notNull:Boolean(column.notnull),defaultValue:column.dflt_value,primaryKey:column.pk,hidden:column.hidden}));
      const indexes=db.prepare('PRAGMA index_list('+quotedTable+')').all().map(index=>({name:index.name,unique:Boolean(index.unique),origin:index.origin,partial:Boolean(index.partial),columns:db.prepare('PRAGMA index_info('+quoteIdentifier(index.name)+')').all().map(column=>({sequence:column.seqno,columnId:column.cid,name:column.name}))}));
      const foreignKeys=db.prepare('PRAGMA foreign_key_list('+quotedTable+')').all().map(key=>({id:key.id,sequence:key.seq,table:key.table,from:key.from,to:key.to,onUpdate:key.on_update,onDelete:key.on_delete,match:key.match}));
      return{name:table.name,sql:table.sql,columns,indexes,foreignKeys};
    });
    db.exec('COMMIT');transaction=false;
    return{ok:true,readOnly:true,exists:true,applicationId,schemaVersion,objects:objects.map(object=>({type:object.type,name:object.name,tableName:object.tbl_name,sql:object.sql})),tables};
  }catch(error){if(transaction){try{db?.exec('ROLLBACK');}catch{}}return{ok:false,readOnly:true,exists:true,error:String(error.message??error)};}
  finally{db?.close();}
}

export async function createConsistentBackup(sourcePath,destinationPath) {
  const source=resolve(sourcePath);const destination=resolve(destinationPath);
  if(source===destination)throw new TypeError('Backup destination must differ from the source database.');
  if(!existsSync(source)||!statSync(source).isFile())throw new TypeError('Source database must be an existing regular file.');
  if(lstatSync(destination,{throwIfNoEntry:false})!==undefined)throw new TypeError('Backup destination already exists; refusing to overwrite it.');
  const directory=dirname(destination);if(!existsSync(directory)||!statSync(directory).isDirectory())throw new TypeError('Backup destination directory must already exist.');
  const temporary=resolve(directory,'.'+basename(destination)+'.'+randomUUID()+'.tmp');let sourceDb;let created=false;
  try {
    const fd=openSync(temporary,'wx',0o600);closeSync(fd);created=true;sourceDb=new DatabaseSync(source,{readOnly:true});
    await backup(sourceDb,temporary);sourceDb.close();sourceDb=undefined;
    const check=new DatabaseSync(temporary,{readOnly:true});try{checkIntegrity(check,true);}finally{check.close();}
    const digest=createHash('sha256');for await(const chunk of createReadStream(temporary))digest.update(chunk);const sha256=digest.digest('hex');
    // Recheck directory entries after async work; Windows exclusive open can follow dangling links.
    if(lstatSync(destination,{throwIfNoEntry:false})!==undefined)throw new TypeError('Backup destination already exists; refusing to overwrite it.');
    const destinationFd=openSync(destination,'wx',0o600);let writtenAll=false;let copied=false;let bytes=0;
    try{
      for await(const chunk of createReadStream(temporary)){
        for(let offset=0;offset<chunk.length;){
          const written=writeSync(destinationFd,chunk,offset,chunk.length-offset);
          if(written===0)throw new Error('Backup copy made no progress.');
          offset+=written;bytes+=written;
        }
      }
      writtenAll=true;
    }finally{
      try{closeSync(destinationFd);copied=writtenAll;}
      finally{if(!copied)unlinkSync(destination);}
    }
    return{source,destination,bytes,sha256,consistent:true};
  }catch(error){if(error?.code==='EEXIST')throw new TypeError('Backup destination already exists; refusing to overwrite it.');throw error;}
  finally{
    try{sourceDb?.close();}
    finally{
      // Read-only validation of a WAL-mode backup can still create sidecars.
      // These names belong only to this invocation's exclusive temporary file.
      if(created)for(const path of [temporary,temporary+'-wal',temporary+'-shm'])if(existsSync(path))unlinkSync(path);
    }
  }
}

/** Apply is opt-in. A write reservation spans backup, validation, and the migration transaction. */
export async function migrateV2ToV3(databasePath,{apply=false,backupPath,busyTimeoutMs=1000,onProgress}={}) {
  if(typeof apply!=='boolean')throw new TypeError('apply must be a boolean.');
  if(!Number.isSafeInteger(busyTimeoutMs)||busyTimeoutMs<0||busyTimeoutMs>30000)throw new TypeError('busyTimeoutMs must be between 0 and 30000.');
  if(onProgress!==undefined&&typeof onProgress!=='function')throw new TypeError('onProgress must be a function.');
  const path=resolve(databasePath);if(!existsSync(path)||!statSync(path).isFile())throw new TypeError('Migration source must be an existing regular file.');
  if(SCHEMA_VERSION!==3)throw new TypeError('This runtime does not provide the v3 migration target.');
  let db;let transaction=false;
  try {
    db=new DatabaseSync(path,{readOnly:!apply});db.exec('PRAGMA busy_timeout='+busyTimeoutMs);db.exec(apply?'BEGIN IMMEDIATE':'BEGIN');transaction=true;
    const before=inspectLegacy(db);const summary={fromSchemaVersion:2,toSchemaVersion:3,counts:before.counts,fingerprint:before.fingerprint,requiresWriterFreeze:true};
    if(!apply){db.exec('COMMIT');transaction=false;return{ok:true,applied:false,dryRun:true,readOnly:true,requiresBackup:true,...summary};}
    if(typeof backupPath!=='string'||!backupPath.trim())throw new TypeError('An explicit backupPath is required to apply migration.');
    onProgress?.({phase:'validated',...summary});
    const backupResult=await createConsistentBackup(path,backupPath);
    const backupDb=new DatabaseSync(backupResult.destination,{readOnly:true});try{if(inspectLegacy(backupDb).fingerprint!==before.fingerprint)throw new TypeError('Backup does not match the locked source snapshot.');}finally{backupDb.close();}
    onProgress?.({phase:'backed_up',backup:backupResult,...summary});
    const additions=["lifecycle TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('active','superseded','retired'))",'verified_at TEXT','review_due_at TEXT',"kind TEXT NOT NULL DEFAULT 'fact'","sources TEXT NOT NULL DEFAULT '[]'"];
    for(const table of ['memories','revisions'])for(const addition of additions)db.exec('ALTER TABLE '+table+' ADD COLUMN '+addition);
    const sourcesFor=(id,revision,content)=>JSON.stringify([{type:'legacy_memory_revision',ref:'memory:'+id+'@'+revision,memoryId:id,revision,hash:hash(content)}]);
    const memoryUpdate=db.prepare('UPDATE memories SET lifecycle=?,sources=? WHERE id=?');
    for(const row of before.snapshot.memories)memoryUpdate.run(row.deleted_at===null?'active':'retired',sourcesFor(row.id,row.revision,row.content),row.id);
    const revisionUpdate=db.prepare('UPDATE revisions SET lifecycle=?,sources=? WHERE memory_id=? AND revision=?');
    for(const row of before.snapshot.revisions)revisionUpdate.run(row.deleted?'retired':'active',sourcesFor(row.memory_id,row.revision,row.content),row.memory_id,row.revision);
    db.exec(MAINTENANCE_BATCHES_SQL);
    for(const sql of SCHEMA_SQL)if(/^CREATE (?:UNIQUE )?INDEX /u.test(sql)&&!db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(sqlName(sql)))db.exec(sql);
    if(!layoutMatches(db,v3Columns))throw new TypeError('Migrated column layout does not match v3.');
    if(hash(JSON.stringify(legacySnapshot(db)))!==before.fingerprint)throw new TypeError('Migration changed legacy memory or history fields.');
    checkIntegrity(db,true);db.exec('PRAGMA user_version=3');onProgress?.({phase:'migrated',...summary});
    db.exec('COMMIT');transaction=false;
    return{ok:true,applied:true,dryRun:false,readOnly:false,backup:backupResult,...summary};
  }catch(error){if(transaction){try{db?.exec('ROLLBACK');}catch{}}throw error;}
  finally{db?.close();}
}
