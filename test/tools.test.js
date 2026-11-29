import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryStore } from '../lib/store.js';
import { registerMemoryTools } from '../lib/tools.js';

test('registers bounded DSH tools and routes calls through the store',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'dsh-ltm-tools-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const store=new MemoryStore(join(dir,'memory.sqlite'));
  const definitions=new Map();const ctx={tools:{register(definition){definitions.set(definition.name,definition);return()=>definitions.delete(definition.name);}}};
  const dispose=registerMemoryTools(ctx,store,definition=>definition);
  assert.deepEqual([...definitions.keys()],['ltm_search','ltm_read','ltm_save','ltm_delete','ltm_history']);
  const exec={signal:new AbortController().signal};
  const created=JSON.parse(await definitions.get('ltm_save').execute({title:'接口偏好',content:'用简体中文说明代码改动。',tier:'core'},exec));
  assert.equal(created.revision,1);
  const found=JSON.parse(await definitions.get('ltm_search').execute({query:'简体中文'},exec));assert.equal(found[0].id,created.id);assert.equal(found[0].content,undefined);
  const read=JSON.parse(await definitions.get('ltm_read').execute({id:created.id},exec));assert.equal(read.content,'用简体中文说明代码改动。');
  const revision=JSON.parse(await definitions.get('ltm_history').execute({id:created.id},exec));assert.equal(revision[0].revision,1);
  const removed=JSON.parse(await definitions.get('ltm_delete').execute({id:created.id,expectedRevision:1},exec));assert.equal(removed.deleted,true);
  assert.equal(definitions.size,5);for(const disposeTool of dispose.reverse())disposeTool();assert.equal(definitions.size,0);store.close();
});

test('honors tool-call cancellation before local work',async()=>{
  const ctx={tools:{register(definition){ctx.definition=definition;return()=>{};}}};const store={search(){throw Error('must not run');},get(){},save(){},delete(){},history(){}};
  registerMemoryTools(ctx,store,definition=>definition);const controller=new AbortController();controller.abort();
  await assert.rejects(ctx.definition.execute({query:'x'}, {signal:controller.signal}),/cancelled/);
});