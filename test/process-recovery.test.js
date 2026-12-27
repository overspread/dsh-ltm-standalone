import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { MemoryStore } from '../lib/store.js';

const worker = fileURLToPath(new URL('../scripts/fixtures/process-memory-worker.mjs', import.meta.url));
const fixture = t => { const directory = mkdtempSync(join(tmpdir(), 'dsh-ltm-process-')); t.after(() => rmSync(directory, { recursive: true, force: true })); return directory; };
function run(directory, mode, ...args) {
  const result = spawnSync(process.execPath, [worker, directory, mode, ...args], { encoding: 'utf8', timeout: 20000, maxBuffer: 1024 * 1024 });
  assert.equal(result.error, undefined, result.error?.message);
  return { ...result, value: result.stdout.trim() ? JSON.parse(result.stdout.trim()) : undefined };
}
function assertSingleRevision(directory) {
  const store = new MemoryStore(join(directory, 'synthetic.db'), { readOnly: true });
  try { const records = store.list(); assert.equal(records.length, 1); assert.equal(records[0].revision, 1); assert.equal(store.history(records[0].id).length, 1); } finally { store.close(); }
}

test('real process death between memory commit and receipt completion retries without another memory or revision', { skip: process.platform === 'win32' }, t => {
  const directory = fixture(t);
  const interrupted = run(directory, 'interrupt-after-commit'); assert.equal(interrupted.signal, 'SIGKILL');
  assertSingleRevision(directory);
  const resumed = run(directory, 'resume', interrupted.value.reviewId); assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(resumed.value.before.unresolvedCount, 1);
  assert.equal(resumed.value.stale.status, 'review_not_found_or_expired');
  assert.equal(resumed.value.retried.status, 'duplicate_not_saved'); assert.equal(resumed.value.retried.written, false);
  assert.equal(resumed.value.finished.status, 'review_completed'); assert.equal(resumed.value.after.unresolvedCount, 0);
  assertSingleRevision(directory);
});

test('completed review receipt persists through a real process restart without inventing Host cursor recovery', { skip: process.platform === 'win32' }, t => {
  const directory = fixture(t);
  const completed = run(directory, 'finish-exit'); assert.equal(completed.signal, 'SIGKILL');
  const reopened = run(directory, 'inspect'); assert.equal(reopened.status, 0, reopened.stderr);
  assert.equal(reopened.value.status.lastReceipt.status, 'review_completed'); assert.equal(reopened.value.status.unresolvedCount, 0);
  assertSingleRevision(directory);
});

test('project pause survives process death and prevents fresh automatic review after restart', { skip: process.platform === 'win32' }, t => {
  const directory = fixture(t);
  const paused = run(directory, 'pause-exit'); assert.equal(paused.signal, 'SIGKILL');
  const reopened = run(directory, 'inspect'); assert.equal(reopened.status, 0, reopened.stderr);
  assert.equal(reopened.value.status.paused, true); assert.equal(reopened.value.review.status, 'saving_paused');
  assert.deepEqual(reopened.value.records, []);
  assert.ok(!JSON.stringify(reopened.value.status).includes('保留失败原因'));
});


test('a preflight rejection remains discoverable after process death and requires explicit disposition', { skip: process.platform === 'win32' }, t => {
  const directory = fixture(t);
  const rejected = run(directory, 'reject-exit');
  assert.equal(rejected.signal, 'SIGKILL');
  const { receiptId } = rejected.value;
  const resolved = run(directory, 'dispose-rejection', receiptId);
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.deepEqual(resolved.value.review.map(({ id, status, code }) => [id, status, code]), [[receiptId, 'needs_review', 'quote_mismatch']]);
  assert.deepEqual(resolved.value.before.unresolvedReceiptIds, [receiptId]);
  assert.equal(resolved.value.after.status, 'review_completed');
  assert.deepEqual(resolved.value.records, []);
});
