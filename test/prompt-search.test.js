import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryStore } from '../lib/store.js';

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ltm-prompt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MemoryStore(join(dir, 'memory.sqlite'), options);
  t.after(() => store.close());
  return { dir, store };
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
  const { dir, store } = fixture(t, { promptTokenizer: value => Array.from(value).length });
  store.save({ title: '受限提示', content: 'SECRET ' + '长'.repeat(500) });
  const result = store.promptResult({ itemLimit: 1, charLimit: 2000, tokenLimit: 320, escapeSequences: ['SECRET'] });
  const prompt = result.text;
  assert.ok(result.characters <= 2000);
  assert.ok(result.tokens <= 320);
  assert.equal(result.characters, Array.from(prompt).length);
  assert.equal(result.tokens, Array.from(prompt).length);
  assert.equal(result.tokenCountMode, 'tokenizer');
  assert.equal(result.includedIds.length, 1);
  assert.deepEqual(result.truncatedIds, result.includedIds);
  assert.deepEqual(result.omittedIds, []);
  assert.doesNotMatch(prompt, /SECRET/);
  assert.match(prompt, /"truncated":true/);
});

test('loads a tokenizer module during store construction', t => {
  const { dir } = fixture(t);
  const tokenizerPath = join(dir, 'tokenizer.cjs');
  writeFileSync(tokenizerPath, 'module.exports = value => Math.ceil(Array.from(value).length / 8);\n');
  const store = new MemoryStore(join(dir, 'tokenized.sqlite'), { promptTokenizerPath: tokenizerPath });
  t.after(() => store.close());
  store.save({ title: '本地 tokenizer', content: '内容' });
  const prompt = store.promptText({ itemLimit: 1, charLimit: 1000, tokenLimit: 80 });
  assert.ok(prompt.length > 0);
});
