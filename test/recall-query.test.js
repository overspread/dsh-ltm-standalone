import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { expandRecallQueries } from '../lib/recall-query.js';
import { MemoryStore } from '../lib/store.js';

test('recall retains all literal originals before bounded bilingual variants', () => {
  const originals = ['简体中文', '服务端口', '向后兼容', '会话摘要'];
  const result = expandRecallQueries(originals);
  assert.deepEqual(result.slice(0, 4), originals);
  assert.equal(result.length, 12);
  assert.ok(result.includes('Simplified Chinese'));
  assert.ok(result.includes('service port'));
  assert.deepEqual(expandRecallQueries(originals), result);
  assert.equal(new Set(result).size, result.length);
});

test('recall finds known aliases bidirectionally and treats Latin spelling case-insensitively', () => {
  assert.ok(expandRecallQueries(['简中']).includes('简体中文'));
  assert.ok(expandRecallQueries(['SIMPLIFIED CHINESE']).includes('简体中文'));
  assert.ok(expandRecallQueries(['long term memory']).includes('长期记忆'));
  assert.ok(expandRecallQueries(['optimistic locking']).includes('乐观锁'));
});

test('context, negation, scope wording and numbers survive each substitution', () => {
  const original = '禁止项目 A 的服务端口 3080 对外开放，只监听本机';
  const result = expandRecallQueries([original]);
  assert.equal(result.length, 3);
  assert.ok(result.some(query => query.includes('service port')));
  assert.ok(result.some(query => query.includes('loopback only')));
  for (const query of result) {
    assert.ok(query.startsWith('禁止项目 A 的'));
    assert.ok(query.includes('3080 对外开放'));
  }
});

test('specific aliases never turn distinct products or generic words into synonyms', () => {
  const products = ['PostgreSQL 与 MySQL', 'npm 与 pnpm', 'SQLite 与 Redis', 'port support archive'];
  assert.deepEqual(expandRecallQueries(products), products);
  const chatter = ['今天风景不错', '继续按步骤执行', '好的，谢谢', '是否能看一下别的方案'];
  assert.deepEqual(expandRecallQueries(chatter), chatter);
});

test('Latin aliases cannot match inside identifiers, longer words or Unicode words', () => {
  const words = ['prededuplication', 'deduplication2', 'x_deduplication_y', 'éreadonlymode deduplicationé'];
  assert.deepEqual(expandRecallQueries(words), words);
  assert.ok(expandRecallQueries(['(deduplication)']).includes('(去重)'));
});

test('longest overlapping alias wins and no partial Chinese suffix is left behind', () => {
  const result = expandRecallQueries(['去重复']);
  assert.ok(result.includes('deduplication'));
  assert.ok(result.includes('去重'));
  assert.ok(result.every(query => !query.includes('deduplication复') && !query.includes('dedupe复')));
});

test('only short literal substitutions are produced, without whole-sentence semantic guesses', () => {
  const original = '回答请用简体中文，代码里的 identifier 保持原样';
  const result = expandRecallQueries([original]);
  assert.ok(result.includes('回答请用Simplified Chinese，代码里的 identifier 保持原样'));
  assert.ok(result.every(query => query.endsWith('，代码里的 identifier 保持原样')));
  assert.ok(!result.includes('Simplified Chinese'));
  assert.deepEqual(expandRecallQueries(['把上次那个设置改回来']), ['把上次那个设置改回来']);
});

test('input and expansion budgets count Unicode characters and preserve originals at the limit', () => {
  const original = '🧠'.repeat(196) + '简体中文';
  assert.equal(Array.from(original).length, 200);
  const result = expandRecallQueries([original]);
  assert.equal(result[0], original);
  assert.ok(result.every(query => Array.from(query).length <= 200));
  assert.ok(!result.some(query => query.includes('Simplified Chinese')));
  assert.deepEqual(expandRecallQueries(['  简体中文  ', '简体中文']), ['简体中文', 'Simplified Chinese', '简中']);
  assert.deepEqual(expandRecallQueries(), []);
  for (const input of [null, {}, 'text', ['a', 'b', 'c', 'd', 'e'], [''], ['  '], [null], ['🧠'.repeat(201)]]) {
    assert.throws(() => expandRecallQueries(input), TypeError);
  }
});

test('literal store retrieval gains a bilingual candidate without changing scope or records', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ltm-recall-'));
  const store = new MemoryStore(join(dir, 'memory.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const wanted = store.writeMemory({ text: 'For technical responses, use Simplified Chinese and retain English code identifiers.', scope: 'project:a' }).record;
  const other = store.writeMemory({ text: 'Another workspace also uses Simplified Chinese.', scope: 'project:b' }).record;
  const unrelated = store.writeMemory({ text: 'The archive directory contains generated release bundles.', scope: 'project:a' }).record;
  assert.equal(store.search('简体中文', 8, undefined, { scope: 'project:a' }).length, 0);
  const ids = new Set(expandRecallQueries(['简体中文']).flatMap(query => store.search(query, 8, undefined, { scope: 'project:a' })).map(hit => hit.id));
  assert.deepEqual([...ids], [wanted.id]);
  assert.ok(!ids.has(other.id));
  assert.ok(!ids.has(unrelated.id));
  assert.equal(store.get(wanted.id).revision, 1);
  assert.equal(store.history(wanted.id).length, 1);
  assert.equal(store.list().length, 3);
});

test('same-language context aliases retrieve a literal candidate while unrelated queries stay empty', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ltm-recall-context-'));
  const store = new MemoryStore(join(dir, 'memory.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const wanted = store.writeMemory({ text: '部署要求：服务只监听本机，端口 3081。', scope: 'project:a' }).record;
  assert.equal(store.search('服务仅监听本机', 8, undefined, { scope: 'project:a' }).length, 0);
  const hits = expandRecallQueries(['服务仅监听本机']).flatMap(query => store.search(query, 8, undefined, { scope: 'project:a' }));
  assert.ok(hits.some(hit => hit.id === wanted.id));
  assert.deepEqual(expandRecallQueries(['今天吃什么']).flatMap(query => store.search(query, 8, undefined, { scope: 'project:a' })), []);
});
