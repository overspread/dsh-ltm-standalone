import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { MemoryStore, hashContent } from '../lib/store.js';
import { AutomaticMemoryState } from '../lib/automatic-state.js';
import { registerAutomaticMemoryTools } from '../lib/automatic-memory.js';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-ltm-retry-'));
  const store = new MemoryStore(join(directory, 'memory.sqlite'));
  const controlState = new AutomaticMemoryState(store.path + '.automatic.sqlite');
  const state = { sessionId: 'retry-session', throughSeq: 0, events: [{ seq: 0, type: 'user/message', text: '今后请用简体中文。', at: '2026-12-22T00:00:00Z' }] };
  const definitions = new Map();
  const removers = registerAutomaticMemoryTools({ tools: { register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); } } }, store, defineTool, {
    scopeForExec: () => 'retry-project', controlState,
    evidenceForExec: () => ({ ...state, events: state.events.map(event => ({ ...event, hash: hashContent(event.text) })), hasEarlier: false, hasMore: false }),
  });
  const controller = new AbortController();
  const run = async (name, args = {}) => JSON.parse(await definitions.get('memory_session_' + name).execute(args, { signal: controller.signal }));
  const create = reviewId => run('apply', { reviewId, action: 'create', text: '用户偏好今后以简体中文交流。', kind: 'preference', reason: '明确的持续语言偏好。', evidence: [{ seq: 0, quote: state.events[0].text }] });
  let locker, locked = false, writes = 0;
  const timers = new Set();
  const unlock = () => { if (locked) { locker.exec('ROLLBACK'); locked = false; } };
  const lock = (path = store.path) => {
    assert.equal(locker, undefined, 'Each fixture owns a single lock connection');
    locker = new DatabaseSync(path);
    locker.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    locked = true;
  };
  const later = callback => { const timer = setTimeout(() => { timers.delete(timer); callback(); }, 0); timers.add(timer); };
  const originalWrite = store.writeMemory.bind(store);
  let onWrite;
  store.writeMemory = value => { writes++; onWrite?.(writes); return originalWrite(value); };
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    unlock(); locker?.close();
    removers.reverse().forEach(remove => remove()); store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { store, controlState, state, controller, run, create, lock, unlock, later, setOnWrite: value => { onWrite = value; }, get writes() { return writes; } };
}

const sqliteBusy = error => error?.code === 'ERR_SQLITE_ERROR' && Number.isInteger(error.errcode) && (error.errcode & 255) === 5;
const successReceipts = result => result.receipts.filter(receipt => receipt.action === 'create' && receipt.status === 'saved');

test('one real SQLite lock conflict retries once with one committed fact and one receipt', async t => {
  const h = fixture(t), { reviewId } = await h.run('review');
  h.lock(); h.later(h.unlock);
  const saved = await h.create(reviewId);
  assert.equal(saved.status, 'saved'); assert.equal(saved.autoRetries, 1); assert.equal(h.writes, 2);
  assert.equal(h.store.list().length, 1); assert.equal(h.store.history(saved.record.id).length, 1);
  const status = await h.run('status');
  assert.equal(status.receipts.length, 1); assert.equal(successReceipts(status).length, 1);
  assert.equal((await h.run('finish', { reviewId })).status, 'review_completed');
});

test('two real SQLite lock conflicts use the final allowed attempt without duplicate data', async t => {
  const h = fixture(t), { reviewId } = await h.run('review');
  h.lock(); h.setOnWrite(attempt => { if (attempt === 2) h.later(h.unlock); });
  const saved = await h.create(reviewId);
  assert.equal(saved.status, 'saved'); assert.equal(saved.autoRetries, 2); assert.equal(h.writes, 3);
  assert.equal(h.store.list().length, 1); assert.equal(h.store.history(saved.record.id).length, 1);
  assert.equal(successReceipts(await h.run('status')).length, 1);
});

test('a persistent real SQLite lock stops after three attempts and retains a sqlite_busy failure', async t => {
  const h = fixture(t), { reviewId } = await h.run('review');
  h.lock();
  await assert.rejects(h.create(reviewId), sqliteBusy);
  h.unlock();
  assert.equal(h.writes, 3); assert.equal(h.store.list().length, 0);
  const status = await h.run('status', { kind: 'unresolved' });
  assert.equal(status.receipts.length, 1); assert.equal(status.receipts[0].code, 'sqlite_busy');
  assert.equal((await h.run('finish', { reviewId })).status, 'review_incomplete');
});

test('new source evidence arriving during retry delay stops the stale write', async t => {
  const h = fixture(t), { reviewId } = await h.run('review');
  h.lock();
  h.later(() => {
    h.unlock();
    h.state.throughSeq = 1;
    h.state.events.push({ seq: 1, type: 'user/message', text: '刚才的语言偏好仅本次使用，不要记住。', at: '2026-12-22T00:00:01Z' });
  });
  await assert.rejects(h.create(reviewId), /advanced|changed|new review/i);
  assert.equal(h.writes, 1); assert.equal(h.store.list().length, 0);
  assert.equal((await h.run('finish', { reviewId })).status, 'review_incomplete');
});

test('cancellation during retry delay stops further writes and preserves the failure', async t => {
  const h = fixture(t), { reviewId } = await h.run('review');
  h.lock(); h.later(() => { h.unlock(); h.controller.abort(); });
  await assert.rejects(h.create(reviewId), /aborted|cancel/i);
  assert.equal(h.writes, 1); assert.equal(h.store.list().length, 0);
  const receipts = h.controlState.list({ scope: 'retry-project', sessionId: h.state.sessionId, kind: 'unresolved' });
  assert.equal(receipts.length, 1); assert.equal(receipts[0].status, 'failed');
});

test('ordinary storage exceptions are not automatically retried', async t => {
  const h = fixture(t), { reviewId } = await h.run('review');
  h.setOnWrite(() => { throw new Error('ordinary storage failure'); });
  await assert.rejects(h.create(reviewId), /ordinary storage failure/);
  assert.equal(h.writes, 1); assert.equal(h.store.list().length, 0);
  assert.equal((await h.run('status', { kind: 'unresolved' })).receipts.length, 1);
});

test('an unknown exception after commit does not replay a successful write automatically', async t => {
  const h = fixture(t), { reviewId } = await h.run('review');
  const write = h.store.writeMemory.bind(h.store);
  h.store.writeMemory = args => { write(args); throw new Error('unknown interruption after commit'); };
  await assert.rejects(h.create(reviewId), /unknown interruption after commit/);
  assert.equal(h.writes, 1); assert.equal(h.store.list().length, 1);
  const record = h.store.list()[0]; assert.equal(h.store.history(record.id).length, 1);
  assert.equal((await h.run('finish', { reviewId })).status, 'review_incomplete');
});

test('transient completion-state locks retry only the receipt after the fact is committed', async t => {
  const h = fixture(t), { reviewId } = await h.run('review');
  const complete = h.controlState.complete.bind(h.controlState);
  let completions = 0;
  h.controlState.complete = (...args) => {
    completions++;
    if (completions <= 2) throw Object.assign(new Error('locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
    return complete(...args);
  };
  const saved = await h.create(reviewId);
  assert.equal(saved.status, 'saved'); assert.equal(completions, 3); assert.equal(h.writes, 1);
  assert.equal(h.store.list().length, 1); assert.equal(h.store.history(saved.record.id).length, 1);
  const status = await h.run('status');
  assert.equal(status.receipts.length, 1); assert.equal(successReceipts(status).length, 1);
});

test('a SQLite-shaped error raised after a committed write cannot trigger automatic replay', async t => {
  const h = fixture(t), { reviewId } = await h.run('review');
  const write = h.store.writeMemory.bind(h.store);
  h.store.writeMemory = args => {
    write(args);
    throw Object.assign(new Error('locked after commit'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
  };
  await assert.rejects(h.create(reviewId), sqliteBusy);
  assert.equal(h.writes, 1); assert.equal(h.store.list().length, 1);
  assert.equal(h.store.history(h.store.list()[0].id).length, 1);
  assert.equal((await h.run('finish', { reviewId })).status, 'review_incomplete');
});

test('pausing saving while a locked write waits stops every later write attempt', async t => {
  const h = fixture(t), { reviewId } = await h.run('review');
  h.lock();
  h.later(() => {
    h.unlock();
    h.controlState.setPaused({ scope: 'retry-project', sessionId: h.state.sessionId, level: 'session', paused: true, throughSeq: 0 });
  });
  let outcome;
  try { outcome = await h.create(reviewId); }
  catch (error) { assert.equal(error.code, 'AUTOMATIC_MEMORY_PAUSED'); }
  if (outcome) { assert.equal(outcome.status, 'saving_paused'); assert.equal(outcome.written, false); }
  assert.equal(h.writes, 1); assert.equal(h.store.list().length, 0);
  assert.equal(h.controlState.status({ scope: 'retry-project', sessionId: h.state.sessionId }).paused, true);
  assert.equal((await h.run('finish', { reviewId })).status, 'saving_paused');
});

test('exhausted completion-state retries report the saved fact with a pending receipt and prevent finish', async t => {
  const h = fixture(t), { reviewId } = await h.run('review');
  let completions = 0;
  h.controlState.complete = () => {
    completions++;
    throw Object.assign(new Error('locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
  };
  const saved = await h.create(reviewId);
  assert.equal(saved.status, 'saved'); assert.equal(saved.written, true); assert.equal(saved.receiptStatus, 'pending');
  assert.equal(completions, 3); assert.equal(h.writes, 1);
  assert.equal(h.store.list().length, 1); assert.equal(h.store.history(saved.record.id).length, 1);
  const status = await h.run('status', { kind: 'unresolved' });
  assert.equal(status.receipts.length, 1); assert.equal(status.receipts[0].status, 'started');
  assert.equal((await h.run('finish', { reviewId })).status, 'review_incomplete');
  assert.equal(completions, 3); assert.equal(h.writes, 1);
});

test('a real lock on the receipt database retries finalization without a second main write', async t => {
  const h = fixture(t), { reviewId } = await h.run('review');
  h.setOnWrite(() => {
    // The fixture must close this connection before removing the directory on Windows.
    h.lock(h.store.path + '.automatic.sqlite');
    h.later(h.unlock);
  });
  const saved = await h.create(reviewId);
  assert.equal(saved.status, 'saved');
  assert.equal(saved.autoRetries, 0);
  assert.equal(saved.receiptRetries, 1);
  assert.equal(h.writes, 1);
  assert.equal(h.store.history(saved.record.id).length, 1);
  assert.equal((await h.run('finish', { reviewId })).status, 'review_completed');
});

test('a concurrent revision during a real update lock is preserved and requires a new review', async t => {
  const h = fixture(t);
  const target = h.store.save({ text: '用户使用英语。', scope: 'retry-project', kind: 'preference' });
  const { reviewId } = await h.run('review');
  h.lock();
  h.later(() => {
    h.unlock();
    h.store.update(target.id, { content: '用户需要双语。' }, target.revision);
  });
  await assert.rejects(h.run('apply', {
    reviewId, action: 'update', targetId: target.id, kind: 'preference', relation: 'supersedes',
    text: '用户希望使用简体中文。', reason: '更新偏好', expectedRevision: target.revision,
    expectedContentHash: hashContent(target.content), evidence: [{ seq: 0, quote: h.state.events[0].text }],
  }), /revision_conflict/);
  assert.equal(h.store.get(target.id).content, '用户需要双语。');
  assert.equal(h.store.history(target.id).length, 2);
  const status = await h.run('status', { kind: 'unresolved' });
  assert.equal(status.receipts[0].code, 'revision_conflict');
});

for (const interrupt of [null, 'pause', 'cancel']) {
  test('admission retry after unlock: ' + (interrupt ?? 'one write'), async t => {
    const h = fixture(t);
    const seed = h.controlState.begin({ scope: 'retry-project', sessionId: 'seed', reviewId: 'seed', action: 'hold', throughSeq: 0 });
    h.controlState.complete(seed, { status: 'held' });
    const { reviewId } = await h.run('review');
    const db = new DatabaseSync(h.store.path + '.automatic.sqlite');
    db.exec('BEGIN IMMEDIATE');
    h.later(() => {
      db.exec('ROLLBACK');
      if (interrupt === 'cancel') h.controller.abort();
      if (interrupt === 'pause') h.controlState.setPaused({ scope: 'retry-project', sessionId: h.state.sessionId, level: 'session', paused: true, throughSeq: 0 });
    });
    try {
      if (interrupt === 'cancel') await assert.rejects(h.create(reviewId), /abort|cancel/iu);
      else {
        const result = await h.create(reviewId);
        assert.equal(result.status, interrupt === 'pause' ? 'saving_paused' : 'saved');
        if (!interrupt) assert.equal(result.admissionRetries, 1);
      }
      assert.equal(h.writes, interrupt ? 0 : 1);
      assert.equal(h.store.list().length, interrupt ? 0 : 1);
    } finally { db.close(); }
  });
}

test('sidecar admission failure cannot finish and is recoverable by the same apply', async t => {
  const h = fixture(t);
  const seed = h.controlState.begin({ scope: 'retry-project', sessionId: 'seed', reviewId: 'seed', action: 'hold', throughSeq: 0 });
  h.controlState.complete(seed, { status: 'held' });
  const { reviewId } = await h.run('review');
  const db = new DatabaseSync(h.store.path + '.automatic.sqlite');
  db.exec('BEGIN IMMEDIATE');
  try { await assert.rejects(h.create(reviewId), sqliteBusy); }
  finally { db.exec('ROLLBACK'); db.close(); }
  assert.equal(h.writes, 0);
  const observed = await h.run('status', { kind: 'unresolved' });
  assert.equal(observed.unrecordedPendingCount, 1);
  assert.deepEqual(observed.receipts, []);
  assert.equal((await h.run('finish', { reviewId })).status, 'review_incomplete');
  const reopened = new AutomaticMemoryState(h.store.path + '.automatic.sqlite');
  assert.equal(reopened.list({ scope: 'retry-project', sessionId: h.state.sessionId, kind: 'unresolved' })[0].code, 'admission_busy');
  assert.equal((await h.create(reviewId)).status, 'saved');
  assert.equal((await h.run('finish', { reviewId })).status, 'review_completed');
});

test('malformed operations do not fill another session project queue', async t => {
  const h = fixture(t), { reviewId } = await h.run('review');
  for (let i = 0; i < 32; i++) {
    await assert.rejects(h.run('apply', { reviewId, action: 'create', text: 'invalid ' + i, reason: 'fixture', tags: [''] }), /tag/);
  }
  assert.equal((await h.run('finish', { reviewId })).status, 'review_incomplete');
  h.state.sessionId = 'next-session';
  const fresh = await h.run('review');
  assert.equal(fresh.projectBlockedCount, 0);
  assert.equal((await h.create(fresh.reviewId)).status, 'saved');
});
