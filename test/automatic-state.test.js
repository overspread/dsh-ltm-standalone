import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AutomaticMemoryState, createMemoryWriteGuard } from '../lib/automatic-state.js';

const identity = { scope: 'project-a', sessionId: 'session-a' };
const operation = { ...identity, reviewId: 'review-a', throughSeq: 4, action: 'create' };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ltm-control-'));
  const path = join(dir, 'nested', 'state.sqlite'); let time = Date.parse('2026-12-03T01:00:00.000Z');
  const state = new AutomaticMemoryState(path, { now: () => time });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { state, path, dir, advance: ms => { time += ms; }, at: () => new Date(time).toISOString() };
}

test('read-only diagnostics do not create a sidecar or its parent directory', t => {
  const { state, path } = fixture(t);
  assert.deepEqual(state.status(identity), { schemaVersion: 1, paused: false, pausedBy: [], pendingCount: 0, unresolvedCount: 0, needsReviewCount: 0, projectPendingCount: 0, projectUnresolvedCount: 0, projectBlockedCount: 0, projectNeedsReviewCount: 0, projectQueueLimit: 32, projectQueueFull: false, lastReceipt: null, lastSavedAt: null });
  assert.deepEqual(state.list(identity), []); assert.equal(existsSync(path), false);
});

test('project and session pauses persist, compose and resume independently', t => {
  const { state, path } = fixture(t);
  state.setPaused({ ...identity, level: 'project', paused: true });
  state.setPaused({ ...identity, level: 'session', paused: true });
  const reopened = new AutomaticMemoryState(path);
  assert.deepEqual(reopened.status(identity).pausedBy, ['project', 'session']);
  assert.equal(reopened.status({ scope: 'project-b', sessionId: 'session-b' }).paused, false);
  assert.equal(reopened.status({ scope: 'project-b', sessionId: 'session-a' }).paused, true);
  reopened.setPaused({ ...identity, level: 'project', paused: false });
  assert.throws(() => reopened.assertWritable(identity), { code: 'AUTOMATIC_MEMORY_PAUSED' });
  reopened.setPaused({ ...identity, level: 'session', paused: false });
  assert.equal(reopened.status(identity).paused, false);
  // Windows mode bits do not represent POSIX owner/group/other permissions or ACL privacy.
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('resume excludes paused sources and the paused pending cursor but allows later evidence', t => {
  const f = fixture(t); const before = f.at(); f.advance(1000);
  f.state.setPaused({ ...identity, level: 'session', paused: true, throughSeq: 4 });
  f.advance(1000); const during = f.at(); f.advance(1000);
  f.state.setPaused({ ...identity, level: 'session', paused: false }); f.advance(1000);
  const allowed = { seq: 6, at: f.at() };
  assert.deepEqual(f.state.filterSources(identity, [{ seq: 4, at: before }, { seq: 5, at: during }, allowed, { seq: 7 }]), [allowed]);
  assert.throws(() => f.state.assertSourcesAllowed(identity, [{ seq: 5, at: during }]), { code: 'PAUSED_SOURCE_EXCLUDED' });
  assert.equal(f.state.filterSources({ scope: 'project-b', sessionId: 'session-b' }, [{ seq: 5, at: during }]).length, 1);
});

test('pause windows stay bounded and discarded older windows become a conservative cutoff', t => {
  const f = fixture(t); const oldest = f.at();
  for (let i = 0; i < 70; i++) { f.state.setPaused({ ...identity, level: 'project', paused: true }); f.advance(1000); f.state.setPaused({ ...identity, level: 'project', paused: false }); f.advance(1000); }
  const db = new DatabaseSync(f.path, { readOnly: true });
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM pause_windows').get().n, 64); } finally { db.close(); }
  assert.throws(() => f.state.assertSourcesAllowed(identity, [{ seq: 0, at: oldest }]), { code: 'PAUSED_SOURCE_EXCLUDED' });
  f.advance(1000); assert.equal(f.state.filterSources(identity, [{ seq: 999, at: f.at() }]).length, 1);
});

test('write guard checks current scope, target scope and session pause', t => {
  const { state } = fixture(t); const guard = createMemoryWriteGuard(state, () => 'project-b');
  const exec = { agent: { session: { id: 'session-b' } } };
  state.setPaused({ ...identity, level: 'project', paused: true });
  assert.doesNotThrow(() => guard(exec));
  assert.throws(() => guard(exec, { scope: 'project-a' }), { code: 'AUTOMATIC_MEMORY_PAUSED' });
  state.setPaused({ scope: 'project-b', sessionId: 'session-b', level: 'session', paused: true });
  assert.throws(() => guard(exec), { code: 'AUTOMATIC_MEMORY_PAUSED' });
});

test('interrupted and failed receipts survive reopening; a successful same-operation retry resolves them', t => {
  const { state, path } = fixture(t); const operationKey = 'a'.repeat(64);
  const id = state.begin({ ...operation, operationKey });
  const reopened = new AutomaticMemoryState(path);
  assert.equal(reopened.status(identity).unresolvedCount, 1);
  assert.equal(reopened.list({ ...identity, kind: 'unresolved' })[0].status, 'started');
  assert.equal(reopened.begin({ ...operation, reviewId: 'review-b', operationKey }), id);
  reopened.complete(id, { status: 'failed', code: 'validation_error' });
  assert.equal(reopened.begin({ ...operation, operationKey }), id);
  reopened.complete(id, { status: 'saved' });
  assert.equal(reopened.status(identity).unresolvedCount, 0);
});

test('a mirror repair interrupted after begin retains its failure code across reopening', t => {
  const { state, path } = fixture(t); const operationKey = 'b'.repeat(64);
  const id = state.begin({ ...operation, operationKey });
  state.complete(id, { status: 'failed', code: 'markdown_write_failed' });
  assert.equal(state.begin({ ...operation, reviewId: 'retry-before-interruption', operationKey }), id);
  const reopened = new AutomaticMemoryState(path);
  const pending = reopened.list({ ...identity, kind: 'unresolved' });
  assert.equal(pending.length, 1); assert.equal(pending[0].status, 'started');
  assert.equal(pending[0].code, 'markdown_write_failed');
  assert.equal(reopened.begin({ ...operation, reviewId: 'retry-after-interruption', operationKey }), id);
  reopened.complete(id, { status: 'already_applied' });
  assert.equal(reopened.status(identity).unresolvedCount, 0);
  assert.equal(reopened.list(identity)[0].code, null);
});

test('receipts reject free-form data and resolving another scope or session before beginning', t => {
  const { state } = fixture(t); const id = state.begin(operation); state.complete(id, { status: 'failed', code: 'validation_error' });
  for (const different of [{ scope: 'project-b' }, { sessionId: 'session-b' }, { throughSeq: 3 }]) assert.throws(() => state.begin({ ...operation, ...different, resolves: [id] }), /this session and scope/);
  assert.throws(() => state.complete(id, { status: 'failed', code: 'private free-form reason' }), /Invalid receipt/);
  const resolving = state.begin({ ...operation, action: 'hold', resolves: [id] }); state.complete(resolving, { status: 'held', code: 'manual_hold', resolves: [id] });
  assert.equal(state.status(identity).unresolvedCount, 0); assert.equal(state.status(identity).pendingCount, 1);
});

test('pending queue is bounded by blocking failures, retries cannot grow it and explicit resolution works while full', t => {
  const { state } = fixture(t); const ids = [];
  for (let i = 0; i < 32; i++) { const id = state.begin({ ...operation, operationKey: i.toString(16).padStart(64, '0') }); state.complete(id, { status: 'failed', code: 'operation_error' }); ids.push(id); }
  assert.throws(() => state.begin(operation), /queue is full/);
  for (let i = 0; i < 10; i++) { const id = state.begin({ ...operation, operationKey: '0'.repeat(64) }); assert.equal(id, ids[0]); state.complete(id, { status: 'failed', code: 'operation_error' }); }
  assert.equal(state.status(identity).unresolvedCount, 32);
  const id = state.begin({ ...operation, action: 'skip', resolves: ids }); state.complete(id, { status: 'skipped', code: 'deliberate_skip', resolves: ids });
  assert.equal(state.status(identity).unresolvedCount, 0);
});

test('unresolved holds are terminal reminders: they never block the project queue and expire under bounded retention', t => {
  const { state, path } = fixture(t);
  for (let i = 0; i < 32; i++) {
    const id = state.begin({ ...operation, operationKey: i.toString(16).padStart(64, '0') });
    state.complete(id, { status: 'held', code: 'manual_hold' });
  }
  let status = state.status(identity);
  assert.equal(status.pendingCount, 32); assert.equal(status.projectPendingCount, 32);
  assert.equal(status.unresolvedCount, 0); assert.equal(status.projectUnresolvedCount, 0);
  assert.equal(status.projectBlockedCount, 0); assert.equal(status.projectQueueFull, false);
  const saved = state.begin(operation); state.complete(saved, { status: 'saved' });
  assert.equal(state.status(identity).lastReceipt.status, 'saved');
  for (let i = 0; i < 64; i++) { const id = state.begin(operation); state.complete(id, { status: 'saved' }); }
  assert.equal(state.list({ scope: identity.scope, kind: 'holds', limit: 128 }).length, 31);
  assert.equal(state.status(identity).pendingCount, 31);
  for (let i = 0; i < 32; i++) { const id = state.begin(operation); state.complete(id, { status: 'saved' }); }
  assert.equal(state.list({ scope: identity.scope, kind: 'holds', limit: 128 }).length, 0);
  const db = new DatabaseSync(path, { readOnly: true });
  try { assert.ok(db.prepare('SELECT count(*) AS n FROM receipts').get().n <= 96); } finally { db.close(); }
});

test('resolving only a held receipt does not bypass a full blocking queue', t => {
  const { state } = fixture(t);
  const held = state.begin({ ...operation, action: 'hold' }); state.complete(held, { status: 'held', code: 'manual_hold' });
  for (let i = 0; i < 32; i++) { const id = state.begin({ ...operation, operationKey: i.toString(16).padStart(64, '0') }); state.complete(id, { status: 'failed', code: 'operation_error' }); }
  assert.throws(() => state.begin({ ...operation, resolves: [held] }), /queue is full/);
});

test('project blocking counts explain a full queue owned by other sessions without exposing their receipts', t => {
  const { state, path } = fixture(t);
  const held = state.begin({ ...operation, sessionId: 'old-held-session' });
  state.complete(held, { status: 'held', code: 'manual_hold' });
  for (let index = 0; index < 32; index++) {
    const id = state.begin({ ...operation, sessionId: 'old-session-' + index });
    state.complete(id, { status: 'failed', code: 'operation_error' });
  }
  const before = readFileSync(path), result = state.status({ ...identity, sessionId: 'new-session' });
  assert.equal(result.pendingCount, 0); assert.equal(result.unresolvedCount, 0); assert.equal(result.lastReceipt, null);
  assert.equal(result.projectPendingCount, 1); assert.equal(result.projectUnresolvedCount, 32);
  assert.equal(result.projectBlockedCount, 32); assert.equal(result.projectQueueLimit, 32); assert.equal(result.projectQueueFull, true);
  assert.equal(state.list({ ...identity, sessionId: 'new-session' }).length, 0);
  assert.equal(state.status({ scope: 'another-project' }).projectBlockedCount, 0);
  assert.deepEqual(readFileSync(path), before);
});

test('explicit administrator resolution frees a cross-session full queue and preserves sanitized audit links', t => {
  const { state } = fixture(t), ids = [];
  for (let index = 0; index < 32; index++) {
    const id = state.begin({ ...operation, sessionId: 'old-session-' + index });
    state.complete(id, { status: 'failed', code: 'operation_error' }); ids.push(id);
  }
  const current = { ...operation, sessionId: 'new-session' };
  assert.throws(() => state.begin(current), /queue is full/u);
  assert.throws(() => state.begin({ ...current, resolves: [ids[0]] }), /this session and scope/u);
  const result = state.resolveReceipts({ scope: identity.scope, receiptIds: ids.slice(0, 2), resolution: 'handled_externally' });
  assert.equal(result.status, 'admin_resolved'); assert.deepEqual(result.resolvedReceiptIds, ids.slice(0, 2));
  assert.equal(result.receipt.sessionId, ''); assert.equal(result.receipt.action, 'admin_resolve');
  assert.equal(result.receipt.status, 'admin_resolved'); assert.equal(result.receipt.code, 'handled_externally');
  assert.deepEqual(result.receipt.sourceSeqs, []); assert.deepEqual(result.receipt.sourceHashes, []);
  for (let index = 0; index < 2; index++) {
    const [old] = state.list({ scope: identity.scope, sessionId: 'old-session-' + index });
    assert.equal(old.status, 'failed'); assert.equal(old.resolvedBy, result.receipt.id);
  }
  assert.equal(state.status(identity).projectBlockedCount, 30);
  const fresh = state.begin(current); state.complete(fresh, { status: 'saved' });
  assert.equal(state.status({ ...identity, sessionId: 'new-session' }).lastReceipt.status, 'saved');
  assert.equal(state.status(identity).projectBlockedCount, 30);
  assert.equal(state.list({ scope: identity.scope, kind: 'unresolved', limit: 128 }).length, 30);
  assert.equal(state.list({ scope: identity.scope, kind: 'holds', limit: 128 }).length, 0);
});

test('administrator resolution rejects absent state, malformed, wrong-scope or already resolved IDs atomically', t => {
  const { state, path } = fixture(t);
  const request = { scope: identity.scope, receiptIds: ['unknown'], resolution: 'deliberate_skip' };
  assert.throws(() => state.resolveReceipts(request), /No automatic state/u); assert.equal(existsSync(path), false);
  for (const patch of [{ scope: undefined }, { receiptIds: [] }, { receiptIds: ['a', 'a'] }, { receiptIds: Array(33).fill('a') }, { resolution: 'private free-form explanation' }]) {
    assert.throws(() => state.resolveReceipts({ ...request, ...patch }), TypeError); assert.equal(existsSync(path), false);
  }
  const first = state.begin(operation), other = state.begin({ ...operation, scope: 'another-project' });
  const completed = state.begin(operation); state.complete(completed, { status: 'saved' });
  for (const receiptIds of [[first, 'unknown'], [first, other], [completed]]) {
    const before = readFileSync(path);
    assert.throws(() => state.resolveReceipts({ ...request, receiptIds }), /explicitly selected scope/u);
    assert.deepEqual(readFileSync(path), before);
    assert.equal(state.list(identity).find(receipt => receipt.id === first).resolvedBy, null);
  }
  state.setPaused({ ...identity, level: 'project', paused: true });
  state.resolveReceipts({ ...request, receiptIds: [first] });
  assert.equal(state.status(identity).paused, true);
  const before = readFileSync(path);
  assert.throws(() => state.resolveReceipts({ ...request, receiptIds: [first] }), /unresolved/u);
  assert.deepEqual(readFileSync(path), before);
});

test('completed receipt retention is bounded and exposes no content or free-form reason', t => {
  const { state, path } = fixture(t);
  for (let i = 0; i < 150; i++) { const id = state.begin(operation); state.complete(id, { status: 'saved' }); }
  assert.ok(state.list({ ...identity, limit: 128 }).length <= 128);
  const exported = JSON.stringify(state.list({ ...identity, limit: 128 }));
  assert.equal(/content|quote|reason|operationKey/u.test(exported), false);
  const before = readFileSync(path); state.status(identity); state.list(identity); assert.deepEqual(readFileSync(path), before);
});

test('foreign and symbolic sidecars fail closed without rewriting the target', t => {
  const { state, path, dir } = fixture(t); state.setPaused({ ...identity, level: 'session', paused: true });
  const before = readFileSync(path); const symbolic = join(dir, 'link.sqlite'); symlinkSync(path, symbolic);
  assert.throws(() => new AutomaticMemoryState(symbolic).status(identity), /regular file/); assert.deepEqual(readFileSync(path), before);
  const absentTarget = join(dir, 'must-not-be-created.sqlite'); const dangling = join(dir, 'dangling.sqlite'); symlinkSync(absentTarget, dangling);
  assert.throws(() => new AutomaticMemoryState(dangling).status(identity), /regular file/);
  assert.throws(() => new AutomaticMemoryState(dangling).setPaused({ ...identity, level: 'session', paused: true }), /regular file/); assert.equal(existsSync(absentTarget), false);
  const foreign = join(dir, 'foreign.sqlite'); writeFileSync(foreign, 'private foreign data'); const original = readFileSync(foreign);
  assert.throws(() => new AutomaticMemoryState(foreign).setPaused({ ...identity, level: 'session', paused: true })); assert.deepEqual(readFileSync(foreign), original);
});

test('batch source filtering reads one policy snapshot and closes it on failure',t=>{
  const f=fixture(t);f.state.setPaused({...identity,level:'project',paused:true,throughSeq:2});f.advance(1000);
  f.state.setPaused({...identity,level:'project',paused:false});f.advance(1000);
  const events=Array.from({length:32},(_,seq)=>({seq,at:f.at()}));
  const original=DatabaseSync.prototype.prepare;let opens=0,windows=0;
  DatabaseSync.prototype.prepare=function(sql,...args){if(sql==='PRAGMA user_version')opens++;if(sql.includes('SELECT * FROM pause_windows'))windows++;return Reflect.apply(original,this,[sql,...args]);};
  try{
    assert.deepEqual(f.state.filterSources(identity,events),events.slice(3));
    assert.equal(opens,1);assert.equal(windows,1);
  }finally{DatabaseSync.prototype.prepare=original;}
  assert.throws(()=>f.state.filterSources(identity,[null]),TypeError);
  assert.equal(f.state.setPaused({...identity,level:'project',paused:true}).paused,true,'a failed filter must close its read transaction');
});

test('batch filtering keeps missing-state and empty-input behavior without creating files',t=>{
  const {state,path}=fixture(t);const events=[{seq:1},{seq:2,at:'invalid'}];
  assert.deepEqual(state.filterSources(identity,events),events);assert.equal(existsSync(path),false);
  assert.deepEqual(state.filterSources(null,[]),[]);assert.equal(existsSync(path),false);
});

test('a full re-review backlog retains an admitted failure without expanding the backlog', t => {
  const { state } = fixture(t);
  for (let n = 0; n < 96; n++) {
    const id = 'rejected-' + n;
    const operationKey = n.toString(16).padStart(64, '0');
    assert.equal(state.recordRejected({ ...operation, id, operationKey, sourceSeqs: [4], code: 'validation_error' }), id);
  }
  const id = state.begin(operation);
  assert.equal(state.complete(id, { status: 'needs_review', code: 'validation_error' }).status, 'failed');
  assert.equal(state.status(identity).needsReviewCount, 96);
  assert.equal(state.status(identity).projectBlockedCount, 1);
  assert.throws(() => state.begin({ ...operation, action: 'finish' }), { code: 'AUTOMATIC_MEMORY_REVIEW_INCOMPLETE' });
  assert.equal(state.status({ ...identity, sessionId: 'other' }).needsReviewCount, 0);
  assert.doesNotThrow(() => state.begin({ ...operation, sessionId: 'other', action: 'finish' }));
});

test('a completed or already resolved receipt keeps its original diagnostic timestamp and link', t => {
  const f = fixture(t);
  const saved = f.state.begin(operation);
  f.state.complete(saved, { status: 'saved' });
  const savedAt = f.at();
  f.advance(1000);
  const failed = f.state.begin(operation);
  f.state.complete(failed, { status: 'failed' });
  const resolve = () => {
    const id = f.state.begin({ ...operation, action: 'skip', resolves: [saved, failed] });
    f.state.complete(id, { status: 'skipped', resolves: [saved, failed] });
    return id;
  };
  const firstResolution = resolve();
  f.advance(1000); resolve();
  assert.equal(f.state.status(identity).lastSavedAt, savedAt);
  const rows = f.state.list(identity);
  assert.equal(rows.find(row => row.id === failed).resolvedBy, firstResolution);
  assert.equal(rows.find(row => row.id === saved).resolvedBy, null);
});

test('write guards read only pause controls, including when both levels are paused', t => {
  const { state, path } = fixture(t);
  state.assertWritable(identity);
  assert.equal(existsSync(path), false);
  state.begin(operation);
  for (const level of ['session', 'project']) state.setPaused({ ...identity, level, paused: true });
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function(sql, ...args) {
    assert.doesNotMatch(sql, /\breceipts\b/i);
    return prepare.call(this, sql, ...args);
  };
  try {
    assert.throws(() => state.assertWritable(identity), { code: 'AUTOMATIC_MEMORY_PAUSED', pausedBy: ['project', 'session'] });
    state.assertWritable({ scope: 'elsewhere', sessionId: 'other' });
  } finally { DatabaseSync.prototype.prepare = prepare; }
});

test('a valid blocking receipt cannot hide an invalid resolution later in the list', t => {
  const { state } = fixture(t);
  const blocked = state.begin(operation);
  const foreign = state.begin({ ...operation, sessionId: 'other' });
  const resolves = [blocked, foreign];
  assert.throws(() => state.begin({ ...operation, resolves }), /must belong/);
  const skip = state.begin({ ...operation, action: 'skip' });
  assert.throws(() => state.complete(skip, { status: 'skipped', resolves }), /must belong/);
  assert.equal(state.status(identity).unresolvedCount, 2);
});
