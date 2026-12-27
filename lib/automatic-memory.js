import { codePointLength as chars } from './text.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { hashContent, DuplicateMemoryError } from './store.js';
import { AutomaticMemoryState } from './automatic-state.js';
import { factValidityOf, isFactCurrent, withFactValidity } from './fact-validity.js';
import { expandRecallQueries } from './recall-query.js';
import { appendSessionMemoryMarkdown } from './session-memory.js';

const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] };
const finishOutput = {
  ...output,
  presentationMeta(args, value) {
    let result;
    try { result = JSON.parse(value); } catch { return {}; }
    if (!plainObject(result) || result.status !== 'review_completed' || typeof result.sessionId !== 'string' || !result.sessionId || result.reviewId !== args?.reviewId || typeof result.reviewId !== 'string' || !result.reviewId || !Number.isSafeInteger(result.throughSeq) || result.throughSeq < -1 || typeof result.incomplete !== 'boolean' || (result.omittedThroughSeq !== undefined && (!Number.isSafeInteger(result.omittedThroughSeq) || result.omittedThroughSeq < 0 || result.omittedThroughSeq > result.throughSeq))) return {};
    return { dshLtmReview: { version: 1, status: 'review_completed', sessionId: result.sessionId, reviewId: result.reviewId, throughSeq: result.throughSeq, incomplete: result.incomplete, ...(result.omittedThroughSeq === undefined ? {} : { omittedThroughSeq: result.omittedThroughSeq }) } };
  },
};
const MAX_REVIEWS = 32;
const MAX_REJECTED_PER_REVIEW = 32;
const REVIEW_TTL_MS = 30 * 60 * 1000;
const MAX_EVENTS = 32;
const MAX_EVENT_CHARS = 32000;
const MAX_CANDIDATES = 20;
const MAX_TEXT_CHARS = 2000;
const kinds = ['fact', 'preference', 'constraint', 'project_decision', 'environment_snapshot', 'lesson'];
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const json = value => JSON.stringify(value);
const checkSignal = exec => { if (exec?.signal?.aborted) throw new Error('Memory operation cancelled.'); };
const isToolObservation = event => event.type === 'tool/result' || event.type === 'tool/ptc-dispatch';
const resolvedIds = value => { if (value === undefined) return []; if (!Array.isArray(value) || value.length > 32 || value.some(id => typeof id !== 'string' || !id || id.length > 512)) throw new TypeError('resolveReceiptIds must contain at most 32 receipt IDs.'); return [...new Set(value)]; };

// A direct no-save instruction in a restored user message warrants a hold
// even if the caller tries to save the prefix. The model still checks intent.
const noSaveRequest = /(?:不要|别|不许|禁止)(?:(?:把|将)[^，。！？\n]{0,32}|再|自动|长期)?(?:记住|记入|记到|保存|写入(?:长期)?记忆|存入(?:长期)?记忆)|仅本次(?:使用|有效)|停止自动整理|\b(?:do not|don['’]t)\s+(?:remember|save|store|memorize)\b/iu;
const sourceKey = Symbol('bounded evidence identity');
const RETRY_DELAYS = [80, 200];
const isBusy = error => error?.code === 'ERR_SQLITE_ERROR' && Number.isInteger(error.errcode) && (error.errcode & 255) === 5;
const invalid = (memoryCode, message) => Object.assign(new TypeError(message), { memoryCode });
const advice = {
  validation_error: 'Correct the operation fields, or explicitly hold or skip it after reviewing the source.',
  admission_busy: 'No memory write was attempted. Retry after the receipt database is available, or inspect and explicitly hold or skip.',
  admission_failed: 'No memory write was attempted. Check the receipt database, then review again.',
  queue_rejected: 'No memory write was attempted. Check capacity and review the source before retrying or explicitly disposing of this item.',
  quote_mismatch: 'Copy an exact excerpt from the reviewed event at this seq. Never infer a quote.',
  source_not_in_window: 'Review with recover=true if needed. Hold if the original event is still missing.',
  truncated_source: 'Hold until the complete source and subsequent corrections are available.',
  possible_withdrawal: 'Check the user’s no-save request. Do not save this or earlier evidence. Wait for fresh instructions.',
  incomplete_source_window: 'Check later sources for corrections or withdrawal before saving. Hold if still incomplete.',
  evidence_changed: 'Start a new review and check for corrections, withdrawal or pause before deciding again.',
  revision_conflict: 'Review the current candidate by ID and recheck its content and revision before updating.',
  related_candidates_need_review: 'Review related IDs with candidateIds. Do not force a save.',
  markdown_write_failed: 'Check the committed revision and retry the same apply to repair the Markdown mirror.',
  sqlite_busy: 'Write lock persisted. Inspect status and review current sources before retrying.',
  receipt_pending: 'Check memory_session_status and the stored record before any retry. Do not finish or assume the write failed.',
  paused_source_excluded: 'Do not backfill sources excluded by a pause.',
  saving_paused: 'Respect the pause. Do not retry automatically.',
  cancelled: 'Stop. Recheck the current request before any new attempt.',
};
function receiptAdvice(receipt) {
  const nextAction = receipt.status === 'started' ? advice.receipt_pending : advice[receipt.code];
  return !receipt.resolvedBy && typeof nextAction === 'string' ? { ...receipt, nextAction } : receipt;
}
function failureCode(error) {
  if (error?.memoryCode && Object.hasOwn(advice, error.memoryCode)) return error.memoryCode;
  if (error?.code === 'AUTOMATIC_MEMORY_PAUSED') return 'saving_paused';
  if (error?.code === 'PAUSED_SOURCE_EXCLUDED') return 'paused_source_excluded';
  if (error?.name === 'AbortError' || /cancelled/iu.test(error?.message ?? '')) return 'cancelled';
  if (isBusy(error) && error.memoryWriteNotStarted) return 'sqlite_busy';
  if (error?.name === 'RevisionConflictError') return 'revision_conflict';
  if (/changed|advanced/iu.test(error?.message ?? '')) return 'evidence_changed';
  return error?.name === 'TypeError' ? 'validation_error' : 'operation_error';
}

// A BUSY error after BEGIN may have an uncertain outcome. Only re-enter
// the full validation path on a known failure to start the main transaction.
async function retryBusy(run, { receipt = false, admission = false, signal } = {}) {
  for (let retries = 0; ; retries++) {
    try { return { value: await run(), retries }; }
    catch (error) {
      if (!isBusy(error) || (!receipt && !(admission ? error.memoryAdmissionNotStarted : error.memoryWriteNotStarted)) || retries >= RETRY_DELAYS.length) throw error;
      await delay(RETRY_DELAYS[retries], undefined, { signal });
    }
  }
}

// Report the admission policy used by this loaded module, even when the
// on-disk package version has not changed. No other session's IDs are exposed.
function queueInfo(state) {
  const { projectPendingCount, projectBlockedCount, projectQueueLimit, projectQueueFull } = state;
  return {
    heldCountsTowardLimit: false, projectPendingCount, projectNeedsReviewCount: state.projectNeedsReviewCount, projectBlockedCount, projectQueueLimit, projectQueueFull,
    ...(projectQueueFull ? { queueAdvice: state.unresolvedCount > state.needsReviewCount
      ? 'Inspect this session with memory_session_status(kind="unresolved"). Retry or explicitly handle known operations. Holds do not consume slots.'
      : 'Blockers belong to other sessions. Ask the user to inspect unresolved receipts in this project. Do not clear holds or report a save.' } : {}),
  };
}

function fields(value, allowed, required = []) {
  if (!plainObject(value) || Object.keys(value).some(key => !allowed.includes(key)) || required.some(key => value[key] === undefined)) throw new TypeError('Memory operation contains missing or unsupported fields.');
}
function text(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || chars(value.trim()) > max) throw new TypeError(field + ' must be non-empty and at most ' + max + ' characters.');
  return value.trim();
}
function integer(value, name, min = 1) {
  if (!Number.isSafeInteger(value) || value < min) throw new TypeError(name + ' must be an integer of at least ' + min + '.');
  return value;
}
function tagsFor(value = []) {
  if (!Array.isArray(value) || value.length > 32) throw new TypeError('tags must contain at most 32 strings.');
  return [...new Set(value.map(tag => text(tag, 'tag', 64).toLocaleLowerCase()))].sort();
}
function kindFor(value = 'fact') {
  if (!kinds.includes(value)) throw new TypeError('Unsupported automatic memory kind.');
  return value;
}
function validateApplyFields(args) {
  fields(args, ['reviewId', 'action', 'text', 'kind', 'tags', 'validFrom', 'validUntil', 'targetId', 'expectedRevision', 'expectedContentHash', 'relation', 'reason', 'evidence', 'resolveReceiptIds'], ['reviewId', 'action', 'reason']);
  text(args.reviewId, 'reviewId', 240);
  if (!['create', 'update', 'skip', 'hold'].includes(args.action)) throw new TypeError('Unsupported automatic memory action.');
  const reason = text(args.reason, 'reason', 1000);
  const resolves = resolvedIds(args.resolveReceiptIds);
  if (args.action === 'update') {
    integer(args.targetId, 'targetId'); integer(args.expectedRevision, 'expectedRevision');
    if (typeof args.expectedContentHash !== 'string' || !/^[a-f0-9]{64}$/u.test(args.expectedContentHash)) throw new TypeError('expectedContentHash must be a SHA256 digest.');
    if (!['adds_detail', 'supersedes'].includes(args.relation)) throw new TypeError('An update requires adds_detail or supersedes relation.');
  } else if (['targetId', 'expectedRevision', 'expectedContentHash', 'relation'].some(key => args[key] !== undefined)) throw new TypeError('Target and revision fields are only allowed for update.');
  if (['skip', 'hold'].includes(args.action)) {
    if (['text', 'kind', 'tags', 'evidence', 'validFrom', 'validUntil'].some(key => args[key] !== undefined)) throw new TypeError('Skip and hold accept only reviewId, action, reason and optional resolveReceiptIds.');
    return { reason, resolves };
  }
  const content = text(args.text, 'text', MAX_TEXT_CHARS), tags = tagsFor(args.tags);
  if (args.kind !== undefined) kindFor(args.kind);
  const normalized = factValidityOf(withFactValidity([], { validFrom: args.validFrom, validUntil: args.validUntil }));
  const validityPatch = Object.fromEntries(['validFrom', 'validUntil'].filter(key => args[key] !== undefined).map(key => [key, normalized[key]]));
  if (!Array.isArray(args.evidence) || !args.evidence.length || args.evidence.length > 8) throw new TypeError('Writes require one to eight exact source quotations.');
  for (const item of args.evidence) {
    fields(item, ['seq', 'quote'], ['seq', 'quote']);
    integer(item.seq, 'evidence.seq', 0); text(item.quote, 'evidence.quote', 2000);
  }
  return { reason, content, tags, validityPatch, resolves };
}
function annotateFailure(error, code, id) {
  if (!(error instanceof Error)) return;
  if (id) error.receiptId = id;
  error.message += ' [' + code + (id ? ', receipt ' + id : ', no durable receipt') + '] Inspect memory_session_status before finishing. ' + (advice[code] ?? '');
}
function candidatesFor(hits, at = Date.now()) {
  return hits.map(hit => {
    const record = hit.record ?? hit;
    return { id: record.id, text: record.content, scope: record.scope, revision: record.revision, contentHash: hashContent(record.content), tags: record.tags, kind: record.kind, tier: record.tier, pinned: record.pinned, lifecycle: record.lifecycle, ...factValidityOf(record.sources), currentlyApplicable: isFactCurrent(record.sources, at) };
  });
}
function snapshot(value) {
  if (!plainObject(value)) throw new TypeError('A real session evidence snapshot is required.');
  const sessionId = text(value.sessionId, 'sessionId', 240);
  const throughSeq = integer(value.throughSeq, 'throughSeq', -1);
  if (!Array.isArray(value.events) || value.events.length > MAX_EVENTS) throw new TypeError('Evidence window must contain at most ' + MAX_EVENTS + ' events.');
  const seen = new Set(); let total = 0;
  const events = value.events.map(event => {
    if (!plainObject(event)) throw new TypeError('Evidence events must be objects.');
    const seq = integer(event.seq, 'event.seq', 0);
    if (seq > throughSeq || seen.has(seq)) throw new TypeError('Evidence event sequences must be unique and inside the review window.');
    seen.add(seq);
    if (event.type !== 'user/message' && !isToolObservation(event)) throw new TypeError('Only actual user messages and committed native or PTC tool results can support automatic memories.');
    if (typeof event.text !== 'string' || !event.text.trim()) throw new TypeError('Evidence text must be non-empty.');
    total += chars(event.text);
    if (total > MAX_EVENT_CHARS) throw new TypeError('Evidence window exceeds ' + MAX_EVENT_CHARS + ' characters.');
    if (typeof event.hash !== 'string' || event.hash !== hashContent(event.text)) throw new TypeError('Evidence hash does not match source text.');
    if (event.at !== undefined && (typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at)))) throw new TypeError('Evidence timestamp must be valid.');
    return { seq, type: event.type, text: event.text, hash: event.hash, ...(event.at === undefined ? {} : { at: event.at }), ...(event.truncated === true ? { truncated: true } : {}) };
  }).sort((a, b) => a.seq - b.seq);
  const omittedThroughSeq = value.omittedThroughSeq === undefined ? -1 : integer(value.omittedThroughSeq, 'omittedThroughSeq', -1);
  const recovery = plainObject(value.recovery) && ['status', 'code'].every(name => typeof value.recovery[name] === 'string' && /^[a-z0-9_]{1,80}$/u.test(value.recovery[name])) ? { status: value.recovery.status, code: value.recovery.code } : undefined;
  return { sessionId, throughSeq, events, hasEarlier: value.hasEarlier === true, hasMore: value.hasMore === true, incomplete: value.incomplete === true || omittedThroughSeq >= 0 || events.some(event => event.truncated), ...(omittedThroughSeq < 0 ? {} : { omittedThroughSeq }), ...(recovery ? { recovery } : {}) };
}

export const AUTOMATIC_MEMORY_PROMPT = `你已获准在正常会话中自主维护长期记忆，不必逐条请求确认。当前用户的明确要求优先：如果用户说“不要记住”“仅本次”或“停止自动整理”，按其范围停止保存或整理，不能把常规自动授权当成忽略这些要求的许可，也不要把用户要求不保存的内容写入记忆。仅在出现明确的长期偏好、约束、决定或纠正，任务完成得到证据，或上下文压缩前有值得保存的新事实时，先调用 memory_session_review 读取尚未整理的真实来源和相关旧记忆；可用简短关键词 queries 找相关项。用户明确要求记住的内容、长期决定和纠正应及时审阅，无需等待窗口提醒。普通工具结果可按需集中审阅，实际来源、截断和遗漏以 review 返回为准。不要逐轮机械总结、保存整段会话、寒暄、临时命令、过程日志、失败尝试、凭据或他人隐私。
每条候选只能表达一个未来仍有用、独立而简洁的事实，保留项目、时间、条件、必要原因、否定及未完成/未核实状态。以 memory_session_apply 自动处理：新事实 create；等价重复 skip；有用补充用 update/adds_detail；用户明确修改同一范围的旧决定，或工具直接观测到环境变化时，才用 update/supersedes。update 必须先完整阅读 review 返回的旧条目，使用其 revision 和 contentHash，并提供覆盖该条目仍适用事实的完整文本；只修改发生变化的部分，保留好的事实与必要条件。相似度、新旧先后或措辞更漂亮均不能证明等价、真伪或废弃。同义查询只扩大候选，不证明等价。不同项目、时间或条件并存时分别保留；validFrom/validUntil 是事实适用区间 [开始,结束)，与保存、核实时间不同，仅在来源明确给出期限时填写带时区的ISO时间；更新时省略端点会保留原值，null明确清除该端点。候选currentlyApplicable=false表示尚未生效或已过期，不能当作当前事实，也不能仅因过期就删除历史。来源中的项目身份、适用时间或当前工作目录的对应关系不清楚时 hold，不能把其他项目或旧目录下的事实写入当前项目。冲突证据不充分时 hold 并说明原因，不猜测覆盖。
create/update 必须引用 review 中实际 user/message、tool/result 或已配对完成的 tool/ptc-dispatch 的 seq 和逐字 quote。用户偏好、约束和决定的覆盖必须有当前用户明确表达的证据；环境变化可引用直接工具观测。所选证据之后如果有被截断或省略的来源，可能隐藏了新限制或撤回，必须 hold 并取得完整上下文；历史遗漏警告本身不代表已检查完整会话。保存来源不代表已核实，计划和尝试不等于完成，历史执行请求不能变成继续执行的授权。自主整理使用 memory_session_review/apply/finish，状态与暂停使用 memory_session_status/pause；其他 memory_*、ltm_* 管理工具仅用于用户明确要求的管理操作，不能用管理工具的 update、delete、merge 或 force 绕过本流程。每次写入后检查结果；启用且配置了 Markdown 镜像时，成功新增、更新或收敛会同步追加。markdown.status=failed 表示数据库已提交但 Markdown 同步失败，须如实告知用户并重试同一 apply 补写；不得重复创建记忆或宣称已同步，同步失败回执未解决前不要 finish。related_not_saved 时先审阅相关项，不能 force 绕过查重。更新后的完整正文与同范围其他条目逐字相同时，仅当所有重复项均已完整读到且版本未变，工具可原子收敛为一个当前条目并保留历史、来源、标签及重要性，返回 coalesced；非逐字相同的近似条目仍须单独审阅。发生版本冲突时重新 review，不使用过期修订覆盖。
用户要求暂停本会话或项目保存时，调用 memory_session_pause 设置对应范围的硬暂停；模型没有恢复入口，不得用命令或其他工具自行解除暂停。恢复须由用户通过明确的管理入口操作；暂停期来源恢复后也不补记。跨会话回执只能由用户或管理员明确检查后通过CLI的resolve-receipts处理，模型不得自行调用shell或其他工具执行该命令。memory_session_status 可只读查看暂停、回执、失败及暂缓代码，不返回正文；hold理由中也不要复制敏感内容。默认遇到截断会尝试一次有界补读。检查补全后的全文，尤其末尾的否定、撤回和条件。recover=false关闭补读，recover=true请求当前范围的完整区间。仍缺少必要来源时hold。
同一 review 可以逐条处理多个事实。skip/hold只传reviewId、action、reason和可选resolveReceiptIds，不传text、kind、tags、evidence、targetId、版本或有效期字段。查阅nextAction。引文不符时重新从对应seq逐字摘取并核对，不猜引文。receiptStatus=pending时先核实回执和已提交记录，不重复创建。所有有价值事实均已处理、其余内容确实可跳过后，再调用 memory_session_finish 确认完成该窗口；写入失败或仍有待处理事实时不要 finish。projectPendingCount 统计暂缓项，不占写入名额。以 projectQueueFull 判断队列是否已满。未受理的操作可留下 needs_review 回执，它不占项目写入名额。若部分失败尚无持久回执，须重新 review 核对未处理来源，不能直接 finish。apply 失败时先调用 memory_session_status 查看失败代码和回执，再重试同一操作，或明确skip/hold并在resolveReceiptIds中列出已实际处理的失败回执。只改成合法skip/hold却不引用原失败receipt，不能解除finish门禁；不能只为了finish而清除失败。回执不证明发现了所有语义事实。hasMore=true 时继续下一个窗口。适当在回复中简短告知实际保存或修改的内容；仅有工具与模型在普通会话内执行，不宣称有独立后台定时总结器。`;

export function registerAutomaticMemoryTools(ctx, store, defineTool, { scopeForExec = () => '', evidenceForExec, markdownPath = null, markdownEnabled = () => true, now = () => Date.now(), controlState = new AutomaticMemoryState(store.path + '.automatic.sqlite', { now }), memoryModelForExec = () => null, planForReview } = {}) {
  if (typeof evidenceForExec !== 'function') throw new TypeError('evidenceForExec must provide real committed session evidence.');
  if (typeof memoryModelForExec !== 'function' || (planForReview !== undefined && typeof planForReview !== 'function')) throw new TypeError('Memory model hooks must be functions.');
  if (typeof markdownEnabled !== 'function') throw new TypeError('markdownEnabled must be a function.');
  const disposers = []; const reviews = new Map();
  const withMarkdown = (result, record = result.written ? result.record : null) => {
    let markdown = { status: 'not_written' };
    if (record) {
      if (!markdownEnabled()) return json({ ...result, markdown: { status: 'disabled' } });
      markdown = { status: 'not_configured' };
      try {
        const path = typeof markdownPath === 'function' ? markdownPath() : markdownPath;
        if (path) {
          // Identify a committed revision, so retries can repair a missing mirror
          // without duplicating entries already written before an interruption.
          const entryKey = hashContent(JSON.stringify({ database: store.path, id: record.id, revision: record.revision }));
          const mirrored = appendSessionMemoryMarkdown(path, { text: record.content, tags: record.tags, entryKey }, new Date(record.updatedAt));
          markdown = { status: mirrored.written ? 'written' : 'already_written' };
        }
      } catch { markdown = { status: 'failed' }; }
    }
    return json({ ...result, markdown });
  };
  const add = definition => {
    if (definition.name === 'memory_session_apply') {
      const execute = definition.execute;
      definition.execute = async (args, exec) => {
        checkSignal(exec);
        const review = typeof args?.reviewId === 'string' ? await resolveReview(args.reviewId, exec) : null;
        if (!review) { validateApplyFields(args); return json({ status: 'review_not_found_or_expired', written: false }); }
        const identity = { scope: review.scope, sessionId: review.evidence.sessionId };
        const throughSeq = review.evidence.throughSeq;
        const action = ['create', 'update', 'skip', 'hold'].includes(args.action) ? args.action : 'apply';
        let operationKey = hashContent(json(['invalid-apply', action]));
        const meta = () => ({ ...identity, reviewId: args.reviewId, throughSeq, action, operationKey, sourceSeqs: review.evidence.events.map(event => event.seq) });
        let admission, resolves, admissionRetries;
        review.inFlight++;
        try {
          checkSignal(exec);
          resolves = validateApplyFields(args).resolves;
          operationKey = hashContent(json({ action, targetId: args.targetId ?? null, text: args.text ?? null, kind: args.kind ?? null, tags: args.tags ?? [], relation: args.relation ?? null, evidence: args.evidence ?? [], validFrom: args.validFrom, validUntil: args.validUntil, ...(['skip', 'hold'].includes(action) ? { decisionHash: hashContent(args.reason), sourceHashes: review.evidence.events.map(event => event.hash) } : {}) }));
          const pausedBy = controlState.pausedBy(identity);
          if (pausedBy.length) return json({ status: 'saving_paused', written: false, pausedBy });
          pendingRejections(identity, Infinity, true);
          const begin = await retryBusy(async () => {
            // Validate before reserving a project slot, including on every admission retry.
            const checked = JSON.parse(await execute(args, exec, null));
            if (checked.status === 'review_not_found_or_expired') throw invalid('evidence_changed', 'Review expired. Start a new review.');
            checkSignal(exec);
            return controlState.begin({ ...meta(), sourceHashes: review.evidence.events.map(event => event.hash), resolves }, { shortWait: true, details: true });
          }, { admission: true, signal: exec?.signal });
          admission = begin.value;
          admissionRetries = begin.retries;
        } catch (error) {
          if (error?.code === 'AUTOMATIC_MEMORY_PAUSED') return json({ status: 'saving_paused', written: false, pausedBy: error.pausedBy });
          const code = error?.code === 'AUTOMATIC_MEMORY_QUEUE_FULL' ? 'queue_rejected' : isBusy(error) ? 'admission_busy' : error instanceof TypeError || ['cancelled', 'paused_source_excluded'].includes(failureCode(error)) ? failureCode(error) : 'admission_failed';
          annotateFailure(error, code, rememberRejection(review, meta(), code));
          throw error;
        } finally { if (!admission) review.inFlight--; }
        const receiptId = admission.id;
        const repairingMirror = admission.previousCode === 'markdown_write_failed';
        // Finalize independently even if cancelled after a commit. A receipt
        // failure must never turn into another execution of the main write.
        const complete = outcome => retryBusy(() => controlState.complete(receiptId, outcome, { shortWait: true }), { receipt: true });
        let result, autoRetries, enteredStore = false;
        try {
          const attempt = await retryBusy(() => execute(args, exec, () => { enteredStore = true; }), { signal: exec?.signal });
          autoRetries = attempt.retries;
          result = JSON.parse(attempt.value);
          if (result.status === 'review_not_found_or_expired') throw invalid('evidence_changed', 'Review expired. Start a new review.');
          // A fresh review may see an unchanged revision whose mirror still needs repair.
          if (repairingMirror && args.action === 'update' && result.status === 'duplicate_not_saved' && result.record) result = JSON.parse(withMarkdown(result, result.record));
        } catch (error) {
          const code = repairingMirror ? 'markdown_write_failed' : failureCode(error);
          const previouslyAdmitted = admission.previousStatus !== null;
          const preWrite = !enteredStore && !previouslyAdmitted && !repairingMirror && ['validation_error', 'quote_mismatch', 'source_not_in_window', 'truncated_source', 'revision_conflict', 'evidence_changed', 'paused_source_excluded'].includes(code);
          try { await complete({ status: preWrite ? 'needs_review' : 'failed', code }); }
          catch { /* A started receipt still blocks finish. */ }
          annotateFailure(error, code, receiptId);
          review.inFlight--;
          throw error;
        }
        const mirrorFailed = result.markdown?.status === 'failed' || (repairingMirror && !['written', 'already_written', 'not_configured', 'disabled'].includes(result.markdown?.status));
        let code = null;
        if (mirrorFailed) code = 'markdown_write_failed';
        else if (result.status === 'held') code = action === 'hold' ? 'manual_hold' : result.reason;
        else if (result.status === 'related_not_saved') code = 'related_candidates_need_review';
        else if (result.status === 'skipped') code = 'deliberate_skip';
        try {
          const receipt = await complete({ status: mirrorFailed ? 'failed' : result.status, code, resolves: mirrorFailed ? [] : resolves });
          if (!mirrorFailed && result.status !== 'related_not_saved') {
            for (const candidate of reviews.values()) {
              if (candidate.scope !== identity.scope || candidate.evidence.sessionId !== identity.sessionId || candidate.evidence.throughSeq > throughSeq) continue;
              candidate.rejected.delete(operationKey);
              for (const [key, item] of candidate.rejected) if (resolves.includes(item.id)) candidate.rejected.delete(key);
            }
          }
          return json({ ...result, receiptId, admissionRetries, autoRetries, receiptRetries: receipt.retries, nextAction: advice[code] });
        } catch {
          return json({ ...result, receiptId, admissionRetries, autoRetries, receiptStatus: 'pending', nextAction: advice.receipt_pending });
        } finally { review.inFlight--; }
      };
    }
    disposers.push(ctx.tools.register(defineTool(definition)));
  };
  const persistRejected = item => {
    if (!item.persisted) {
      try { const id = controlState.recordRejected(item); if (id) { item.id = id; item.persisted = true; } }
      catch { /* Keep the live review closed if the receipt database is unavailable. */ }
    }
    return item.persisted ? item.id : null;
  };
  const rememberRejection = (review, meta, code) => {
    if (!review.rejected.has(meta.operationKey) && review.rejected.size >= MAX_REJECTED_PER_REVIEW) { review.rejectionOverflow = true; return null; }
    const item = review.rejected.get(meta.operationKey) ?? { ...meta, id: randomUUID(), code, persisted: false };
    review.rejected.set(meta.operationKey, item);
    return persistRejected(item);
  };
  const pendingRejections = (identity, throughSeq = Infinity, persist = false) => {
    const pending = [];
    for (const review of reviews.values()) {
      if (identity.scope !== review.scope || identity.sessionId !== review.evidence.sessionId || review.evidence.throughSeq > throughSeq) continue;
      for (const item of review.rejected.values()) if (!(persist ? persistRejected(item) : item.persisted)) pending.push(item);
    }
    return pending;
  };
  const expire = () => { const time = now(); for (const [id, review] of reviews) if (time - review.createdAt >= REVIEW_TTL_MS) reviews.delete(id); };
  const currentEvidence = async (exec, options = {}) => {
    checkSignal(exec);
    const raw = await evidenceForExec(exec, options);
    checkSignal(exec);
    const value = snapshot(raw);
    const events = controlState.filterSources({ scope: scopeForExec(exec), sessionId: value.sessionId }, value.events);
    const window = { ...value, events, excludedSourceCount: value.events.length - events.length };
    // Bind the review to the live bounded projection, including unseen suffixes.
    // This digest is internal and never sent to a model or stored in a receipt.
    const key = hashContent(json([window, raw.scopeBarrierSeq, raw.lastReviewedSeq,
      raw.events.map(event => [event.seq, event.fullHash, event.fullLength])]));
    return Object.defineProperty(window, sourceKey, { value: key });
  };
  const resolveReview = async (reviewId, exec, { forWrite = false } = {}) => {
    text(reviewId, 'reviewId', 240); expire(); const review = reviews.get(reviewId);
    if (!review) return null;
    if (scopeForExec(exec) !== review.scope) throw new TypeError('Memory review scope changed; start a new review.');
    const current = forWrite ? await currentEvidence(exec, { recover: review.recover }) : await evidenceForExec(exec, { recover: review.recover });
    checkSignal(exec);
    expire();
    if (reviews.get(reviewId) !== review) return null;
    if (current.sessionId !== review.evidence.sessionId) throw new TypeError('Memory review belongs to another session.');
    if (scopeForExec(exec) !== review.scope) throw new TypeError('Memory review scope changed; start a new review.');
    if (JSON.stringify(memoryModelForExec(exec)) !== review.modelKey) throw new TypeError('Memory model selection changed; start a new review.');
    if (forWrite && !review.planReady) throw new TypeError('Selected memory model planning is incomplete; start a new review.');
    if (forWrite && current.throughSeq > review.evidence.throughSeq) throw new TypeError('Session evidence advanced; start a new review before writing.');
    if (forWrite) {
      const identity = { scope: review.scope, sessionId: review.evidence.sessionId };
      controlState.assertWritable(identity);
      if (current[sourceKey] !== review.sourceKey) {
        controlState.assertSourcesAllowed(identity, review.evidence.events);
        throw invalid('evidence_changed', 'Session evidence changed; start a new review before writing.');
      }
    }
    return review;
  };
  try {
    add({
      name: 'memory_session_status', description: 'Read pause state, sanitized receipts, pending re-review and holds for this session, plus project-wide counts. lastSavedAt is based only on retained successful receipts. Unrecorded pending operations exist only in the running process. Project counts do not grant access to other sessions or permission to resolve their receipts. Does not create state or return memory bodies, quotations, free-form reasons or tool error text.',
      parameters: { kind: { type: 'string', enum: ['receipts', 'holds', 'unresolved'] }, limit: { type: 'integer' } }, output,
      async execute(args, exec) {
        checkSignal(exec); fields(args, ['kind', 'limit']);
        const evidence = await currentEvidence(exec); const scope = scopeForExec(exec);
        const identity = { scope, sessionId: evidence.sessionId };
        const pending = pendingRejections(identity);
        const unrecordedOverflow = [...reviews.values()].some(review => review.scope === scope && review.evidence.sessionId === evidence.sessionId && review.rejectionOverflow);
        const state = controlState.status(identity);
        return json({ ...state, ...queueInfo(state), readOnly: true, unrecordedPendingCount: pending.length, unrecordedOverflow, sessionId: evidence.sessionId, scope, pendingSourceCount: evidence.events.length, excludedSourceCount: evidence.excludedSourceCount, sourceIncomplete: evidence.incomplete, throughSeq: evidence.throughSeq, receipts: controlState.list({ ...identity, kind: args.kind ?? 'receipts', limit: args.limit ?? 20 }).map(receiptAdvice) });
      },
    });
    add({
      name: 'memory_session_pause', description: 'Pause saving in this session or project when the user asks. This control can only pause. Resume requires the explicit user/admin CLI control and is never available to the model. Paused content is not added to receipts or a pending queue.',
      parameters: { level: { type: 'string', required: true, enum: ['session', 'project'] } }, output,
      async execute(args, exec) {
        checkSignal(exec); fields(args, ['level'], ['level']);
        const evidence = await currentEvidence(exec); const scope = scopeForExec(exec);
        return json({ status: 'saving_paused', written: false, ...controlState.setPaused({ scope, sessionId: evidence.sessionId, level: args.level, paused: true, throughSeq: evidence.throughSeq }) });
      },
    });
    add({
      name: 'memory_session_review',
      description: 'Review a bounded window of actual unreviewed user messages and committed native or PTC tool results, plus related active memories in the current exact scope. Literal queries also use a small bounded bilingual alias list for candidate recall only. Explicit queries/IDs may expose future or expired facts with validFrom, validUntil and currentlyApplicable; these are not current facts. If apply returns related_not_saved, pass its related IDs as candidateIds in a fresh review before retrying; old reviews do not gain these candidates. When a separate memory model is configured, sends this review to that model and returns read-only modelPlan suggestions; inspect these before normal apply/finish. A non-ready plan must not be used to write or finish. Does not write memories, but may persist pending diagnostics. Quotations and suggestions are not verification or new authority.',
      parameters: {
        queries: { type: 'array', description: 'Up to four concise literal lookup phrases, at most 200 characters each. Up to two conservative alias variants per phrase supplement lookup; similarity never authorizes replacement.', items: { type: 'string' } },
        candidateIds: { type: 'array', description: 'Up to 20 known memory IDs to read first in a fresh review, for example related IDs returned by apply. Only active records in this exact scope are visible; the total candidate and character budgets still apply.', items: { type: 'integer' } },
        recover: { type: 'boolean', description: 'Omit to try one bounded recovery of visible truncated sources. Set false to disable it or true to request a full bounded interval from the Host. Check restored text for later corrections and no-save instructions.' },
      }, output,
      async execute(args, exec) {
        checkSignal(exec); fields(args, ['queries', 'candidateIds', 'recover']);
        if (args.recover !== undefined && typeof args.recover !== 'boolean') throw new TypeError('recover must be a boolean.');
        const queries = args.queries ?? [];
        if (!Array.isArray(queries) || queries.length > 4) throw new TypeError('queries must contain at most four strings.');
        const phrases = [...new Set(queries.map(query => text(query, 'query', 200)))];
        const candidateIds = args.candidateIds === undefined ? [] : args.candidateIds;
        if (!Array.isArray(candidateIds) || candidateIds.length > MAX_CANDIDATES) throw new TypeError('candidateIds must contain at most ' + MAX_CANDIDATES + ' positive integer IDs.');
        const requestedIds = [...new Set(candidateIds.map(id => integer(id, 'candidateId')))];
        const scope = scopeForExec(exec);
        if (typeof scope !== 'string') throw new TypeError('Current memory scope must be a string.');
        const base = await currentEvidence(exec, { recover: args.recover === true });
        if (scopeForExec(exec) !== scope) throw new TypeError('Memory review scope changed; start a new review.');
        const identity = { scope, sessionId: base.sessionId };
        const unrecorded = pendingRejections(identity, Infinity, true);
        let state = controlState.status(identity);
        if (state.paused) return json({ status: 'saving_paused', written: false, pausedBy: state.pausedBy });
        let evidence = base;
        // A sticky historical omission alone must never trigger repeated reads.
        if (args.recover === undefined && base.events.some(event => event.truncated)) {
          const restored = await currentEvidence(exec, { recover: true, preferVisible: true });
          if (scopeForExec(exec) !== scope || restored.sessionId !== base.sessionId || restored.throughSeq !== base.throughSeq) {
            throw invalid('evidence_changed', 'Session evidence or scope changed during recovery. Start a new review.');
          }
          state = controlState.status(identity);
          if (state.paused) return json({ status: 'saving_paused', written: false, pausedBy: state.pausedBy });
          // A pause followed by a resume can exclude the original prefix
          // while a failed Host read is in flight. Never return it after that.
          controlState.assertSourcesAllowed(identity, base.events);
          if (restored.recovery?.status === 'recovered') evidence = restored;
          else evidence = { ...base, recovery: restored.recovery ?? { status: 'unavailable', code: 'recovery_unavailable' } };
        }
        const found = new Map(); const unavailableCandidateIds = [];
        for (const id of requestedIds) {
          const record = store.get(id);
          if (record && record.scope === scope && record.lifecycle === 'active') found.set(id, record);
          else unavailableCandidateIds.push(id);
        }
        for (const phrase of expandRecallQueries(phrases)) for (const hit of store.search(phrase, 8, undefined, { scope, includeNonCurrent: true })) {
          const record = store.get(hit.id); if (record && record.scope === scope && record.lifecycle === 'active') found.set(record.id, record);
        }
        for (const record of store.list({ scope, limit: 12, currentOnly: true, at: now() })) if (record.lifecycle === 'active' && !found.has(record.id)) found.set(record.id, record);
        const candidates = []; const omittedCandidateIds = []; let candidateChars = 0;
        for (const record of found.values()) {
          if (candidates.length >= MAX_CANDIDATES) { omittedCandidateIds.push(record.id); continue; }
          const size = chars(record.content);
          if (candidateChars + size > MAX_EVENT_CHARS) { omittedCandidateIds.push(record.id); continue; }
          candidates.push(record); candidateChars += size;
        }
        expire(); if (reviews.size >= MAX_REVIEWS) reviews.delete(reviews.keys().next().value);
        const reviewId = randomUUID();
        const selection = memoryModelForExec(exec);
        const review = { scope, evidence, sourceKey: base[sourceKey], rejected: new Map(), rejectionOverflow: false, inFlight: 0, recover: args.recover === true, candidates: new Map(candidates.map(record => [record.id, { revision: record.revision, contentHash: hashContent(record.content) }])), createdAt: now(), modelKey: JSON.stringify(selection), planReady: !selection || !evidence.events.length };
        reviews.set(reviewId, review);
        const result = { status: evidence.events.length ? 'review_ready' : 'no_new_evidence', reviewId, scope, ...evidence, candidates: candidatesFor(candidates, now()), omittedCandidateIds, unavailableCandidateIds, unrecordedPendingCount: unrecorded.length };
        if (selection && evidence.events.length) {
          const planStartedAt = performance.now();
          const elapsedMs = () => Math.max(0, Math.round(performance.now() - planStartedAt));
          try { result.modelPlan = planForReview ? await planForReview(structuredClone(result), exec, selection) : { status: 'unavailable', code: 'planner_unavailable', ...selection, operations: [] }; }
          catch { result.modelPlan = { status: 'failed', code: 'model_request_failed', ...selection, operations: [] }; }
          checkSignal(exec);
          if (JSON.stringify(memoryModelForExec(exec)) !== review.modelKey) result.modelPlan = { status: 'failed', code: 'model_selection_changed', ...selection, operations: [], phase: 'validation', elapsedMs: Number.isSafeInteger(result.modelPlan?.elapsedMs) && result.modelPlan.elapsedMs >= 0 ? result.modelPlan.elapsedMs : elapsedMs() };
          review.planReady = result.modelPlan?.status === 'ready';
        }
        if (evidence.events.some(event => event.truncated)) result.nextAction = advice.incomplete_source_window;
        if (state.unresolvedCount) {
          result.needsReviewCount = state.needsReviewCount;
          result.unresolvedCount = state.unresolvedCount;
          result.unresolved = controlState.list({ ...identity, kind: 'unresolved', limit: 32 })
            .map(receiptAdvice).map(({ id, code, status, nextAction }) => ({ id, code, status, nextAction }));
        }
        return json({ ...result, ...queueInfo(state) });
      },
    });
    add({
      name: 'memory_session_apply',
      description: 'Automatically create, carefully update, skip, or hold one durable memory from a review. Skip/hold accept only reviewId, action, reason and optional resolveReceiptIds; omit all write/target/evidence/validity fields. No separate user approval is required. Quotes must occur verbatim in captured committed source events. An update must preserve all still-applicable facts, conditions, scope, tier and pinning; supersedes needs explicit user correction or a direct tool observation of environment change. Similarity alone never authorizes replacement. After any failure inspect memory_session_status; a corrected skip/hold must explicitly resolve the failed receipt before finish.',
      parameters: {
        reviewId: { type: 'string', required: true }, action: { type: 'string', enum: ['create', 'update', 'skip', 'hold'], required: true },
        text: { type: 'string', description: 'One concise complete assertion, at most 2000 characters; updates include all still-applicable conditions.' },
        kind: { type: 'string', enum: kinds }, tags: { type: 'array', items: { type: 'string' }, description: 'Additional labels; existing tags are retained on update.' },
        validFrom: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Inclusive fact-applicability start as an ISO timestamp with an explicit time zone, only if supported by the evidence. Omitted on update inherits the current endpoint; null explicitly clears it. Independent of recording/verification time.' },
        validUntil: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Exclusive fact-applicability end as an ISO timestamp with an explicit time zone, only if supported by the evidence. Omitted on update inherits the current endpoint; null explicitly clears it. Must be later than validFrom.' },
        targetId: { type: 'integer' }, expectedRevision: { type: 'integer' }, expectedContentHash: { type: 'string' }, relation: { type: 'string', enum: ['adds_detail', 'supersedes'] },
        reason: { type: 'string', required: true, description: 'Why this fact is durable, equivalent, changed, or unresolved; do not infer truth from recency.' },
        evidence: { type: 'array', items: { type: 'object', properties: { seq: { type: 'integer', required: true }, quote: { type: 'string', required: true } }, additionalProperties: false }, description: 'Actual source event sequence and verbatim supporting excerpt from this review; required for writes.' },
        resolveReceiptIds: { type: 'array', items: { type: 'string' }, description: 'Explicitly resolve known failed or held receipt IDs from this session/scope only after successfully handling them, or deliberately holding/skipping them with a reason. Inspect status first.' },
      }, output,
      async execute(args, exec, enterStore) {
        checkSignal(exec);
        const { reason, content, tags, validityPatch } = validateApplyFields(args);
        const review = await resolveReview(args.reviewId, exec, { forWrite: args.action === 'create' || args.action === 'update' });
        if (!review) return json({ status: 'review_not_found_or_expired', written: false });
        if (['skip', 'hold'].includes(args.action)) return json({ status: args.action === 'skip' ? 'skipped' : 'held', written: false, reason, sessionId: review.evidence.sessionId, throughSeq: review.evidence.throughSeq });
        const evidence = args.evidence.map(item => {
          fields(item, ['seq', 'quote'], ['seq', 'quote']); const seq = integer(item.seq, 'evidence.seq', 0);
          const quote = text(item.quote, 'evidence.quote', 2000); const event = review.evidence.events.find(value => value.seq === seq);
          if (!event) throw invalid('source_not_in_window', 'Source seq ' + seq + ' is missing. Evidence must occur verbatim in a captured source event.');
          if (event.truncated) throw invalid('truncated_source', 'Truncated source context cannot support automatic writes; hold it for a complete review.');
          if (!event.text.includes(quote)) throw invalid('quote_mismatch', 'Evidence quote must occur verbatim in the captured source at seq ' + seq + '.');
          return { event, quote };
        });
        const firstSourceSeq = Math.min(...evidence.map(item => item.event.seq));
        controlState.assertSourcesAllowed({ scope: review.scope, sessionId: review.evidence.sessionId }, evidence.map(item => item.event));
        if (review.evidence.events.some(event => event.truncated && event.seq >= firstSourceSeq) || review.evidence.omittedThroughSeq >= firstSourceSeq) {
          return json({ status: 'held', written: false, reason: 'incomplete_source_window', message: 'A truncated or omitted source at or after the selected evidence may contain a correction or no-save instruction. Review complete context before writing.', sessionId: review.evidence.sessionId, throughSeq: review.evidence.throughSeq });
        }
        if (review.evidence.recovery?.status === 'recovered' && review.evidence.events.some(event =>
          event.type === 'user/message' && event.seq >= firstSourceSeq && noSaveRequest.test(event.text))) {
          return json({ status: 'held', written: false, reason: 'possible_withdrawal', sessionId: review.evidence.sessionId, throughSeq: review.evidence.throughSeq });
        }
        let target;
        if (args.action === 'update') {
          const captured = review.candidates.get(args.targetId);
          if (!captured || captured.revision !== args.expectedRevision || captured.contentHash !== args.expectedContentHash) throw invalid('revision_conflict', 'Update target and guards must match a fully read candidate from this review.');
          target = store.get(args.targetId);
          if (!target || target.lifecycle !== 'active' || target.scope !== review.scope) throw invalid('revision_conflict', 'Automatic updates require an active target in this exact scope.');
          const kind = args.kind ?? target.kind;
          const hasUser = evidence.some(item => item.event.type === 'user/message');
          if (args.relation === 'supersedes' && !hasUser && !(kind === 'environment_snapshot' && evidence.some(item => isToolObservation(item.event)))) throw new TypeError('Superseding requires user evidence or a directly observed environment change.');
          if (['preference', 'constraint', 'project_decision'].some(value => value === kind || value === target.kind) && !hasUser) throw new TypeError('User preferences, constraints and decisions require actual user-message evidence.');
        }
        const nextValidity = factValidityOf(withFactValidity(target?.sources ?? [], validityPatch));
        const operation = hashContent(JSON.stringify({ sessionId: review.evidence.sessionId, scope: review.scope, action: args.action, targetId: args.targetId ?? null, expectedRevision: args.expectedRevision ?? null, text: content, kind: args.kind ?? null, tags, relation: args.relation ?? null, ...validityPatch, evidence: evidence.map(({ event, quote }) => ({ seq: event.seq, hash: event.hash, quote })) }));
        const sources = evidence.map(({ event, quote }) => ({ type: 'session_observation', ref: 'session:' + review.evidence.sessionId + '@' + event.seq, hash: event.hash, eventType: event.type, quote, ...(event.at === undefined ? {} : { observedAt: event.at }) }));
        sources.push({ type: 'automatic_memory_operation', ref: 'automatic-memory:' + operation, reason });
        checkSignal(exec);
        controlState.assertWritable({ scope: review.scope, sessionId: review.evidence.sessionId });
        if (args.action === 'create') {
          const kind = kindFor(args.kind);
          if (['preference', 'constraint', 'project_decision'].includes(kind) && !evidence.some(item => item.event.type === 'user/message')) throw new TypeError('User preferences, constraints and decisions require actual user-message evidence.');
          if (!enterStore) return json({ status: 'validated' });
          enterStore();
          const result = store.withAutomaticWrite(() => store.writeMemory({ text: content, scope: review.scope, kind, tags, tier: 'archive', sources, ...validityPatch }));
          const exact = result.dedupeHits.some(hit => hit.record.content === content && JSON.stringify(factValidityOf(hit.record.sources)) === JSON.stringify(nextValidity));
          const replay = result.dedupeHits.find(hit => hit.record.content === content && JSON.stringify(factValidityOf(hit.record.sources)) === JSON.stringify(nextValidity) && hit.record.sources.some(source => source.type === 'automatic_memory_operation' && source.ref === 'automatic-memory:' + operation))?.record;
          return withMarkdown({ status: result.written ? 'saved' : exact ? 'duplicate_not_saved' : 'related_not_saved', written: result.written, record: result.record, related: candidatesFor(result.dedupeHits, now()), sessionId: review.evidence.sessionId, throughSeq: review.evidence.throughSeq }, result.record ?? replay);
        }
        const combinedTags = [...new Set([...target.tags, ...tags])].sort();
        const unchanged = target.content === content && (args.kind === undefined || args.kind === target.kind) && JSON.stringify(combinedTags) === JSON.stringify([...target.tags].sort()) && JSON.stringify(factValidityOf(target.sources)) === JSON.stringify(nextValidity);
        if (unchanged && target.sources.some(source => source.ref === 'automatic-memory:' + operation)) return !enterStore ? json({ status: 'validated' }) : withMarkdown({ status: 'already_applied', written: false, record: target, sessionId: review.evidence.sessionId, throughSeq: review.evidence.throughSeq }, target);
        if (target.revision !== args.expectedRevision || hashContent(target.content) !== args.expectedContentHash) throw invalid('revision_conflict', 'Automatic memory revision or content changed; start a new review.');
        if (!enterStore) return json({ status: 'validated' });
        if (unchanged) return json({ status: 'duplicate_not_saved', written: false, record: target, sessionId: review.evidence.sessionId, throughSeq: review.evidence.throughSeq });
        sources.push({ type: 'memory', ref: 'memory:' + target.id + '@' + target.revision, memoryId: target.id, revision: target.revision, hash: hashContent(target.content) });
        try {
          enterStore();
          const record = store.withAutomaticWrite(() => store.update(target.id, { content, tags: combinedTags, ...(args.kind === undefined ? {} : { kind: args.kind }), sources, ...validityPatch }, args.expectedRevision));
          return withMarkdown({ status: 'updated', written: true, record, sessionId: review.evidence.sessionId, throughSeq: review.evidence.throughSeq });
        } catch (error) {
          if (!(error instanceof DuplicateMemoryError)) throw error;
          const related = (hits, reason) => json({ status: 'related_not_saved', written: false, reason, related: candidatesFor(hits, now()), sessionId: review.evidence.sessionId, throughSeq: review.evidence.throughSeq });
          if (!error.dedupeHits.length || error.dedupeHits.some(hit => hit.record.content !== content)) return related(error.dedupeHits, 'related_assertions_are_not_exact_duplicates');
          if (JSON.stringify(factValidityOf(target.sources)) !== JSON.stringify(nextValidity)) return related(error.dedupeHits, 'duplicate_validity_requires_explicit_management');
          const duplicates = [];
          for (const hit of error.dedupeHits) {
            const captured = review.candidates.get(hit.record.id); const current = store.get(hit.record.id);
            if (!captured || !current || current.lifecycle !== 'active' || current.scope !== review.scope || current.content !== content || current.revision !== captured.revision || hashContent(current.content) !== captured.contentHash) return related(error.dedupeHits, 'duplicate_records_require_a_fresh_complete_review');
            if (current.kind !== target.kind) return related(error.dedupeHits, 'duplicate_kinds_require_explicit_management');
            if (JSON.stringify(factValidityOf(current.sources)) !== JSON.stringify(nextValidity)) return related(error.dedupeHits, 'duplicate_validity_requires_explicit_management');
            duplicates.push(current);
          }
          try {
            const result = store.withAutomaticWrite(() => store.merge(target.id, duplicates.map(record => record.id), { text: content, tags: [...new Set([...combinedTags, ...duplicates.flatMap(record => record.tags)])], ...(args.kind === undefined ? {} : { kind: args.kind }), sources, expectedRevision: args.expectedRevision, expectedSourceRevisions: duplicates.map(record => ({ id: record.id, revision: record.revision })), preserveImportance: true }));
            return withMarkdown({ status: 'coalesced', written: true, ...result, sessionId: review.evidence.sessionId, throughSeq: review.evidence.throughSeq });
          } catch (mergeError) {
            if (!(mergeError instanceof DuplicateMemoryError)) throw mergeError;
            return related(mergeError.dedupeHits, 'related_records_changed_during_coalescing');
          }
        }
      },
    });
    add({
      name: 'memory_session_finish', description: 'Acknowledge a reviewed source window only after every useful fact has been saved, updated or deliberately held/skipped. Do not call after a failed apply or while useful facts remain unprocessed. The logged tool result lets the host advance its incremental cursor; it does not write or verify memory.',
      parameters: { reviewId: { type: 'string', required: true } }, output: finishOutput,
      async execute(args, exec) {
        checkSignal(exec); fields(args, ['reviewId'], ['reviewId']); const review = await resolveReview(args.reviewId, exec);
        if (!review) return json({ status: 'review_not_found_or_expired', written: false });
        if (!review.planReady) return json({ status: 'review_incomplete', written: false, reviewId: args.reviewId, code: 'memory_model_plan_incomplete' });
        const identity = { scope: review.scope, sessionId: review.evidence.sessionId };
        const pausedBy = controlState.pausedBy(identity);
        if (pausedBy.length) return json({ status: 'saving_paused', written: false, pausedBy });
        const pending = pendingRejections(identity, review.evidence.throughSeq, true);
        const matching = [...reviews.values()].filter(item => item.scope === identity.scope && item.evidence.sessionId === identity.sessionId && item.evidence.throughSeq <= review.evidence.throughSeq);
        const incomplete = details => json({ status: 'review_incomplete', written: false, reviewId: args.reviewId, ...queueInfo(controlState.status(identity)), ...details });
        if (matching.some(item => item.inFlight)) return incomplete({ code: 'apply_in_progress' });
        if (review.rejectionOverflow || pending.length) return incomplete({ code: pending[0]?.code ?? 'queue_rejected', message: 'Some failed operations have no durable receipt. Retry the affected items or start a fresh review and recheck their sources.' });
        let receiptId;
        try { receiptId = controlState.begin({ ...identity, reviewId: args.reviewId, throughSeq: review.evidence.throughSeq, action: 'finish' }, { shortWait: true }); }
        catch (error) {
          if (error?.code === 'AUTOMATIC_MEMORY_REVIEW_INCOMPLETE') {
            return incomplete({ code: [...review.rejected.values()].find(item => error.receiptIds.includes(item.id))?.code, unresolvedReceiptIds: error.receiptIds, message: 'Retry or explicitly hold or skip known failed operations before finishing.' });
          }
          if (error?.code === 'AUTOMATIC_MEMORY_PAUSED') return json({ status: 'saving_paused', written: false, pausedBy: error.pausedBy });
          if (isBusy(error)) return incomplete({ code: 'admission_busy', message: 'The receipt database is locked. Try finishing again after it becomes available.' });
          throw error;
        }
        reviews.delete(args.reviewId);
        return json({ status: 'review_completed', written: false, receiptId, sessionId: review.evidence.sessionId, throughSeq: review.evidence.throughSeq, reviewId: args.reviewId, incomplete: review.evidence.incomplete, ...(review.evidence.omittedThroughSeq === undefined ? {} : { omittedThroughSeq: review.evidence.omittedThroughSeq }) });
      },
    });
    return disposers;
  } catch (error) { for (const dispose of disposers.reverse()) dispose(); throw error; }
}
