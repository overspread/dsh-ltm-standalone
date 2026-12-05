import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm';
import { MEMORY_MODEL_LIMITS, planMemoryReview, validateMemoryModel } from '../lib/memory-model.js';

const selection = { provider: 'test-route', model: 'shared-model-name' };
const quotation = '这个项目以后默认使用中文说明。';
const review = {
  status: 'review_ready', reviewId: 'opaque-review-token-not-for-model', sessionId: 'private-session-not-for-model', scope: 'synthetic-project', throughSeq: 3,
  hasEarlier: false, hasMore: false, incomplete: false,
  events: [{ seq: 3, type: 'user/message', text: quotation, hash: 'b'.repeat(64), at: '2026-12-03T00:00:00Z' }], candidates: [],
  unrelatedCredential: 'do-not-forward-extra-fields',
};
const proposal = { action: 'create', text: '本项目以后默认使用中文说明。', kind: 'preference', reason: '用户明确表达长期偏好。', evidence: [{ seq: 3, quote: quotation }] };
function toolChunks(operations = [proposal], { name = 'memory_plan', finish = 'tool-calls', payload } = {}) {
  return [
    { type: 'tool-call-delta', index: 0, id: 'plan-call', name, argumentsDelta: payload ?? JSON.stringify({ operations }) },
    ...(finish ? [{ type: 'finish', reason: { kind: finish } }] : []),
  ];
}
function fixture(chunks = toolChunks()) {
  const requests = []; const catalogRequests = [];
  const llm = {
    listProviders: () => [{ id: selection.provider, name: 'Synthetic provider' }, { id: 'other-route', name: 'Other' }],
    async listModels(provider) { catalogRequests.push(provider); return [{ provider, id: selection.model, name: 'Synthetic model', inputModalities: ['text'] }]; },
    async *stream(options) { requests.push(options); for (const chunk of chunks) yield structuredClone(chunk); },
  };
  return { llm, requests, catalogRequests };
}
function assertDiagnostics(result, phase) {
  assert.equal(result.phase, phase);
  assert.ok(Number.isSafeInteger(result.elapsedMs));
  assert.ok(result.elapsedMs >= 0);
}

test('model selection accepts following the session or an exact provider-qualified route', () => {
  assert.equal(validateMemoryModel(), null); assert.equal(validateMemoryModel(null), null);
  assert.deepEqual(validateMemoryModel(selection), selection); assert.notEqual(validateMemoryModel(selection), selection);
  for (const invalid of ['', false, [], 'model', { model: 'only-id' }, { provider: '', model: 'x' }, { provider: 'x', model: ' ' }, { ...selection, key: 'secret' }, { provider: 'x', model: 'a'.repeat(513) }, { provider: 'x\n', model: 'y' }]) assert.throws(() => validateMemoryModel(invalid), TypeError);
});

test('one explicit DSH route receives only the bounded review and produces read-only operations', async () => {
  const { llm, requests, catalogRequests } = fixture();
  const before = structuredClone(review);
  const result = await planMemoryReview({ llm, selection, review });
  const { phase, elapsedMs, ...existingFields } = result;
  assert.deepEqual(existingFields, { status: 'ready', code: 'read_only_proposals', ...selection, operations: [proposal] });
  assertDiagnostics(result, 'validation');
  assert.deepEqual(review, before); assert.equal(requests.length, 1); assert.deepEqual(catalogRequests, [selection.provider]);
  const request = requests[0];
  assert.equal(request.provider, selection.provider); assert.equal(request.model, selection.model);
  assert.deepEqual(request.tools.map(tool => tool.name), ['memory_plan']);
  assert.match(request.system, /只读整理顾问/u); assert.equal(request.signal.aborted, false);
  assert.equal(request.messages.length, 1); assert.equal(request.messages[0].role, 'user');
  const data = JSON.parse(request.messages[0].content[0].text);
  assert.deepEqual(data.events, review.events); assert.deepEqual(data.candidates, []);
  const encoded = JSON.stringify(request);
  for (const privateValue of [review.reviewId, review.sessionId, review.unrelatedCredential]) assert.ok(!encoded.includes(privateValue));
  assert.equal(result.written, undefined);
});

test('the actual SDK LlmRuntime dispatches the selected registered adapter without a network client', async t => {
  const ctx = new Context(); t.after(async () => { await ctx.fiber.dispose(); });
  await ctx.plugin(LlmRuntime);
  const seen = [];
  class ScriptedAdapter extends LlmAdapter {
    async listModels(provider) { return [{ provider, id: selection.model, name: 'Offline scripted model', inputModalities: ['text'] }]; }
    async *stream(options) { seen.push(options); yield* toolChunks(); }
  }
  ctx.llm.registerAdapter([selection.provider], new ScriptedAdapter());
  const result = await planMemoryReview({ llm: ctx.llm, selection, review });
  assert.equal(result.status, 'ready'); assert.equal(seen.length, 1);
  assert.equal(seen[0].provider, selection.provider); assert.equal(seen[0].model, selection.model);
});

test('follow-session selection and an unavailable service do not invoke another provider', async () => {
  const { llm, requests } = fixture();
  const inherited = await planMemoryReview({ llm, selection: null, review });
  const unavailable = await planMemoryReview({ selection, review });
  assert.equal(inherited.code, 'follow_session'); assertDiagnostics(inherited, 'preflight');
  assert.equal(unavailable.code, 'llm_unavailable'); assertDiagnostics(unavailable, 'preflight');
  assert.equal(requests.length, 0);
});

test('a missing provider, removed model, and a non-text model fail closed before dispatch', async () => {
  for (const [change, code] of [
    [llm => { llm.listProviders = () => [{ id: 'other-route', name: 'Other' }]; }, 'provider_unavailable'],
    [llm => { llm.listModels = async () => [{ provider: 'other-route', id: selection.model, name: 'Wrong provider' }]; }, 'model_unavailable'],
    [llm => { llm.listModels = async provider => [{ provider, id: 'removed-model', name: 'Other model' }]; }, 'model_unavailable'],
    [llm => { llm.listModels = async provider => [{ provider, id: selection.model, name: 'Image only', inputModalities: ['image'] }]; }, 'text_not_supported'],
  ]) {
    const { llm, requests } = fixture(); change(llm);
    const result = await planMemoryReview({ llm, selection, review });
    assert.equal(result.status, 'unavailable'); assert.equal(result.code, code); assert.equal(requests.length, 0); assert.deepEqual(result.operations, []);
    assertDiagnostics(result, 'catalog');
  }
});

test('empty or oversized review data cannot produce a request', async () => {
  for (const value of [{ ...review, status: 'no_new_evidence', events: [] }, { ...review, events: [] }, { ...review, candidates: Array.from({ length: 21 }, () => ({})) }, { ...review, events: [{ ...review.events[0], text: 'x'.repeat(MEMORY_MODEL_LIMITS.inputCharacters + 1) }] }]) {
    const { llm, requests } = fixture();
    const result = await planMemoryReview({ llm, selection, review: value });
    assert.equal(result.code, 'invalid_review'); assert.equal(requests.length, 0); assertDiagnostics(result, 'preflight');
  }
});

test('diagnostic timing includes catalog discovery and invalid deadlines remain preflight failures', async () => {
  const { llm, requests } = fixture();
  for (const timeoutMs of [0, -1, 1.5, Infinity, MEMORY_MODEL_LIMITS.timeoutMs + 1]) {
    const result = await planMemoryReview({ llm, selection, review, timeoutMs });
    assert.equal(result.code, 'invalid_timeout'); assertDiagnostics(result, 'preflight');
  }
  assert.equal(requests.length, 0);
  const listModels = llm.listModels;
  llm.listModels = async provider => { await new Promise(resolve => setTimeout(resolve, 8)); return listModels(provider); };
  const result = await planMemoryReview({ llm, selection, review });
  assertDiagnostics(result, 'validation'); assert.ok(result.elapsedMs >= 1); assert.equal(requests.length, 1);
});

test('only a single structured submission with valid bounded operations is accepted', async () => {
  const cases = [
    toolChunks([], { name: 'memory_session_apply' }), toolChunks([], { payload: 'not-json' }),
    toolChunks([], { payload: JSON.stringify({ operations: [], instructions: 'bypass' }) }),
    toolChunks([{ ...proposal, reviewId: 'invented' }]), toolChunks([{ ...proposal, resolveReceiptIds: ['unknown'] }]),
    toolChunks([{ ...proposal, action: 'delete' }]), toolChunks([{ ...proposal, action: 'update' }]),
    toolChunks([{ action: 'hold', reason: '不确定。', text: 'not allowed' }]),
    toolChunks([{ action: 'create', reason: 'missing fields' }]),
    toolChunks(Array.from({ length: MEMORY_MODEL_LIMITS.operations + 1 }, () => ({ action: 'skip', reason: '重复。' }))),
    [{ type: 'text-delta', index: 0, text: 'done' }, { type: 'finish', reason: { kind: 'stop' } }],
    [...toolChunks([], { finish: null }), { type: 'tool-call-delta', index: 1, id: 'another', name: 'memory_plan', argumentsDelta: '{"operations":[]}' }, { type: 'finish', reason: { kind: 'tool-calls' } }],
  ];
  for (const chunks of cases) { const { llm, requests } = fixture(chunks); const result = await planMemoryReview({ llm, selection, review }); assert.equal(result.code, 'invalid_plan'); assert.deepEqual(result.operations, []); assert.equal(requests.length, 1); assertDiagnostics(result, 'validation'); }
  const { llm } = fixture(toolChunks([])); assert.deepEqual((await planMemoryReview({ llm, selection, review })).operations, []);
});

test('partial, truncated, or failed model streams never expose proposed writes', async () => {
  for (const [chunks, code, phase] of [
    [toolChunks([proposal], { finish: null }), 'incomplete_stream', 'validation'],
    [toolChunks([proposal], { finish: 'max-tokens' }), 'output_truncated', 'inference'],
    [toolChunks([proposal], { finish: 'error' }), 'provider_error', 'inference'],
    [toolChunks([proposal], { finish: 'aborted' }), 'provider_error', 'inference'],
    [[...toolChunks(), { type: 'text-delta', index: 1, text: 'after finish' }], 'invalid_stream', 'validation'],
    [[{ type: 'text-delta', index: 0, text: 'x'.repeat(MEMORY_MODEL_LIMITS.outputCharacters + 1) }], 'output_limit', 'validation'],
  ]) {
    const { llm } = fixture(chunks); const result = await planMemoryReview({ llm, selection, review });
    assert.equal(result.code, code); assert.deepEqual(result.operations, []);
    assertDiagnostics(result, phase);
  }
});

test('catalog and stream failures are sanitized and never silently retried elsewhere', async () => {
  const privateError = 'private-provider-body-secret-not-for-user';
  const failure = () => Object.assign(new Error(privateError), { code: 'private-provider-code', requestId: 'private-request-id' });
  for (const phase of ['catalog', 'stream']) {
    const { llm, requests } = fixture();
    if (phase === 'catalog') llm.listModels = async () => { throw failure(); };
    else llm.stream = async function* () { requests.push('one-attempt'); throw failure(); };
    const result = await planMemoryReview({ llm, selection, review });
    assert.equal(result.status, 'failed'); assert.equal(result.code, 'model_request_failed');
    assertDiagnostics(result, phase === 'catalog' ? 'catalog' : 'inference');
    assert.ok(!JSON.stringify(result).includes(privateError)); assert.doesNotMatch(JSON.stringify(result), /private-provider-code|private-request-id/); assert.equal(requests.length, phase === 'catalog' ? 0 : 1);
  }
});

test('abort before dispatch performs no model request', async () => {
  const { llm, requests, catalogRequests } = fixture(); const controller = new AbortController(); controller.abort();
  const result = await planMemoryReview({ llm, selection, review, signal: controller.signal });
  assert.equal(result.status, 'cancelled'); assert.equal(requests.length, 0); assert.equal(catalogRequests.length, 0);
  assertDiagnostics(result, 'preflight');
});

test('timeout bounds catalog discovery and an in-flight stream, forwarding cancellation', async () => {
  for (const phase of ['catalog', 'stream']) {
    const { llm, requests } = fixture(); let aborted = false;
    if (phase === 'catalog') llm.listModels = () => new Promise(() => {});
    else llm.stream = async function* (options) { requests.push(options); await new Promise(resolve => options.signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true })); };
    const result = await planMemoryReview({ llm, selection, review, timeoutMs: 15 });
    assert.equal(result.status, 'failed'); assert.equal(result.code, 'timeout'); assert.deepEqual(result.operations, []);
    assertDiagnostics(result, phase === 'catalog' ? 'catalog' : 'inference');
    if (phase === 'stream') assert.equal(aborted, true);
  }
});

test('in-flight caller cancellation remains cancelled rather than becoming a fallback request', async () => {
  const { llm, requests } = fixture(); const controller = new AbortController();
  llm.stream = async function* (options) { requests.push(options); controller.abort(); options.signal.throwIfAborted(); };
  const result = await planMemoryReview({ llm, selection, review, signal: controller.signal });
  assert.equal(result.status, 'cancelled'); assert.equal(result.code, 'cancelled'); assert.equal(requests.length, 1);
  assertDiagnostics(result, 'inference');
});
