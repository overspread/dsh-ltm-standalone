import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryStore } from './store.js';
import { classifyDatabase, inspectDatabaseSchema, migrateV2ToV3 } from './migration.js';
import { AutomaticMemoryState } from './automatic-state.js';

const optionDefinitions={
  list:new Set(['scope','tag','stale','pinned','tier','lifecycle','limit']), search:new Set(['query','scope','tier','lifecycle','limit']),
  show:new Set(['id']), history:new Set(['id','limit']), edit:new Set(['id','text','expected-revision']), tag:new Set(['id','tags','expected-revision']), pin:new Set(['id','pinned','expected-revision']),
  merge:new Set(['target-id','source-ids','text','expected-revision','expected-source-revisions']), confirm:new Set(['id','expected-revision','sources']), forget:new Set(['id','expected-revision']),
  doctor:new Set([]), schema:new Set([]), export:new Set(['file']), import:new Set(['file']), migrate:new Set(['apply','dry-run','backup']), maintenance:new Set(['plan','apply']),
  status:new Set(['scope','session-id']), pause:new Set(['scope','session-id','level']), resume:new Set(['scope','session-id','level']),
  receipts:new Set(['scope','session-id','limit']), holds:new Set(['scope','session-id','limit']), unresolved:new Set(['scope','session-id','limit']),
  'resolve-receipts':new Set(['scope','receipt-ids','resolution']),
};
const switches=new Set(['apply','dry-run']);
const metadataCommands=new Map([['--help','help'],['-h','help'],['help','help'],['--version','version'],['-v','version'],['version','version']]);
function fail(message){throw new TypeError(message);}
function positiveInt(value,name){if(!/^[1-9]\d*$/u.test(value))fail(name+' must be a positive integer.');const number=Number(value);if(!Number.isSafeInteger(number))fail(name+' is out of range.');return number;}
function booleanValue(value,name){if(value==='true')return true;if(value==='false')return false;fail(name+' must be true or false.');}
function required(options,name){if(options[name]===undefined)fail('--'+name+' is required.');return options[name];}
function parseOptions(args,allowed){
  const result={};for(let i=0;i<args.length;i++){
    const token=args[i];if(!token.startsWith('--'))fail('Unexpected positional argument: '+token);const name=token.slice(2);
    if(!allowed.has(name))fail('Unknown option: '+token);if(result[name]!==undefined&&name!=='tag')fail('Option may only be provided once: '+token);
    if(switches.has(name)){result[name]=true;continue;}
    const value=args[++i];if(value===undefined||value.startsWith('--'))fail('Option requires a value: '+token);
    if(name==='tag')(result.tag??=[]).push(value);else result[name]=value;
  }return result;
}
export function parseCliArguments(argv){
  const args=[...argv];let databasePath;
  for(let i=0;i<args.length;){
    if(args[i]==='--db'){if(databasePath!==undefined)fail('--db may only be provided once.');databasePath=args[i+1];if(!databasePath||databasePath.startsWith('--'))fail('--db requires a path.');args.splice(i,2);continue;}
    if(args[i].startsWith('--db=')){if(databasePath!==undefined)fail('--db may only be provided once.');databasePath=args[i].slice(5);if(!databasePath)fail('--db requires a path.');args.splice(i,1);continue;}i++;
  }
  const first=args.shift();
  const metadata=metadataCommands.get(first);
  if(metadata){
    if(metadata==='help'&&args.length===1&&optionDefinitions[args[0]])return{command:'help',options:{topic:args[0]}};
    if(args.length)fail('Help and version accept no extra options; use <command> --help for command options.');
    return{command:metadata,options:{}};
  }
  const command=first;if(!command||!optionDefinitions[command])fail('Unknown command. Expected one of: '+Object.keys(optionDefinitions).join(', ')+'. Use --help for usage.');
  if(args.length===1&&['--help','-h'].includes(args[0]))return{command:'help',options:{topic:command}};
  if(!databasePath)fail('Provide an explicit database path with --db; implicit database access is disabled.');
  return{databasePath:resolve(databasePath),command,options:parseOptions(args,optionDefinitions[command])};
}
function parseTags(value){return value===''?[]:value.split(',').map(tag=>tag.trim());}
function lifecycleOptions(value){
  if(value===undefined)return{};const lifecycles=value.split(',').map(item=>item.trim());
  if(!lifecycles.length||lifecycles.some(item=>!['active','superseded','retired'].includes(item)))fail('--lifecycle must contain active, superseded, or retired.');
  return{lifecycles:[...new Set(lifecycles)]};
}
function doctor(databasePath){
  const classification=classifyDatabase(databasePath);const path=resolve(databasePath);
  if(!classification.exists)return{ok:false,readOnly:true,path,exists:false,classification:'missing',findings:['database file does not exist']};
  const ok=classification.classification==='development-current';let db;
  try{
    let counts;if(ok){db=new DatabaseSync(path,{readOnly:true});counts={active:db.prepare("SELECT count(*) AS count FROM memories WHERE lifecycle='active' AND deleted_at IS NULL").get().count,retired:db.prepare("SELECT count(*) AS count FROM memories WHERE lifecycle='retired'").get().count,superseded:db.prepare("SELECT count(*) AS count FROM memories WHERE lifecycle='superseded'").get().count,revisions:db.prepare('SELECT count(*) AS count FROM revisions').get().count};}
    return{ok,readOnly:true,...classification,...(counts?{counts}:{}),findings:ok?[]:[classification.error??'database requires explicit classification or migration']};
  }catch(error){return{ok:false,readOnly:true,path,exists:true,findings:['database could not be inspected: '+String(error.message??error)]};}
  finally{db?.close();}
}
function print(stream,value){stream.write(JSON.stringify(value)+'\n');}
function readJson(file){return JSON.parse(readFileSync(resolve(file),'utf8'));}
function metadataText(command,topic){
  const{name,version}=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'));
  if(command==='version')return name+' '+version+'\n';
  const lines=[name+' '+version,'','Usage:','  node cli.js --help','  node cli.js --version','  node cli.js --db <path> <command> [options]','  node cli.js <command> --help',''];
  if(topic){
    lines.push('Command: '+topic,'Options:',...[...optionDefinitions[topic]].map(option=>'  --'+option+(switches.has(option)?'':' <value>')));
    if(!optionDefinitions[topic].size)lines.push('  No command-specific options.');
  }else lines.push('Commands:',...Object.keys(optionDefinitions).map(name=>'  '+name));
  lines.push('','Database commands require an explicit --db path. Help and version never open a database.','Writes require valid arguments and revision guards where applicable. See docs/MAINTENANCE.md.','');
  return lines.join('\n');
}

export async function executeCli(invocation,{stdout=process.stdout,stderr=process.stderr,storeFactory=(path,options)=>new MemoryStore(path,options)}={}){
  let store;
  try{
    const parsed=typeof invocation==='object'&&invocation.command?invocation:parseCliArguments(invocation);
    const{databasePath,command,options:o}=parsed;
    if(command==='help'||command==='version'){stdout.write(metadataText(command,o?.topic));return 0;}
    if(command==='doctor'){const result=doctor(databasePath);print(stdout,result);return result.ok?0:1;}
    if(command==='schema'){const result=inspectDatabaseSchema(databasePath);print(stdout,result);return result.ok?0:1;}
    if(!existsSync(databasePath))fail('Database does not exist; refusing to create it implicitly.');
    if(['status','pause','resume','receipts','holds','unresolved','resolve-receipts'].includes(command)){
      const state=new AutomaticMemoryState(databasePath+'.automatic.sqlite');
      const identity={scope:o.scope??'',sessionId:o['session-id']??''};
      let result;
      if(command==='pause'||command==='resume'){
        const level=required(o,'level');
        if(!['session','project'].includes(level))fail('--level must be session or project.');
        if(level==='project')required(o,'scope');else required(o,'session-id');
        result={...identity,...state.setPaused({...identity,level,paused:command==='pause'})};
      }else if(command==='resolve-receipts')result=state.resolveReceipts({scope:required(o,'scope'),receiptIds:required(o,'receipt-ids').split(',').map(id=>id.trim()),resolution:required(o,'resolution')});
      else if(command==='status')result={readOnly:true,...identity,...state.status(identity)};
      else result={readOnly:true,...identity,kind:command,items:state.list({...identity,kind:command,limit:o.limit===undefined?20:positiveInt(o.limit,'--limit')})};
      print(stdout,result);return 0;
    }
    if(command==='migrate'){
      if(o.apply&&o['dry-run'])fail('--apply and --dry-run cannot be combined.');
      if(!o.apply&&o.backup!==undefined)fail('--backup is only used with explicit --apply.');
      const result=await migrateV2ToV3(databasePath,{apply:o.apply===true,backupPath:o.apply?required(o,'backup'):undefined});print(stdout,result);return 0;
    }
    const readOnly=['list','search','show','history','export'].includes(command)||(command==='maintenance'&&!o.apply);
    // The store's read-only mode does not create files or change journal settings.
    store=storeFactory(databasePath,{readOnly});
    if(command==='export'){
      const file=resolve(required(o,'file'));const snapshot=store.exportData();let fd;let created=false;
      try{fd=openSync(file,'wx',0o600);created=true;writeFileSync(fd,JSON.stringify(snapshot,null,2)+'\n');closeSync(fd);fd=undefined;}
      catch(error){if(fd!==undefined){try{closeSync(fd);}catch{}}if(created&&existsSync(file))unlinkSync(file);if(error?.code==='EEXIST')fail('Export destination already exists; refusing to overwrite it.');throw error;}
      print(stdout,{exported:true,file,memoryCount:snapshot.memories.length,revisionCount:snapshot.revisions.length});return 0;
    }
    let result;
    switch(command){
      case'list':result=store.list({scope:o.scope,tags:o.tag?.flatMap(parseTags),stale:o.stale===undefined?undefined:booleanValue(o.stale,'--stale'),pinned:o.pinned===undefined?undefined:booleanValue(o.pinned,'--pinned'),tier:o.tier,...lifecycleOptions(o.lifecycle),limit:o.limit===undefined?100:positiveInt(o.limit,'--limit')});break;
      case'search':result=store.search(required(o,'query'),o.limit===undefined?10:positiveInt(o.limit,'--limit'),o.tier,{...(o.scope===undefined?{}:{scopes:[o.scope]}),...lifecycleOptions(o.lifecycle)});break;
      case'show':result=store.get(positiveInt(required(o,'id'),'--id'));if(result===null)fail('No active memory exists with id '+o.id+'.');break;
      case'history':result=store.history(positiveInt(required(o,'id'),'--id'),o.limit===undefined?5:positiveInt(o.limit,'--limit'));break;
      case'edit':result=store.update(positiveInt(required(o,'id'),'--id'),{content:required(o,'text')},positiveInt(required(o,'expected-revision'),'--expected-revision'));break;
      case'tag':result=store.update(positiveInt(required(o,'id'),'--id'),{tags:parseTags(required(o,'tags'))},positiveInt(required(o,'expected-revision'),'--expected-revision'));break;
      case'pin':result=store.update(positiveInt(required(o,'id'),'--id'),{pinned:booleanValue(required(o,'pinned'),'--pinned')},positiveInt(required(o,'expected-revision'),'--expected-revision'));break;
      case'merge':result=store.merge(positiveInt(required(o,'target-id'),'--target-id'),required(o,'source-ids').split(',').map(value=>positiveInt(value.trim(),'source id')),{text:o.text,expectedRevision:positiveInt(required(o,'expected-revision'),'--expected-revision'),expectedSourceRevisions:JSON.parse(required(o,'expected-source-revisions'))});break;
      case'confirm':{
        const id=required(o,'id');if(id==='*')fail('Bulk confirmation is disabled; confirm one fact with evidence and its expected revision.');
        result=store.confirm(positiveInt(id,'--id'),positiveInt(required(o,'expected-revision'),'--expected-revision'),{sources:JSON.parse(required(o,'sources'))});break;
      }
      case'forget':result=store.forget(positiveInt(required(o,'id'),'--id'),positiveInt(required(o,'expected-revision'),'--expected-revision'));break;
      case'import':result=store.importData(readJson(required(o,'file')));break;
      case'maintenance':{const plan=readJson(required(o,'plan'));result=o.apply?store.applyMaintenance(plan):store.previewMaintenance(plan);break;}
      default:fail('Unsupported command: '+command+'.');
    }
    print(stdout,result);return 0;
  }catch(error){print(stderr,{error:{name:error?.name??'Error',message:String(error?.message??error)}});return 1;}
  finally{store?.close();}
}
export function runDoctor(databasePath){return doctor(databasePath);}
