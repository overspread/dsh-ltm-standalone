import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DuplicateMemoryError, hashContent, MaintenanceConflictError, MemoryStore, RevisionConflictError } from '../lib/store.js';

function fixture(t, options={}) {
  const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-maintenance-'));
  const path=join(dir,'memory.sqlite');
  const stores=[];const track=store=>{stores.push(store);return store;};
  t.after(()=>{for(const store of stores.reverse())store.close();rmSync(dir,{recursive:true,force:true});});
  const store=track(new MemoryStore(path,options));
  return {dir,path,store,track};
}
function guard(record,action,extra={}) {
  return {id:record.id,expectedRevision:record.revision,expectedContentHash:hashContent(record.content),action,...extra};
}
function stableSnapshot(store) {
  const {exportedAt,...data}=store.exportData();return data;
}

test('maintenance update/retire/split are atomic, retain provenance and map new IDs',t=>{
  const {store}=fixture(t);
  const updated=store.save({content:'本项目显示紧凑工具栏。',tags:['layout'],scope:'project:a',pinned:true});
  const retired=store.save({content:'继续上次的操作。',scope:'project:a'});
  const split=store.save({content:'本项目记录部署位置，并单独记录备份边界。',tags:['deployment'],scope:'project:a'});
  const plan={batchId:'initial-maintenance',items:[
    guard(updated,'update',{text:'本项目只在桌面端显示紧凑工具栏。',pinned:false}),
    guard(retired,'retire'),
    guard(split,'split',{facts:[{text:'历史部署入口由项目文档提供。'},{text:'旧备份是否可用必须重新核查。'}]}),
  ]};
  const before=stableSnapshot(store),preview=store.previewMaintenance(plan);
  assert.equal(preview.readOnly,true);assert.equal(preview.items.length,3);assert.deepEqual(stableSnapshot(store),before);
  const result=store.applyMaintenance(plan);
  assert.equal(result.items.length,3);assert.equal(result.items[2].createdIds.length,2);
  assert.equal(store.get(updated.id).content,plan.items[0].text);assert.equal(store.get(updated.id).pinned,false);assert.equal(store.get(updated.id).verifiedAt,null);
  assert.equal(store.get(retired.id).lifecycle,'retired');assert.equal(store.get(retired.id).deletedAt,null);
  assert.equal(store.get(split.id).lifecycle,'superseded');
  for(const id of result.items[2].createdIds){const fact=store.get(id);assert.equal(fact.scope,split.scope);assert.deepEqual(fact.tags,['deployment']);assert.equal(fact.verifiedAt,null);assert.equal(fact.sources.some(s=>s.memoryId===split.id&&s.revision===split.revision&&s.hash===hashContent(split.content)),true);}
  assert.equal(store.history(split.id).length,2);assert.equal(store.history(split.id)[1].content,split.content);
  assert.equal(store.list().length,3);assert.equal(store.list({includeInactive:true}).length,5);
});

test('maintenance validates every source CAS and hash before any write',t=>{
  const {store}=fixture(t);const a=store.save({content:'配置路径是项目文档中的入口。'}),b=store.save({content:'原有配色按本次项目决定保留。'});
  const before=stableSnapshot(store);
  const invalidHash={batchId:'bad-hash',items:[guard(a,'update',{text:'新的配置入口写在项目说明中。'}),guard(b,'retire',{expectedContentHash:'0'.repeat(64)})]};
  assert.throws(()=>store.applyMaintenance(invalidHash),MaintenanceConflictError);assert.deepEqual(stableSnapshot(store),before);
  const invalidRevision={batchId:'bad-cas',items:[guard(a,'retire'),guard(b,'retire',{expectedRevision:2})]};
  assert.throws(()=>store.applyMaintenance(invalidRevision),RevisionConflictError);assert.deepEqual(stableSnapshot(store),before);
});

test('runtime failure rolls back earlier changes and all split children',t=>{
  const {store}=fixture(t);const a=store.save({content:'界面操作入口使用原布局。'}),b=store.save({content:'历史部署记录需要整理为两项事实。'});
  const before=stableSnapshot(store);
  const plan={batchId:'must-rollback',items:[guard(a,'update',{text:'界面操作入口仅调整侧栏位置。'}),guard(b,'split',{facts:[{text:'重复的候选事实不可重复建立。'},{text:'重复的候选事实不可重复建立。'}]})]};
  assert.throws(()=>store.applyMaintenance(plan),DuplicateMemoryError);
  assert.deepEqual(stableSnapshot(store),before);assert.equal(store.exportData().maintenanceBatches.length,0);
});

test('batch replay returns identical result without new revisions; changed plan is rejected',t=>{
  const {store}=fixture(t);const record=store.save({content:'一次性任务没有长期事实。'});
  const plan={batchId:'one-application',items:[guard(record,'retire')]};
  const first=store.applyMaintenance(plan),after=stableSnapshot(store);
  assert.deepEqual(store.applyMaintenance(structuredClone(plan)),first);assert.deepEqual(stableSnapshot(store),after);
  assert.equal(store.previewMaintenance(plan).alreadyApplied,true);
  const changed={...plan,items:[{...plan.items[0],action:'update',text:'changed'}]};
  assert.throws(()=>store.applyMaintenance(changed),MaintenanceConflictError);assert.deepEqual(stableSnapshot(store),after);
});

test('exact export/import restores metadata, every revision, and replay protection',t=>{
  const {dir,store,track}=fixture(t);let record=store.save({content:'带来源的历史事实。',sources:[{type:'user',ref:'test:original'}],kind:'constraint',reviewDueAt:'2027-01-01T00:00:00.000Z'});
  record=store.confirm(record.id,record.revision,{sources:[{type:'tool',ref:'test:verified',observedAt:'2026-12-02T00:00:00.000Z'}]});
  const plan={batchId:'restored-batch',items:[guard(record,'update',{text:'新的表达保留重要范围和条件。',sources:[{type:'repository',ref:'test:source'}]})]};
  const result=store.applyMaintenance(plan),snapshot=store.exportData();
  assert.equal(snapshot.formatVersion,2);assert.equal(snapshot.schemaVersion,3);assert.equal(snapshot.maintenanceBatches.length,1);
  const restored=track(new MemoryStore(join(dir,'restored.sqlite')));
  assert.deepEqual(restored.importData(snapshot),{imported:1,revisionCount:3,maintenanceBatchCount:1});
  const {exportedAt,...expected}=snapshot;assert.deepEqual(stableSnapshot(restored),expected);
  assert.deepEqual(restored.applyMaintenance(plan),result);assert.equal(restored.history(record.id).length,3);
  assert.throws(()=>restored.importData(snapshot),/conflicts/);
});

test('precise restore bypasses creation dedupe and does not summarize or reconfirm',t=>{
  const {dir,store,track}=fixture(t);const first=store.writeMemory({text:'完全相同但来源不同的历史原文。',force:true}).record;
  store.writeMemory({text:first.content,force:true,sources:[{type:'user',ref:'test:another-source'}]});
  const snapshot=store.exportData(),restored=track(new MemoryStore(join(dir,'exact.sqlite')));
  restored.importData(snapshot);assert.equal(restored.list().length,2);assert.equal(restored.get(first.id).content,first.content);assert.equal(restored.get(first.id).createdAt,first.createdAt);assert.equal(restored.get(first.id).lastConfirmedAt,first.lastConfirmedAt);assert.equal(restored.get(first.id).verifiedAt,null);
});

test('malformed import metadata and incomplete histories leave the destination unchanged',t=>{
  const {dir,store,track}=fixture(t);store.save({content:'供恢复合同验证的完整记录。'});const snapshot=store.exportData();
  const target=track(new MemoryStore(join(dir,'target.sqlite')));
  for(const mutation of [s=>s.revisions.splice(0,1),s=>s.memories[0].sources.push({type:'memory'}),s=>s.revisions[0].lifecycle='retired',s=>s.memories[0].verifiedAt='not-a-date']){
    const malformed=structuredClone(snapshot);mutation(malformed);assert.throws(()=>target.importData(malformed));assert.equal(target.exportData().memories.length,0);
  }
});

test('read-only preview never creates a database or writes revisions',t=>{
  const {dir,path,store,track}=fixture(t);const record=store.save({content:'只读预览必须保持数据原样。'}),plan={batchId:'readonly-preview',items:[guard(record,'retire')]};
  store.close();const before=readFileSync(path);
  const reader=track(new MemoryStore(path,{readOnly:true}));
  assert.equal(reader.previewMaintenance(plan).items[0].id,record.id);
  assert.throws(()=>reader.applyMaintenance(plan),/read-only/);reader.close();
  assert.deepEqual(readFileSync(path),before);
  // SQLite can create WAL/SHM coordination files even for a read-only reader.
  // Do not use immutable=1: that would hide committed but uncheckpointed WAL data.
  const filesAfterPreview=readdirSync(dir).sort();
  assert.throws(()=>new MemoryStore(join(dir,'missing.sqlite'),{readOnly:true}));assert.deepEqual(readdirSync(dir).sort(),filesAfterPreview);
});

test('read-only preview observes committed WAL data without changing the main database or WAL',t=>{
  const {path,store,track}=fixture(t);const record=store.save({content:'已提交但尚未checkpoint的内容。'}),plan={batchId:'wal-preview',items:[guard(record,'retire')]};
  const dbBefore=readFileSync(path),walBefore=readFileSync(path+'-wal');
  const reader=track(new MemoryStore(path,{readOnly:true}));
  assert.equal(reader.previewMaintenance(plan).items[0].before.content,record.content);reader.close();
  assert.deepEqual(readFileSync(path),dbBefore);assert.deepEqual(readFileSync(path+'-wal'),walBefore);
  assert.equal(store.get(record.id).revision,1);
});

test('review due is a signal and does not remove an active memory',t=>{
  const {store}=fixture(t);const record=store.save({content:'重要约束到期也不能自动当成错误。',tier:'core',reviewDueAt:'2020-01-01T00:00:00.000Z'});
  assert.equal(store.list({stale:true})[0].id,record.id);assert.equal(store.search('重要约束')[0].id,record.id);assert.match(store.promptText(),/重要约束/);
  assert.equal(hashContent(record.content),createHash('sha256').update(record.content,'utf8').digest('hex'));
});

test('all live write paths reject nonexistent, inconsistent, or wrong-hash internal sources',t=>{
  const {store}=fixture(t);const a=store.save({content:'本项目沿用原有主题配色。'}),b=store.save({content:'只有侧栏布局属于本轮改版。'});
  const badSources=[
    {type:'memory',ref:'memory:999@1',memoryId:999,revision:1,hash:'0'.repeat(64)},
    {type:'legacy_memory_revision',ref:'memory:'+a.id+'@1',memoryId:b.id,revision:1},
    {type:'tool',ref:'test:linked-memory',memoryId:a.id,revision:1,hash:'0'.repeat(64)},
    {type:'tool',ref:'test:partial-reference',memoryId:a.id},
    {type:'memory',ref:'unstructured-memory-ref'},
  ];
  const before=stableSnapshot(store);
  for(const source of badSources){
    const sources=[source];
    assert.throws(()=>store.writeMemory({text:'另一条独立的新候选事实。',sources,force:true}));
    assert.throws(()=>store.save({content:'别名创建也必须检查来源。',sources}));
    assert.throws(()=>store.update(a.id,{sources},1));
    assert.throws(()=>store.confirm(a.id,1,{sources}));
    assert.throws(()=>store.merge(a.id,[b.id],{text:a.content+' '+b.content,sources,expectedRevision:1,expectedSourceRevisions:[{id:b.id,revision:1}]}));
    const plan={batchId:'invalid-source',items:[guard(a,'update',{sources})]};
    assert.throws(()=>store.previewMaintenance(plan));assert.throws(()=>store.applyMaintenance(plan));
    assert.deepEqual(stableSnapshot(store),before);
  }
  const valid={type:'memory',ref:'memory:'+a.id+'@1',memoryId:a.id,revision:1,hash:hashContent(a.content)};
  assert.equal(store.save({content:'有真实历史引用的候选事实。',sources:[valid]}).verifiedAt,null);
});

test('restore checks internal provenance against snapshot history rather than an empty destination',t=>{
  const {dir,store,track}=fixture(t);const source=store.save({content:'记录来源的历史原始正文。'});
  const linked=store.save({content:'引用已存修订而不是伪造原会话。',sources:[{type:'memory',ref:'memory:'+source.id+'@1',memoryId:source.id,revision:1,hash:hashContent(source.content)}]});
  const snapshot=store.exportData(),target=track(new MemoryStore(join(dir,'source-checked.sqlite')));
  for(const mutate of [s=>{s.memoryId=999;s.ref='memory:999@1';},s=>{s.hash='0'.repeat(64);},s=>{s.ref='memory:'+source.id+'@999';}]){
    const bad=structuredClone(snapshot);const memory=bad.memories.find(r=>r.id===linked.id),history=bad.revisions.find(r=>r.memoryId===linked.id);
    mutate(memory.sources[0]);history.sources=structuredClone(memory.sources);
    assert.throws(()=>target.importData(bad));assert.equal(target.exportData().memories.length,0);
  }
  assert.equal(target.importData(snapshot).imported,2);assert.deepEqual(target.get(linked.id).sources,linked.sources);
});

test('restore rejects incomplete or forged maintenance replay results atomically',t=>{
  const {dir,store,track}=fixture(t);const a=store.save({content:'保留需要核验的界面约束。'}),b=store.save({content:'记录中的历史部署和备份约束。'}),c=store.save({content:'一次性指令缺少可复用事实。'});
  const plan={batchId:'replay-integrity',items:[guard(a,'update',{text:'界面变更仅限当前项目侧栏。'}),guard(b,'split',{facts:[{text:'历史配置入口按项目文档回查。'},{text:'历史备份状态不能当作当前可用。'}]}),guard(c,'retire')]};
  const result=store.applyMaintenance(plan),snapshot=store.exportData(),target=track(new MemoryStore(join(dir,'batch-checked.sqlite')));
  const mutations=[
    s=>{delete s.maintenanceBatches[0].result.items;},
    s=>{s.maintenanceBatches[0].result.items=[];},
    s=>{s.maintenanceBatches[0].result.items[0].id=999;},
    s=>{s.maintenanceBatches[0].result.items[0].revision=999;},
    s=>{s.maintenanceBatches[0].result.items[0].action='retire';},
    s=>{s.maintenanceBatches[0].result.items[1].createdIds=[999,998];},
    s=>{s.maintenanceBatches[0].result.items[1].createdIds=[result.items[1].createdIds[0],result.items[1].createdIds[0]];},
    s=>{const id=result.items[1].createdIds[0];s.memories.find(r=>r.id===id).sources=[];s.revisions.find(r=>r.memoryId===id&&r.revision===1).sources=[];},
  ];
  for(const mutate of mutations){const bad=structuredClone(snapshot);mutate(bad);assert.throws(()=>target.importData(bad));assert.equal(target.exportData().memories.length,0);assert.equal(target.exportData().maintenanceBatches.length,0);}
  target.importData(snapshot);assert.deepEqual(target.applyMaintenance(plan),result);
});
