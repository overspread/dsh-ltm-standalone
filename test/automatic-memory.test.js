import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { MemoryStore, hashContent } from '../lib/store.js';
import { AutomaticMemoryState } from '../lib/automatic-state.js';
import { createEvidenceForExec, SESSION_EVIDENCE_PROJECTION as projection } from '../lib/session-evidence.js';
import { factValidityOf } from '../lib/fact-validity.js';
import { AUTOMATIC_MEMORY_PROMPT, registerAutomaticMemoryTools } from '../lib/automatic-memory.js';

function harness(t, options = {}) {
  const { toolFactory = defineTool, ...toolOptions } = options;
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ltm-auto-'));
  const store = new MemoryStore(join(dir, 'memory.sqlite'));
  const definitions = new Map();
  const state = { time: Date.now(), sessionId: 'session-real', scope: 'project-a', events: [{ seq: 0, type: 'user/message', text: '今后请用简体中文。当前项目的服务端口由 3080 改成 3081，仍只监听本机。', at: '2026-12-02T01:00:00.000Z' }], throughSeq: 0 };
  const controlState = toolOptions.controlState ?? new AutomaticMemoryState(store.path + '.automatic.sqlite', { now: () => state.time });
  const evidenceForExec = exec => ({ sessionId: exec.sessionId ?? state.sessionId, events: state.events.map(event => ({ ...event, hash: event.hash ?? hashContent(event.text) })), throughSeq: state.throughSeq, hasEarlier: false, hasMore: false });
  const ctx = { tools: { register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); } } };
  const disposers = registerAutomaticMemoryTools(ctx, store, toolFactory, { scopeForExec: exec => exec.scope ?? state.scope, evidenceForExec, now: () => state.time, controlState, ...toolOptions });
  const exec = { signal: new AbortController().signal };
  const run = async (name, args, overrides = {}) => JSON.parse(await definitions.get(name).execute(args, { ...exec, ...overrides }));
  const review = async (queries = []) => run('memory_session_review', { queries });
  const create = (reviewId, extra = {}) => run('memory_session_apply', { reviewId, action: 'create', text: '用户偏好以后用简体中文回复。', kind: 'preference', reason: '用户明确表达了持续语言偏好。', evidence: [{ seq: 0, quote: '今后请用简体中文。' }], ...extra });
  t.after(() => { disposers.reverse().forEach(dispose => dispose()); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, state, definitions, exec, run, review, create, controlState, directory: dir };
}
function mirrorHarness(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-ltm-auto-mirror-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const markdownPath = join(directory, 'entries.md');
  return { ...harness(t, { markdownPath }), markdownPath };
}
const updateArgs = (review, target, extra = {}) => ({ reviewId: review.reviewId, action: 'update', targetId: target.id, expectedRevision: target.revision, expectedContentHash: hashContent(target.content), relation: 'supersedes', text: '当前项目服务使用 3081 端口，仍只监听本机。', reason: '用户明确将端口从 3080 改成 3081，监听限制保持。', evidence: [{ seq: 0, quote: '当前项目的服务端口由 3080 改成 3081，仍只监听本机。' }], ...extra });

test('automatic tools compile with SDK, expose exact evidence and create an unverified archive assertion', async t => {
  const h = harness(t); const review = await h.review();
  assert.equal(h.definitions.size, 5); assert.equal(review.events[0].seq, 0); assert.equal(review.throughSeq, 0);
  assert.equal(review.events[0].hash, hashContent(h.state.events[0].text));
  const result = await h.create(review.reviewId);
  assert.equal(result.status, 'saved'); assert.equal(result.record.scope, 'project-a'); assert.equal(result.record.tier, 'archive'); assert.equal(result.record.verifiedAt, null);
  assert.ok(result.record.sources.some(source => source.ref === 'session:session-real@0' && source.quote === '今后请用简体中文。' && source.hash === review.events[0].hash));
  assert.ok(result.record.sources.some(source => source.type === 'automatic_memory_operation'));
});

test('create retries and existing equivalent facts do not produce another memory', async t => {
  const h = harness(t); const review = await h.review(); const first = await h.create(review.reviewId);
  const retried = await h.create(review.reviewId);
  assert.equal(first.written, true); assert.equal(retried.status, 'duplicate_not_saved');
  assert.equal(h.store.list().length, 1); assert.equal(h.store.history(first.record.id).length, 1);
});

test('automatic creates mirror dated escaped memories while preserving existing Markdown and deduping retries', async t => {
  const h = mirrorHarness(t);
  const original = '# 人工记事\n\n这段旧内容应保留。\n';
  writeFileSync(h.markdownPath, original);
  const review = await h.review();
  const content = '用户偏好以后用简体中文回复。\n[保留条件]';
  const first = await h.create(review.reviewId, { text: content, tags: ['preference'] });
  assert.equal(first.status, 'saved'); assert.equal(first.markdown.status, 'written');
  const markdown = readFileSync(h.markdownPath, 'utf8');
  assert.ok(markdown.startsWith(original));
  const recordedAt = new Date(first.record.updatedAt), pad = value => String(value).padStart(2, '0');
  assert.ok(markdown.includes('## '+recordedAt.getFullYear()+'-'+pad(recordedAt.getMonth()+1)+'-'+pad(recordedAt.getDate())));
  assert.ok(markdown.includes(pad(recordedAt.getHours())+':'+pad(recordedAt.getMinutes())));
  assert.ok(markdown.includes('用户偏好以后用简体中文回复。 '+String.fromCharCode(92)+'[保留条件'+String.fromCharCode(92)+']'));
  assert.match(markdown, /\[preference\]/u);
  const retry = await h.create(review.reviewId, { text: content, tags: ['preference'] });
  assert.equal(retry.status, 'duplicate_not_saved'); assert.equal(retry.markdown.status, 'already_written');
  assert.equal(readFileSync(h.markdownPath, 'utf8'), markdown);
  assert.equal(h.store.history(first.record.id).length, 1);
});

test('automatic nonwrites, ordinary duplicates, rejected writes and paused operations never create a Markdown mirror', async t => {
  const h = mirrorHarness(t); const review = await h.review();
  assert.equal((await h.run('memory_session_apply', { reviewId: review.reviewId, action: 'skip', reason: '一次性内容无需保存。' })).status, 'skipped');
  assert.equal((await h.run('memory_session_apply', { reviewId: review.reviewId, action: 'hold', reason: '条件尚不明确。' })).status, 'held');
  await assert.rejects(h.create(review.reviewId, { evidence: [{ seq: 0, quote: '并不存在的来源。' }] }), /verbatim/u);
  h.store.writeMemory({ text: '用户偏好以后用简体中文回复。', scope: 'project-a', kind: 'preference' });
  const duplicate = await h.create(review.reviewId);
  assert.equal(duplicate.status, 'duplicate_not_saved');
  assert.equal(existsSync(h.markdownPath), false);
  await h.run('memory_session_pause', { level: 'session' });
  assert.equal((await h.create(review.reviewId)).status, 'saving_paused');
  assert.equal(existsSync(h.markdownPath), false);
});

test('related automatic assertions do not create a Markdown mirror', async t => {
  const h = mirrorHarness(t);
  h.store.writeMemory({ text: '用户长期偏好：所有技术答复和操作说明默认使用简体中文，保留必要的代码英文标识符。', scope: 'project-a' });
  const review = await h.review();
  const result = await h.create(review.reviewId, { text: '用户长期偏好：所有技术答复和操作说明默认使用简体中文，保留必要的英文代码标识符。' });
  assert.equal(result.status, 'related_not_saved'); assert.equal(existsSync(h.markdownPath), false);
});

test('automatic Markdown failure preserves the committed memory and the same operation can repair the mirror', async t => {
  const h = mirrorHarness(t); mkdirSync(h.markdownPath);
  const review = await h.review(); const first = await h.create(review.reviewId);
  assert.equal(first.status, 'saved'); assert.equal(first.written, true); assert.equal(first.markdown.status, 'failed');
  assert.equal(h.store.list().length, 1); assert.equal(h.store.history(first.record.id).length, 1);
  assert.equal((await h.run('memory_session_finish', { reviewId: review.reviewId })).status, 'review_incomplete');
  const failed = await h.run('memory_session_status', { kind: 'unresolved' });
  assert.ok(failed.receipts.some(receipt => receipt.code === 'markdown_write_failed'));
  rmSync(h.markdownPath, { recursive: true });
  const repaired = await h.create(review.reviewId);
  assert.equal(repaired.status, 'duplicate_not_saved'); assert.equal(repaired.written, false); assert.equal(repaired.markdown.status, 'written');
  const markdown = readFileSync(h.markdownPath, 'utf8');
  assert.match(markdown, /用户偏好以后用简体中文回复。/u);
  assert.equal((await h.create(review.reviewId)).markdown.status, 'already_written');
  assert.equal(readFileSync(h.markdownPath, 'utf8'), markdown);
  assert.equal(h.store.history(first.record.id).length, 1);
  assert.equal((await h.run('memory_session_status', {})).unresolvedCount, 0);
  assert.equal((await h.run('memory_session_finish', { reviewId: review.reviewId })).status, 'review_completed');
});

test('a fresh review cannot clear a failed update mirror until the committed current revision is mirrored', async t => {
  const h = mirrorHarness(t); mkdirSync(h.markdownPath);
  const target = h.store.writeMemory({ text: '当前项目服务使用 3080 端口，只监听本机。', scope: 'project-a' }).record;
  const review = await h.review(['服务']);
  const first = await h.run('memory_session_apply', updateArgs(review, target));
  assert.equal(first.status, 'updated'); assert.equal(first.written, true); assert.equal(first.markdown.status, 'failed');
  assert.equal(h.store.get(target.id).revision, 2);

  h.state.time += 1000;
  h.state.events.push({ seq: 1, type: 'user/message', text: '顺便查看一下 README 的位置。', at: new Date(h.state.time).toISOString() });
  h.state.throughSeq = 1;
  await assert.rejects(h.run('memory_session_apply', updateArgs(review, target)), /evidence advanced/u);
  const afterStaleRetry = await h.run('memory_session_status', { kind: 'unresolved' });
  assert.ok(afterStaleRetry.receipts.some(receipt => receipt.id === first.receiptId && receipt.code === 'markdown_write_failed'));
  const fresh = await h.review(['服务']);
  assert.notEqual(fresh.reviewId, review.reviewId);
  const args = updateArgs(fresh, h.store.get(target.id));
  const stillBlocked = await h.run('memory_session_apply', args);
  assert.equal(stillBlocked.status, 'duplicate_not_saved'); assert.equal(stillBlocked.written, false);
  assert.equal(stillBlocked.markdown.status, 'failed');
  assert.equal(h.store.get(target.id).revision, 2);
  assert.equal((await h.run('memory_session_finish', { reviewId: fresh.reviewId })).status, 'review_incomplete');
  const failed = await h.run('memory_session_status', { kind: 'unresolved' });
  assert.ok(failed.receipts.some(receipt => receipt.code === 'markdown_write_failed'));

  rmSync(h.markdownPath, { recursive: true });
  const repaired = await h.run('memory_session_apply', args);
  assert.equal(repaired.status, 'duplicate_not_saved'); assert.equal(repaired.written, false); assert.equal(repaired.markdown.status, 'written');
  assert.equal(h.store.get(target.id).revision, 2); assert.equal(h.store.history(target.id).length, 2);
  const markdown = readFileSync(h.markdownPath, 'utf8');
  assert.equal((markdown.match(/当前项目服务使用 3081 端口，仍只监听本机。/gu) ?? []).length, 1);
  assert.equal((await h.run('memory_session_status', {})).unresolvedCount, 0);
  assert.equal((await h.run('memory_session_finish', { reviewId: fresh.reviewId })).status, 'review_completed');
});

test('automatic Markdown can be explicitly disabled without affecting database writes', async t => {
  const h = harness(t, { markdownPath: null }); const review = await h.review();
  const result = await h.create(review.reviewId);
  assert.equal(result.written, true); assert.equal(result.markdown.status, 'not_configured');
  assert.equal(existsSync(join(h.directory, 'entries.md')), false);
});

test('similar wording returns related facts for review without a force path', async t => {
  const h = harness(t); h.store.writeMemory({ text: '用户长期偏好：所有技术答复和操作说明默认使用简体中文，保留必要的代码英文标识符。', scope: 'project-a' });
  const review = await h.review();
  const result = await h.create(review.reviewId, { text: '用户长期偏好：所有技术答复和操作说明默认使用简体中文，保留必要的英文代码标识符。' });
  assert.equal(result.status, 'related_not_saved'); assert.equal(result.related.length, 1); assert.equal(h.store.list().length, 1);
  await assert.rejects(h.create(review.reviewId, { force: true }), /unsupported fields/);
});

test('updates retain still-applicable conditions, original scope, tags, core tier, pinning and historical evidence', async t => {
  const h = harness(t); let target = h.store.writeMemory({ text: '当前项目服务使用 3080 端口，只监听本机。', scope: 'project-a', tags: ['network'], pinned: true, kind: 'project_decision', sources: [{ type: 'document', ref: 'actual-decision-1' }] }).record;
  target = h.store.confirm(target.id, target.revision, { sources: [{ type: 'inspection', ref: 'actual-observation-1' }] });
  assert.ok(target.verifiedAt);
  const review = await h.review(['服务']);
  const result = await h.run('memory_session_apply', updateArgs(review, target, { tags: ['port'] }));
  assert.equal(result.status, 'updated'); assert.equal(result.record.content, '当前项目服务使用 3081 端口，仍只监听本机。');
  assert.equal(result.record.scope, target.scope); assert.equal(result.record.pinned, true); assert.equal(result.record.tier, 'core'); assert.deepEqual(result.record.tags, ['network', 'port']); assert.equal(result.record.verifiedAt, null);
  assert.ok(result.record.sources.some(source => source.ref === 'memory:' + target.id + '@' + target.revision && source.hash === hashContent(target.content)));
  assert.ok(result.record.sources.some(source => source.ref === 'actual-decision-1'));
  assert.equal(h.store.history(target.id)[1].content, target.content);
});

test('same update and provenance replay returns already_applied without an extra revision', async t => {
  const h = mirrorHarness(t); const target = h.store.writeMemory({ text: '当前项目服务使用 3080 端口，只监听本机。', scope: 'project-a', tags: ['network'] }).record;
  const review = await h.review(); const args = updateArgs(review, target);
  const first = await h.run('memory_session_apply', args); const second = await h.run('memory_session_apply', args);
  assert.equal(first.status, 'updated'); assert.equal(second.status, 'already_applied'); assert.equal(h.store.get(target.id).revision, 2);
  assert.equal(first.markdown.status, 'written'); assert.equal(second.markdown.status, 'already_written');
  const markdown = readFileSync(h.markdownPath, 'utf8');
  assert.equal((markdown.match(/当前项目服务使用 3081 端口，仍只监听本机。/gu) ?? []).length, 1);
  assert.equal(markdown.includes('3080'), false); assert.match(markdown, /\[network\]/u);
});

test('stale target version and hash are rejected without replacing independent changes', async t => {
  const h = harness(t); const target = h.store.writeMemory({ text: '当前项目服务使用 3080 端口，只监听本机。', scope: 'project-a' }).record;
  const review = await h.review();
  await assert.rejects(h.run('memory_session_apply', updateArgs(review, target, { expectedContentHash: '0'.repeat(64) })), /match a fully read candidate/);
  h.store.update(target.id, { content: '另一个写入方已改为 4080，并保留监听限制。' }, target.revision);
  await assert.rejects(h.run('memory_session_apply', updateArgs(review, target)), /changed; start a new review/);
  assert.equal(h.store.get(target.id).content, '另一个写入方已改为 4080，并保留监听限制。');
});

test('automatic review and update cannot modify global or another project memory', async t => {
  const h = harness(t); const global = h.store.writeMemory({ text: '全局服务约束必须保留。', scope: '' }).record; const other = h.store.writeMemory({ text: '另一项目服务约束必须保留。', scope: 'project-b' }).record;
  const review = await h.review(['服务']); assert.equal(review.candidates.length, 0);
  for (const target of [global, other]) await assert.rejects(h.run('memory_session_apply', updateArgs(review, target)), /match a fully read candidate/);
  await assert.rejects(h.run('memory_session_apply', { reviewId: review.reviewId, action: 'skip', reason: '无需保存。' }, { scope: 'project-b' }), /scope changed/);
});

test('reviews are bound to real sessions and exact scope even when candidate text is identical', async t => {
  const h = harness(t); const review = await h.review();
  await assert.rejects(h.run('memory_session_apply', { reviewId: review.reviewId, action: 'skip', reason: '无需保存。' }, { sessionId: 'different-session' }), /another session/);
  await assert.rejects(h.run('memory_session_apply', { reviewId: review.reviewId, action: 'hold', reason: '条件不清。' }, { scope: 'project-b' }), /scope changed/);
  h.state.sessionId = ''; await assert.rejects(h.review(), /sessionId/);
  assert.equal(h.store.list().length, 0);
});

test('only captured exact user or tool quotations are accepted; forged hashes and assistant sources fail', async t => {
  const h = harness(t); const review = await h.review();
  await assert.rejects(h.create(review.reviewId, { evidence: [{ seq: 0, quote: '不存在的用户承诺。' }] }), /verbatim/);
  await assert.rejects(h.create(review.reviewId, { evidence: [{ seq: 99, quote: '今后请用简体中文。' }] }), /verbatim/);
  await assert.rejects(h.create(review.reviewId, { evidence: [{ seq: 0, quote: '今后请用简体中文。', ref: 'invented' }] }), /unsupported fields|not a declared property/);
  h.state.events[0].hash = 'a'.repeat(64); await assert.rejects(h.review(), /hash/); delete h.state.events[0].hash;
  h.state.events[0].type = 'assistant/message'; await assert.rejects(h.review(), /actual user/);
  assert.equal(h.store.list().length, 0);
});

test('a committed tool observation can supersede an environment snapshot without pretending to verify it', async t => {
  const h = harness(t); h.state.events = [{ seq: 1, type: 'tool/result', text: 'TCP inspection: port=3081; host=127.0.0.1' }]; h.state.throughSeq = 1;
  const target = h.store.writeMemory({ text: '该服务曾观测到本机 3080 端口。', scope: 'project-a', kind: 'environment_snapshot' }).record;
  const review = await h.review();
  const result = await h.run('memory_session_apply', updateArgs(review, target, { text: '本次 TCP 检查观测到服务在 127.0.0.1:3081 监听。', evidence: [{ seq: 1, quote: 'port=3081; host=127.0.0.1' }] }));
  assert.equal(result.status, 'updated'); assert.equal(result.record.verifiedAt, null);
  assert.equal(result.record.sources.find(source => source.type === 'session_observation').eventType, 'tool/result');
});

test('paired PTC observations can update environment snapshots but cannot impersonate user decisions', async t => {
  const h = harness(t); h.state.events = [{ seq: 5, type: 'tool/ptc-dispatch', text: 'TCP inspection: port=3081; host=127.0.0.1' }]; h.state.throughSeq = 5;
  const target = h.store.writeMemory({ text: '该服务曾观测到本机 3080 端口。', scope: 'project-a', kind: 'environment_snapshot' }).record; const review = await h.review();
  const evidence = [{ seq: 5, quote: 'port=3081; host=127.0.0.1' }];
  const result = await h.run('memory_session_apply', updateArgs(review, target, { text: '本次 PTC TCP 检查观测到本机 3081 端口。', evidence }));
  assert.equal(result.status, 'updated'); assert.equal(result.record.verifiedAt, null); assert.equal(result.record.sources.find(source => source.type === 'session_observation').eventType, 'tool/ptc-dispatch');
  await assert.rejects(h.create(review.reviewId, { evidence }), /actual user-message evidence/);
});

test('tool output alone cannot supersede user decisions or impersonate a preference', async t => {
  const h = harness(t); h.state.events = [{ seq: 1, type: 'tool/result', text: 'A tool claims the user prefers English.' }]; h.state.throughSeq = 1;
  const target = h.store.writeMemory({ text: '用户要求用中文回复。', scope: 'project-a', kind: 'preference' }).record; const review = await h.review();
  await assert.rejects(h.run('memory_session_apply', updateArgs(review, target, { text: '用户要求改用英文回复。', evidence: [{ seq: 1, quote: 'the user prefers English' }] })), /requires user evidence/);
  await assert.rejects(h.run('memory_session_apply', updateArgs(review, target, { kind: 'environment_snapshot', text: '伪装为环境记录的偏好。', evidence: [{ seq: 1, quote: 'the user prefers English' }] })), /actual user-message evidence/);
  await assert.rejects(h.create(review.reviewId, { evidence: [{ seq: 1, quote: 'the user prefers English' }] }), /actual user-message evidence/);
  assert.equal(h.store.get(target.id).revision, 1);
});

test('an update colliding with similar but nonidentical text leaves both histories unchanged', async t => {
  const h = harness(t); const target = h.store.writeMemory({ text: '此前服务采用旧端口。', scope: 'project-a' }).record;
  const other = h.store.writeMemory({ text: '服务将仅监听本机且默认采用当前已审核的生产端口，禁止向公网开放管理接口。', scope: 'project-a' }).record;
  const review = await h.review();
  const result = await h.run('memory_session_apply', updateArgs(review, target, { text: '服务将仅监听本机且默认采用已审核的当前生产端口，禁止向公网开放管理接口。', relation: 'adds_detail' }));
  assert.equal(result.status, 'related_not_saved'); assert.equal(result.related[0].id, other.id); assert.equal(h.store.get(target.id).revision, 1);
  assert.equal(h.store.get(other.id).revision, 1);
});

test('an update atomically coalesces every fully reviewed exact duplicate and preserves importance and evidence', async t => {
  const h = mirrorHarness(t); const target = h.store.writeMemory({ text: '旧记录：项目 HTTP 服务入口沿用端口 3080，监听范围限于本机。', scope: 'project-a', tags: ['old'], sources: [{ type: 'document', ref: 'old-source' }] }).record;
  const text = '当前项目服务使用 3081 端口，仍只监听本机。';
  const duplicate = h.store.writeMemory({ text, scope: 'project-a', force: true, pinned: true, tags: ['important'], sources: [{ type: 'document', ref: 'new-source' }] }).record;
  const another = h.store.writeMemory({ text, scope: 'project-a', force: true, tags: ['another'], sources: [{ type: 'document', ref: 'another-source' }] }).record;
  const review = await h.review(); const args = updateArgs(review, target, { text, kind: 'project_decision', tags: ['reviewed'] });
  const result = await h.run('memory_session_apply', args);
  assert.equal(result.status, 'coalesced'); assert.equal(result.written, true); assert.deepEqual(result.mergedIds, [duplicate.id, another.id]);
  assert.equal(result.record.id, target.id); assert.equal(result.record.content, text); assert.equal(result.record.scope, 'project-a');
  assert.equal(result.record.pinned, true); assert.equal(result.record.tier, 'core'); assert.equal(result.record.kind, 'project_decision'); assert.equal(result.record.verifiedAt, null);
  assert.deepEqual(result.record.tags, ['another', 'important', 'old', 'reviewed']);
  for (const ref of ['old-source', 'new-source', 'another-source', 'memory:' + target.id + '@1', 'memory:' + duplicate.id + '@1', 'memory:' + another.id + '@1']) assert.ok(result.record.sources.some(source => source.ref === ref), ref);
  assert.equal(h.store.list({ scope: 'project-a' }).length, 1);
  assert.equal(h.store.get(duplicate.id).lifecycle, 'superseded'); assert.equal(h.store.get(another.id).lifecycle, 'superseded');
  assert.equal(h.store.history(target.id)[1].content, target.content); assert.equal(h.store.history(duplicate.id)[1].content, text);
  const retry = await h.run('memory_session_apply', args); assert.equal(retry.status, 'already_applied');
  assert.equal(result.markdown.status, 'written'); assert.equal(retry.markdown.status, 'already_written');
  const markdown = readFileSync(h.markdownPath, 'utf8');
  assert.equal((markdown.match(/当前项目服务使用 3081 端口，仍只监听本机。/gu) ?? []).length, 1);
  assert.equal(markdown.includes('旧记录：'), false); assert.match(markdown, /\[another, important, old, reviewed\]/u);
  assert.equal(h.store.history(target.id).length, 2); assert.equal(h.store.history(duplicate.id).length, 2); assert.equal(h.store.history(another.id).length, 2);
});

test('exact duplicates omitted from a bounded review require a new review before coalescing', async t => {
  const h = harness(t); const duplicate = h.store.writeMemory({ text: '当前项目服务使用 3081 端口，仍只监听本机。', scope: 'project-a' }).record;
  for (let index = 0; index < 12; index++) h.store.writeMemory({ text: '无关填充记录 ' + index + '，不包含服务端口约束。', scope: 'project-a', force: true });
  const target = h.store.writeMemory({ text: '此前服务采用旧端口。', scope: 'project-a' }).record; const review = await h.review();
  assert.ok(!review.candidates.some(record => record.id === duplicate.id));
  const result = await h.run('memory_session_apply', updateArgs(review, target));
  assert.equal(result.status, 'related_not_saved'); assert.equal(result.reason, 'duplicate_records_require_a_fresh_complete_review');
  assert.equal(h.store.get(target.id).revision, 1); assert.equal(h.store.get(duplicate.id).lifecycle, 'active');
  const fresh = await h.run('memory_session_review', { candidateIds: [target.id, duplicate.id] });
  assert.deepEqual(fresh.candidates.slice(0, 2).map(record => record.id), [target.id, duplicate.id]);
  assert.equal((await h.run('memory_session_apply', updateArgs(review, target))).status, 'related_not_saved', 'A new review cannot lend candidates to an older review.');
  const saved = await h.run('memory_session_apply', updateArgs(fresh, target));
  assert.equal(saved.status, 'coalesced'); assert.deepEqual(saved.mergedIds, [duplicate.id]);
});

test('candidate ID review does not disclose unavailable, inactive or other-scope records', async t => {
  const h = harness(t);
  const global = h.store.writeMemory({ text: 'Global secret constraint.', scope: '' }).record;
  const other = h.store.writeMemory({ text: 'Other project secret fact.', scope: 'project-b' }).record;
  const retired = h.store.writeMemory({ text: 'Retired local fact.', scope: 'project-a' }).record;
  h.store.update(retired.id, { lifecycle: 'retired' }, retired.revision);
  const deleted = h.store.writeMemory({ text: 'Deleted local fact.', scope: 'project-a' }).record;
  h.store.forget(deleted.id, deleted.revision);
  const unknown = 999999;
  const ids = [global.id, other.id, retired.id, deleted.id, unknown];
  const review = await h.run('memory_session_review', { candidateIds: ids });
  assert.deepEqual(review.candidates, []); assert.deepEqual(review.unavailableCandidateIds, ids); assert.deepEqual(review.omittedCandidateIds, []);
  const encoded = JSON.stringify(review);
  for (const record of [global, other, retired, deleted]) {
    assert.ok(!encoded.includes(record.content));
    await assert.rejects(h.run('memory_session_apply', updateArgs(review, record)), /match a fully read candidate/);
  }
});

test('candidate ID review preserves full-text budgets and validates IDs even without SDK validation', async t => {
  const h = harness(t, { toolFactory: definition => definition });
  const records = [];
  for (let index = 0; index < 20; index++) records.push(h.store.writeMemory({ text: ('Candidate ' + index + ': ').padEnd(2000, '字'), scope: 'project-a', force: true }).record);
  const ids = records.map(record => record.id);
  const review = await h.run('memory_session_review', { candidateIds: ids });
  assert.equal(review.candidates.length, 16); assert.equal(review.candidates.reduce((sum, record) => sum + Array.from(record.text).length, 0), 32000);
  assert.deepEqual(review.candidates.map(record => record.id), ids.slice(0, 16)); assert.deepEqual(review.omittedCandidateIds, ids.slice(16));
  for (const record of review.candidates) assert.equal(record.text, records.find(source => source.id === record.id).content);
  await assert.rejects(h.run('memory_session_apply', updateArgs(review, records[19])), /match a fully read candidate/);
  const repeated = await h.run('memory_session_review', { candidateIds: [ids[0], ids[0]] });
  assert.equal(repeated.candidates.filter(record => record.id === ids[0]).length, 1);
  for (const candidateIds of [null, '1', [0], [-1], [1.5], ['1'], [Number.MAX_SAFE_INTEGER + 1], Array(21).fill(1)]) {
    await assert.rejects(h.run('memory_session_review', { candidateIds }), /candidateId/);
  }
});

test('candidate ID reviews retain revision, source freshness and expiry guards', async t => {
  const h = harness(t);
  const target = h.store.writeMemory({ text: '旧记录：此项目服务使用 3080 端口，限于本机。', scope: 'project-a' }).record;
  let review = await h.run('memory_session_review', { candidateIds: [target.id] });
  h.store.update(target.id, { tags: ['independent-change'] }, target.revision);
  await assert.rejects(h.run('memory_session_apply', updateArgs(review, target)), /changed; start a new review/);
  const current = h.store.get(target.id);
  review = await h.run('memory_session_review', { candidateIds: [current.id] });
  h.state.events.push({ seq: 1, type: 'user/message', text: '暂时不要保存此前的修改。' }); h.state.throughSeq = 1;
  await assert.rejects(h.run('memory_session_apply', updateArgs(review, current)), /evidence advanced/);
  review = await h.run('memory_session_review', { candidateIds: [current.id] });
  h.state.time += 30 * 60 * 1000;
  assert.equal((await h.run('memory_session_apply', updateArgs(review, current))).status, 'review_not_found_or_expired');
  assert.deepEqual(h.store.get(current.id), current);
});

test('coalescing never downgrades a differently classified duplicate or bypasses user-evidence protection', async t => {
  const h = harness(t);
  const target = h.store.writeMemory({ text: '旧观测：项目服务采用 3080 端口，监听范围限于本机。', scope: 'project-a', kind: 'environment_snapshot' }).record;
  const text = '当前项目服务使用 3081 端口，仍只监听本机。';
  const duplicate = h.store.writeMemory({ text, scope: 'project-a', kind: 'constraint', pinned: true }).record;
  h.state.events = [{ seq: 1, type: 'tool/result', text: 'TCP inspection: port=3081; host=127.0.0.1' }]; h.state.throughSeq = 1;
  let review = await h.review();
  let result = await h.run('memory_session_apply', updateArgs(review, target, { text, kind: 'environment_snapshot', evidence: [{ seq: 1, quote: 'port=3081; host=127.0.0.1' }] }));
  assert.equal(result.status, 'related_not_saved'); assert.equal(result.reason, 'duplicate_kinds_require_explicit_management');
  // Even user evidence does not establish that different assertion kinds are interchangeable.
  h.state.events = [{ seq: 2, type: 'user/message', text: '当前项目的服务端口由 3080 改成 3081，仍只监听本机。' }]; h.state.throughSeq = 2;
  review = await h.review();
  result = await h.run('memory_session_apply', updateArgs(review, target, { text, evidence: [{ seq: 2, quote: h.state.events[0].text }] }));
  assert.equal(result.status, 'related_not_saved'); assert.equal(result.reason, 'duplicate_kinds_require_explicit_management');
  assert.deepEqual(h.store.get(target.id), target); assert.deepEqual(h.store.get(duplicate.id), duplicate);
  assert.equal(h.store.history(target.id).length, 1); assert.equal(h.store.history(duplicate.id).length, 1);
});

test('a changed duplicate version prevents coalescing and a duplicate from another scope is never merged', async t => {
  const h = harness(t); const target = h.store.writeMemory({ text: '此前服务采用旧端口。', scope: 'project-a' }).record;
  const duplicate = h.store.writeMemory({ text: '当前项目服务使用 3081 端口，仍只监听本机。', scope: 'project-a' }).record; const review = await h.review();
  h.store.update(duplicate.id, { tags: ['independent-change'] }, duplicate.revision);
  const refused = await h.run('memory_session_apply', updateArgs(review, target)); assert.equal(refused.status, 'related_not_saved'); assert.equal(h.store.get(target.id).revision, 1); assert.equal(h.store.get(duplicate.id).revision, 2);
  const otherTarget = h.store.writeMemory({ text: '桌面应用记录完全不同的代理地址。', scope: 'project-a' }).record;
  const otherText = '桌面应用代理入口仅在 Unix socket 可用，未启动 TCP 端口。';
  const otherScope = h.store.writeMemory({ text: otherText, scope: 'project-b' }).record; const fresh = await h.review();
  const updated = await h.run('memory_session_apply', updateArgs(fresh, otherTarget, { text: otherText }));
  assert.equal(updated.status, 'updated'); assert.equal(updated.mergedIds, undefined); assert.equal(h.store.get(otherScope.id).lifecycle, 'active'); assert.equal(h.store.get(otherScope.id).revision, 1);
});

test('skip and hold do not write or finish a review; explicit finish acknowledges only its captured boundary', async t => {
  const h = harness(t); const review = await h.review();
  assert.equal((await h.run('memory_session_apply', { reviewId: review.reviewId, action: 'hold', reason: '冲突证据不足，保留原条目。' })).status, 'held');
  assert.equal((await h.run('memory_session_apply', { reviewId: review.reviewId, action: 'skip', reason: '这一句只是过程日志。' })).status, 'skipped');
  h.state.events.push({ seq: 2, type: 'user/message', text: '后来新增一条尚未审阅的决定。' }); h.state.throughSeq = 2;
  const finish = await h.run('memory_session_finish', { reviewId: review.reviewId });
  assert.equal(finish.status, 'review_completed'); assert.equal(finish.throughSeq, 0); assert.equal(finish.sessionId, 'session-real');
  assert.equal((await h.create(review.reviewId)).status, 'review_not_found_or_expired');
  assert.equal(h.store.list().length, 0);
});

test('new real source evidence invalidates stale writes while finish preserves the later pending window', async t => {
  const h = harness(t); const target = h.store.writeMemory({ text: '当前项目服务使用 3080 端口，只监听本机。', scope: 'project-a' }).record;
  const review = await h.review();
  h.state.events.push({ seq: 1, type: 'user/message', text: '先不要改端口，也不要保存刚才的端口修改决定。' }); h.state.throughSeq = 1;
  await assert.rejects(h.create(review.reviewId), /evidence advanced/);
  await assert.rejects(h.run('memory_session_apply', updateArgs(review, target)), /evidence advanced/);
  assert.equal(h.store.list().length, 1); assert.equal(h.store.get(target.id).revision, 1);
  const failures = await h.run('memory_session_status', { kind: 'unresolved' });
  assert.equal((await h.run('memory_session_apply', { reviewId: review.reviewId, action: 'hold', reason: '用户后来撤回，重新审阅后再决定。', resolveReceiptIds: failures.receipts.map(receipt => receipt.id) })).status, 'held');
  const finish = await h.run('memory_session_finish', { reviewId: review.reviewId }); assert.equal(finish.throughSeq, 0);
  const fresh = await h.review(); assert.equal(fresh.throughSeq, 1); assert.equal(fresh.events.at(-1).seq, 1);
});

test('finish canonical presenter emits bounded durable cursor metadata and never trusts unrelated output', async t => {
  const h = harness(t); const review = await h.review(); const args = { reviewId: review.reviewId };
  const finish = await h.run('memory_session_finish', args); const presenter = h.definitions.get('memory_session_finish').output.presentationMeta;
  assert.deepEqual(presenter(args, JSON.stringify(finish)), { dshLtmReview: { version: 1, status: 'review_completed', sessionId: 'session-real', reviewId: review.reviewId, throughSeq: 0, incomplete: false } });
  assert.deepEqual(presenter(args, JSON.stringify({ ...finish, status: 'review_not_found_or_expired' })), {});
  assert.deepEqual(presenter(args, JSON.stringify({ ...finish, reviewId: 'another-review' })), {});
  assert.deepEqual(presenter(args, 'not JSON'), {});
  assert.deepEqual(presenter(args, JSON.stringify({ ...finish, throughSeq: 1.5 })), {});
  assert.deepEqual(presenter(args, JSON.stringify({ ...finish, omittedThroughSeq: 7 })), {});
  assert.deepEqual(presenter(args, JSON.stringify({ ...finish, incomplete: true, omittedThroughSeq: 0 })), { dshLtmReview: { version: 1, status: 'review_completed', sessionId: 'session-real', reviewId: review.reviewId, throughSeq: 0, incomplete: true, omittedThroughSeq: 0 } });
  assert.equal(h.definitions.get('memory_session_apply').output.presentationMeta, undefined);
});

test('expired review IDs, malformed arguments, unknown fields and oversized windows fail closed', async t => {
  const h = harness(t); const review = await h.review(); h.state.time += 30 * 60 * 1000;
  assert.equal((await h.create(review.reviewId)).status, 'review_not_found_or_expired');
  await assert.rejects(h.review(['x'.repeat(201)]), /query/);
  await assert.rejects(h.run('memory_session_review', { unexpected: true }), /unsupported fields/);
  const next = await h.review();
  await assert.rejects(h.create(next.reviewId, { tier: 'core' }), /unsupported fields/);
  await assert.rejects(h.create(next.reviewId, { text: ' ' }), /text/);
  await assert.rejects(h.create(next.reviewId, { tags: [null] }), /tag/);
  await assert.rejects(h.run('memory_session_finish', { reviewId: next.reviewId, throughSeq: 99 }), /unsupported fields/);
  h.state.events[0].text = '长'.repeat(32001); await assert.rejects(h.review(), /exceeds/);
});

test('raw execute paths validate argument structure even without the SDK validator', async t => {
  const h = harness(t, { toolFactory: definition => definition }); const review = await h.review();
  await assert.rejects(h.create(review.reviewId, { evidence: [{ seq: 0, quote: '今后请用简体中文。', ref: 'invented' }] }), /unsupported fields/);
  await assert.rejects(h.create(review.reviewId, { action: 'erase' }), /Unsupported/);
  await assert.rejects(h.create(review.reviewId, { tags: 'preference' }), /tags/);
  await assert.rejects(h.create(review.reviewId, { reason: '' }), /reason/);
  await assert.rejects(h.run('memory_session_apply', { reviewId: review.reviewId, action: 'skip', reason: '不保存', text: '偷偷写入' }), /only reviewId/);
});

test('empty session evidence is valid and is explicitly reported without fabricating a source', async t => {
  const h = harness(t); h.state.events = []; h.state.throughSeq = -1;
  const review = await h.review(); assert.equal(review.status, 'no_new_evidence'); assert.equal(review.throughSeq, -1);
  await assert.rejects(h.create(review.reviewId), /verbatim/);
  const failures = await h.run('memory_session_status', { kind: 'unresolved' });
  await h.run('memory_session_apply', { reviewId: review.reviewId, action: 'skip', reason: '没有实际来源，不保存。', resolveReceiptIds: failures.receipts.map(receipt => receipt.id) });
  const finish = await h.run('memory_session_finish', { reviewId: review.reviewId }); assert.equal(finish.throughSeq, -1);
  assert.equal(h.store.list().length, 0);
});

test('truncated or omitted evidence is visible and cannot pretend to be a complete automatic source', async t => {
  const event = { seq: 0, type: 'user/message', text: '只显示了前半段的用户偏好', truncated: true };
  const h = harness(t, { evidenceForExec: () => ({ sessionId: 'session-real', throughSeq: 0, events: [{ ...event, hash: hashContent(event.text) }], omittedThroughSeq: 0, incomplete: true }) });
  const review = await h.review(); assert.equal(review.events[0].truncated, true); assert.equal(review.incomplete, true); assert.equal(review.omittedThroughSeq, 0);
  await assert.rejects(h.create(review.reviewId, { evidence: [{ seq: 0, quote: event.text }] }), /Truncated source/);
  const failures = await h.run('memory_session_status', { kind: 'unresolved' });
  assert.equal((await h.run('memory_session_apply', { reviewId: review.reviewId, action: 'hold', reason: '缺少完整上下文。', resolveReceiptIds: failures.receipts.map(receipt => receipt.id) })).status, 'held');
  const finish = await h.run('memory_session_finish', { reviewId: review.reviewId }); assert.equal(finish.incomplete, true); assert.equal(finish.omittedThroughSeq, 0);
  assert.equal(h.store.list().length, 0);
});

test('a later truncated no-save message holds old evidence while fresh complete sources can resume', async t => {
  const h = harness(t);
  h.state.events.push({ seq: 1, type: 'user/message', text: '被截断的长消息开头，看不到后面的撤回要求。', truncated: true }); h.state.throughSeq = 1;
  const review = await h.review(); const result = await h.create(review.reviewId);
  assert.equal(result.status, 'held'); assert.equal(result.reason, 'incomplete_source_window'); assert.equal(result.written, false); assert.equal(h.store.list().length, 0);
  const finish = await h.run('memory_session_finish', { reviewId: review.reviewId }); assert.equal(finish.incomplete, true);
  h.state.events.push({ seq: 2, type: 'user/message', text: '前面的撤回仅针对那一条信息。现在明确同意长期保存：项目本机端口为 4080。' }); h.state.throughSeq = 2;
  const fresh = await h.review();
  const resumed = await h.create(fresh.reviewId, { text: '项目当前本机端口为 4080。', kind: 'project_decision', evidence: [{ seq: 2, quote: '现在明确同意长期保存：项目本机端口为 4080。' }] });
  assert.equal(resumed.status, 'saved'); assert.equal(h.store.list().length, 1);
});

test('known omissions at or after selected evidence hold writes without permanently blocking later complete facts', async t => {
  let omittedThroughSeq = 1; let events = [{ seq: 0, type: 'user/message', text: '保存第一项长期偏好。' }]; let throughSeq = 2;
  const h = harness(t, { evidenceForExec: () => ({ sessionId: 'session-real', throughSeq, events: events.map(event => ({ ...event, hash: hashContent(event.text) })), omittedThroughSeq, hasEarlier: true, incomplete: true }) });
  const review = await h.review();
  const refused = await h.create(review.reviewId, { evidence: [{ seq: 0, quote: events[0].text }] }); assert.equal(refused.status, 'held'); assert.equal(h.store.list().length, 0);
  events = [{ seq: 3, type: 'user/message', text: '这一条是新的明确约束：仅本机访问。' }]; throughSeq = 3;
  const fresh = await h.review(); const saved = await h.create(fresh.reviewId, { text: '项目访问范围仅限本机。', kind: 'constraint', evidence: [{ seq: 3, quote: events[0].text }] });
  assert.equal(saved.status, 'saved'); assert.equal(fresh.hasEarlier, true);
});

test('cancellation aborts review/apply/finish and registration failure rolls back earlier tools', async t => {
  const h = harness(t); const review = await h.review(); const controller = new AbortController(); controller.abort();
  for (const [name, args] of [['memory_session_review', {}], ['memory_session_apply', { reviewId: review.reviewId, action: 'skip', reason: '无需保存。' }], ['memory_session_finish', { reviewId: review.reviewId }]]) await assert.rejects(h.run(name, args, { signal: controller.signal }), /cancelled/);
  const added = new Set(); let count = 0;
  const ctx = { tools: { register(d) { if (++count === 2) throw new Error('registration failed'); added.add(d.name); return () => added.delete(d.name); } } };
  assert.throws(() => registerAutomaticMemoryTools(ctx, h.store, defineTool, { evidenceForExec: () => ({}) }), /registration failed/); assert.equal(added.size, 0);
  assert.throws(() => registerAutomaticMemoryTools(ctx, h.store, defineTool), /real committed session evidence/);
});

test('automatic prompt describes decision boundaries and finish without claiming an independent scheduler', () => {
  assert.match(AUTOMATIC_MEMORY_PROMPT, /不必逐条请求确认/); assert.match(AUTOMATIC_MEMORY_PROMPT, /memory_session_finish/);
  assert.match(AUTOMATIC_MEMORY_PROMPT, /保留好的事实与必要条件/); assert.match(AUTOMATIC_MEMORY_PROMPT, /计划和尝试不等于完成/);
  assert.match(AUTOMATIC_MEMORY_PROMPT, /不宣称有独立后台定时总结器/);
  assert.match(AUTOMATIC_MEMORY_PROMPT, /不要记住/); assert.match(AUTOMATIC_MEMORY_PROMPT, /仅本次/); assert.match(AUTOMATIC_MEMORY_PROMPT, /停止自动整理/); assert.match(AUTOMATIC_MEMORY_PROMPT, /当前用户的明确要求优先/);
});

test('status is read-only, sanitized and does not create an absent sidecar', async t => {
  const h = harness(t); const path = h.store.path + '.automatic.sqlite';
  const status = await h.run('memory_session_status', {});
  assert.equal(status.paused, false); assert.equal(status.pendingSourceCount, 1); assert.equal(existsSync(path), false);
  assert.equal(JSON.stringify(status).includes('今后请用简体中文'), false);
});

test('model pause is durable and has no resume field or tool; paused calls create no receipts', async t => {
  const h = harness(t); const review = await h.review();
  const paused = await h.run('memory_session_pause', { level: 'session' });
  assert.equal(paused.paused, true); assert.equal((await h.review()).status, 'saving_paused');
  assert.equal((await h.create(review.reviewId)).status, 'saving_paused');
  assert.equal((await h.run('memory_session_apply', { reviewId: review.reviewId, action: 'hold', reason: 'private-sensitive-do-not-save' })).status, 'saving_paused');
  assert.equal((await h.run('memory_session_finish', { reviewId: review.reviewId })).status, 'saving_paused');
  assert.deepEqual(h.controlState.list({ scope: 'project-a', sessionId: 'session-real' }), []);
  assert.equal(h.definitions.has('memory_session_resume'), false);
  await assert.rejects(h.run('memory_session_pause', { level: 'session', paused: false }), /unsupported fields/);
  assert.equal(readFileSync(h.store.path + '.automatic.sqlite').includes(Buffer.from('private-sensitive-do-not-save')), false);
});

test('project pause blocks other sessions in that project but not another project', async t => {
  const h = harness(t); await h.run('memory_session_pause', { level: 'project' });
  assert.equal((await h.run('memory_session_review', {}, { sessionId: 'another-session' })).status, 'saving_paused');
  assert.equal((await h.run('memory_session_review', {}, { scope: 'project-b', sessionId: 'another-session' })).status, 'review_ready');
});

test('resume never backfills paused or pre-pause pending sources; only later sources are eligible', async t => {
  const h = harness(t); const oldReview = await h.review();
  await h.run('memory_session_pause', { level: 'session' });
  h.state.time += 1000;
  h.state.events.push({ seq: 1, type: 'user/message', text: '暂停期间的私密偏好。', at: new Date(h.state.time).toISOString() }); h.state.throughSeq = 1;
  h.state.time += 1000; h.controlState.setPaused({ scope: 'project-a', sessionId: 'session-real', level: 'session', paused: false });
  const afterResume = await h.review(); assert.equal(afterResume.events.length, 0); assert.equal(afterResume.excludedSourceCount, 2);
  await assert.rejects(h.create(oldReview.reviewId), /evidence advanced/);
  h.state.time += 1000; h.state.events.push({ seq: 2, type: 'user/message', text: '今后示例统一使用4080端口。', at: new Date(h.state.time).toISOString() }); h.state.throughSeq = 2;
  const fresh = await h.review(); assert.deepEqual(fresh.events.map(event => event.seq), [2]);
  const saved = await h.create(fresh.reviewId, { text: '项目示例统一使用4080端口。', kind: 'project_decision', evidence: [{ seq: 2, quote: '今后示例统一使用4080端口。' }] });
  assert.equal(saved.status, 'saved'); assert.equal(h.store.list().length, 1);
});

test('an old captured review cannot save excluded sources after pause and resume', async t => {
  const h = harness(t); const review = await h.review(); await h.run('memory_session_pause', { level: 'session' });
  h.state.time += 1000; h.controlState.setPaused({ scope: 'project-a', sessionId: 'session-real', level: 'session', paused: false });
  await assert.rejects(h.create(review.reviewId), /paused saving window/); assert.equal(h.store.list().length, 0);
});

test('failed apply cannot finish until explicitly resolved and emits no completion metadata', async t => {
  const h = harness(t); const review = await h.review();
  await assert.rejects(h.create(review.reviewId, { evidence: [{ seq: 0, quote: 'forged quote' }] }), /verbatim/);
  const finish = await h.run('memory_session_finish', { reviewId: review.reviewId });
  assert.equal(finish.status, 'review_incomplete'); assert.equal(finish.unresolvedReceiptIds.length, 1);
  assert.deepEqual(h.definitions.get('memory_session_finish').output.presentationMeta({ reviewId: review.reviewId }, JSON.stringify(finish)), {});
  const held = await h.run('memory_session_apply', { reviewId: review.reviewId, action: 'hold', reason: '需要真实完整证据，暂缓。', resolveReceiptIds: finish.unresolvedReceiptIds });
  assert.equal(held.status, 'held');
  assert.equal((await h.run('memory_session_finish', { reviewId: review.reviewId })).status, 'review_completed');
  const status = await h.run('memory_session_status', { kind: 'holds' }); assert.equal(status.receipts.length, 1); assert.equal(status.unresolvedCount, 0);
});

test('committed apply with interrupted response safely retries without another memory or revision', async t => {
  const h = harness(t); const review = await h.review(); const original = h.store.writeMemory.bind(h.store);
  h.store.writeMemory = value => { original(value); throw new Error('simulated interruption after commit'); };
  await assert.rejects(h.create(review.reviewId), /simulated interruption/);
  assert.equal((await h.run('memory_session_finish', { reviewId: review.reviewId })).status, 'review_incomplete');
  h.store.writeMemory = original; const retry = await h.create(review.reviewId);
  assert.equal(retry.status, 'duplicate_not_saved'); assert.equal(h.store.list().length, 1); assert.equal(h.store.history(h.store.list()[0].id).length, 1);
  assert.equal((await h.run('memory_session_status', {})).unresolvedCount, 0);
  assert.equal((await h.run('memory_session_finish', { reviewId: review.reviewId })).status, 'review_completed');
});

test('held receipts from old sessions never block a new session save or window completion', async t => {
  const h = harness(t);
  for (let index = 0; index < 32; index++) {
    const id = h.controlState.begin({ scope: 'project-a', sessionId: 'old-session-' + index, reviewId: 'old-review-' + index, throughSeq: 0, action: 'hold' });
    h.controlState.complete(id, { status: 'held', code: 'manual_hold' });
  }
  const review = await h.review();
  const status = await h.run('memory_session_status', { kind: 'holds' });
  assert.equal(review.heldCountsTowardLimit, false);
  assert.equal(status.heldCountsTowardLimit, false);
  assert.equal(review.projectPendingCount, 32);
  assert.equal(review.projectQueueFull, false);
  assert.equal(review.queueAdvice, undefined);
  assert.equal(status.pendingCount, 0); assert.equal(status.projectPendingCount, 32);
  assert.equal(status.unresolvedCount, 0); assert.equal(status.projectUnresolvedCount, 0);
  assert.equal(status.projectBlockedCount, 0); assert.equal(status.projectQueueFull, false);
  assert.equal((await h.create(review.reviewId)).status, 'saved');
  assert.equal((await h.run('memory_session_finish', { reviewId: review.reviewId })).status, 'review_completed');
});

function fillWithFailures(h, sessionId = 'other-session') {
  const ids = [];
  for (let index = 0; index < 32; index++) {
    const id = h.controlState.begin({ scope: h.state.scope, sessionId, reviewId: 'older-' + index, throughSeq: 0, action: 'create' });
    h.controlState.complete(id, { status: 'failed', code: 'operation_error' });
    ids.push(id);
  }
  return ids;
}

test('a rejected apply has a re-review receipt and cannot advance the cursor', async t => {
  const h = harness(t);
  const ids = fillWithFailures(h);
  const review = await h.review();
  assert.equal(review.projectQueueFull, true);
  assert.match(review.queueAdvice, /other sessions/);
  assert.equal(JSON.stringify(review).includes('other-session'), false);
  const args = { reviewId: review.reviewId };
  await assert.rejects(h.create(review.reviewId), { code: 'AUTOMATIC_MEMORY_QUEUE_FULL' });
  const status = await h.run('memory_session_status', { kind: 'unresolved' });
  assert.equal(status.projectBlockedCount, 32);
  assert.equal(status.queueAdvice, review.queueAdvice);
  assert.equal(status.receipts.length, 1);
  assert.equal(status.receipts[0].status, 'needs_review');
  assert.equal(status.receipts[0].code, 'queue_rejected');
  assert.deepEqual(status.receipts[0].sourceHashes, []);
  const finish = await h.run('memory_session_finish', args);
  assert.equal(finish.status, 'review_incomplete');
  assert.equal(finish.code, 'queue_rejected');
  assert.deepEqual(h.definitions.get('memory_session_finish').output.presentationMeta(args, JSON.stringify(finish)), {});
  assert.equal(h.controlState.list({ scope: h.state.scope, sessionId: h.state.sessionId }).length, 1);
  assert.equal(h.store.list().length, 0);

  h.controlState.resolveReceipts({ scope: h.state.scope, receiptIds: [ids[0]], resolution: 'deliberate_skip' });
  const afterRecovery = await h.run('memory_session_finish', args);
  assert.equal(afterRecovery.projectQueueFull, false);
  assert.equal(afterRecovery.status, 'review_incomplete', 'capacity alone is not a successful retry');
  assert.equal((await h.run('memory_session_apply', { ...args, action: 'skip', reason: 'Unrelated decision.' })).status, 'skipped');
  assert.equal((await h.run('memory_session_finish', args)).code, 'queue_rejected');
  assert.equal((await h.create(review.reviewId)).status, 'saved');
  assert.equal((await h.run('memory_session_finish', args)).status, 'review_completed');
  assert.equal(h.store.list().length, 1);
});

test('queue capacity is checked at apply and each rejected action needs its own retry', async t => {
  const h = harness(t);
  const review = await h.review();
  assert.equal(review.projectQueueFull, false);
  const ids = fillWithFailures(h);
  const args = { reviewId: review.reviewId };
  const hold = { ...args, action: 'hold', reason: 'No reliable scope.' };
  await assert.rejects(h.create(review.reviewId), { code: 'AUTOMATIC_MEMORY_QUEUE_FULL' });
  await assert.rejects(h.run('memory_session_apply', hold), { code: 'AUTOMATIC_MEMORY_QUEUE_FULL' });
  h.controlState.resolveReceipts({ scope: h.state.scope, receiptIds: [ids[0]], resolution: 'deliberate_skip' });
  assert.equal((await h.create(review.reviewId)).status, 'saved');
  assert.equal((await h.run('memory_session_finish', args)).code, 'queue_rejected');
  assert.equal((await h.run('memory_session_apply', hold)).status, 'held');
  assert.equal((await h.run('memory_session_finish', args)).status, 'review_completed');
});

test('rejection tracking is bounded and a fresh review retains durable pending work', async t => {
  const h = harness(t);
  const ids = fillWithFailures(h);
  const { reviewId } = await h.review();
  for (let i = 0; i < 33; i++) {
    await assert.rejects(h.create(reviewId, { text: 'Pending ' + i }), { code: 'AUTOMATIC_MEMORY_QUEUE_FULL' });
  }
  assert.equal(h.controlState.list({ scope: h.state.scope, limit: 128 }).length, 64);
  assert.equal((await h.run('memory_session_status', {})).unrecordedOverflow, true);
  const finish = await h.run('memory_session_finish', { reviewId });
  assert.equal(finish.status, 'review_incomplete');
  assert.match(finish.message, /fresh review/);
  h.controlState.resolveReceipts({ scope: h.state.scope, receiptIds: [ids[0]], resolution: 'deliberate_skip' });
  const fresh = await h.review();
  assert.equal((await h.create(fresh.reviewId)).status, 'saved');
  const next = await h.run('memory_session_finish', { reviewId: fresh.reviewId });
  assert.equal(next.status, 'review_incomplete');
  assert.equal(next.unresolvedReceiptIds.length, 32);
  await h.run('memory_session_apply', { reviewId: fresh.reviewId, action: 'skip', reason: 'Reviewed all remaining fixture items.', resolveReceiptIds: next.unresolvedReceiptIds });
  assert.equal((await h.run('memory_session_finish', { reviewId: fresh.reviewId })).status, 'review_completed');
});

test('a full queue still permits explicitly handling failures from this session', async t => {
  const h = harness(t);
  const ids = fillWithFailures(h, h.state.sessionId);
  const review = await h.review();
  assert.match(review.queueAdvice, /this session/);
  const held = await h.run('memory_session_apply', { reviewId: review.reviewId, action: 'hold', reason: 'Uncertain evidence.', resolveReceiptIds: ids });
  assert.equal(held.status, 'held');
  const status = await h.run('memory_session_status', {});
  assert.equal(status.projectBlockedCount, 0);
  assert.equal(status.projectPendingCount, 1);
  assert.equal(status.queueAdvice, undefined);
  assert.equal((await h.run('memory_session_finish', { reviewId: review.reviewId })).status, 'review_completed');
});

test('hold persists only bounded operational metadata, never free-form reasons or source text', async t => {
  const h = harness(t); const review = await h.review(); const reason = 'private-sensitive-hold-reason';
  const held = await h.run('memory_session_apply', { reviewId: review.reviewId, action: 'hold', reason });
  assert.equal(held.reason, reason); const status = await h.run('memory_session_status', { kind: 'holds' });
  assert.equal(status.pendingCount, 1); assert.equal(status.receipts[0].code, 'manual_hold');
  const bytes = readFileSync(h.store.path + '.automatic.sqlite');
  assert.equal(bytes.includes(Buffer.from(reason)), false); assert.equal(bytes.includes(Buffer.from(h.state.events[0].text)), false);
});

test('unknown or cross-scope resolution IDs are rejected before a memory write', async t => {
  const h = harness(t); const review = await h.review();
  await assert.rejects(h.create(review.reviewId, { resolveReceiptIds: ['unknown-receipt'] }), /this session and scope/);
  assert.equal(h.store.list().length, 0);
  const other = h.controlState.begin({ scope: 'project-b', sessionId: 'session-real', reviewId: 'other', throughSeq: 0, action: 'create' });
  h.controlState.complete(other, { status: 'failed', code: 'validation_error' });
  await assert.rejects(h.create(review.reviewId, { resolveReceiptIds: [other] }), /this session and scope/);
  assert.equal(h.store.list().length, 0);
});

test('explicit recovery mode is reused for apply and finish checks and preserves safe diagnostics', async t => {
  const options = []; const sourceText = '今后请用简体中文。';
  const h = harness(t, { evidenceForExec: (_exec, option = {}) => { options.push(option.recover); return { sessionId: 'session-real', throughSeq: 0, events: [{ seq: 0, type: 'user/message', text: sourceText, hash: hashContent(sourceText) }], recovery: { status: option.recover ? 'recovered' : 'not_needed', code: 'complete_current_scope' } }; } });
  const review = await h.run('memory_session_review', { recover: true }); assert.equal(review.recovery.status, 'recovered');
  assert.equal((await h.create(review.reviewId)).status, 'saved');
  assert.equal((await h.run('memory_session_finish', { reviewId: review.reviewId })).status, 'review_completed');
  assert.ok(options.filter(Boolean).length >= 4);
});

test('bounded bilingual recall finds an older candidate beyond the latest fallback without leaking another scope', async t => {
  const h = harness(t);
  const wanted = h.store.writeMemory({ text: 'For technical responses, use Simplified Chinese and retain English code identifiers.', scope: 'project-a' }).record;
  const other = h.store.writeMemory({ text: 'Another workspace also uses Simplified Chinese.', scope: 'project-b' }).record;
  for (let index = 0; index < 13; index++) h.store.writeMemory({ text: 'Unrelated release artifact number ' + index + ' is stored in the local build folder.', scope: 'project-a', force: true });
  assert.ok(!(await h.review()).candidates.some(candidate => candidate.id === wanted.id));
  const review = await h.review(['简体中文']);
  assert.equal(review.candidates[0].id, wanted.id);
  assert.equal(review.candidates[0].currentlyApplicable, true);
  assert.equal(review.candidates[0].validFrom, null);
  assert.ok(!review.candidates.some(candidate => candidate.id === other.id));
  assert.equal(h.store.get(wanted.id).revision, 1);
});

test('explicit review queries or IDs expose applicability while fallback excludes future and expired facts', async t => {
  const h = harness(t);
  const future = h.store.writeMemory({ text: 'Future technical responses use Simplified Chinese.', scope: 'project-a', validFrom: '2030-01-01T00:00:00Z' }).record;
  const expired = h.store.writeMemory({ text: 'Historical technical responses use Traditional Chinese.', scope: 'project-a', validUntil: '2020-01-01T00:00:00Z' }).record;
  assert.equal((await h.review()).candidates.length, 0);
  const explicit = await h.run('memory_session_review', { queries: ['简体中文'], candidateIds: [expired.id] });
  const candidates = new Map(explicit.candidates.map(candidate => [candidate.id, candidate]));
  assert.equal(candidates.get(future.id).currentlyApplicable, false);
  assert.equal(candidates.get(future.id).validFrom, '2030-01-01T00:00:00.000Z');
  assert.equal(candidates.get(expired.id).currentlyApplicable, false);
  assert.equal(candidates.get(expired.id).validUntil, '2020-01-01T00:00:00.000Z');
  assert.equal(h.store.search('Simplified Chinese', 8, undefined, { scope: 'project-a' }).length, 0);
});

test('automatic create retains distinct nonoverlapping validity periods in operation identity', async t => {
  const h = harness(t); const review = await h.review();
  const first = await h.create(review.reviewId, { validFrom: '2030-01-01T00:00:00Z', validUntil: '2031-01-01T00:00:00Z' });
  const next = await h.create(review.reviewId, { validFrom: '2031-01-01T00:00:00Z', validUntil: '2032-01-01T00:00:00Z' });
  assert.equal(first.status, 'saved'); assert.equal(next.status, 'saved');
  assert.notEqual(first.record.id, next.record.id); assert.notEqual(first.receiptId, next.receiptId);
  assert.notEqual(first.record.sources.find(source => source.type === 'automatic_memory_operation').ref, next.record.sources.find(source => source.type === 'automatic_memory_operation').ref);
  assert.deepEqual(factValidityOf(first.record.sources), { validFrom: '2030-01-01T00:00:00.000Z', validUntil: '2031-01-01T00:00:00.000Z' });
  const retry = await h.create(review.reviewId, { validFrom: '2031-01-01T08:00:00+08:00', validUntil: '2032-01-01T00:00:00Z' });
  assert.equal(retry.status, 'duplicate_not_saved'); assert.equal(h.store.list().length, 2);
  assert.equal(h.store.history(next.record.id).length, 1);
});

test('validity-only automatic updates create one revision and replay safely with canonical timestamps', async t => {
  const h = harness(t);
  const target = h.store.writeMemory({ text: '当前项目服务使用 3080 端口，只监听本机。', scope: 'project-a', validFrom: '2025-01-01T00:00:00Z', validUntil: '2030-01-01T00:00:00Z' }).record;
  const review = await h.review(['服务']);
  const args = updateArgs(review, target, { text: target.content, validUntil: '2031-01-01T08:00:00+08:00' });
  const updated = await h.run('memory_session_apply', args);
  assert.equal(updated.status, 'updated'); assert.equal(updated.record.content, target.content);
  assert.deepEqual(factValidityOf(updated.record.sources), { validFrom: '2025-01-01T00:00:00.000Z', validUntil: '2031-01-01T00:00:00.000Z' });
  const retried = await h.run('memory_session_apply', { ...args, validUntil: '2031-01-01T00:00:00Z' });
  assert.equal(retried.status, 'already_applied'); assert.equal(h.store.get(target.id).revision, 2);
  assert.equal(h.store.history(target.id).length, 2);
  const fresh = await h.review(['服务']);
  const cleared = await h.run('memory_session_apply', updateArgs(fresh, h.store.get(target.id), { text: target.content, validUntil: null }));
  assert.equal(cleared.status, 'updated');
  assert.deepEqual(factValidityOf(cleared.record.sources), { validFrom: '2025-01-01T00:00:00.000Z', validUntil: null });
});

test('invalid inherited intervals fail without changing the target and cannot finish without resolution', async t => {
  const h = harness(t);
  const target = h.store.writeMemory({ text: '当前项目服务使用 3080 端口，只监听本机。', scope: 'project-a', validFrom: '2025-01-01T00:00:00Z', validUntil: '2030-01-01T00:00:00Z' }).record;
  const review = await h.review(['服务']);
  await assert.rejects(h.run('memory_session_apply', updateArgs(review, target, { text: target.content, validUntil: '2024-01-01T00:00:00Z' })), /validFrom must be earlier/);
  assert.equal(h.store.get(target.id).revision, 1); assert.deepEqual(factValidityOf(h.store.get(target.id).sources), factValidityOf(target.sources));
  assert.equal((await h.run('memory_session_finish', { reviewId: review.reviewId })).status, 'review_incomplete');
});

test('automatic coalescing preserves distinct validity intervals even when desired text is identical', async t => {
  for (const changeInterval of [false, true]) {
    const h = harness(t);
    h.state.events = [{ seq: 0, type: 'user/message', text: '今后项目发布需要两位维护者确认，随后执行发布。' }];
    const target = h.store.writeMemory({ text: '本项目使用手动发布流程。', scope: 'project-a', validUntil: '2030-01-01T00:00:00Z' }).record;
    const duplicate = h.store.writeMemory({ text: '项目发布需要两位维护者确认，随后执行发布。', scope: 'project-a', validFrom: '2020-01-01T00:00:00Z', validUntil: '2040-01-01T00:00:00Z' }).record;
    const review = await h.review(['发布']);
    const result = await h.run('memory_session_apply', updateArgs(review, target, { text: duplicate.content, evidence: [{ seq: 0, quote: h.state.events[0].text }], ...(changeInterval ? { validFrom: '2020-01-01T00:00:00Z', validUntil: '2040-01-01T00:00:00Z' } : {}) }));
    assert.equal(result.status, 'related_not_saved'); assert.equal(result.reason, 'duplicate_validity_requires_explicit_management');
    assert.equal(h.store.get(target.id).revision, 1); assert.equal(h.store.get(duplicate.id).revision, 1);
    assert.equal(h.store.list().length, 2);
  }
});

test('correcting malformed skip requires explicit failed-receipt resolution before finish', async t => {
  const h = harness(t); const review = await h.review();
  await assert.rejects(h.run('memory_session_apply', { reviewId: review.reviewId, action: 'skip', reason: '等价事实无需重复保存。', text: '错误附带的正文。' }), /only reviewId/);
  const status = await h.run('memory_session_status', { kind: 'unresolved' });
  assert.equal(status.receipts.length, 1);
  assert.equal((await h.run('memory_session_apply', { reviewId: review.reviewId, action: 'skip', reason: '等价事实无需重复保存。' })).status, 'skipped');
  assert.equal((await h.run('memory_session_finish', { reviewId: review.reviewId })).status, 'review_incomplete');
  assert.equal((await h.run('memory_session_apply', { reviewId: review.reviewId, action: 'skip', reason: '已确认参数错误所涉事实为重复，跳过保存。', resolveReceiptIds: status.receipts.map(receipt => receipt.id) })).status, 'skipped');
  assert.equal((await h.run('memory_session_finish', { reviewId: review.reviewId })).status, 'review_completed');
  assert.equal(h.store.list().length, 0);
  assert.ok(AUTOMATIC_MEMORY_PROMPT.includes('skip/hold只传reviewId'));
  assert.ok(AUTOMATIC_MEMORY_PROMPT.includes('只改成合法skip/hold却不引用原失败receipt'));
});

function projectedReview(t, messages, { onRead, ...options } = {}) {
  const session = { id: 'session-real', header: { id: 'session-real', cwd: '/project' } };
  const log = messages.map((text, seq) => ({ seq, time: seq * 1000, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }));
  const state = log.reduce(projection.apply, projection.init(session.header, 0));
  const requests = [];
  const provider = createEvidenceForExec({ stateOf: () => state }, {
    scopeForExec: () => 'project-a',
    sessionQueryForExec: () => ({ async readEvent(request) {
      requests.push(request);
      await onRead?.();
      const events = log.slice(request.seq, request.seq + request.after + 1);
      return { session: session.header, inheritedEventCount: 0, target: events[0], events, startSeq: request.seq, endSeq: events.at(-1).seq };
    } }),
  });
  const h = harness(t, { ...options, evidenceForExec: (exec, opts) => provider({ ...exec, agent: { session } }, opts) });
  return { ...h, projectionState: state, requests };
}

test('automatic review recovers the suffix once and binds apply and finish to the same bounded projection', async t => {
  const full = '甲'.repeat(4100) + '今后请用简体中文。';
  let plans = 0;
  const h = projectedReview(t, [full], {
    memoryModelForExec: () => ({ provider: 'test', model: 'plan' }),
    planForReview: async review => {
      plans++;
      assert.equal(review.events[0].text, full);
      assert.equal(review.events[0].fullHash, undefined);
      assert.equal(review.unresolved, undefined);
      return { status: 'ready', operations: [] };
    },
  });
  const review = await h.review();
  assert.equal(review.recovery.code, 'visible_sources_restored');
  assert.equal(review.events[0].text, full);
  assert.equal(review.events[0].fullLength, undefined);
  const saved = await h.create(review.reviewId);
  assert.equal(saved.status, 'saved');
  assert.equal(saved.record.sources[0].hash, hashContent(full));
  assert.equal((await h.run('memory_session_finish', { reviewId: review.reviewId })).status, 'review_completed');
  assert.equal(plans, 1);
  assert.equal(h.requests.length, 1);
  assert.equal(h.projectionState.events[0].truncated, true);
});

test('a recovered withdrawal holds an earlier assertion and permits a later independent instruction', async t => {
  const h = projectedReview(t, ['今后请用简体中文。', '乙'.repeat(4100) + '请不要把刚才的内容记入长期记忆。', '今后默认保留两位小数。']);
  const review = await h.review();
  const held = await h.create(review.reviewId);
  assert.equal(held.reason, 'possible_withdrawal');
  assert.equal(held.written, false);
  assert.equal(h.store.list().length, 0);
  assert.equal((await h.run('memory_session_status', { kind: 'holds' })).receipts[0].code, 'possible_withdrawal');
  const saved = await h.create(review.reviewId, { text: '默认保留两位小数。', evidence: [{ seq: 2, quote: '保留两位小数' }] });
  assert.equal(saved.status, 'saved');
  assert.equal(h.requests.length, 1);
});

test('recover=false, historical gaps alone and paused reviews never trigger default query reads', async t => {
  const h = projectedReview(t, ['今后请用简体中文。' + '甲'.repeat(4010)]);
  const review = await h.run('memory_session_review', { recover: false });
  assert.equal(review.events[0].truncated, true);
  await assert.rejects(h.create(review.reviewId), /truncated_source/);
  await h.run('memory_session_pause', { level: 'session' });
  assert.equal((await h.review()).status, 'saving_paused');
  assert.equal(h.requests.length, 0);
  const other = projectedReview(t, Array.from({ length: 28 }, (_, i) => '第' + i + '条'));
  const bounded = await other.review();
  assert.ok(bounded.incomplete);
  assert.equal(bounded.recovery, undefined);
  assert.equal(other.requests.length, 0);
});

test('a partially recovered review holds a write with a later unverified source', async t => {
  const h = projectedReview(t, ['今后请用简体中文。' + '甲'.repeat(4100), '乙'.repeat(49900)]);
  const review = await h.review();
  assert.equal(review.recovery.code, 'visible_sources_partially_restored');
  assert.deepEqual(h.requests.map(request => request.seq), [0]);
  const held = await h.create(review.reviewId, { evidence: [{ seq: 0, quote: '今后请用简体中文。' }] });
  assert.equal(held.reason, 'incomplete_source_window');
  assert.equal(held.written, false);
  assert.equal(h.store.list().length, 0);
});

test('over-budget automatic recovery leaves the truncation visible and blocks an earlier write', async t => {
  const h = projectedReview(t, ['今后请用简体中文。', '甲'.repeat(32001)]);
  const review = await h.review();
  assert.equal(review.recovery.code, 'recovery_budget_exceeded');
  assert.ok(review.nextAction);
  assert.ok(review.events.at(-1).truncated);
  const held = await h.create(review.reviewId);
  assert.equal(held.reason, 'incomplete_source_window');
  assert.equal(h.requests.length, 0);
  assert.equal(h.store.list().length, 0);
});

test('a pause or cancellation during automatic reads blocks model planning and review exposure', async t => {
  let plans = 0;
  const h = projectedReview(t, ['字'.repeat(4200)], {
    onRead: () => h.controlState.setPaused({ scope: 'project-a', sessionId: 'session-real', level: 'session', paused: true, throughSeq: 0 }),
    memoryModelForExec: () => ({ provider: 'test', model: 'plan' }),
    planForReview: async () => { plans++; return { status: 'ready' }; },
  });
  const paused = await h.review();
  assert.equal(paused.status, 'saving_paused');
  assert.equal(paused.events, undefined);
  assert.equal(plans, 0);
  const controller = new AbortController();
  const other = projectedReview(t, ['字'.repeat(4200)], { onRead: () => controller.abort() });
  await assert.rejects(other.run('memory_session_review', {}, { signal: controller.signal }), /cancel/);
});

test('changed suffix at the same event number invalidates the recovered write without another query', async t => {
  const h = projectedReview(t, ['甲'.repeat(4200) + '今后请用简体中文。']);
  const review = await h.review();
  h.projectionState.events[0].fullHash = hashContent('甲'.repeat(4200) + '仅本次使用，不保存。');
  await assert.rejects(h.create(review.reviewId), /evidence_changed/);
  assert.equal(h.store.list().length, 0);
  assert.equal(h.requests.length, 1);
});

test('quote and missing-source receipts give distinct advice without storing the invented quote', async t => {
  const h = harness(t);
  const review = await h.review();
  const quote = 'private-invented-text';
  await assert.rejects(h.create(review.reviewId, { evidence: [{ seq: 0, quote }] }), /quote_mismatch/);
  await assert.rejects(h.create(review.reviewId, { evidence: [{ seq: 4, quote }] }), /source_not_in_window/);
  const status = await h.run('memory_session_status', { kind: 'unresolved' });
  assert.ok(!JSON.stringify(status).includes(quote));
  assert.deepEqual(status.receipts.map(row => row.code).sort(), ['quote_mismatch', 'source_not_in_window']);
  const fresh = await h.review();
  assert.equal(fresh.unresolved.length, 2);
  assert.ok(fresh.unresolved.every(row => row.nextAction && !row.sourceHashes));
  const saved = await h.create(fresh.reviewId, { resolveReceiptIds: fresh.unresolved.map(row => row.id) });
  assert.equal(saved.status, 'saved');
  assert.equal(saved.autoRetries, 0);
  assert.equal((await h.run('memory_session_finish', { reviewId: fresh.reviewId })).status, 'review_completed');
  assert.equal(h.store.list().length, 1);
});

test('a failed recovery cannot expose a newly excluded prefix after an intervening pause and resume', async t => {
  const h = projectedReview(t, ['甲'.repeat(4200)], {
    onRead() {
      const identity = { scope: 'project-a', sessionId: 'session-real', level: 'session', throughSeq: 0 };
      h.controlState.setPaused({ ...identity, paused: true });
      h.controlState.setPaused({ ...identity, paused: false });
      throw new Error('temporary host failure');
    },
  });
  await assert.rejects(h.review(), { code: 'PAUSED_SOURCE_EXCLUDED' });
  const fresh = await h.review();
  assert.deepEqual(fresh.events, []);
  assert.equal(h.requests.length, 1);
});
