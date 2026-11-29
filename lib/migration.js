import { constants, copyFileSync, existsSync, openSync, closeSync, unlinkSync, statSync, createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, basename, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { APPLICATION_ID, SCHEMA_VERSION } from './store.js';

const expectedColumns={
  memories:['id:INTEGER:1','title:TEXT:0','content:TEXT:0','tier:TEXT:0','revision:INTEGER:0','created_at:TEXT:0','updated_at:TEXT:0','deleted_at:TEXT:0','tags:TEXT:0','scope:TEXT:0','pinned:INTEGER:0','last_confirmed_at:TEXT:0'],
  revisions:['memory_id:INTEGER:1','revision:INTEGER:2','title:TEXT:0','content:TEXT:0','tier:TEXT:0','deleted:INTEGER:0','changed_at:TEXT:0','tags:TEXT:0','scope:TEXT:0','pinned:INTEGER:0','last_confirmed_at:TEXT:0'],
};
const requiredObjects=['memories','revisions','memory_fts','memories_fts_insert','memories_fts_delete','memories_fts_update'];
const columnsFor=(db,table)=>db.prepare('PRAGMA table_info('+table+')').all().map(column=>column.name+':'+String(column.type).toUpperCase()+':'+column.pk);

export function classifyDatabase(databasePath){
  const path=resolve(databasePath);
  if(!existsSync(path))return{classification:'missing',path,exists:false};
  let db;
  try{
    const info=statSync(path);if(!info.isFile())return{classification:'not-file',path,exists:true};
    db=new DatabaseSync(path,{readOnly:true});
    const version=db.prepare('PRAGMA user_version').get().user_version;const applicationId=db.prepare('PRAGMA application_id').get().application_id;
    const objects=db.prepare("SELECT type,name,sql FROM sqlite_master WHERE type IN ('table','view','trigger') AND name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
    const quickCheck=db.prepare('PRAGMA quick_check').all().map(row=>Object.values(row)[0]);const names=new Set(objects.map(item=>item.name));
    if(quickCheck.some(result=>result!=='ok'))return{classification:'corrupt',path,exists:true,applicationId,schemaVersion:version,quickCheck};
    if(version===0&&applicationId===0&&objects.length===0)return{classification:'empty',path,exists:true,applicationId,schemaVersion:version,quickCheck};
    const missing=requiredObjects.filter(name=>!names.has(name));
    const layoutMismatch=Object.entries(expectedColumns).some(([table,columns])=>names.has(table)&&JSON.stringify(columnsFor(db,table))!==JSON.stringify(columns));
    const ftsSql=objects.find(item=>item.name==='memory_fts')?.sql??'';const ftsMismatch=names.has('memory_fts')&&!ftsSql.includes("tokenize='trigram'");
    const current=applicationId===APPLICATION_ID&&version===SCHEMA_VERSION&&missing.length===0&&!layoutMismatch&&!ftsMismatch;
    if(current)return{classification:'development-current',path,exists:true,applicationId,schemaVersion:version,quickCheck,requiredObjects:missing};
    if(version>=1&&version<=3&&applicationId===APPLICATION_ID)return{classification:'versioned-unverified',path,exists:true,applicationId,schemaVersion:version,quickCheck,missingObjects:missing,layoutMismatch,ftsMismatch,reason:'Version metadata alone is not sufficient to identify a legacy migration layout.'};
    if(version>SCHEMA_VERSION)return{classification:'future',path,exists:true,applicationId,schemaVersion:version,quickCheck,missingObjects:missing};
    if(version===0)return{classification:'unversioned-data',path,exists:true,applicationId,schemaVersion:version,quickCheck,objectNames:objects.map(item=>item.name)};
    return{classification:'unknown',path,exists:true,applicationId,schemaVersion:version,quickCheck,missingObjects:missing,layoutMismatch,ftsMismatch};
  }catch(error){return{classification:'unreadable',path,exists:true,error:String(error.message??error)};}
  finally{db?.close();}
}

export async function createConsistentBackup(sourcePath,destinationPath){
  const source=resolve(sourcePath);const destination=resolve(destinationPath);
  if(source===destination)throw new TypeError('Backup destination must differ from the source database.');
  if(!existsSync(source)||!statSync(source).isFile())throw new TypeError('Source database must be an existing regular file.');
  if(existsSync(destination))throw new TypeError('Backup destination already exists; refusing to overwrite it.');
  const directory=dirname(destination);if(!existsSync(directory)||!statSync(directory).isDirectory())throw new TypeError('Backup destination directory must already exist.');
  const temporary=resolve(directory,'.'+basename(destination)+'.'+randomUUID()+'.tmp');let sourceDb;let created=false;
  try{
    const fd=openSync(temporary,'wx',0o600);closeSync(fd);created=true;
    sourceDb=new DatabaseSync(source,{readOnly:true});
    await backup(sourceDb,temporary);
    sourceDb.close();sourceDb=undefined;
    const check=new DatabaseSync(temporary,{readOnly:true});
    try{const results=check.prepare('PRAGMA quick_check').all().map(row=>Object.values(row)[0]);if(!results.length||results.some(result=>result!=='ok'))throw new Error('SQLite backup integrity check failed.');}finally{check.close();}
    const hash=createHash('sha256');for await(const chunk of createReadStream(temporary))hash.update(chunk);const sha256=hash.digest('hex');
    copyFileSync(temporary,destination,constants.COPYFILE_EXCL);
    return{source,destination,bytes:statSync(destination).size,sha256,consistent:true};
  }catch(error){if(error?.code==='EEXIST')throw new TypeError('Backup destination already exists; refusing to overwrite it.');throw error;}
  finally{sourceDb?.close();if(created&&existsSync(temporary))unlinkSync(temporary);}
}


