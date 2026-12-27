import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { MemoryStore, hashContent } from '../lib/store.js';
import { AutomaticMemoryState, createMemoryWriteGuard } from '../lib/automatic-state.js';
import { registerAutomaticMemoryTools } from '../lib/automatic-memory.js';
import { registerMemoryTools } from '../lib/tools.js';
import { registerSessionMemoryTools } from '../lib/session-memory.js';
import { executeCli, parseCliArguments } from '../lib/cli.js';

const cliPath = fileURLToPath(new URL('../cli.js', import.meta.url));
const fixed = Date.parse('2026-12-03T10:00:00.000Z');
const paused = error => error?.code === 'AUTOMATIC_MEMORY_PAUSED';
const primaryFiles = path => Object.fromEntries(['', '-wal', '-shm'].map(suffix => [suffix, existsSync(path + suffix) ? readFileSync(path + suffix) : null]));

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-ltm-control-integration-'));
  const path = join(directory, 'memory.db'), store = new MemoryStore(path), sidecar = path + '.automatic.sqlite';
  let now = fixed;
  const state = new AutomaticMemoryState(sidecar, { now: () => now });
  const definitions = new Map(), removers = [];
  const ctx = { tools: { register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); } } };
  const beforeWrite = createMemoryWriteGuard(state, exec => exec.scope ?? '');
  removers.push(...registerMemoryTools(ctx, store, value => value, { scopeForExec: exec => exec.scope ?? '', beforeWrite }));
  const markdownPath = join(directory, 'entries.md');
  removers.push(...registerSessionMemoryTools(ctx, store, value => value, { scopeForExec: exec => exec.scope ?? '', markdownPath, beforeWrite, now: () => now }));
  const exec = (scope = 'project-a', sessionId = 'session-a') => ({ scope, agent: { session: { id: sessionId } }, signal: new AbortController().signal });
  const invoke = async (name, args = {}, execution = exec()) => JSON.parse(await definitions.get(name).execute(args, execution));
  t.after(() => { removers.reverse().forEach(remove => remove()); store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { directory, path, store, sidecar, state, definitions, markdownPath, exec, invoke, setTime: value => { now = value; } };
}

async function cli(args, options = {}) {
  let stdout = '', stderr = '';
  const code = await executeCli(args, { stdout: { write: text => { stdout += text; } }, stderr: { write: text => { stderr += text; } }, ...options });
  return { code, out: stdout ? JSON.parse(stdout) : null, error: stderr ? JSON.parse(stderr).error : null };
}

function childCli(path, args) {
  const result = spawnSync(process.execPath, [cliPath, '--db', path, ...args], { encoding: 'utf8', timeout: 20000 });
  assert.equal(result.error, undefined);
  return { code: result.status, out: result.stdout ? JSON.parse(result.stdout) : null, error: result.stderr ? JSON.parse(result.stderr).error : null };
}

test('all seven ordinary mutators are hard-blocked while paused and read entrances remain usable', async t => {
  const h = fixture(t);
  const target = h.store.save({ text: 'Existing preferred testing language.', scope: 'project-a' });
  const source = h.store.save({ text: 'Independent source constraint.', scope: 'project-a' });
  const original = h.store.exportData();
  h.state.setPaused({ scope: 'project-a', sessionId: 'session-a', level: 'session', paused: true });
  const writes = [
    ['ltm_save', { title: 'New title', content: 'A new durable fact.' }],
    ['ltm_delete', { id: target.id, expectedRevision: target.revision }],
    ['memory_write', { text: 'A separate candidate assertion.' }],
    ['memory_forget', { id: target.id, expectedRevision: target.revision }],
    ['memory_update', { id: target.id, expectedRevision: target.revision, text: 'Changed assertion.' }],
    ['memory_confirm', { id: target.id, expectedRevision: target.revision, sources: [{ type: 'user_statement', ref: 'fixture:verification' }] }],
    ['memory_merge', { targetId: target.id, sourceIds: [source.id], text: 'Both assertions retained.', expectedRevision: target.revision, expectedSourceRevisions: [{ id: source.id, revision: source.revision }] }],
  ];
  for (const [name, args] of writes) await assert.rejects(h.invoke(name, args), paused, name);
  for (const [name, args] of [
    ['ltm_search', { query: 'preferred' }], ['ltm_read', { id: target.id }], ['ltm_history', { id: target.id }],
    ['memory_search', { query: 'preferred' }], ['memory_list', { scope: 'project-a' }], ['memory_list_page', {}],
  ]) assert.ok(await h.invoke(name, args), name);
  const after = h.store.exportData();
  assert.deepEqual(after.memories, original.memories);
  assert.deepEqual(after.revisions, original.revisions);
  assert.equal(h.state.list({ scope: 'project-a' }).length, 0);
  assert.equal(existsSync(h.markdownPath), false);
});

test('paused target projects resist writes initiated from an unpaused project', async t => {
  const h = fixture(t);
  const target = h.store.save({ text: 'Protected project fact.', scope: 'project-a' });
  const other = h.store.save({ text: 'Other project fact.', scope: 'project-b' });
  h.state.setPaused({ scope: 'project-a', sessionId: 'session-a', level: 'project', paused: true });
  const fromOther = h.exec('project-b', 'session-b');
  const writes = [
    ['ltm_save', { id: target.id, expectedRevision: target.revision, title: 'Replacement', content: 'Must be blocked.' }],
    ['ltm_delete', { id: target.id, expectedRevision: target.revision }],
    ['memory_forget', { id: target.id, expectedRevision: target.revision }],
    ['memory_update', { id: target.id, expectedRevision: target.revision, text: 'Must be blocked.' }],
    ['memory_confirm', { id: target.id, expectedRevision: target.revision, sources: [{ type: 'user_statement', ref: 'fixture:check' }] }],
    ['memory_merge', { targetId: other.id, sourceIds: [target.id], text: 'Do not retire a paused source.', expectedRevision: other.revision, expectedSourceRevisions: [{ id: target.id, revision: target.revision }] }],
  ];
  for (const [name, args] of writes) await assert.rejects(h.invoke(name, args, fromOther), paused, name);
  assert.equal(h.store.get(target.id).revision, 1);
  assert.equal(h.store.get(other.id).revision, 1);
  const independent = await h.invoke('memory_write', { text: 'Other project remains writable.' }, fromOther);
  assert.equal(independent.written, true);
  assert.equal(independent.record.scope, 'project-b');
});

test('manual proposal and approval obey pause while explicit discard still succeeds without Markdown', async t => {
  const h = fixture(t);
  const candidate = await h.invoke('memory_session_propose', { text: 'An explicit candidate awaiting separate approval.' });
  h.setTime(fixed + 1000);
  h.state.setPaused({ scope: 'project-a', sessionId: 'session-a', level: 'session', paused: true });
  await assert.rejects(h.invoke('memory_session_propose', { text: 'Do not retain a candidate during pause.' }), paused);
  await assert.rejects(h.invoke('memory_session_confirm', { candidateId: candidate.candidateId, approved: true }), paused);
  assert.equal(h.store.list().length, 0);
  assert.equal(existsSync(h.markdownPath), false);
  assert.equal((await h.invoke('memory_session_confirm', { candidateId: candidate.candidateId, approved: false })).status, 'discarded');
  assert.equal((await h.invoke('memory_session_confirm', { candidateId: candidate.candidateId, approved: false })).status, 'candidate_not_found_or_expired');
  assert.equal(existsSync(h.markdownPath), false);
});

test('manual candidates are session-isolated within one project, including rejection', async t => {
  const h = fixture(t);
  const candidate = await h.invoke('memory_session_propose', { text: 'Only the proposing session may resolve this.' });
  const other = h.exec('project-a', 'session-b');
  for (const approved of [true, false]) assert.equal((await h.invoke('memory_session_confirm', { candidateId: candidate.candidateId, approved }, other)).status, 'candidate_not_found_or_expired');
  assert.equal(h.store.list().length, 0);
  assert.equal(existsSync(h.markdownPath), false);
  const saved = await h.invoke('memory_session_confirm', { candidateId: candidate.candidateId, approved: true });
  assert.equal(saved.written, true);
  assert.equal(saved.markdown.status, 'written');
  assert.equal(h.store.list().length, 1);
});

test('blocked or rejected manual confirmation cannot append to an existing Markdown file', async t => {
  const h = fixture(t);
  writeFileSync(h.markdownPath, '# Existing user notes\n\nPreserve this exactly.\n');
  const original = readFileSync(h.markdownPath);
  const candidate = await h.invoke('memory_session_propose', { text: 'A candidate that will not be approved.' });
  h.state.setPaused({ scope: 'project-a', sessionId: 'session-a', level: 'project', paused: true });
  await assert.rejects(h.invoke('memory_session_confirm', { candidateId: candidate.candidateId, approved: true }), paused);
  assert.deepEqual(readFileSync(h.markdownPath), original);
  await h.invoke('memory_session_confirm', { candidateId: candidate.candidateId, approved: false });
  assert.deepEqual(readFileSync(h.markdownPath), original);
  assert.equal(h.store.list().length, 0);
});

test('CLI parses explicit controls and rejects invalid arguments before sidecar creation', async t => {
  const h = fixture(t);
  const parsed = parseCliArguments(['--db', h.path, 'pause', '--scope', 'project-a', '--session-id', 'session-a', '--level', 'session']);
  assert.equal(parsed.command, 'pause');
  assert.deepEqual(parsed.options, { scope: 'project-a', 'session-id': 'session-a', level: 'session' });
  for (const args of [
    ['pause'], ['pause', '--level', 'session'], ['pause', '--level', 'project'], ['pause', '--level', 'unknown'],
    ['resume', '--level', 'session'], ['resume', '--level', 'project'],
    ['pause', '--level', 'session', '--level', 'project'], ['status', '--level', 'session'], ['receipts', '--limit', '0'],
  ]) {
    const result = await cli(['--db', h.path, ...args]);
    assert.equal(result.code, 1, JSON.stringify(args));
    assert.ok(result.error);
    assert.equal(existsSync(h.sidecar), false, JSON.stringify(args));
  }
});

test('CLI session pause and resume persist across processes without pausing a different session', t => {
  const h = fixture(t);
  let result = childCli(h.path, ['pause', '--scope', 'project-a', '--session-id', 'session-a', '--level', 'session']);
  assert.equal(result.code, 0); assert.equal(result.out.paused, true);
  const reopened = new AutomaticMemoryState(h.sidecar);
  assert.deepEqual(reopened.status({ scope: 'project-a', sessionId: 'session-a' }).pausedBy, ['session']);
  assert.equal(reopened.status({ scope: 'project-a', sessionId: 'session-b' }).paused, false);
  assert.equal(childCli(h.path, ['status', '--scope', 'project-a', '--session-id', 'session-a']).out.paused, true);
  result = childCli(h.path, ['resume', '--scope', 'project-a', '--session-id', 'session-a', '--level', 'session']);
  assert.equal(result.code, 0); assert.equal(result.out.paused, false);
  assert.equal(new AutomaticMemoryState(h.sidecar).status({ scope: 'project-a', sessionId: 'session-a' }).paused, false);
});

test('CLI project pause and resume persist across processes and compose with session pause', t => {
  const h = fixture(t);
  assert.equal(childCli(h.path, ['pause', '--scope', 'project-a', '--level', 'project']).code, 0);
  assert.equal(childCli(h.path, ['pause', '--scope', 'project-a', '--session-id', 'session-a', '--level', 'session']).code, 0);
  let state = new AutomaticMemoryState(h.sidecar);
  assert.deepEqual(state.status({ scope: 'project-a', sessionId: 'session-a' }).pausedBy, ['project', 'session']);
  assert.deepEqual(state.status({ scope: 'project-a', sessionId: 'session-b' }).pausedBy, ['project']);
  assert.equal(state.status({ scope: 'project-b', sessionId: 'session-b' }).paused, false);
  assert.equal(childCli(h.path, ['resume', '--scope', 'project-a', '--level', 'project']).code, 0);
  state = new AutomaticMemoryState(h.sidecar);
  assert.deepEqual(state.status({ scope: 'project-a', sessionId: 'session-a' }).pausedBy, ['session']);
  assert.equal(state.status({ scope: 'project-a', sessionId: 'session-b' }).paused, false);
});

test('CLI administrator resolution releases old-session backlog for an actual new-session automatic save', async t => {
  const h = fixture(t), ids = [];
  for (let index = 0; index < 32; index++) {
    const id = h.state.begin({ scope: 'project-a', sessionId: 'old-' + index, reviewId: 'old-review-' + index, throughSeq: 0, action: 'apply' });
    h.state.complete(id, { status: 'failed', code: 'operation_error' }); ids.push(id);
  }
  const definitions = new Map(), quote = '保留当前项目的失败测试结果。';
  const evidence = { sessionId: 'new-session', throughSeq: 1, events: [{ seq: 1, type: 'user/message', text: quote, hash: hashContent(quote), at: new Date(fixed).toISOString() }] };
  const disposers = registerAutomaticMemoryTools({ tools: { register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); } } }, h.store, value => value, { scopeForExec: () => 'project-a', evidenceForExec: () => evidence, controlState: h.state });
  t.after(() => disposers.reverse().forEach(dispose => dispose()));
  const invoke = async (name, args) => JSON.parse(await definitions.get(name).execute(args, h.exec('project-a', 'new-session')));
  const review = await invoke('memory_session_review', {});
  const args = { reviewId: review.reviewId, action: 'create', text: quote, kind: 'constraint', reason: '用户明确表达项目约束。', evidence: [{ seq: 1, quote }] };
  await assert.rejects(invoke('memory_session_apply', args), /queue is full/u);
  await assert.rejects(invoke('memory_session_apply', { ...args, resolveReceiptIds: [ids[0]] }), /this session and scope/u);
  const status = childCli(h.path, ['status', '--scope', 'project-a', '--session-id', 'new-session']);
  assert.equal(status.out.pendingCount, 0); assert.equal(status.out.projectBlockedCount, 32); assert.equal(status.out.projectQueueFull, true);
  const primaryBefore = primaryFiles(h.path);
  const resolved = childCli(h.path, ['resolve-receipts', '--scope', 'project-a', '--receipt-ids', ids[0], '--resolution', 'deliberate_skip']);
  assert.equal(resolved.code, 0, JSON.stringify(resolved.error));
  assert.equal(resolved.out.receipt.action, 'admin_resolve'); assert.equal(resolved.out.receipt.code, 'deliberate_skip');
  assert.deepEqual(primaryFiles(h.path), primaryBefore, 'Operational resolution never opens or edits the primary store.');
  const result = await invoke('memory_session_apply', args);
  assert.equal(result.status, 'saved'); assert.equal(result.record.scope, 'project-a');
  assert.equal(h.store.list().length, 1); assert.equal(h.state.status({ scope: 'project-a' }).projectBlockedCount, 31);
  assert.equal(definitions.has('resolve-receipts'), false);
});

test('CLI administrator resolution requires explicit scope, IDs and enum and rejects mixed or stale IDs without writes', async t => {
  const h = fixture(t);
  for (const args of [[], ['--scope', 'project-a'], ['--scope', 'project-a', '--receipt-ids', 'missing'], ['--scope', 'project-a', '--receipt-ids', 'missing', '--resolution', 'free-form reason']]) {
    const result = await cli(['--db', h.path, 'resolve-receipts', ...args]);
    assert.equal(result.code, 1); assert.equal(existsSync(h.sidecar), false);
  }
  const first = h.state.begin({ scope: 'project-a', sessionId: 'old-a', reviewId: 'r-a', throughSeq: 0, action: 'apply' });
  const other = h.state.begin({ scope: 'project-b', sessionId: 'old-b', reviewId: 'r-b', throughSeq: 0, action: 'apply' });
  const primaryBefore = primaryFiles(h.path);
  for (const ids of [first + ',missing', first + ',' + other, first + ',' + first]) {
    const before = readFileSync(h.sidecar);
    const result = await cli(['--db', h.path, 'resolve-receipts', '--scope', 'project-a', '--receipt-ids', ids, '--resolution', 'handled_externally']);
    assert.equal(result.code, 1); assert.deepEqual(readFileSync(h.sidecar), before);
  }
  const result = await cli(['--db', h.path, 'resolve-receipts', '--scope', 'project-a', '--receipt-ids', first, '--resolution', 'handled_externally'], { storeFactory: () => { throw new Error('Must not open main store.'); } });
  assert.equal(result.code, 0); assert.equal(result.out.receipt.status, 'admin_resolved');
  assert.equal(h.state.status({ scope: 'project-b' }).unresolvedCount, 1);
  assert.deepEqual(primaryFiles(h.path), primaryBefore);
});

test('no-sidecar diagnostics never open the primary store or change DB/WAL/SHM bytes', async t => {
  const h = fixture(t);
  h.store.save({ text: 'PRIVATE_MAIN_MEMORY_MUST_NOT_BE_RETURNED', scope: 'project-a' });
  assert.equal(existsSync(h.path + '-wal'), true);
  assert.equal(existsSync(h.path + '-shm'), true);
  const originalFiles = primaryFiles(h.path), originalNames = readdirSync(h.directory).sort();
  for (const command of ['status', 'receipts', 'holds', 'unresolved']) {
    const result = await cli(['--db', h.path, command, '--scope', 'project-a', '--session-id', 'session-a'], { storeFactory: () => { throw new Error('Diagnostics must not open the primary store.'); } });
    assert.equal(result.code, 0);
    assert.equal(result.out.readOnly, true);
    assert.equal(JSON.stringify(result.out).includes('PRIVATE_MAIN_MEMORY'), false);
    assert.equal(existsSync(h.sidecar), false);
    assert.deepEqual(primaryFiles(h.path), originalFiles);
    assert.deepEqual(readdirSync(h.directory).sort(), originalNames);
  }
});

test('diagnostics on absent databases create neither primary nor operational state files', async t => {
  const h = fixture(t);
  const missing = join(h.directory, 'absent', 'never-created.db');
  for (const command of ['status', 'receipts', 'holds', 'unresolved']) {
    const result = await cli(['--db', missing, command]);
    assert.equal(result.code, 1);
    assert.equal(existsSync(missing), false);
    assert.equal(existsSync(missing + '.automatic.sqlite'), false);
    assert.equal(existsSync(join(h.directory, 'absent')), false);
  }
});
