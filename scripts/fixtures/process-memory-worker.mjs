import { writeSync } from 'node:fs';
import { join } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { MemoryStore, hashContent } from '../../lib/store.js';
import { AutomaticMemoryState } from '../../lib/automatic-state.js';
import { registerAutomaticMemoryTools } from '../../lib/automatic-memory.js';

// A subprocess acceptance fixture: no configured profile, Host cache, or model.
const [directory, mode, staleReviewId] = process.argv.slice(2);
if (!directory || !mode) throw new Error('Process recovery fixture requires an isolated directory and mode.');
const database = join(directory, 'synthetic.db');
const store = new MemoryStore(database);
const control = new AutomaticMemoryState(database + '.automatic.sqlite');
const definitions = new Map();
const quote = '本虚构项目今后默认用简体中文说明结果，并保留失败原因。';
const evidence = { sessionId: 'synthetic-process-session', throughSeq: 0, events: [{ seq: 0, type: 'user/message', text: quote, hash: hashContent(quote), at: '2026-12-03T00:00:00.000Z' }], hasEarlier: false, hasMore: false };
const disposers = registerAutomaticMemoryTools({ tools: { register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); } } }, store, defineTool, { scopeForExec: () => 'synthetic-process-project', evidenceForExec: () => evidence, controlState: control });
const invoke = async (name, args) => JSON.parse(await definitions.get(name).execute(args, { signal: new AbortController().signal }));
const createArgs = reviewId => ({ reviewId, action: 'create', kind: 'preference', text: '本虚构项目默认用简体中文说明结果，并保留失败原因。', reason: '虚构用户明确表达长期偏好。', evidence: [{ seq: 0, quote }] });
const emit = value => writeSync(1, JSON.stringify(value) + '\n');
try {
  if (mode === 'interrupt-after-commit') {
    const review = await invoke('memory_session_review', {}); emit({ reviewId: review.reviewId });
    const complete = control.complete.bind(control);
    control.complete = (id, result) => { if (result.status === 'saved') process.kill(process.pid, 'SIGKILL'); return complete(id, result); };
    await invoke('memory_session_apply', createArgs(review.reviewId));
    throw new Error('The crash point was not reached.');
  } else if (mode === 'resume') {
    const before = await invoke('memory_session_status', { kind: 'unresolved' });
    const stale = await invoke('memory_session_apply', createArgs(staleReviewId));
    const review = await invoke('memory_session_review', {});
    const retried = await invoke('memory_session_apply', createArgs(review.reviewId));
    const finished = await invoke('memory_session_finish', { reviewId: review.reviewId });
    emit({ before, stale, retried, finished, after: await invoke('memory_session_status', {}) });
  } else if (mode === 'finish-exit') {
    const review = await invoke('memory_session_review', {});
    await invoke('memory_session_apply', createArgs(review.reviewId));
    const finished = await invoke('memory_session_finish', { reviewId: review.reviewId }); emit({ finished });
    process.kill(process.pid, 'SIGKILL');
  } else if (mode === 'reject-exit') {
    const review = await invoke('memory_session_review', {});
    try { await invoke('memory_session_apply', { ...createArgs(review.reviewId), evidence: [{ seq: 0, quote: 'invented' }] }); }
    catch (error) { if (!error.receiptId) throw error; emit({ receiptId: error.receiptId }); process.kill(process.pid, 'SIGKILL'); }
    throw new Error('Expected a rejected apply.');
  } else if (mode === 'dispose-rejection') {
    const review = await invoke('memory_session_review', {});
    const before = await invoke('memory_session_finish', { reviewId: review.reviewId });
    await invoke('memory_session_apply', { reviewId: review.reviewId, action: 'skip', reason: 'Reviewed synthetic rejection.', resolveReceiptIds: [staleReviewId] });
    emit({ review: review.unresolved, before, after: await invoke('memory_session_finish', { reviewId: review.reviewId }), records: store.list() });
  } else if (mode === 'pause-exit') {
    await invoke('memory_session_pause', { level: 'project' }); emit({ paused: true });
    process.kill(process.pid, 'SIGKILL');
  } else if (mode === 'inspect') emit({ status: await invoke('memory_session_status', {}), review: await invoke('memory_session_review', {}), records: store.list({ scope: 'synthetic-process-project' }) });
  else throw new Error('Unknown process fixture mode.');
} finally { disposers.reverse().forEach(dispose => dispose()); store.close(); }
