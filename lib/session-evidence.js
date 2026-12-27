import { codePointLength, codePointPrefix } from './text.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const SESSION_EVIDENCE_LIMITS = Object.freeze({ events: 24, characters: 16000, eventCharacters: 4000, pendingCalls: 64 });
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const cursor = z.number().int().min(-1);
const evidenceEventSchema = z.object({
  seq: z.number().int().nonnegative(),
  type: z.enum(['user/message', 'tool/result', 'tool/ptc-dispatch']),
  text: z.string().min(1),
  hash: z.string().regex(/^[a-f0-9]{64}$/u),
  at: z.string().refine(value => Number.isFinite(Date.parse(value)), 'Invalid evidence timestamp.'),
  truncated: z.boolean(),
  // Older checkpoints have only the prefix digest. They require full replay.
  fullHash: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  fullLength: z.number().int().positive().optional(),
});
const pendingCallSchema = z.object({
  callId: z.string().min(1).max(512), name: z.string().min(1).max(128), seq: z.number().int().nonnegative(),
  throughSeqAtCall: cursor, reviewId: z.string().max(128).nullable(), incompleteAtCall: z.boolean(),
  transport: z.enum(['native', 'ptc']), rootCallId: z.string().min(1).max(512), parentCallId: z.string().min(1).max(512).nullable(),
  argumentsHash: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
});
export const sessionEvidenceStateSchema = z.object({
  sessionId: z.string().min(1).max(512), events: z.array(evidenceEventSchema).max(SESSION_EVIDENCE_LIMITS.events),
  inheritedBeforeSeq: z.number().int().nonnegative(),
  scopeBarrierSeq: cursor,
  throughSeq: cursor, lastReviewedSeq: cursor, omittedThroughSeq: cursor, hasEarlier: z.boolean(),
  pendingCalls: z.array(pendingCallSchema).max(SESSION_EVIDENCE_LIMITS.pendingCalls),
}).superRefine((state, ctx) => {
  if (state.lastReviewedSeq > state.throughSeq) ctx.addIssue({ code: 'custom', message: 'Reviewed cursor exceeds evidence.' });
  if (state.events.some((event, i) => event.seq > state.throughSeq || event.seq <= state.lastReviewedSeq || (i > 0 && event.seq <= state.events[i - 1].seq) || codePointLength(event.text) > SESSION_EVIDENCE_LIMITS.eventCharacters || sha256(event.text) !== event.hash)) ctx.addIssue({ code: 'custom', message: 'Invalid bounded evidence.' });
  if (state.events.reduce((n, event) => n + codePointLength(event.text), 0) > SESSION_EVIDENCE_LIMITS.characters) ctx.addIssue({ code: 'custom', message: 'Evidence character budget exceeded.' });
  if (state.omittedThroughSeq > state.throughSeq || state.hasEarlier !== (state.omittedThroughSeq >= 0)) ctx.addIssue({ code: 'custom', message: 'Evidence omission marker disagrees with cursor.' });
});

const textOf = content => Array.isArray(content) ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n').trim() : '';
const isMemoryTool = name => /^(?:memory_|ltm_)/u.test(name);
const parseJson = text => { try { return JSON.parse(text); } catch { return null; } };
const ownObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const boundedId = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
const argumentsHash = value => { try { const encoded = JSON.stringify(value); return typeof encoded === 'string' ? sha256(encoded) : null; } catch { return null; } };

function startCall(state, event, { callId, name, args, transport, rootCallId, parentCallId }) {
  if (!boundedId(callId) || !boundedId(rootCallId) || (parentCallId !== null && !boundedId(parentCallId)) || typeof name !== 'string' || !name || name.length > 128 || (isMemoryTool(name) && name !== 'memory_session_finish')) return state;
  const hash = transport === 'ptc' ? argumentsHash(args) : null;
  if (transport === 'ptc' && hash === null) return state;
  const pending = { callId, name, seq: event.seq, throughSeqAtCall: state.throughSeq, reviewId: typeof args?.reviewId === 'string' && args.reviewId.length <= 128 ? args.reviewId : null, incompleteAtCall: state.hasEarlier || state.events.some(value => value.truncated), transport, rootCallId, parentCallId, argumentsHash: hash };
  return { ...state, pendingCalls: [...state.pendingCalls.filter(call => call.callId !== callId || call.transport !== transport), pending].slice(-SESSION_EVIDENCE_LIMITS.pendingCalls) };
}

function settleFinish(state, next, call, result) {
  if (!ownObject(result) || result.status !== 'review_completed' || result.sessionId !== state.sessionId || !call.reviewId || result.reviewId !== call.reviewId || !Number.isSafeInteger(result.throughSeq) || result.throughSeq < state.lastReviewedSeq || result.throughSeq > call.throughSeqAtCall || result.throughSeq >= call.seq || (call.incompleteAtCall && result.incomplete !== true)) return next;
  return { ...next, lastReviewedSeq: result.throughSeq, events: state.events.filter(value => value.seq > result.throughSeq) };
}

function reviewMeta(meta) {
  return ownObject(meta?.dshLtmReview) && meta.dshLtmReview.version === 1 ? meta.dshLtmReview : null;
}

function appendEvidence(state, event, text) {
  if (!text || event.seq <= state.throughSeq) return state;
  const at = new Date(event.time);
  if (Number.isNaN(at.valueOf())) return state;
  const fullLength = codePointLength(text);
  const truncated = fullLength > SESSION_EVIDENCE_LIMITS.eventCharacters;
  const boundedText = truncated ? codePointPrefix(text, SESSION_EVIDENCE_LIMITS.eventCharacters) : text;
  const item = { seq: event.seq, type: event.type, text: boundedText, hash: sha256(boundedText), at: at.toISOString(), truncated };
  if (item.truncated) {
    item.fullHash = sha256(text);
    item.fullLength = fullLength;
  }
  const events = [...state.events, item];
  let omittedThroughSeq = state.omittedThroughSeq;
  let size = state.events.reduce((n, value) => n + codePointLength(value.text), Math.min(fullLength, SESSION_EVIDENCE_LIMITS.eventCharacters));
  while (events.length > SESSION_EVIDENCE_LIMITS.events || size > SESSION_EVIDENCE_LIMITS.characters) {
    const omitted = events.shift();
    size -= codePointLength(omitted.text);
    omittedThroughSeq = Math.max(omittedThroughSeq, omitted.seq);
  }
  return { ...state, events, throughSeq: event.seq, omittedThroughSeq, hasEarlier: omittedThroughSeq >= 0 };
}

/** Pure, bounded derivation of original evidence; never reads the Session log itself. */
export const SESSION_EVIDENCE_PROJECTION = {
  key: 'plugin:dsh-ltm-standalone:session-evidence',
  stateVersion: 2,
  stateSchema: sessionEvidenceStateSchema,
  init: (header, inheritedEventCount = 0) => ({ sessionId: String(header.id), inheritedBeforeSeq: inheritedEventCount, scopeBarrierSeq: -1, events: [], throughSeq: -1, lastReviewedSeq: -1, omittedThroughSeq: -1, hasEarlier: false, pendingCalls: [] }),
  apply(state, event) {
    if (!Number.isSafeInteger(event?.seq) || event.seq < 0) return state;
    // A fork's copied prefix is context, not new evidence for its current project.
    if (event.seq < state.inheritedBeforeSeq) return state;
    if (event.type === 'workspace-root/change') {
      // Source events do not carry their original resolved project scope. Never
      // reuse old-directory evidence or in-flight observations after a move.
      const omittedThroughSeq = Math.max(state.omittedThroughSeq, ...state.events.map(value => value.seq));
      return { ...state, events: [], pendingCalls: [], throughSeq: Math.max(state.throughSeq, event.seq), scopeBarrierSeq: event.seq, omittedThroughSeq, hasEarlier: omittedThroughSeq >= 0 };
    }
    if (event.type === 'user/message') {
      if (event.data?.source?.kind !== 'user') return state;
      return appendEvidence(state, event, textOf(event.data.content));
    }
    if (event.type === 'tool/call') {
      const { callId, name, arguments: rawArguments } = event.data ?? {};
      const args = name === 'memory_session_finish' && typeof rawArguments === 'string' ? parseJson(rawArguments) : null;
      return startCall(state, event, { callId, name, args, transport: 'native', rootCallId: callId, parentCallId: null });
    }
    if (event.type === 'tool/ptc-dispatch-start') {
      const data = event.data;
      const parent = state.pendingCalls.find(call => call.name === 'run_code' && call.callId === data?.parentCallId && call.rootCallId === data?.rootCallId);
      if (!parent || parent.seq >= event.seq) return state;
      return startCall(state, event, { callId: data.subCallId, name: data.name, args: data.arguments, transport: 'ptc', rootCallId: data.rootCallId, parentCallId: data.parentCallId });
    }
    if (event.type === 'tool/ptc-dispatch') {
      const data = event.data;
      const call = state.pendingCalls.find(value => value.transport === 'ptc' && value.callId === data?.subCallId);
      if (!call || call.seq >= event.seq || call.name !== data.name || call.rootCallId !== data.rootCallId || call.parentCallId !== data.parentCallId || call.argumentsHash !== argumentsHash(data.arguments)) return state;
      const next = { ...state, pendingCalls: state.pendingCalls.filter(value => value !== call) };
      if (data.isError !== false || data.error !== undefined) return next;
      if (call.name === 'memory_session_finish') {
        if (data.arguments?.reviewId !== call.reviewId) return next;
        // The PTC bridge may spill content; only canonical tool-owned metadata
        // acknowledges a finish. Program-authored output is never parsed.
        return settleFinish(state, next, call, reviewMeta(data.meta));
      }
      return call.name === 'run_code' || isMemoryTool(call.name) ? next : appendEvidence(next, event, textOf(data.content));
    }
    if (event.type !== 'tool/result') return state;
    const message = event.data?.message;
    if (message?.source?.kind !== 'tool' || message.source.callId !== message.toolCallId) return state;
    const call = state.pendingCalls.find(value => value.transport === 'native' && value.callId === message.toolCallId);
    if (!call || call.seq >= event.seq) return state;
    const next = { ...state, pendingCalls: state.pendingCalls.filter(value => value !== call) };
    if (message.isError || event.data.error !== undefined) return next;
    const text = textOf(message.content);
    if (call.name !== 'memory_session_finish') return call.name === 'run_code' || isMemoryTool(call.name) ? next : appendEvidence(next, event, text);
    return settleFinish(state, next, call, reviewMeta(event.data.meta) ?? parseJson(text));
  },
};

/** Return detached unreviewed evidence only for the actual Agent's bound Session. */
export function evidenceForSession(handle, session) {
  if (!session || typeof session.id !== 'string' || !session.id) throw new TypeError('Automatic memory needs the current Agent Session.');
  const state = handle.stateOf(session);
  if (state.sessionId !== session.id) throw new TypeError('Evidence Session does not match the current Agent Session.');
  const events = state.events.filter(event => event.seq > state.lastReviewedSeq).map(event => ({ ...event }));
  return { sessionId: state.sessionId, events, throughSeq: state.throughSeq, scopeBarrierSeq: state.scopeBarrierSeq, hasEarlier: state.hasEarlier, omittedThroughSeq: state.omittedThroughSeq, lastReviewedSeq: state.lastReviewedSeq, inheritedExcluded: state.inheritedBeforeSeq > 0, incomplete: state.hasEarlier || events.some(event => event.truncated) };
}

export const SESSION_EVIDENCE_RECOVERY_LIMITS = Object.freeze({ rawEvents: 512, rawCharacters: 256000, events: 32, characters: 32000, pageEvents: 32 });

/**
 * Recover one complete, bounded current-scope interval through the Host's
 * formal query service. Nothing is persisted and the live projection is never
 * changed. A partial recovery never relaxes the original source safeguards.
 */
export async function recoverEvidenceForExec(handle, exec, { sessionQueryForExec = () => null, scopeForExec = () => '', preferVisible = false } = {}) {
  const session = exec?.agent?.session;
  const original = evidenceForSession(handle, session);
  const state = handle.stateOf(session);
  const unchanged = sha256(JSON.stringify(state));
  const scope = scopeForExec(exec);
  const cwd = session.header?.cwd;
  const check = () => {
    if (exec?.signal?.aborted) throw new Error('Evidence recovery cancelled.');
    if (exec?.agent?.session !== session || scopeForExec(exec) !== scope || session.header?.cwd !== cwd || sha256(JSON.stringify(handle.stateOf(session))) !== unchanged) throw new Error('Session evidence or scope changed during recovery; start a new review.');
  };
  const outcome = (status, code) => ({ ...original, recovery: { status, code } });
  check();
  if (!original.incomplete) return outcome('not_needed', 'complete_source_window');
  // Only expand events already accepted by the live projection. Never
  // introduce a new source this way or move either omission/cursor boundary.
  const truncated = original.events.filter(event => event.truncated);
  if (preferVisible && truncated.length && truncated.every(event => event.fullHash && event.fullLength)) {
    let remaining = SESSION_EVIDENCE_RECOVERY_LIMITS.characters - original.events.reduce((n, event) => n + codePointLength(event.text), 0);
    const prioritized = truncated.sort((a, b) => Number(b.type === 'user/message') - Number(a.type === 'user/message') || b.seq - a.seq);
    const selected = prioritized.filter(event => {
      const extra = event.fullLength - codePointLength(event.text);
      if (extra > remaining) return false;
      remaining -= extra;
      return true;
    });
    if (!selected.length) return outcome('held', 'recovery_budget_exceeded');
    const query = sessionQueryForExec(exec);
    if (!query || typeof query.readEvent !== 'function') return outcome('unavailable', 'recovery_unavailable');
    if (!session.header || session.header.id !== session.id) return outcome('held', 'recovery_source_mismatch');
    let rawCharacters = 0;
    const expanded = new Map();
    for (const captured of selected) {
      const { seq, type } = captured;
      if (seq <= Math.max(state.lastReviewedSeq, state.scopeBarrierSeq) || seq < state.inheritedBeforeSeq || seq > state.throughSeq) return outcome('held', 'recovery_source_mismatch');
      check();
      let window;
      try { window = await query.readEvent({ sessionId: session.id, seq, before: 0, after: 0 }, exec?.signal); }
      catch { check(); return outcome('held', 'recovery_read_failed'); }
      check();
      if (window?.session?.id !== session.id || window.session.cwd !== cwd || window.inheritedEventCount !== state.inheritedBeforeSeq) return outcome('held', 'recovery_source_mismatch');
      if (window.target?.seq !== seq || window.startSeq !== seq || window.endSeq !== seq || !Array.isArray(window.events) || window.events.length !== 1 || window.events[0]?.seq !== seq) return outcome('held', 'recovery_invalid_window');
      const event = window.events[0];
      try { rawCharacters += codePointLength(JSON.stringify(event)); }
      catch { return outcome('held', 'recovery_invalid_window'); }
      if (rawCharacters > SESSION_EVIDENCE_RECOVERY_LIMITS.rawCharacters) return outcome('held', 'recovery_budget_exceeded');
      const data = event.data;
      const message = data?.message;
      const allowed = type === 'user/message' ? data?.source?.kind === 'user'
        : type === 'tool/result' ? message?.source?.kind === 'tool' && message.source.callId === message.toolCallId && !message.isError && data.error === undefined
        : type === 'tool/ptc-dispatch' && data?.isError === false && data.error === undefined;
      if (!allowed || event.type !== type || new Date(event.time).valueOf() !== Date.parse(captured.at)) return outcome('held', 'recovery_source_mismatch');
      const text = textOf(type === 'tool/result' ? message.content : data.content);
      if (codePointLength(text) !== captured.fullLength || !text.startsWith(captured.text) || sha256(text) !== captured.fullHash) return outcome('held', 'recovery_source_mismatch');
      expanded.set(seq, { seq, type, text, at: captured.at, hash: captured.fullHash, truncated: false });
    }
    check();
    const events = original.events.map(event => expanded.get(event.seq) ?? event);
    const code = selected.length === truncated.length ? 'visible_sources_restored' : 'visible_sources_partially_restored';
    return { ...original, events, recovery: { status: 'recovered', code } };
  }
  // Replay from the scope boundary whenever it fits the existing budget.
  // A reviewed prefix may be skipped only for a longer history. Every result
  // in that shortened interval still needs its real call start in the interval.
  const floor = Math.max(0, state.inheritedBeforeSeq, state.scopeBarrierSeq + 1);
  const end = state.throughSeq;
  const start = end - floor + 1 > SESSION_EVIDENCE_RECOVERY_LIMITS.rawEvents
    ? Math.max(floor, state.lastReviewedSeq + 1) : floor;
  if (start > end) return outcome('not_needed', 'no_current_scope_sources');
  if (end - start + 1 > SESSION_EVIDENCE_RECOVERY_LIMITS.rawEvents) return outcome('held', 'recovery_budget_exceeded');
  const query = sessionQueryForExec(exec);
  if (!query || typeof query.readEvent !== 'function') return outcome('unavailable', 'recovery_unavailable');
  if (!session.header || session.header.id !== session.id) return outcome('held', 'recovery_source_mismatch');
  let replay = SESSION_EVIDENCE_PROJECTION.init(session.header, state.inheritedBeforeSeq);
  const events = []; let total = 0; let rawCharacters = 0;
  const excludedCalls = new Set(); const excludedDispatches = new Map();
  for (let from = start; from <= end;) {
    check();
    const through = Math.min(end, from + SESSION_EVIDENCE_RECOVERY_LIMITS.pageEvents - 1);
    let window;
    try { window = await query.readEvent({ sessionId: session.id, seq: from, before: 0, after: through - from }, exec?.signal); }
    catch { check(); return outcome('held', 'recovery_read_failed'); }
    check();
    if (!window || window.session?.id !== session.id || window.session?.cwd !== cwd || window.inheritedEventCount !== state.inheritedBeforeSeq) return outcome('held', 'recovery_source_mismatch');
    if (window.target?.seq !== from || window.startSeq !== from || window.endSeq !== through || !Array.isArray(window.events) || window.events.length !== through - from + 1) return outcome('held', 'recovery_invalid_window');
    for (let index = 0; index < window.events.length; index++) {
      const event = window.events[index];
      if (!event || event.seq !== from + index) return outcome('held', 'recovery_invalid_window');
      let encoded;
      try { encoded = JSON.stringify(event); } catch { return outcome('held', 'recovery_invalid_window'); }
      if (typeof encoded !== 'string') return outcome('held', 'recovery_invalid_window');
      rawCharacters += codePointLength(encoded);
      if (rawCharacters > SESSION_EVIDENCE_RECOVERY_LIMITS.rawCharacters) return outcome('held', 'recovery_budget_exceeded');
      // A changed boundary in the recovered interval contradicts the captured
      // projection; never move earlier-project facts into the current scope.
      if (event.type === 'workspace-root/change') return outcome('held', 'recovery_source_mismatch');
      if (start > floor) {
        // Never silently omit a result whose call began in the reviewed prefix.
        // It may contain a correction even if the live bounded window lost it.
        const data = event.data;
        const message = data?.message;
        // Memory-tool echoes are intentionally absent from the projection. A
        // start observed in this interval is sufficient to keep excluding its
        // matching echo, while an unknown crossing result stays incomplete.
        if (event.type === 'tool/call' && boundedId(data?.callId) && typeof data?.name === 'string' && isMemoryTool(data.name) && data.name !== 'memory_session_finish') excludedCalls.add(data.callId);
        const parentKnown = replay.pendingCalls.some(call => call.name === 'run_code' && call.callId === data?.parentCallId && call.rootCallId === data?.rootCallId);
        if (event.type === 'tool/ptc-dispatch-start' && parentKnown && typeof data?.name === 'string' && isMemoryTool(data.name) && data.name !== 'memory_session_finish') excludedDispatches.set(data.subCallId, argumentsHash({ rootCallId: data.rootCallId, parentCallId: data.parentCallId, subCallId: data.subCallId, name: data.name, arguments: data.arguments }));
        const missingNative = event.type === 'tool/result' && message?.source?.kind === 'tool'
          && message.source.callId === message.toolCallId && !excludedCalls.has(message.toolCallId)
          && !replay.pendingCalls.some(call => call.transport === 'native' && call.callId === message.toolCallId);
        const missingParent = event.type === 'tool/ptc-dispatch-start' && !parentKnown;
        const excludedDispatch = excludedDispatches.has(data?.subCallId) && excludedDispatches.get(data.subCallId) === argumentsHash({ rootCallId: data.rootCallId, parentCallId: data.parentCallId, subCallId: data.subCallId, name: data.name, arguments: data.arguments });
        const missingDispatch = event.type === 'tool/ptc-dispatch' && !excludedDispatch
          && !replay.pendingCalls.some(call => call.transport === 'ptc' && call.callId === data?.subCallId);
        if (missingNative || missingParent || missingDispatch) return outcome('held', 'recovery_pairing_incomplete');
        if (event.type === 'tool/result') excludedCalls.delete(message?.toolCallId);
        if (event.type === 'tool/ptc-dispatch') excludedDispatches.delete(data?.subCallId);
      }
      replay = SESSION_EVIDENCE_PROJECTION.apply(replay, event);
      const accepted = replay.events.find(value => value.seq === event.seq);
      if (!accepted || event.seq <= state.lastReviewedSeq) continue;
      const fullText = event.type === 'user/message' ? textOf(event.data?.content) : event.type === 'tool/result' ? textOf(event.data?.message?.content) : textOf(event.data?.content);
      total += codePointLength(fullText);
      if (events.length >= SESSION_EVIDENCE_RECOVERY_LIMITS.events || total > SESSION_EVIDENCE_RECOVERY_LIMITS.characters) return outcome('held', 'recovery_budget_exceeded');
      events.push({ seq: accepted.seq, type: accepted.type, text: fullText, hash: sha256(fullText), at: accepted.at, truncated: false });
    }
    from = through + 1;
  }
  check();
  // Verify that the reread really extends the captured prefixes instead of
  // substituting different text, timestamps, or source event kinds.
  for (const captured of original.events) {
    const recovered = events.find(event => event.seq === captured.seq);
    if (!recovered || (captured.fullHash && recovered.hash !== captured.fullHash) || recovered.type !== captured.type || recovered.at !== captured.at || !recovered.text.startsWith(captured.text) || (!captured.truncated && recovered.hash !== captured.hash)) return outcome('held', 'recovery_source_mismatch');
  }
  if (replay.throughSeq !== state.throughSeq) return outcome('held', 'recovery_source_mismatch');
  return {
    ...original, events,
    // Keep the historical warning and the live sticky omission watermark.
    // Only this detached review's fully recovered interval ceases to be a
    // current-source gap; any earlier, unrelated gap stays before its boundary.
    omittedThroughSeq: Math.min(original.omittedThroughSeq, start - 1),
    recovery: { status: 'recovered', code: 'complete_current_scope' },
  };
}

export const createEvidenceForExec = (handle, options = {}) => (exec, { recover = false, preferVisible = false } = {}) => recover
  ? recoverEvidenceForExec(handle, exec, { ...options, preferVisible })
  : evidenceForSession(handle, exec?.agent?.session);
