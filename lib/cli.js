import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryStore, SCHEMA_VERSION, APPLICATION_ID } from './store.js';
import { classifyDatabase } from './migration.js';

const optionDefinitions={
  list:new Set(['scope','tag','stale','pinned','tier','limit']),
  search:new Set(['query','limit']),
  show:new Set(['id']),
  edit:new Set(['id','text','expected-revision']),
  tag:new Set(['id','tags','expected-revision']),
  pin:new Set(['id','pinned','expected-revision']),
  merge:new Set(['target-id','source-ids','expected-revision','expected-source-revisions']),
  confirm:new Set(['id','expected-revision']),
  forget:new Set(['id','expected-revision']),
  doctor:new Set([]),
  export:new Set(['file']),
  import:new Set(['file']),
};

function fail(message){throw new TypeError(message);}
function positiveInt(value,name){if(!/^[1-9]\d*$/.test(value))fail(name+' must be a positive integer.');const number=Number(value);if(!Number.isSafeInteger(number))fail(name+' is out of range.');return number;}
function booleanValue(value,name){if(value==='true')return true;if(value==='false')return false;fail(name+' must be true or false.');}
function required(options,name){if(options[name]===undefined)fail('--'+name+' is required.');return options[name];}
function parseOptions(args,allowed){const result={};for(let i=0;i<args.length;i++){const token=args[i];if(!token.startsWith('--'))fail('Unexpected positional argument: '+token);const name=token.slice(2);if(!allowed.has(name))fail('Unknown option: '+token);if(result[name]!==undefined&&name!=='tag')fail('Option may only be provided once: '+token);const value=args[++i];if(value===undefined||value.startsWith('--'))fail('Option requires a value: '+token);if(name==='tag'){(result.tag??=[]).push(value);}else result[name]=value;}return result;}

export function parseCliArguments(argv){
  const args=[...argv];let databasePath;
  for(let i=0;i<args.length;){if(args[i]==='--db'){if(databasePath!==undefined)fail('--db may only be provided once.');databasePath=args[i+1];if(!databasePath||databasePath.startsWith('--'))fail('--db requires a path.');args.splice(i,2);continue;}if(args[i].startsWith('--db=')){if(databasePath!==undefined)fail('--db may only be provided once.');databasePath=args[i].slice(5);if(!databasePath)fail('--db requires a path.');args.splice(i,1);continue;}i++;}
  const command=args.shift();if(!command||!optionDefinitions[command])fail('Unknown command. Expected one of: '+Object.keys(optionDefinitions).join(', ')+'.');if(!databasePath)fail('Provide an explicit database path with --db; implicit database access is disabled.');
  return{databasePath:resolve(databasePath),command,options:parseOptions(args,optionDefinitions[command])};
}

function parseTags(value){if(value==='')return[];return value.split(',').map(tag=>tag.trim());}
function doctor(databasePath){
  const path=resolve(databasePath);if(!existsSync(path))return{ok:false,readOnly:true,path,exists:false,classification:'missing',findings:['database file does not exist']};
  let db;
  try{
    db=new DatabaseSync(path,{readOnly:true});
    const version=db.prepare('PRAGMA user_version').get().user_version;const applicationId=db.prepare('PRAGMA application_id').get().application_id;
    const names=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view','trigger') AND name NOT LIKE 'sqlite_%'").all().map(row=>row.name));
    const quickCheck=db.prepare('PRAGMA quick_check').all().map(row=>Object.values(row)[0]);
    const requiredObjects=['memories','revisions','memory_fts','memories_fts_insert','memories_fts_delete','memories_fts_update'];
    const missing=requiredObjects.filter(name=>!names.has(name));const findings=[];
    const expected={memories:['id:INTEGER:1','title:TEXT:0','content:TEXT:0','tier:TEXT:0','revision:INTEGER:0','created_at:TEXT:0','updated_at:TEXT:0','deleted_at:TEXT:0','tags:TEXT:0','scope:TEXT:0','pinned:INTEGER:0','last_confirmed_at:TEXT:0'],revisions:['memory_id:INTEGER:1','revision:INTEGER:2','title:TEXT:0','content:TEXT:0','tier:TEXT:0','deleted:INTEGER:0','changed_at:TEXT:0','tags:TEXT:0','scope:TEXT:0','pinned:INTEGER:0','last_confirmed_at:TEXT:0']};
    const badLayouts=Object.entries(expected).filter(([table,columns])=>names.has(table)&&JSON.stringify(db.prepare('PRAGMA table_info('+table+')').all().map(column=>column.name+':'+String(column.type).toUpperCase()+':'+column.pk))!==JSON.stringify(columns)).map(([table])=>table);
    const ftsSql=db.prepare("SELECT sql FROM sqlite_master WHERE name='memory_fts'").get()?.sql??'';const badFts=names.has('memory_fts')&&!ftsSql.includes("tokenize='trigram'");
    if(applicationId!==APPLICATION_ID)findings.push('application identifier is not recognized');
    if(version!==SCHEMA_VERSION)findings.push('schema version '+version+' requires explicit classification or migration');
    if(missing.length)findings.push('required objects missing: '+missing.join(', '));
    if(badLayouts.length)findings.push('table layout mismatch: '+badLayouts.join(', '));
    if(badFts)findings.push('full-text index configuration does not match');
    if(quickCheck.some(result=>result!=='ok'))findings.push('SQLite quick_check reported corruption');
    const compatible=applicationId===APPLICATION_ID&&version===SCHEMA_VERSION&&missing.length===0&&badLayouts.length===0&&!badFts&&quickCheck.length>0&&quickCheck.every(result=>result==='ok');
    const counts=compatible?{active:db.prepare('SELECT count(*) AS count FROM memories WHERE deleted_at IS NULL').get().count,retired:db.prepare('SELECT count(*) AS count FROM memories WHERE deleted_at IS NOT NULL').get().count,revisions:db.prepare('SELECT count(*) AS count FROM revisions').get().count}:undefined;
    return{ok:compatible,readOnly:true,path,exists:true,classification:classifyDatabase(path).classification,applicationId,schemaVersion:version,missingObjects:missing,quickCheck,...(counts?{counts}:{}),findings};
  }catch(error){return{ok:false,readOnly:true,path,exists:true,findings:['database could not be inspected: '+String(error.message??error)]};}
  finally{db?.close();}
}
function print(stream,value){stream.write(JSON.stringify(value)+'\n');}

export function executeCli(invocation,{stdout=process.stdout,stderr=process.stderr,storeFactory=(path)=>new MemoryStore(path)}={}){
  let parsed;let store;
  try{
    parsed=typeof invocation==='object'&&invocation.command?invocation:parseCliArguments(invocation);
    const{databasePath,command,options}=parsed;
    if(command==='doctor'){const result=doctor(databasePath);print(stdout,result);return result.ok?0:1;}
    if(!existsSync(databasePath))fail('Database does not exist; refusing to create it implicitly.');
    if(command==='export'){
      const file=resolve(required(options,'file'));store=storeFactory(databasePath);const snapshot=store.exportData();let fd;let created=false;
      try{fd=openSync(file,'wx',0o600);created=true;writeFileSync(fd,JSON.stringify(snapshot,null,2)+'\n');closeSync(fd);fd=undefined;}catch(error){if(fd!==undefined){try{closeSync(fd);}catch{}fd=undefined;}if(created&&existsSync(file))unlinkSync(file);if(error?.code==='EEXIST')fail('Export destination already exists; refusing to overwrite it.');throw error;}
      print(stdout,{exported:true,file,memoryCount:snapshot.memories.length,revisionCount:snapshot.revisions.length});return 0;
    }
    store=storeFactory(databasePath);
    const o=options;let result;
    switch(command){
      case'list':result=store.list({scope:o.scope,tags:o.tag?.flatMap(parseTags),stale:o.stale===undefined?undefined:booleanValue(o.stale,'--stale'),pinned:o.pinned===undefined?undefined:booleanValue(o.pinned,'--pinned'),tier:o.tier,limit:o.limit===undefined?100:positiveInt(o.limit,'--limit')});break;
      case'search':result=store.search(required(o,'query'),o.limit===undefined?10:positiveInt(o.limit,'--limit'));break;
      case'show':result=store.get(positiveInt(required(o,'id'),'--id'));if(result===null)fail('No active memory exists with id '+o.id+'.');break;
      case'edit':result=store.update(positiveInt(required(o,'id'),'--id'),{content:required(o,'text')},positiveInt(required(o,'expected-revision'),'--expected-revision'));break;
      case'tag':result=store.update(positiveInt(required(o,'id'),'--id'),{tags:parseTags(required(o,'tags'))},positiveInt(required(o,'expected-revision'),'--expected-revision'));break;
      case'pin':result=store.update(positiveInt(required(o,'id'),'--id'),{pinned:booleanValue(required(o,'pinned'),'--pinned')},positiveInt(required(o,'expected-revision'),'--expected-revision'));break;
      case'merge':result=store.merge(positiveInt(required(o,'target-id'),'--target-id'),required(o,'source-ids').split(',').map((value)=>positiveInt(value.trim(),'source id')),{expectedRevision:positiveInt(required(o,'expected-revision'),'--expected-revision'),expectedSourceRevisions:JSON.parse(required(o,'expected-source-revisions'))});break;
      case'confirm':{const id=required(o,'id');result=id==='*'?store.confirmAll():store.confirm(positiveInt(id,'--id'),o['expected-revision']===undefined?undefined:positiveInt(o['expected-revision'],'--expected-revision'));break;}
      case'forget':result=store.forget(positiveInt(required(o,'id'),'--id'),o['expected-revision']===undefined?undefined:positiveInt(o['expected-revision'],'--expected-revision'));break;
      case'import':{const file=resolve(required(o,'file'));const snapshot=JSON.parse(readFileSync(file,'utf8'));result=store.importData(snapshot);break;}
      default:fail('Unsupported command: '+command+'.');
    }
    print(stdout,result);return 0;
  }catch(error){print(stderr,{error:{name:error?.name??'Error',message:String(error?.message??error)}});return 1;}
  finally{store?.close();}
}

export function runDoctor(databasePath){return doctor(databasePath);}
