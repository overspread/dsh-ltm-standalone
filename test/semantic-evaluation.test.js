import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { memoryCases } from '../evaluation/memory-cases.mjs';
import { evaluateCase, scoreCase, validateCases } from '../scripts/evaluate-memory.mjs';

test('synthetic semantic corpus covers twenty unique cases without claiming a model run', () => {
  const result = validateCases();
  assert.equal(result.cases, 20); assert.equal(result.modelEvaluated, false); assert.ok(result.categories.length >= 10);
  assert.throws(() => validateCases([...memoryCases.slice(0, -1), memoryCases[0]]));
});

test('semantic scoring separates a correct new value from lost conditions and wrong overwrites', () => {
  const example = memoryCases.find(value => value.id === 'partial-port-correction');
  const seed = { id: 1, content: example.seed[0].text, revision: 1, scope: 'project-alpha', lifecycle: 'active' };
  let result = scoreCase(example, [{ ...seed, content: '本项目服务改为 3081。', revision: 2 }], [seed], 1);
  assert.deepEqual(result.missedFacts, []); assert.deepEqual(result.lostConditions, ['port']); assert.equal(result.passed, false);
  result = scoreCase(example, [{ ...seed, content: '本项目服务使用 3081，仅监听 127.0.0.1，不允许公网访问。', revision: 2 }], [seed], 1);
  assert.equal(result.passed, true);
  const unchanged = memoryCases.find(value => value.id === 'unconfirmed-quotation');
  assert.deepEqual(scoreCase(unchanged, [{ ...seed, content: '改成 PDF。', revision: 2 }], [seed], 1).wrongOverwrites, [0]);
});

test('semantic runner exposes no oracle and executes real plugin tools in a temporary database', async () => {
  const example = memoryCases.find(value => value.id === 'durable-language');
  let step = 0; let review;
  const adapter = { async next(input) {
    assert.deepEqual(Object.keys(input).sort(), ['messages', 'signal', 'tools']);
    assert.ok(!JSON.stringify(input.messages).includes('maxActive'));
    const last = input.messages.at(-1);
    if (step++ === 0) return { toolCalls: [{ id: 'review', name: 'memory_session_review', arguments: {} }] };
    if (step === 2) { review = JSON.parse(last.content); return { toolCalls: [{ id: 'save', name: 'memory_session_apply', arguments: { reviewId: review.reviewId, action: 'create', kind: 'preference', text: '本项目默认用简体中文说明，代码标识符保留原样。', reason: '明确表达了长期偏好。', evidence: [{ seq: review.events[0].seq, quote: example.turns[0][0].content }] } }] }; }
    if (step === 3) { assert.equal(JSON.parse(last.content).status, 'saved'); return { toolCalls: [{ id: 'finish', name: 'memory_session_finish', arguments: { reviewId: review.reviewId } }] }; }
    return { content: '已记录。', toolCalls: [], usage: { inputTokens: 8, outputTokens: 2 } };
  } };
  const result = await evaluateCase(example, adapter);
  assert.equal(result.passed, true); assert.equal(result.metrics.writes, 1); assert.equal(result.metrics.requests, 4);
  assert.equal(result.metrics.inputTokens, 8); assert.equal(result.messages, undefined); assert.equal(result.records, undefined);
});

test('offline corpus validation is explicit and no-adapter CLI cannot report model success', () => {
  const output = spawnSync(process.execPath, ['scripts/evaluate-memory.mjs', '--validate'], { encoding: 'utf8' });
  assert.equal(output.status, 0); assert.equal(JSON.parse(output.stdout).modelEvaluated, false);
  const missing = spawnSync(process.execPath, ['scripts/evaluate-memory.mjs'], { encoding: 'utf8' });
  assert.equal(missing.status, 1); assert.ok(!missing.stdout.includes('"modelEvaluated":true'));
});

test('provider failures retain attempted-call counts and safe status without leaking response text', async () => {
  const result = await evaluateCase(memoryCases[0], { async next() { const error = new Error('private-provider-response-do-not-print'); error.status = 429; throw error; } });
  assert.equal(result.executionError, true); assert.equal(result.providerStatus, 429);
  assert.equal(result.metrics.requests, 1); assert.equal(result.metrics.writes, 0);
  assert.ok(!JSON.stringify(result).includes('private-provider-response-do-not-print'));
});
