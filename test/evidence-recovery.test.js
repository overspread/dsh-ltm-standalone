import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEvidenceForExec, recoverEvidenceForExec, SESSION_EVIDENCE_PROJECTION as projection, SESSION_EVIDENCE_RECOVERY_LIMITS as limits } from '../lib/session-evidence.js';

const user = (seq, text) => ({ seq, time: seq * 1000, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } });
const call = (seq, name, callId, args = {}) => ({ seq, time: seq * 1000, type: 'tool/call', data: { name, callId, arguments: JSON.stringify(args) } });
const result = (seq, callId, text) => ({ seq, time: seq * 1000, type: 'tool/result', data: { message: { toolCallId: callId, source: { kind: 'tool', callId }, content: [{ type: 'text', text }] } } });
const filler = seq => ({ seq, time: seq * 1000, type: 'step/end', data: {} });
const move = (seq, cwd) => ({ seq, time: seq * 1000, type: 'workspace-root/change', data: { cwd } });

function harness(log, { inherited = 0, lastReviewedSeq, beforeRead, transform, service = true } = {}) {
  const session = { id: 'recovery-session', header: { id: 'recovery-session', cwd: '/test/project' } };
  let state = log.reduce((current, event) => projection.apply(current, event), projection.init(session.header, inherited));
  if (lastReviewedSeq !== undefined) state = { ...state, lastReviewedSeq, events: state.events.filter(event => event.seq > lastReviewedSeq) };
  const handle = { stateOf: actual => { assert.equal(actual, session); return state; } };
  const controller = new AbortController();
  const exec = { agent: { session }, signal: controller.signal };
  const requests = []; let scope = 'project';
  const query = { async readEvent(request, signal) {
    assert.equal(signal, controller.signal);
    requests.push(request);
    await beforeRead?.({ session, controller, append(event) { log.push(event); state = projection.apply(state, event); }, setScope(value) { scope = value; } });
    const events = structuredClone(log.slice(request.seq, request.seq + request.after + 1));
    const window = { session: { ...session.header }, inheritedEventCount: inherited, target: events[0], events, startSeq: request.seq, endSeq: events.at(-1)?.seq };
    return transform ? transform(window, request) : window;
  } };
  const options = { sessionQueryForExec: () => service ? query : null, scopeForExec: () => scope };
  return { exec, controller, session, handle, options, requests, get state() { return state; }, recover: () => recoverEvidenceForExec(handle, exec, options), provider: createEvidenceForExec(handle, options) };
}

test('recovery is opt-in, handles missing service, and leaves live projection unchanged', async () => {
  const h = harness([user(0, 'x'.repeat(4500))], { service: false });
  const before = JSON.stringify(h.state);
  const ordinary = h.provider(h.exec);
  assert.equal(ordinary.events[0].text.length, 4000);
  assert.equal(ordinary.recovery, undefined);
  assert.deepEqual((await h.recover()).recovery, { status: 'unavailable', code: 'recovery_unavailable' });
  assert.equal(JSON.stringify(h.state), before);
  assert.deepEqual(h.requests, []);
});

test('complete ordinary sources do not invoke the Host query service', async () => {
  const h = harness([user(0, 'An ordinary durable preference.')]);
  assert.equal((await h.recover()).recovery.status, 'not_needed');
  assert.equal(h.requests.length, 0);
});

test('recover keeps complete Unicode text, timestamp and final withdrawal instead of a prefix', async () => {
  const full = '🦊'.repeat(4100) + ' This was only a quotation; do not remember it.';
  const h = harness([user(0, full)]);
  const before = JSON.stringify(h.state);
  const recovered = await h.provider(h.exec, { recover: true });
  assert.equal(recovered.events[0].text, full);
  assert.equal(recovered.events[0].truncated, false);
  assert.equal(recovered.events[0].at, '1970-01-01T00:00:00.000Z');
  assert.equal(recovered.recovery.status, 'recovered');
  assert.equal(JSON.stringify(h.state), before);
});

test('omitted source events recover in bounded continuous pages with historical warning preserved', async () => {
  const log = Array.from({ length: 42 }, (_, seq) => seq % 4 === 0 ? filler(seq) : user(seq, 'fact-' + seq));
  const h = harness(log);
  assert.equal(h.state.events.length, 24);
  const recovered = await h.recover();
  assert.equal(recovered.events.length, 31);
  assert.equal(recovered.events[0].seq, 1);
  assert.equal(recovered.events.at(-1).seq, 41);
  assert.equal(recovered.omittedThroughSeq, -1);
  assert.equal(recovered.hasEarlier, true, 'The historical omission warning is not a completeness claim.');
  assert.equal(recovered.incomplete, true);
  assert.equal(h.state.hasEarlier, true);
  assert.ok(h.state.omittedThroughSeq >= 0);
  assert.deepEqual(h.requests.map(value => [value.seq, value.after]), [[0, 31], [32, 9]]);
});

test('partial recovery over source count or full-text budget returns only original bounded evidence', async () => {
  for (const log of [Array.from({ length: 33 }, (_, seq) => user(seq, 'fact-' + seq)), [user(0, 'x'.repeat(32001))]]) {
    const h = harness(log); const before = h.provider(h.exec);
    const recovered = await h.recover();
    assert.deepEqual(recovered.recovery, { status: 'held', code: 'recovery_budget_exceeded' });
    assert.deepEqual(recovered.events, before.events);
    assert.equal(recovered.omittedThroughSeq, before.omittedThroughSeq);
  }
});

test('raw interval budget is checked before reading, independently of the selected source count', async () => {
  const log = Array.from({ length: limits.rawEvents + 1 }, (_, seq) => filler(seq));
  log[log.length - 1] = user(log.length - 1, 'x'.repeat(4100));
  const h = harness(log);
  assert.equal((await h.recover()).recovery.code, 'recovery_budget_exceeded');
  assert.equal(h.requests.length, 0);
});

test('large irrelevant raw payloads cannot evade the independent raw character budget', async () => {
  const h = harness([{ ...filler(0), data: { ignored: 'x'.repeat(limits.rawCharacters) } }, user(1, 'x'.repeat(4100))]);
  assert.equal((await h.recover()).recovery.code, 'recovery_budget_exceeded');
});

test('only exact current-session, header and inherited-prefix observations are accepted', async () => {
  for (const transform of [
    window => ({ ...window, session: { ...window.session, id: 'other-session' } }),
    window => ({ ...window, session: { ...window.session, cwd: '/other/project' } }),
    window => ({ ...window, inheritedEventCount: 1 }),
  ]) {
    const h = harness([user(0, 'x'.repeat(4100))], { transform });
    assert.equal((await h.recover()).recovery.code, 'recovery_source_mismatch');
  }
});

test('missing, duplicated, out-of-order or incorrectly bounded windows are rejected', async () => {
  for (const transform of [
    window => ({ ...window, startSeq: 1 }),
    window => ({ ...window, endSeq: 0 }),
    window => ({ ...window, target: { ...window.target, seq: 1 } }),
    window => ({ ...window, events: window.events.slice(1) }),
    window => ({ ...window, events: [window.events[1], window.events[0]] }),
    window => ({ ...window, events: [window.events[0], window.events[0]] }),
  ]) {
    const h = harness([user(0, 'x'.repeat(4100)), user(1, 'A later retraction must remain visible.')], { transform });
    assert.equal((await h.recover()).recovery.code, 'recovery_invalid_window');
  }
});

test('Host substitutions of captured prefixes or timestamps never become complete evidence', async () => {
  for (const transform of [
    window => { window.events[0].data.content[0].text = 'substituted'; return window; },
    window => { window.events[0].time += 1; return window; },
  ]) {
    const h = harness([user(0, 'x'.repeat(4100))], { transform });
    assert.equal((await h.recover()).recovery.code, 'recovery_source_mismatch');
  }
});

test('cancellation and evidence advancement abort recovery without returning restored privileges', async () => {
  const cancelled = harness([user(0, 'x'.repeat(4100))]);
  cancelled.controller.abort();
  await assert.rejects(cancelled.recover, /cancelled/u);
  assert.equal(cancelled.requests.length, 0);
  const during = harness([user(0, 'x'.repeat(4100))], { beforeRead: ({ controller }) => controller.abort() });
  await assert.rejects(during.recover, /cancelled/u);
  const changed = harness([user(0, 'x'.repeat(4100))], { beforeRead: ({ append }) => append(user(1, 'Do not save my previous statement.')) });
  await assert.rejects(changed.recover, /changed during recovery/u);
});

test('scope changes and workspace ABA changes reject asynchronous recovery', async () => {
  const scope = harness([user(0, 'x'.repeat(4100))], { beforeRead: ({ setScope }) => setScope('other') });
  await assert.rejects(scope.recover, /changed during recovery/u);
  const aba = harness([user(0, 'x'.repeat(4100))], { beforeRead: ({ append }) => { append(move(1, '/other')); append(move(2, '/test/project')); } });
  await assert.rejects(aba.recover, /changed during recovery/u);
});

test('query failures have a stable non-sensitive recovery code', async () => {
  const h = harness([user(0, 'x'.repeat(4100))], { beforeRead: () => { throw new Error('private path or raw source must not escape'); } });
  const result = await h.recover();
  assert.deepEqual(result.recovery, { status: 'held', code: 'recovery_read_failed' });
  assert.equal(JSON.stringify(result).includes('private path'), false);
});

test('fork prefix and old-project sources stay excluded and sticky omissions remain historical', async () => {
  const h = harness([user(0, 'Inherited private fact'), user(1, 'Child old-project fact'), move(2, '/test/project'), user(3, 'x'.repeat(4100))], { inherited: 1 });
  const recovered = await h.recover();
  assert.deepEqual(recovered.events.map(event => event.seq), [3]);
  assert.equal(recovered.hasEarlier, true);
  assert.equal(recovered.omittedThroughSeq, 1);
  assert.equal(h.state.omittedThroughSeq, 1);
  assert.deepEqual(h.requests.map(value => value.seq), [3]);
});

test('real source pairing is reused across prior review boundaries and excludes recalled tool text', async () => {
  const log = [
    user(0, 'A reviewed fact'), call(1, 'shell', 'shell'), filler(2),
    result(3, 'shell', 'x'.repeat(4100)), call(4, 'memory_read', 'recall'), result(5, 'recall', 'must not be resaved'),
  ];
  const h = harness(log, { lastReviewedSeq: 2 });
  const recovered = await h.recover();
  assert.equal(recovered.recovery.status, 'recovered');
  assert.deepEqual(recovered.events.map(event => [event.seq, event.type]), [[3, 'tool/result']]);
  assert.equal(recovered.events[0].text.length, 4100);
  assert.equal(h.requests[0].seq, 0, 'Call pairing starts at the scope floor, not a partial review interval.');
});

test('PTC source recovery still requires the actual matching root and dispatch start', async () => {
  const args = { command: 'version' };
  const start = { seq: 1, time: 1000, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'program', parentCallId: 'program', subCallId: 'sub', name: 'shell', arguments: args } };
  const settled = { seq: 2, time: 2000, type: 'tool/ptc-dispatch', data: { ...start.data, isError: false, content: [{ type: 'text', text: 'x'.repeat(4100) }] } };
  const h = harness([call(0, 'run_code', 'program'), start, settled, result(3, 'program', 'untrusted program echo')]);
  const recovered = await h.recover();
  assert.deepEqual(recovered.events.map(event => [event.seq, event.type]), [[2, 'tool/ptc-dispatch']]);
  assert.equal(recovered.events[0].text.length, 4100);
});


test('long reviewed history recovers only the pending interval within the original total budget', async () => {
  const log = Array.from({ length: 700 }, (_, seq) => filler(seq));
  log[599] = user(599, 'An earlier reviewed fact.');
  log[650] = user(650, 'x'.repeat(4100) + ' Keep the full condition.');
  log[699] = user(699, 'A later statement must remain visible.');
  const h = harness(log, { lastReviewedSeq: 599 });
  const original = JSON.stringify(h.state);
  const recovered = await h.recover();
  assert.equal(recovered.recovery.status, 'recovered');
  assert.deepEqual(recovered.events.map(event => event.seq), [650, 699]);
  assert.equal(recovered.events[0].text, log[650].data.content[0].text);
  assert.equal(h.requests[0].seq, 600);
  assert.ok(h.requests.reduce((n, request) => n + request.after + 1, 0) <= limits.rawEvents);
  assert.equal(JSON.stringify(h.state), original);
});

test('long unreviewed intervals stay held instead of reading only a convenient truncated event', async () => {
  const log = Array.from({ length: 700 }, (_, seq) => filler(seq));
  log[600] = user(600, 'x'.repeat(4100));
  const h = harness(log);
  const recovered = await h.recover();
  assert.equal(recovered.recovery.code, 'recovery_budget_exceeded');
  assert.equal(h.requests.length, 0);
  assert.equal(recovered.events[0].truncated, true);
});

test('shortened long recovery refuses native results whose call start lies in the reviewed prefix', async () => {
  const log = Array.from({ length: 700 }, (_, seq) => filler(seq));
  log[598] = call(598, 'shell', 'crossing');
  log[599] = user(599, 'A reviewed fact.');
  log[630] = result(630, 'crossing', 'A correction in a crossing tool result.');
  log[699] = user(699, 'x'.repeat(4100));
  const h = harness(log, { lastReviewedSeq: 599 });
  const original = JSON.stringify(h.state);
  const recovered = await h.recover();
  assert.equal(recovered.recovery.code, 'recovery_pairing_incomplete');
  assert.deepEqual(recovered.events, h.provider(h.exec).events);
  assert.equal(h.requests.length, 1, 'No second replay can consume another raw budget.');
  assert.equal(JSON.stringify(h.state), original);
});

test('shortened long recovery still pairs native calls that begin inside the pending interval', async () => {
  const log = Array.from({ length: 700 }, (_, seq) => filler(seq));
  log[599] = user(599, 'A reviewed fact.');
  log[630] = call(630, 'shell', 'local');
  log[699] = result(699, 'local', 'x'.repeat(4100));
  const h = harness(log, { lastReviewedSeq: 599 });
  const recovered = await h.recover();
  assert.equal(recovered.recovery.status, 'recovered');
  assert.deepEqual(recovered.events.map(event => event.seq), [699]);
});

test('shortened long recovery refuses PTC results and dispatch starts without their crossing parent', async () => {
  const args = { command: 'version' };
  const start = { seq: 598, time: 598000, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'program', parentCallId: 'program', subCallId: 'sub', name: 'shell', arguments: args } };
  const settled = { seq: 630, time: 630000, type: 'tool/ptc-dispatch', data: { ...start.data, isError: false, content: [{ type: 'text', text: 'x'.repeat(4100) }] } };
  for (const crossing of ['dispatch', 'parent']) {
    const log = Array.from({ length: 700 }, (_, seq) => filler(seq));
    log[597] = call(597, 'run_code', 'program');
    log[599] = user(599, 'A reviewed fact.');
    if (crossing === 'dispatch') log[598] = start;
    else log[620] = { ...start, seq: 620, time: 620000 };
    log[630] = settled;
    const h = harness(log, { lastReviewedSeq: 599 });
    const recovered = await h.recover();
    assert.equal(recovered.recovery.code, 'recovery_pairing_incomplete');
    assert.deepEqual(recovered.events, h.provider(h.exec).events);
  }
});


test('shortened long recovery excludes paired memory echoes without treating them as a source gap', async () => {
  const log = Array.from({ length: 700 }, (_, seq) => filler(seq));
  log[599] = user(599, 'A reviewed fact.');
  log[600] = call(600, 'memory_session_status', 'status');
  log[601] = result(601, 'status', 'Recalled memory text is not a fresh source.');
  log[610] = call(610, 'run_code', 'program');
  const data = { rootCallId: 'program', parentCallId: 'program', subCallId: 'recall', name: 'memory_search', arguments: { query: 'old' } };
  log[611] = { seq: 611, time: 611000, type: 'tool/ptc-dispatch-start', data };
  log[612] = { seq: 612, time: 612000, type: 'tool/ptc-dispatch', data: { ...data, isError: false, content: [{ type: 'text', text: 'A memory echo.' }] } };
  log[613] = result(613, 'program', 'A program echo.');
  log[699] = user(699, 'x'.repeat(4100));
  const h = harness(log, { lastReviewedSeq: 599 });
  const recovered = await h.recover();
  assert.equal(recovered.recovery.status, 'recovered');
  assert.deepEqual(recovered.events.map(event => event.seq), [699]);
});

test('visible recovery restores committed full Unicode text in a long unreviewed session without moving gaps', async () => {
  const log = Array.from({ length: 700 }, (_, seq) => filler(seq));
  log[600] = user(600, '🦊'.repeat(4100) + ' This was a quotation. Do not remember it.');
  log[699] = user(699, 'A later user statement.');
  const h = harness(log);
  const before = JSON.stringify(h.state);
  const recovered = await h.provider(h.exec, { recover: true, preferVisible: true });
  assert.deepEqual(recovered.recovery, { status: 'recovered', code: 'visible_sources_restored' });
  assert.equal(recovered.events[0].text, log[600].data.content[0].text);
  assert.equal(recovered.events[0].truncated, false);
  assert.equal(recovered.events[1].text, 'A later user statement.');
  assert.deepEqual(h.requests, [{ sessionId: 'recovery-session', seq: 600, before: 0, after: 0 }]);
  assert.equal(recovered.lastReviewedSeq, -1);
  assert.equal(recovered.omittedThroughSeq, h.state.omittedThroughSeq);
  assert.equal(JSON.stringify(h.state), before);
});

test('visible recovery preserves omission markers and does not recover sources already evicted', async () => {
  const log = Array.from({ length: 26 }, (_, seq) => user(seq, seq === 25 ? 'x'.repeat(4100) : 'fact-' + seq));
  const h = harness(log);
  assert.ok(h.state.omittedThroughSeq >= 0);
  const recovered = await h.provider(h.exec, { recover: true, preferVisible: true });
  assert.equal(recovered.recovery.code, 'visible_sources_restored');
  assert.deepEqual(recovered.events.map(item => item.seq), h.state.events.map(item => item.seq));
  assert.equal(recovered.omittedThroughSeq, h.state.omittedThroughSeq);
  assert.equal(recovered.hasEarlier, true);
  assert.equal(recovered.incomplete, true);
});

test('visible recovery enforces combined full-text and raw-event character budgets', async () => {
  const exact = harness([user(0, 'x'.repeat(limits.characters))]);
  assert.equal((await exact.provider(exact.exec, { recover: true, preferVisible: true })).recovery.status, 'recovered');
  const tooLong = harness([user(0, 'x'.repeat(limits.characters + 1))]);
  assert.equal((await tooLong.provider(tooLong.exec, { recover: true, preferVisible: true })).recovery.code, 'recovery_budget_exceeded');
  assert.equal(tooLong.requests.length, 0);
  const combined = harness([user(0, 'x'.repeat(20000)), user(1, 'y'.repeat(13000))]);
  const partial = await combined.provider(combined.exec, { recover: true, preferVisible: true });
  assert.equal(partial.recovery.code, 'visible_sources_partially_restored');
  assert.equal(partial.incomplete, true);
  assert.deepEqual(partial.events.map(event => [event.seq, event.truncated]), [[0, true], [1, false]]);
  assert.deepEqual(combined.requests.map(request => request.seq), [1]);
  const raw = harness([user(0, 'x'.repeat(4100))], { transform(window) {
    window.events[0].data.unrelated = 'a'.repeat(limits.rawCharacters);
    return window;
  } });
  assert.equal((await raw.provider(raw.exec, { recover: true, preferVisible: true })).recovery.code, 'recovery_budget_exceeded');
});

test('visible recovery rejects changed hidden tails even when prefix and full length still match', async () => {
  for (const transform of [
    window => { window.events[0].data.content[0].text = 'x'.repeat(4100) + ' altered'; return window; },
    window => { window.events[0].data.content[0].text = 'x'.repeat(4099) + 'y'; return window; },
    window => { window.events[0].time += 1; return window; },
    window => { window.events[0].data.source.kind = 'synthetic'; return window; },
  ]) {
    const h = harness([user(0, 'x'.repeat(4100))], { transform });
    const before = JSON.stringify(h.state);
    const recovered = await h.provider(h.exec, { recover: true, preferVisible: true });
    assert.equal(recovered.recovery.code, 'recovery_source_mismatch');
    assert.deepEqual(recovered.events, h.provider(h.exec).events);
    assert.equal(JSON.stringify(h.state), before);
  }
});

test('visible recovery returns no partially restored evidence after a mismatch following a verified source', async () => {
  const h = harness([user(0, 'x'.repeat(4100)), user(1, 'y'.repeat(4100))], { transform(window, request) {
    if (request.seq === 0) window.events[0].data.content[0].text = 'x'.repeat(4099) + 'z';
    return window;
  } });
  const recovered = await h.provider(h.exec, { recover: true, preferVisible: true });
  assert.equal(recovered.recovery.code, 'recovery_source_mismatch');
  assert.equal(recovered.events[0].text.length, 4000);
  assert.equal(recovered.events[1].text.length, 4000);
  assert.deepEqual(h.requests.map(request => request.seq), [1, 0]);
});

test('visible recovery falls back to bounded replay when a legacy checkpoint lacks a full digest', async () => {
  const short = harness([user(0, 'x'.repeat(4100))]);
  for (const event of short.state.events) { delete event.fullHash; delete event.fullLength; }
  const recovered = await short.provider(short.exec, { recover: true, preferVisible: true });
  assert.equal(recovered.recovery.code, 'complete_current_scope');
  assert.equal(recovered.events[0].text.length, 4100);
  const log = Array.from({ length: 700 }, (_, seq) => filler(seq));
  log[699] = user(699, 'x'.repeat(4100));
  const long = harness(log);
  delete long.state.events[0].fullHash;
  delete long.state.events[0].fullLength;
  assert.equal((await long.provider(long.exec, { recover: true, preferVisible: true })).recovery.code, 'recovery_budget_exceeded');
  assert.equal(long.requests.length, 0);
});

test('visible recovery restores accepted native and PTC results and rejects reclassified errors', async () => {
  const args = { command: 'version' };
  const start = { seq: 1, time: 1000, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'program', parentCallId: 'program', subCallId: 'sub', name: 'shell', arguments: args } };
  const settled = { seq: 2, time: 2000, type: 'tool/ptc-dispatch', data: { ...start.data, isError: false, content: [{ type: 'text', text: 'x'.repeat(4100) }] } };
  const cases = [
    { log: [call(0, 'shell', 'native'), result(1, 'native', 'x'.repeat(4100))], seq: 1 },
    { log: [call(0, 'run_code', 'program'), start, settled], seq: 2 },
  ];
  for (const item of cases) {
    const h = harness(item.log);
    const recovered = await h.provider(h.exec, { recover: true, preferVisible: true });
    assert.equal(recovered.recovery.code, 'visible_sources_restored');
    assert.equal(recovered.events[0].text.length, 4100);
    assert.equal(h.requests[0].seq, item.seq);
    const bad = harness(item.log, { transform(window) {
      if (window.events[0].type === 'tool/result') window.events[0].data.message.isError = true;
      else window.events[0].data.isError = true;
      return window;
    } });
    assert.equal((await bad.provider(bad.exec, { recover: true, preferVisible: true })).recovery.code, 'recovery_source_mismatch');
  }
});

test('visible recovery validates exact windows and keeps read failures sanitized', async () => {
  for (const transform of [
    window => ({ ...window, startSeq: 1 }),
    window => ({ ...window, events: [] }),
    window => ({ ...window, target: { ...window.target, seq: 1 } }),
  ]) {
    const h = harness([user(0, 'x'.repeat(4100))], { transform });
    assert.equal((await h.provider(h.exec, { recover: true, preferVisible: true })).recovery.code, 'recovery_invalid_window');
  }
  const missing = harness([user(0, 'x'.repeat(4100))], { service: false });
  assert.equal((await missing.provider(missing.exec, { recover: true, preferVisible: true })).recovery.code, 'recovery_unavailable');
  const failed = harness([user(0, 'x'.repeat(4100))], { beforeRead() { throw new Error('Private source details'); } });
  const outcome = await failed.provider(failed.exec, { recover: true, preferVisible: true });
  assert.equal(outcome.recovery.code, 'recovery_read_failed');
  assert.equal(JSON.stringify(outcome).includes('Private source details'), false);
});

test('visible recovery aborts on asynchronous source, scope and cancellation changes', async () => {
  const changed = harness([user(0, 'x'.repeat(4100))], { beforeRead({ append }) { append(user(1, 'Withdraw my previous request.')); } });
  await assert.rejects(changed.provider(changed.exec, { recover: true, preferVisible: true }), /changed during recovery/);
  const scope = harness([user(0, 'x'.repeat(4100))], { beforeRead({ setScope }) { setScope('other'); } });
  await assert.rejects(scope.provider(scope.exec, { recover: true, preferVisible: true }), /changed during recovery/);
  const cancelled = harness([user(0, 'x'.repeat(4100))], { beforeRead({ controller }) { controller.abort(); } });
  await assert.rejects(cancelled.provider(cancelled.exec, { recover: true, preferVisible: true }), /cancelled/);
});

test('visible recovery restores a later user message without fetching earlier oversized tool output', async () => {
  const full = '新决定：项目的示例将长期使用简体中文。' + 'x'.repeat(4100);
  const h = harness([call(0, 'read_file', 'file'), result(1, 'file', 'x'.repeat(49900)), user(2, full)]);
  const restored = await h.provider(h.exec, { recover: true, preferVisible: true });
  assert.equal(restored.recovery.code, 'visible_sources_partially_restored');
  assert.deepEqual(h.requests.map(request => request.seq), [2]);
  assert.equal(restored.events[0].truncated, true);
  assert.equal(restored.events[1].text, full);
});
