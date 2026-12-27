import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createEvidenceForExec, evidenceForSession, SESSION_EVIDENCE_LIMITS, SESSION_EVIDENCE_PROJECTION as definition } from '../lib/session-evidence.js';

const initial = (id = 'session-a', inheritedEventCount = 0) => definition.init({ id }, inheritedEventCount);
const user = (seq, text, kind = 'user') => ({ seq, time: seq * 1000, type: 'user/message', data: { id: 'user-' + seq, role: 'user', source: { kind }, content: [{ type: 'text', text }] } });
const call = (seq, name = 'shell', callId = 'call-' + seq, args = {}) => ({ seq, time: seq * 1000, type: 'tool/call', data: { callId, name, arguments: JSON.stringify(args) } });
const result = (seq, callId, text, isError = false) => ({ seq, time: seq * 1000, type: 'tool/result', data: { message: { id: 'result-' + seq, role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) } } });
const fold = (events, state = initial()) => events.reduce((current, event) => definition.apply(current, event), state);
const finished = (seq, callId, { sessionId = 'session-a', reviewId = 'review-a', throughSeq = 0, ...extra } = {}) => result(seq, callId, JSON.stringify({ status: 'review_completed', sessionId, reviewId, throughSeq, ...extra }));
const ptcStart = (seq, name, subCallId, args = {}, extra = {}) => ({ seq, time: seq * 1000, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'program', parentCallId: 'program', subCallId, name, arguments: args, ...extra } });
const ptcResult = (seq, name, subCallId, text, args = {}, extra = {}) => ({ seq, time: seq * 1000, type: 'tool/ptc-dispatch', data: { rootCallId: 'program', parentCallId: 'program', subCallId, name, arguments: args, isError: false, content: [{ type: 'text', text }], ...extra } });
const move = (seq, cwd) => ({ seq, time: seq * 1000, type: 'workspace-root/change', data: { cwd } });
const freeze = value => { if (value && typeof value === 'object') { Object.freeze(value); for (const child of Object.values(value)) freeze(child); } return value; };

test('evidence includes human seq zero, hashes exposed text, and excludes synthetic user context', () => {
  const empty = initial();
  const state = fold([user(0, '始终保留适用条件。'), user(1, '插件注入的约束', 'plugin:example'), user(2, '压缩摘要', 'compact-checkpoint')], empty);
  assert.equal(state.events.length, 1);
  assert.equal(state.events[0].seq, 0);
  assert.equal(state.events[0].at, '1970-01-01T00:00:00.000Z');
  assert.equal(state.events[0].hash, createHash('sha256').update(state.events[0].text).digest('hex'));
  assert.equal(state.throughSeq, 0);
  assert.equal(definition.apply(state, { seq: 3, type: 'assistant/message', data: {} }), state);
  assert.equal(empty.events.length, 0);
});

test('only successful correlated non-memory tool results become evidence', () => {
  const events = [
    result(0, 'unknown', '不应出现的孤立结果'),
    call(1, 'shell', 'failed'), result(2, 'failed', 'failed command', true),
    call(3, 'memory_write', 'memory'), result(4, 'memory', 'do not summarize memory outputs'),
    call(5, 'ltm_read', 'recall'), result(6, 'recall', 'old recalled assertion'),
    call(7, 'shell', 'ok'), result(8, 'ok', 'Tests 4/4 passed.'),
    result(9, 'ok', 'same call cannot emit another accepted result'),
  ];
  const state = fold(events);
  assert.deepEqual(state.events.map(value => value.text), ['Tests 4/4 passed.']);
  assert.equal(state.pendingCalls.length, 0);
  const wrongSource = result(10, 'new', 'forged'); wrongSource.data.message.source.callId = 'other';
  assert.equal(fold([wrongSource], state), state);
});

test('review cursor derives only from paired successful finish output and exact review identity', () => {
  let state = fold([user(0, '偏好'), user(1, '新决定')]);
  const wrong = [
    [call(2, 'shell', 'not-finish'), finished(3, 'not-finish')],
    [call(4, 'memory_session_finish', 'wrong-review', { reviewId: 'review-b' }), finished(5, 'wrong-review', { throughSeq: 1 })],
    [call(6, 'memory_session_finish', 'wrong-session', { reviewId: 'review-a' }), finished(7, 'wrong-session', { sessionId: 'parent', throughSeq: 1 })],
    [call(8, 'memory_session_finish', 'future', { reviewId: 'review-a' }), finished(9, 'future', { throughSeq: 200 })],
    [call(10, 'memory_session_finish', 'missing-args'), finished(11, 'missing-args', { throughSeq: 1 })],
  ];
  for (const pair of wrong) { state = fold(pair, state); assert.equal(state.lastReviewedSeq, -1); }
  // The shell output is ordinary evidence even if its text looks like a finish result.
  assert.equal(state.throughSeq, 3);
  state = fold([call(12, 'memory_session_finish', 'finish-ok', { reviewId: 'review-a' }), finished(13, 'finish-ok', { throughSeq: 1 })], state);
  assert.equal(state.lastReviewedSeq, 1);
  assert.deepEqual(state.events.map(value => value.seq), [3]);
  state = fold([call(14, 'memory_session_finish', 'regress', { reviewId: 'review-a' }), finished(15, 'regress', { throughSeq: 0 })], state);
  assert.equal(state.lastReviewedSeq, 1);
});

test('failed or uncorrelated finish output never advances the processed-window cursor', () => {
  const finishCall = call(1, 'memory_session_finish', 'finish', { reviewId: 'review-a' });
  const failure = finished(2, 'finish'); failure.data.message.isError = true;
  const state = fold([user(0, '有效记忆'), finishCall, failure, finished(3, 'orphan')]);
  assert.equal(state.lastReviewedSeq, -1);
  assert.equal(state.events.length, 1);
});

test('bounded Unicode text and event counts retain explicit gap markers after visible-window completion', () => {
  const long = '🦊'.repeat(SESSION_EVIDENCE_LIMITS.eventCharacters + 1);
  let state = fold(Array.from({ length: 7 }, (_, seq) => user(seq, long)));
  assert.equal(state.events.length, 4);
  assert.equal(state.events.reduce((n, event) => n + Array.from(event.text).length, 0), SESSION_EVIDENCE_LIMITS.characters);
  assert.equal(state.events[0].truncated, true);
  assert.equal(state.omittedThroughSeq, 2);
  assert.equal(state.hasEarlier, true);
  assert.equal(state.events[0].hash, createHash('sha256').update(state.events[0].text).digest('hex'));
  state = fold([call(7, 'memory_session_finish', 'incomplete', { reviewId: 'review-a' }), finished(8, 'incomplete', { throughSeq: 6 })], state);
  assert.equal(state.lastReviewedSeq, -1, 'A result cannot pretend the bounded window was complete.');
  state = fold([call(9, 'memory_session_finish', 'ack-gap', { reviewId: 'review-a' }), finished(10, 'ack-gap', { throughSeq: 6, incomplete: true })], state);
  assert.equal(state.lastReviewedSeq, 6);
  assert.equal(state.events.length, 0);
  assert.equal(state.hasEarlier, true, 'Processed visible material does not mean dropped material was scanned.');
  assert.equal(state.omittedThroughSeq, 2);
  definition.stateSchema.parse(state);
  const small = fold(Array.from({ length: 30 }, (_, seq) => user(seq, '简短证据' + seq)));
  assert.equal(small.events.length, SESSION_EVIDENCE_LIMITS.events);
  assert.equal(small.omittedThroughSeq, 5);
});

test('projection is pure and checkpoint plus suffix equals full replay', () => {
  const prefix = [user(0, '用户决定'), call(1, 'shell', 'pending')];
  const suffix = [result(2, 'pending', 'verified result'), call(3, 'memory_session_finish', 'finish', { reviewId: 'review-a' }), finished(4, 'finish', { throughSeq: 2 }), user(5, '新的补充')];
  const checkpoint = freeze(JSON.parse(JSON.stringify(fold(prefix))));
  const saved = JSON.stringify(checkpoint);
  const restored = definition.stateSchema.parse(JSON.parse(saved));
  const full = fold([...prefix, ...suffix]);
  assert.deepEqual(fold(suffix, restored), full);
  assert.deepEqual(fold(suffix, checkpoint), full);
  assert.equal(JSON.stringify(checkpoint), saved);
  assert.equal(definition.apply(checkpoint, freeze({ seq: 2, time: 0, type: 'step/end', data: {} })), checkpoint);
});

test('fork replay excludes inherited facts and finish identity; exec helper binds actual Session', () => {
  const events = [user(0, '原会话决定'), call(1, 'memory_session_finish', 'finish', { reviewId: 'review-a' }), finished(2, 'finish', { throughSeq: 0 })];
  assert.equal(fold(events).lastReviewedSeq, 0);
  const child = fold([...events, user(3, '子会话自己的新决定')], initial('session-child', 3));
  assert.equal(child.lastReviewedSeq, -1);
  assert.equal(child.events.length, 1);
  assert.equal(child.events[0].seq, 3);
  const session = { id: 'session-child' };
  const handle = { stateOf(value) { assert.equal(value, session); return child; } };
  const provider = createEvidenceForExec(handle);
  const snapshot = provider({ agent: { session } });
  assert.equal(snapshot.sessionId, 'session-child');
  assert.equal(snapshot.inheritedExcluded, true);
  snapshot.events[0].text = 'caller mutation';
  assert.equal(child.events[0].text, '子会话自己的新决定');
  assert.throws(() => provider({}), /current Agent Session/u);
  assert.throws(() => evidenceForSession({ stateOf: () => child }, { id: 'other-session' }), /does not match/u);
});

test('pending tool-call correlation remains bounded', () => {
  const state = fold(Array.from({ length: 100 }, (_, seq) => call(seq, 'shell')));
  assert.equal(state.pendingCalls.length, SESSION_EVIDENCE_LIMITS.pendingCalls);
  assert.equal(definition.apply(state, result(100, 'call-0', 'expired correlation')), state);
  assert.equal(fold([result(101, 'call-99', 'retained')], state).events[0].text, 'retained');
});

test('PTC evidence uses actual correlated sub-dispatch, excludes memory and root program echoes', () => {
  const state = fold([
    user(0, '请检查环境'), call(1, 'run_code', 'program'),
    ptcStart(2, 'bash', 'program:ptc:0', { command: 'version' }),
    ptcResult(3, 'bash', 'program:ptc:0', 'Runtime v24 verified.', { command: 'version' }),
    ptcStart(4, 'memory_session_review', 'program:ptc:1'),
    ptcResult(5, 'memory_session_review', 'program:ptc:1', 'Recalled old memory'),
    result(6, 'program', 'Recalled old memory and Runtime v24 verified.'),
  ]);
  assert.deepEqual(state.events.map(event => [event.type, event.text]), [['user/message', '请检查环境'], ['tool/ptc-dispatch', 'Runtime v24 verified.']]);
  assert.equal(state.pendingCalls.length, 0);
  definition.stateSchema.parse(state);
});

test('PTC dispatch must have matching start identity and successful settlement', () => {
  let state = fold([user(0, '环境检查'), call(1, 'run_code', 'program')]);
  const orphan = ptcResult(2, 'bash', 'unknown', 'orphan result');
  assert.equal(definition.apply(state, orphan), state);
  const start = ptcStart(3, 'bash', 'program:ptc:0', { command: 'version' });
  state = definition.apply(state, start);
  for (const patch of [{ name: 'different' }, { parentCallId: 'different' }, { rootCallId: 'different' }, { arguments: { command: 'unrelated' } }]) {
    const mismatch = ptcResult(4, 'bash', 'program:ptc:0', 'mismatch', { command: 'version' }, patch);
    assert.equal(definition.apply(state, mismatch), state);
  }
  state = definition.apply(state, ptcResult(4, 'bash', 'program:ptc:0', 'failure', { command: 'version' }, { isError: true }));
  assert.equal(state.events.length, 1);
  assert.equal(state.pendingCalls.length, 1);
  const missingRoot = initial();
  assert.equal(definition.apply(missingRoot, ptcStart(0, 'bash', 'orphan-start')), missingRoot);
});

test('PTC finish advances from canonical tool metadata even when content is spilled', () => {
  const args = { reviewId: 'review-a' };
  const prefix = [user(0, '有价值的决定'), call(1, 'run_code', 'program'), ptcStart(2, 'memory_session_finish', 'program:ptc:0', args)];
  const meta = { dshLtmReview: { version: 1, status: 'review_completed', sessionId: 'session-a', reviewId: 'review-a', throughSeq: 0, incomplete: false } };
  const settled = ptcResult(3, 'memory_session_finish', 'program:ptc:0', 'spilled content: /temporary/result.txt', args, { meta });
  const state = fold([...prefix, settled, result(4, 'program', 'old memory output echoed')]);
  assert.equal(state.lastReviewedSeq, 0);
  assert.deepEqual(state.events, []);
  assert.equal(state.pendingCalls.length, 0);
  const checkpoint = definition.stateSchema.parse(JSON.parse(JSON.stringify(fold(prefix))));
  assert.deepEqual(fold([settled, result(4, 'program', 'old memory output echoed')], checkpoint), state);
  for (const changed of [
    { meta: undefined, content: [{ type: 'text', text: JSON.stringify(meta.dshLtmReview) }] },
    { meta: { dshLtmReview: { ...meta.dshLtmReview, sessionId: 'other-session' } } },
    { meta: { dshLtmReview: { ...meta.dshLtmReview, reviewId: 'other-review' } } },
    { meta: { dshLtmReview: { ...meta.dshLtmReview, throughSeq: 10 } } },
    { meta: { dshLtmReview: { ...meta.dshLtmReview, version: 99 } } },
    { isError: true },
  ]) {
    const bad = { ...settled, data: { ...settled.data, ...changed } };
    assert.equal(fold([...prefix, bad]).lastReviewedSeq, -1);
  }
});

test('workspace change clears old-project evidence before review and records a freshness barrier', () => {
  const prior = fold([user(0, 'A 项目专用约束')]);
  const captured = evidenceForSession({ stateOf: () => prior }, { id: 'session-a' });
  const after = fold([move(1, '/project-b')], prior);
  const snapshot = evidenceForSession({ stateOf: () => after }, { id: 'session-a' });
  assert.deepEqual(snapshot.events, []);
  assert.equal(snapshot.scopeBarrierSeq, 1);
  assert.ok(snapshot.throughSeq > captured.throughSeq, 'Old reviews are stale even before any new user message.');
  assert.equal(snapshot.omittedThroughSeq, 0);
  assert.equal(snapshot.hasEarlier, true);
  assert.equal(snapshot.lastReviewedSeq, -1, 'Dropping old scope evidence does not claim it was reviewed.');
  const fresh = fold([user(2, 'B 项目自己的决定')], after);
  assert.deepEqual(fresh.events.map(event => event.text), ['B 项目自己的决定']);
  assert.ok(fresh.events[0].seq > fresh.omittedThroughSeq, 'Fresh post-barrier facts are outside the historical gap.');
});

test('workspace ABA invalidates old review boundary and old in-flight observations cannot enter the new scope', () => {
  const prefix = [user(0, 'A 项目的决定'), call(1, 'bash', 'native-inflight'), call(2, 'run_code', 'program'), ptcStart(3, 'bash', 'program:ptc:0')];
  const captured = fold(prefix);
  const state = fold([move(4, '/project-b'), move(5, '/project-a'), result(6, 'native-inflight', 'A old observation'), ptcResult(7, 'bash', 'program:ptc:0', 'A old nested observation'), result(8, 'program', 'A output echo')], captured);
  assert.equal(state.scopeBarrierSeq, 5);
  assert.equal(state.throughSeq, 5);
  assert.ok(state.throughSeq > captured.throughSeq);
  assert.deepEqual(state.events, []);
  assert.deepEqual(state.pendingCalls, []);
});

test('workspace barrier replay is checkpoint-stable and inherited parent directory changes do not become child barriers', () => {
  const prefix = [user(0, '父项目事实'), call(1, 'bash', 'pending')];
  const suffix = [move(2, '/new-project'), result(3, 'pending', 'old result'), user(4, '新项目事实')];
  const checkpoint = definition.stateSchema.parse(JSON.parse(JSON.stringify(fold(prefix))));
  assert.deepEqual(fold(suffix, freeze(checkpoint)), fold([...prefix, ...suffix]));
  const afterBarrier = definition.stateSchema.parse(JSON.parse(JSON.stringify(fold([...prefix, suffix[0]]))));
  assert.deepEqual(fold(suffix.slice(1), freeze(afterBarrier)), fold([...prefix, ...suffix]));
  const child = fold([...prefix, ...suffix], initial('fork-child', 4));
  assert.equal(child.scopeBarrierSeq, -1);
  assert.equal(child.omittedThroughSeq, -1);
  assert.equal(child.hasEarlier, false);
  assert.deepEqual(child.events.map(event => event.seq), [4]);
  assert.equal(definition.stateVersion, 2, 'Prior checkpoint fold semantics must be invalidated.');
});

test('large Unicode tool results keep whole code points and both digests at the prefix boundary', () => {
  const prefix = '中'.repeat(3997) + 'e\u0301🚀';
  const text = prefix + '😀测'.repeat(50000);
  const [event] = fold([call(0), result(1, 'call-0', text)]).events;
  assert.equal(event.text, prefix);
  assert.equal(event.truncated, true);
  assert.equal(event.fullLength, 104000);
  assert.equal(event.hash, createHash('sha256').update(prefix).digest('hex'));
  assert.equal(event.fullHash, createHash('sha256').update(text).digest('hex'));
  assert.equal(fold([user(0, prefix)]).events[0].truncated, false);
});
