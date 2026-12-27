import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryStore } from '../lib/store.js';

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ltm-prompt-'));
  const stores = [];
  t.after(() => {
    for (const store of stores.reverse()) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const openStore = (name, storeOptions = {}) => {
    const store = new MemoryStore(join(dir, name), storeOptions);
    stores.push(store);
    return store;
  };
  const store = openStore('memory.sqlite', options);
  return { dir, store, openStore };
}

test('reranks exact CJK and phrase matches with the hybrid search score', t => {
  const { store } = fixture(t);
  const broad = store.save({ title: '部分匹配', content: 'alpha beta gamma delta and other context' });
  const exact = store.save({ title: '精确匹配', content: 'alpha beta alpha beta' });
  const results = store.search('alpha beta', 2);
  assert.equal(results.length, 2);
  assert.equal(results[0].id, exact.id);
  assert.notEqual(results[0].id, broad.id);
});

test('enforces a local tokenizer budget and applies escape sequences', t => {
  const { store } = fixture(t, { promptTokenizer: value => Array.from(value).length });
  const large=store.save({ title: '受限提示', content: 'SECRET ' + '长'.repeat(500),tier:'core' });
  const small=store.save({ title:'短约束',content:'SECRET 必须保留条件与例外。',tier:'core' });
  const result = store.promptResult({ itemLimit: 1, charLimit: 2000, tokenLimit: 320, escapeSequences: ['SECRET'] });
  const prompt = result.text;
  assert.ok(result.characters <= 2000);
  assert.ok(result.tokens <= 320);
  assert.equal(result.characters, Array.from(prompt).length);
  assert.equal(result.tokens, Array.from(prompt).length);
  assert.equal(result.tokenCountMode, 'tokenizer');
  assert.equal(result.includedIds.length, 1);
  assert.deepEqual(result.includedIds,[small.id]);
  assert.deepEqual(result.truncatedIds, []);
  assert.deepEqual(result.omittedIds, [large.id]);
  assert.doesNotMatch(prompt, /SECRET/);
  assert.match(prompt,/必须保留条件与例外/);
  assert.doesNotMatch(prompt, /"truncated":true/);
});

test('loads a tokenizer module during store construction', t => {
  const { dir, openStore } = fixture(t);
  const tokenizerPath = join(dir, 'tokenizer.cjs');
  writeFileSync(tokenizerPath, 'module.exports = value => Math.ceil(Array.from(value).length / 8);\n');
  const store = openStore('tokenized.sqlite', { promptTokenizerPath: tokenizerPath });
  store.save({ title: '本地 tokenizer', content: '内容',tier:'core' });
  const prompt = store.promptText({ itemLimit: 1, charLimit: 1000, tokenLimit: 80 });
  assert.ok(prompt.length > 0);
});

test('scope and tier filtering happen before the 200-candidate cutoff',t=>{
  const {store}=fixture(t);const wanted=store.save({content:'sharedphrase desired project record',scope:'project:wanted',tier:'archive'});
  for(let i=0;i<205;i++)store.writeMemory({text:'sharedphrase unrelated project '+i,scope:'project:other',tier:'core',force:true});
  assert.equal(store.search('sharedphrase',8,undefined,{scopes:['project:wanted']})[0].id,wanted.id);
  assert.equal(store.search('sharedphrase',8,'archive')[0].id,wanted.id);
  assert.deepEqual(store.search('sharedphrase',8,undefined,{scopes:[]}),[]);
});

test('inactive entries are absent by default and explicit historical filters expose them',t=>{
  const {store}=fixture(t);const retired=store.save({content:'retired reference evidence',tier:'core'}),superseded=store.save({content:'superseded older context',tier:'core'});
  store.forget(retired.id,1);store.update(superseded.id,{lifecycle:'superseded'},1);
  assert.equal(store.list().length,0);assert.equal(store.listPage().records.length,0);assert.equal(store.promptText(),'');
  assert.equal(store.list({lifecycle:'retired'})[0].id,retired.id);assert.equal(store.search('retired',8,undefined,{lifecycle:'retired'})[0].id,retired.id);
  assert.equal(store.listPage({includeInactive:true}).records.length,2);assert.equal(store.get(superseded.id).lifecycle,'superseded');
});

test('prompt text skips oversized notes, stops at the item limit and agrees with full diagnostics', t => {
  const { store } = fixture(t);
  const at = '2026-01-01T00:00:00.000Z';
  const expired = store.save({ content: 'expired entry', tier: 'core', validUntil: at });
  const last = store.save({ content: 'last entry', tier: 'core' });
  const first = store.save({ content: '中文 🚀', tier: 'core', validFrom: at });
  const large = store.save({ content: '字'.repeat(900), tier: 'core', pinned: true });
  const options = { itemLimit: 1, charLimit: 500, at: Date.parse(at) };
  const result = store.promptResult(options);
  assert.deepEqual(result.includedIds, [first.id]);
  assert.deepEqual(result.omittedIds, [large.id, last.id]);
  assert.equal(result.tokens, result.text.length);
  assert.equal(result.characters, Array.from(result.text).length);
  assert.equal(store.promptText(options), result.text);
  assert.equal(store.promptText({ ...options, tokenLimit: result.tokens - 1 }), store.promptResult({ ...options, tokenLimit: result.tokens - 1 }).text);
  assert.doesNotThrow(() => store.forget(expired.id, 1));
});

test('prompt iteration releases the database on tokenizer failure and avoids unused token counts', t => {
  const { store } = fixture(t, { promptTokenizer() { throw new Error('tokenizer unavailable'); } });
  store.save({ content: 'first core fact', tier: 'core' });
  assert.throws(() => store.promptText({ tokenLimit: 500 }), /tokenizer unavailable/);
  assert.doesNotThrow(() => store.save({ content: 'second core fact', tier: 'core' }));
  assert.match(store.promptText({ itemLimit: 1 }), /second core fact/);
  assert.throws(() => store.promptResult(), /tokenizer unavailable/);
});
