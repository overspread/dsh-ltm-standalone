import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import * as sessionSdk from '@deepseek-ai/dsh-session';
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection';
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import { ToolsService } from '@deepseek-ai/dsh-tools';
import Schema from '@deepseek-ai/schemastery';
import { createVolatile, isVolatile, updateVolatile } from '@deepseek-ai/cosmokit';
import { executeToolBatch, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline';
import * as memoryPlugin from '../index.js';
import { SESSION_EVIDENCE_PROJECTION } from '../lib/session-evidence.js';
import { MemoryStore } from '../lib/store.js';
import { AutomaticMemoryState } from '../lib/automatic-state.js';

const ownedSections = assembly => assembly.sections.filter(section => section.name.startsWith('plugin:dsh-ltm-standalone:'));
const definitions = tools => typeof tools.getAll === 'function' ? tools.getAll() : tools.definitions();

// In DSH 0.4 the store is a separate service and session data owns projection state.
const SessionStore = sessionSdk.SessionStore ?? (await import('@deepseek-ai/dsh-session-store')).SessionStore;
async function createSession(ctx, id, cwd) {
  if (sessionSdk.SessionStore) return ctx.sessions.create(id, { meta: { cwd } });
  const session = ctx.sessions.prepare(await ctx.sessionData.create(id, { cwd }), { mode: 'create' });
  ctx.sessions.enter(session);
  ctx.sessions.announce(session);
  return session;
}
function evidenceCheckpoint(ctx, session) {
  const key = SESSION_EVIDENCE_PROJECTION.key;
  if (sessionSdk.SessionStore) return ctx.sessionProjections.checkpoint(session)[key];
  const { states, meta } = session.readonlyView().getStates([key]);
  if (!Object.hasOwn(states, key)) return undefined;
  assert.equal(meta[key].error, false);
  return { ver: meta[key].stateVersion, seq: meta[key].seq, val: structuredClone(states[key]) };
}
const evidenceState = (ctx, session) => evidenceCheckpoint(ctx, session).val;

// Exercise the SDK's actual registry, policy pipeline, batch settlement and Session
// logging. Only the deployment's choice of executor and cwd provider are local.
async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-ltm-runtime-'));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    rmSync(directory, { recursive: true, force: true });
  });
  if (!sessionSdk.SessionStore) await ctx.plugin((await import('@deepseek-ai/dsh-session-data-persisted')).PersistedSessionDataService);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false });
  await ctx.plugin(ToolsService);
  await ctx.plugin(SessionStore);
  ctx.provide('workingDirectory', { get: () => directory });
  if (typeof ctx.tools.setExecutor === 'function') await ctx.plugin({
    name: 'runtime-test-executor', inject: ['tools'],
    apply(executorCtx) {
      const pipeline = new ToolExecutionPipeline(executorCtx);
      executorCtx.tools.setExecutor({
        describe: () => ({ schemas: executorCtx.tools.schemas() }),
        execute: input => executeToolBatch(input, pipeline, () => 1),
      });
    },
  });
  else await ctx.plugin(await import('@deepseek-ai/dsh-tool-registry-native'));
  let callNumber = 0;
  async function invoke(agent, name, args) {
    const callId = 'runtime-call-' + (++callNumber);
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      agent, signal: new AbortController().signal, log: { turn: 1, step: callNumber },
    });
    assert.equal(batch.results.length, 1);
    const result = batch.results[0].result;
    assert.equal(result.isError, false, JSON.stringify(result.content));
    return JSON.parse(result.content.filter(block => block.type === 'text').map(block => block.text).join(''));
  }
  return { ctx, directory, database: join(directory, 'memory.db'), invoke };
}

test('actual Cordis auto plugin assembles without a Session, commits logged evidence, and fully unloads', async t => {
  const { ctx, directory, database, invoke } = await fixture(t);
  const seed = new MemoryStore(database);
  seed.save({ title: 'Runtime seed', content: '测试项目的约束应保留适用条件。', tier: 'core', scope: 'runtime-project' });
  seed.close();
  const markdownPath = join(directory, 'entries.md');
  const fiber = ctx.plugin(memoryPlugin, { path: database, autoProjectScope: false, defaultScope: 'runtime-project', sessionMemoryMarkdownPath: markdownPath });
  await fiber;
  assert.equal(definitions(ctx.tools).length, 18);
  assert.deepEqual(definitions(ctx.tools).filter(definition => definition.name.startsWith('memory_session_')).map(definition => definition.name), ['memory_session_status', 'memory_session_pause', 'memory_session_review', 'memory_session_apply', 'memory_session_finish']);
  const registryOnly = await ctx.systemPrompt.assemble();
  assert.equal(registryOnly.tools.length, 18);
  assert.deepEqual(ownedSections(registryOnly).map(section => section.name), [
    'plugin:dsh-ltm-standalone:core-recall', 'plugin:dsh-ltm-standalone:automatic-memory', 'plugin:dsh-ltm-standalone:memory-window',
  ]);
  assert.match(ownedSections(registryOnly).map(section => section.text).join('\n'), /自主维护长期记忆/u);

  const session = await createSession(ctx, 'runtime-session', directory);
  const agent = { session };
  const quotation = '以后这个项目优先使用简体中文说明测试结果，并保留失败情况。';
  const userEvent = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: quotation }] }), { surfaceOp: 'append' });
  const beforeReview = await ctx.systemPrompt.assemble({ session });
  const maintenanceText = assembly => ownedSections(assembly).slice(1).map(section => section.text);
  assert.deepEqual(maintenanceText(beforeReview), maintenanceText(registryOnly));
  const review = await invoke(agent, 'memory_session_review', { queries: ['简体中文'] });
  assert.equal(review.status, 'review_ready');
  assert.equal(review.sessionId, session.id);
  assert.deepEqual(review.events.map(event => event.seq), [userEvent.seq]);
  const saved = await invoke(agent, 'memory_session_apply', {
    reviewId: review.reviewId, action: 'create', kind: 'preference',
    text: '本项目优先使用简体中文说明测试结果，同时保留失败情况。',
    reason: '用户明确表达了今后适用的项目交流偏好。',
    evidence: [{ seq: userEvent.seq, quote: quotation }],
  });
  assert.equal(saved.status, 'saved');
  assert.equal(saved.record.scope, 'runtime-project');
  assert.equal(saved.record.tier, 'archive');
  assert.equal(saved.record.verifiedAt, null);
  assert.equal(saved.markdown.status, 'written');
  assert.match(readFileSync(markdownPath, 'utf8'), /本项目优先使用简体中文说明测试结果，同时保留失败情况。/u);
  assert.ok(saved.record.sources.some(source => source.ref === 'session:' + session.id + '@' + userEvent.seq));
  const finished = await invoke(agent, 'memory_session_finish', { reviewId: review.reviewId });
  assert.equal(finished.status, 'review_completed');
  const checkpoint = evidenceState(ctx, session);
  assert.equal(checkpoint.lastReviewedSeq, userEvent.seq);
  assert.equal(checkpoint.events.length, 0);
  assert.deepEqual(maintenanceText(await ctx.systemPrompt.assemble({ session })), maintenanceText(registryOnly));

  await fiber.dispose();
  assert.equal(definitions(ctx.tools).length, 0);
  assert.equal(ownedSections(await ctx.systemPrompt.assemble()).length, 0);
  const fresh = await createSession(ctx, 'after-unload', directory);
  fresh.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '卸载后不再驱动记忆投影。' }] }), { surfaceOp: 'append' });
  assert.equal(evidenceCheckpoint(ctx, fresh), undefined);
  const readonly = new MemoryStore(database, { readOnly: true });
  try { assert.equal(readonly.get(saved.record.id).content, '本项目优先使用简体中文说明测试结果，同时保留失败情况。'); } finally { readonly.close(); }
});

// Commit each admission exactly as the agent loop does, so subsequent assemblies
// compare against the host's actual system-message history.
async function commandSession(t) {
  const { ctx, directory, database, invoke } = await fixture(t);
  await ctx.plugin(memoryPlugin, { path: database, autoProjectScope: false });
  const session = await createSession(ctx, 'command-session', directory);
  let step = 0;
  async function commit() {
    const assembly = await ctx.systemPrompt.assemble({ session });
    const updates = assembly.systemUpdates(false);
    for (const { message, intent } of updates) {
      session.append('system/message', { turn: 1, step, message }, intent);
    }
    return updates.flatMap(({ message }) => message.source.sections.map(section => ({
      name: section.name, text: message.content[section.contentIndex].text,
    })));
  }
  async function command(text) {
    const callId = 'bash-' + (++step);
    session.append('tool/call', { callId, name: 'bash', arguments: '{}' });
    session.append('tool/result', { message: {
      id: 'result-' + callId, role: 'tool', toolCallId: callId, source: { kind: 'tool', callId },
      content: [{ type: 'text', text }],
    } }, { surfaceOp: 'append' });
    return commit();
  }
  assert.ok((await commit()).some(section => section.name.endsWith(':automatic-memory')));
  return { session, invoke, command, commit, directory };
}

function windowUpdate(updates, pattern) {
  assert.deepEqual(updates.map(section => section.name), ['plugin:dsh-ltm-standalone:memory-window']);
  assert.match(updates[0].text, pattern);
  assert.ok(updates[0].text.length < 100);
}

test('command evidence advances silently and only window transitions issue short updates', async t => {
  const { session, invoke, command, commit } = await commandSession(t);
  for (let i = 1; i <= 22; i++) assert.deepEqual(await command('output ' + i), []);
  const first = await invoke({ session }, 'memory_session_review', {});
  assert.equal(first.events.length, 22);
  assert.equal(first.events.at(-1).text, 'output 22');
  windowUpdate(await command('output 23'), /接近上限/u);
  assert.deepEqual(await command('output 24'), []);
  windowUpdate(await command('output 25'), /超出记忆窗口/u);
  for (let i = 26; i <= 30; i++) assert.deepEqual(await command('output ' + i), []);
  const review = await invoke({ session }, 'memory_session_review', {});
  assert.equal(review.events.length, 24);
  assert.equal(review.events[0].text, 'output 7');
  assert.equal(review.hasEarlier, true);
  assert.ok(review.throughSeq > first.throughSeq);
  const result = await invoke({ session }, 'memory_session_finish', { reviewId: review.reviewId });
  assert.equal(result.status, 'review_completed');
  windowUpdate(await commit(), /^$/u);
  assert.deepEqual(await command('new output'), []);
  const next = await invoke({ session }, 'memory_session_review', {});
  assert.deepEqual(next.events.map(event => event.text), ['new output']);
  assert.equal(next.omittedThroughSeq, review.omittedThroughSeq);
});

test('window notices count Unicode characters, preserve truncation and reset on workspace change', async t => {
  const { session, invoke, command, commit, directory } = await commandSession(t);
  const large = '📦'.repeat(4000);
  assert.deepEqual(await command(large + 'tail'), []);
  assert.deepEqual(await command(large), []);
  const review = await invoke({ session }, 'memory_session_review', { recover: false });
  assert.equal(review.events[0].truncated, true);
  assert.equal(review.events[0].text, large);
  windowUpdate(await command(large), /接近上限/u);
  assert.deepEqual(await command(large), []);
  windowUpdate(await command('overflow'), /超出记忆窗口/u);
  session.append('workspace-root/change', { cwd: join(directory, 'other') });
  windowUpdate(await commit(), /^$/u);
  assert.deepEqual(await command('new workspace'), []);
});

test('actual Cordis plugin retains explicit manual mode and never registers automatic tools in it', async t => {
  const { ctx, directory, database, invoke } = await fixture(t);
  const fiber = ctx.plugin(memoryPlugin, { path: database, autoProjectScope: false, sessionMemoryEnabled: true, automaticMemoryEnabled: false });
  await fiber;
  assert.equal(definitions(ctx.tools).length, 15);
  assert.equal(ctx.tools.get('memory_session_review'), undefined);
  assert.ok(ctx.tools.get('memory_session_propose'));
  assert.ok(ctx.tools.get('memory_session_confirm'));
  const session = await createSession(ctx, 'manual-session', directory);
  const candidate = await invoke({ session }, 'memory_session_propose', { text: '仅在用户确认后保存。' });
  assert.equal(candidate.status, 'awaiting_user_approval');
  const refused = await invoke({ session }, 'memory_session_confirm', { candidateId: candidate.candidateId, approved: false });
  assert.equal(refused.status, 'discarded');
  assert.equal(evidenceCheckpoint(ctx, session), undefined);
  await fiber.dispose();
  assert.equal(definitions(ctx.tools).length, 0);
  assert.equal(ownedSections(await ctx.systemPrompt.assemble()).length, 0);
});

test('actual Cordis plugin starts without optional sessionQuery and resolves it when recovery is requested', async t => {
  const { ctx, directory, database, invoke } = await fixture(t);
  const fiber = ctx.plugin(memoryPlugin, { path: database, autoProjectScope: false, defaultScope: 'runtime-recovery' });
  await fiber;
  const session = await createSession(ctx, 'runtime-recovery-session', directory);
  const fullText = 'x'.repeat(4100) + ' 以上只是引用，不要记住。';
  const source = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: fullText }] }), { surfaceOp: 'append' });
  const agent = { session };
  const unavailable = await invoke(agent, 'memory_session_review', { recover: true });
  assert.deepEqual(unavailable.recovery, { status: 'unavailable', code: 'recovery_unavailable' });
  assert.equal(unavailable.events[0].text.length, 4000);
  assert.equal(unavailable.events[0].truncated, true);

  // The optional Host service can appear after activation. Resolve the live
  // Cordis service for each request rather than capturing an absent value.
  const requests = [];
  ctx.provide('sessionQuery', { async readEvent(request, signal) {
    assert.equal(request.sessionId, session.id);
    assert.equal(signal.aborted, false);
    requests.push(request);
    const events = session.snapshotEvents().filter(event => event.seq >= request.seq && event.seq <= request.seq + request.after);
    return { session: session.header, inheritedEventCount: 0, target: events[0], events, startSeq: request.seq, endSeq: events.at(-1).seq };
  } });
  const before = evidenceState(ctx, session);
  const recovered = await invoke(agent, 'memory_session_review', { recover: true });
  assert.deepEqual(recovered.recovery, { status: 'recovered', code: 'complete_current_scope' });
  assert.deepEqual(recovered.events.map(event => event.seq), [source.seq]);
  assert.equal(recovered.events[0].text, fullText);
  assert.ok(!recovered.events[0].truncated);
  assert.equal(requests.length, 1);
  const after = evidenceState(ctx, session);
  assert.deepEqual(after.events, before.events);
  assert.equal(after.lastReviewedSeq, before.lastReviewedSeq);
  assert.equal(after.events[0].truncated, true);
  await fiber.dispose();
});

test('actual Cordis activation rejects conflicting memory modes before creating a database or registrations', async t => {
  const { ctx, database } = await fixture(t);
  const fiber = ctx.plugin(memoryPlugin, { path: database, automaticMemoryEnabled: true, sessionMemoryEnabled: true });
  await assert.rejects(Promise.resolve(fiber), /Choose automaticMemoryEnabled or sessionMemoryEnabled/u);
  assert.equal(existsSync(database), false);
  assert.equal(definitions(ctx.tools).length, 0);
  assert.equal(ownedSections(await ctx.systemPrompt.assemble()).length, 0);
  await fiber.dispose();
});

test('failed initial projection registration closes the plugin store and releases all registrations', async t => {
  const { ctx, database } = await fixture(t);
  const conflict = await ctx.sessionProjections.register({ ...SESSION_EVIDENCE_PROJECTION, stateVersion: SESSION_EVIDENCE_PROJECTION.stateVersion + 1 });
  const originalClose = MemoryStore.prototype.close;
  const closed = [];
  t.mock.method(MemoryStore.prototype, 'close', function () {
    closed.push(this.path);
    return originalClose.call(this);
  });
  const fiber = ctx.plugin(memoryPlugin, { path: database, autoProjectScope: false });
  await assert.rejects(Promise.resolve(fiber), /already registered at stateVersion/u);
  assert.ok(closed.includes(database), 'The failed plugin must close its own store.');
  assert.equal(definitions(ctx.tools).length, 0);
  assert.equal(ownedSections(await ctx.systemPrompt.assemble()).length, 0);
  await fiber.dispose();
  await conflict.dispose();
});

const selectedModel = (model = 'memory-model-a') => ({ provider: 'memory-provider', model });
function scriptedPlanner(response = () => []) {
  const requests = [];
  const llm = {
    listProviders: () => [{ id: 'memory-provider', name: 'Synthetic provider' }],
    listModels: async provider => ['memory-model-a', 'memory-model-b'].map(id => ({ provider, id, name: id, inputModalities: ['text'] })),
    async *stream(options) {
      requests.push(options);
      const operations = response(options);
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'synthetic-memory-plan', name: 'memory_plan', arguments: JSON.stringify({ operations }) } };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
    },
  };
  return { llm, requests };
}

test('live memory model schema round-trips, validates routes and preserves ordinary plugin configuration', () => {
  for (const schema of [memoryPlugin.Config, new Schema(JSON.parse(JSON.stringify(memoryPlugin.Config.toJSON())))]) {
    const config = schema({ path: 'synthetic.db', promptRecentCount: 3, memoryModel: selectedModel() });
    assert.equal(config.path, 'synthetic.db');
    assert.equal(config.promptRecentCount, 3);
    assert.equal(isVolatile(config.memoryModel), true);
    assert.deepEqual(config.memoryModel.get(), selectedModel());
    assert.equal(schema({ memoryModel: null }).memoryModel.get(), null);
    for (const invalid of ['model-without-provider', { provider: '', model: 'a' }, { ...selectedModel(), key: 'must-not-be-accepted' }]) assert.throws(() => schema({ memoryModel: invalid }));
  }
  assert.equal(memoryPlugin.Config.dict.memoryModel.meta.volatile, true);
});

test('memory modes round-trip as volatile choices and preserve absent compatibility flags', () => {
  for(const schema of [memoryPlugin.Config,new Schema(JSON.parse(JSON.stringify(memoryPlugin.Config.toJSON())))]){
    for(const mode of [null,'automatic','review','off'])assert.equal(schema({memoryMode:mode}).memoryMode.get(),mode);
    const defaults=schema({});
    assert.equal(memoryPlugin.resolveMemoryMode(defaults),'automatic');
    assert.equal(isVolatile(defaults.sessionMemoryEnabled)?defaults.sessionMemoryEnabled.get():defaults.sessionMemoryEnabled,undefined);
    assert.equal(isVolatile(defaults.automaticMemoryEnabled)?defaults.automaticMemoryEnabled.get():defaults.automaticMemoryEnabled,undefined);
    for(const mode of ['',false,'manual',{},1])assert.throws(()=>schema({memoryMode:mode}));
    assert.equal(memoryPlugin.resolveMemoryMode(schema({sessionMemoryEnabled:true})),'review');
    assert.equal(memoryPlugin.resolveMemoryMode(schema({automaticMemoryEnabled:false})),'off');
    assert.equal(memoryPlugin.resolveMemoryMode(schema({sessionMemoryEnabled:false,automaticMemoryEnabled:false})),'off');
    assert.throws(()=>memoryPlugin.resolveMemoryMode(schema({sessionMemoryEnabled:true,automaticMemoryEnabled:true})),/Choose/);
    assert.equal(memoryPlugin.resolveMemoryMode(schema({memoryMode:'review',sessionMemoryEnabled:true,automaticMemoryEnabled:true})),'review');
  }
  for(const field of ['memoryMode','sessionMemoryEnabled','automaticMemoryEnabled'])assert.equal(memoryPlugin.Config.dict[field].meta.volatile,true);
});

async function switchMode(ctx,fiber,mode,count){
  updateVolatile(fiber.effectiveConfig.memoryMode,createVolatile(mode));
  ctx.emit('loader/volatile-update',[['memoryMode']]);
  for(let i=0;i<50;i++){
    await new Promise(resolve=>setImmediate(resolve));
    if(definitions(ctx.tools).length===count)return;
  }
  assert.equal(definitions(ctx.tools).length,count);
}

test('Markdown sync is a validated volatile boolean with an enabled default', () => {
  for (const schema of [memoryPlugin.Config, new Schema(JSON.parse(JSON.stringify(memoryPlugin.Config.toJSON())))]) {
    assert.equal(schema({}).sessionMemoryMarkdownEnabled.get(), true);
    assert.equal(schema({}).sessionMemoryMarkdownPath.get() ?? null, null);
    assert.equal(schema({ sessionMemoryMarkdownPath: null }).sessionMemoryMarkdownPath.get(), null);
    const path = join(tmpdir(), 'memory', 'entries.md');
    const configured = schema({ sessionMemoryMarkdownPath: path });
    assert.equal(isVolatile(configured.sessionMemoryMarkdownPath), true);
    assert.equal(configured.sessionMemoryMarkdownPath.get(), path);
    for (const invalid of [false, 0, 1, {}]) assert.throws(() => schema({ sessionMemoryMarkdownPath: invalid }));
    for (const enabled of [true, false]) {
      const config = schema({ sessionMemoryMarkdownEnabled: enabled });
      assert.equal(isVolatile(config.sessionMemoryMarkdownEnabled), true);
      assert.equal(config.sessionMemoryMarkdownEnabled.get(), enabled);
    }
    for (const invalid of ['false', 0, 1, {}]) assert.throws(() => schema({ sessionMemoryMarkdownEnabled: invalid }));
  }
  assert.equal(memoryPlugin.Config.dict.sessionMemoryMarkdownEnabled.meta.volatile, true);
  assert.equal(memoryPlugin.Config.dict.sessionMemoryMarkdownPath.meta.volatile, true);
});

async function setMarkdownSync(ctx, fiber, enabled) {
  updateVolatile(fiber.effectiveConfig.sessionMemoryMarkdownEnabled, createVolatile(enabled));
  ctx.emit('loader/volatile-update', [['sessionMemoryMarkdownEnabled']]);
  await new Promise(resolve => setImmediate(resolve));
}

async function setMarkdownPath(ctx, fiber, path) {
  updateVolatile(fiber.effectiveConfig.sessionMemoryMarkdownPath, createVolatile(path));
  ctx.emit('loader/volatile-update', [['sessionMemoryMarkdownPath']]);
  await new Promise(resolve => setImmediate(resolve));
}

test('live Markdown sync changes affect subsequent automatic writes without resetting reviews or database saves', async t => {
  const { ctx, directory, database, invoke } = await fixture(t);
  const markdownPath = join(directory, 'entries.md');
  const fiber = ctx.plugin(memoryPlugin, { path: database, memoryMode: 'automatic', autoProjectScope: false, sessionMemoryMarkdownPath: markdownPath });
  await fiber;
  const session = await createSession(ctx, 'markdown-toggle-auto', directory); const agent = { session };
  const activeReview = ctx.tools.get('memory_session_review');
  const save = async (content, beforeApply) => {
    const event = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: content }] }), { surfaceOp: 'append' });
    const review = await invoke(agent, 'memory_session_review', {});
    if (beforeApply) await beforeApply();
    const result = await invoke(agent, 'memory_session_apply', { reviewId: review.reviewId, action: 'create', text: content, kind: 'project_decision', reason: '用户明确提出长期项目约定。', evidence: [{ seq: event.seq, quote: content }] });
    assert.equal(result.status, 'saved');
    assert.equal((await invoke(agent, 'memory_session_finish', { reviewId: review.reviewId })).status, 'review_completed');
    return result;
  };
  assert.equal((await save('以后本项目的维护说明用简体中文。')).markdown.status, 'written');
  const original = readFileSync(markdownPath, 'utf8');
  const databaseOnly = await save('每次发布必须先完成两位维护者的审批。', () => setMarkdownSync(ctx, fiber, false));
  assert.equal(databaseOnly.markdown.status, 'disabled');
  assert.equal(readFileSync(markdownPath, 'utf8'), original);
  assert.equal(ctx.tools.get('memory_session_review'), activeReview);
  const mirrored = await save('该项目的离线文档统一放在 docs/manual 目录。', () => setMarkdownSync(ctx, fiber, true));
  assert.equal(mirrored.markdown.status, 'written');
  const markdown = readFileSync(markdownPath, 'utf8');
  assert.ok(markdown.includes('以后本项目的维护说明用简体中文。'));
  assert.ok(!markdown.includes(databaseOnly.record.content));
  assert.ok(markdown.includes(mirrored.record.content));
  const nextPath = join(directory, 'next.md');
  const moved = await save('日志保留期限统一设为三十天。', () => setMarkdownPath(ctx, fiber, nextPath));
  assert.equal(moved.markdown.status, 'written');
  assert.ok(readFileSync(nextPath, 'utf8').includes(moved.record.content));
  assert.equal(readFileSync(markdownPath, 'utf8'), markdown);
  const withoutPath = await save('导出的报表默认使用 CSV 格式。', () => setMarkdownPath(ctx, fiber, null));
  assert.equal(withoutPath.markdown.status, 'not_configured');
  assert.ok(!readFileSync(nextPath, 'utf8').includes(withoutPath.record.content));
  const check = new MemoryStore(database, { readOnly: true });
  try { assert.equal(check.list().length, 5); } finally { check.close(); }
  assert.equal(ctx.tools.get('memory_session_review'), activeReview);
  await fiber.dispose();
});

test('live Markdown sync changes preserve pending review-mode candidates and existing Markdown', async t => {
  const { ctx, directory, database, invoke } = await fixture(t);
  const markdownPath = join(directory, 'entries.md');
  const fiber = ctx.plugin(memoryPlugin, { path: database, memoryMode: 'review', autoProjectScope: false, sessionMemoryMarkdownPath: markdownPath, sessionMemoryMarkdownEnabled: false });
  await fiber;
  const session = await createSession(ctx, 'markdown-toggle-review', directory); const agent = { session };
  const activeConfirm = ctx.tools.get('memory_session_confirm');
  let candidate = await invoke(agent, 'memory_session_propose', { text: '界面中的日期统一使用年、月、日。' });
  assert.equal(existsSync(markdownPath), false);
  await setMarkdownSync(ctx, fiber, true);
  assert.equal((await invoke(agent, 'memory_session_confirm', { candidateId: candidate.candidateId, approved: true })).markdown.status, 'written');
  const original = readFileSync(markdownPath, 'utf8');
  candidate = await invoke(agent, 'memory_session_propose', { text: '文档中的示例命令应注明工作目录。' });
  await setMarkdownSync(ctx, fiber, false);
  assert.equal((await invoke(agent, 'memory_session_confirm', { candidateId: candidate.candidateId, approved: true })).markdown.status, 'disabled');
  assert.equal(readFileSync(markdownPath, 'utf8'), original);
  assert.equal(ctx.tools.get('memory_session_confirm'), activeConfirm);
  const nextPath = join(directory, 'next.md');
  candidate = await invoke(agent, 'memory_session_propose', { text: '离线安装包统一提供 SHA256 校验值。' });
  await setMarkdownSync(ctx, fiber, true);
  await setMarkdownPath(ctx, fiber, nextPath);
  const moved = await invoke(agent, 'memory_session_confirm', { candidateId: candidate.candidateId, approved: true });
  assert.equal(moved.markdown.status, 'written');
  assert.ok(readFileSync(nextPath, 'utf8').includes(moved.record.text));
  assert.equal(readFileSync(markdownPath, 'utf8'), original);
  candidate = await invoke(agent, 'memory_session_propose', { text: '公共接口的时间戳采用 UTC 时区。' });
  await setMarkdownPath(ctx, fiber, null);
  const withoutPath = await invoke(agent, 'memory_session_confirm', { candidateId: candidate.candidateId, approved: true });
  assert.equal(withoutPath.markdown.status, 'not_configured');
  assert.ok(!readFileSync(nextPath, 'utf8').includes(withoutPath.record.text));
  assert.equal(ctx.tools.get('memory_session_confirm'), activeConfirm);
  const check = new MemoryStore(database, { readOnly: true });
  try { assert.equal(check.list().length, 4); } finally { check.close(); }
  await fiber.dispose();
});

test('failed live activation can retry the same mode after the projection conflict is removed', async t => {
  const { ctx, directory, database, invoke } = await fixture(t);
  const fiber = ctx.plugin(memoryPlugin, { path: database, memoryMode: 'review', autoProjectScope: false });
  await fiber;
  const session = await createSession(ctx, 'mode-retry-session', directory);
  const candidate = await invoke({ session }, 'memory_session_propose', { text: '本项目维护说明使用简体中文。' });
  const oldConfirm = ctx.tools.get('memory_session_confirm');
  const conflict = await ctx.sessionProjections.register({ ...SESSION_EVIDENCE_PROJECTION, stateVersion: SESSION_EVIDENCE_PROJECTION.stateVersion + 1 });
  await switchMode(ctx, fiber, 'automatic', 13);
  // Wait for the failed activation's asynchronous cleanup, not just tool removal.
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(definitions(ctx.tools).length, 13);
  assert.equal(ownedSections(await ctx.systemPrompt.assemble()).length, 1);
  await assert.rejects(oldConfirm.execute({ candidateId: candidate.candidateId, approved: true }, { agent: { session }, signal: new AbortController().signal }), /mode changed/u);
  await conflict.dispose();
  await switchMode(ctx, fiber, 'automatic', 18);
  assert.equal(ownedSections(await ctx.systemPrompt.assemble()).length, 3);
  const activeReview = ctx.tools.get('memory_session_review');
  ctx.emit('loader/volatile-update', [['memoryMode']]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.tools.get('memory_session_review'), activeReview);
  await fiber.dispose();
  assert.equal(definitions(ctx.tools).length, 0);
  assert.equal(ownedSections(await ctx.systemPrompt.assemble()).length, 0);
  const unloaded = await createSession(ctx, 'mode-retry-unloaded', directory);
  assert.equal(evidenceCheckpoint(ctx, unloaded), undefined);
});

test('live mode switches invalidate retained tools and candidates while preserving pause and receipts',async t=>{
  const {ctx,directory,database,invoke}=await fixture(t);
  const fiber=ctx.plugin(memoryPlugin,{path:database,autoProjectScope:false,defaultScope:'mode-runtime'});
  await fiber;
  const session=await createSession(ctx, 'mode-switch-session', directory);const agent={session};
  session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'本项目的维护说明使用简体中文。'}]}),{surfaceOp:'append'});
  const review=await invoke(agent,'memory_session_review',{});
  const oldApply=ctx.tools.get('memory_session_apply');
  const held=await invoke(agent,'memory_session_apply',{reviewId:review.reviewId,action:'hold',reason:'需要核对适用范围。'});
  await switchMode(ctx,fiber,'review',15);
  const exec={agent,signal:new AbortController().signal};
  await assert.rejects(oldApply.execute({reviewId:review.reviewId,action:'skip',reason:'过期工具不得执行。'},exec),/mode changed/);
  const oldConfirm=ctx.tools.get('memory_session_confirm');
  const candidate=await invoke(agent,'memory_session_propose',{text:'本项目维护说明使用简体中文。'});
  await switchMode(ctx,fiber,'off',13);
  assert.equal(ownedSections(await ctx.systemPrompt.assemble({session})).length,1);
  // Released SDK projections retain an existing cell, but no longer advance it.
  const released=evidenceCheckpoint(ctx, session);
  session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'关闭整理时不驱动投影。'}]}),{surfaceOp:'append'});
  assert.deepEqual(evidenceCheckpoint(ctx, session),released);
  const inactive=await createSession(ctx, 'mode-off-session', directory);
  assert.equal(evidenceCheckpoint(ctx, inactive),undefined);
  await assert.rejects(oldConfirm.execute({candidateId:candidate.candidateId,approved:true},exec),/mode changed/);
  await switchMode(ctx,fiber,'review',15);
  assert.equal((await invoke(agent,'memory_session_confirm',{candidateId:candidate.candidateId,approved:true})).status,'candidate_not_found_or_expired');
  await assert.rejects(oldConfirm.execute({candidateId:candidate.candidateId,approved:true},exec),/mode changed/);
  const state=new AutomaticMemoryState(database+'.automatic.sqlite');
  state.setPaused({scope:'mode-runtime',sessionId:session.id,level:'session',paused:true});
  await switchMode(ctx,fiber,'automatic',18);
  const status=await invoke(agent,'memory_session_status',{});
  assert.equal(status.paused,true);
  assert.ok(status.receipts.some(receipt=>receipt.id===held.receiptId&&receipt.status==='held'));
  assert.equal((await invoke(agent,'memory_session_review',{})).status,'saving_paused');
  const active=ctx.tools.get('memory_session_review');
  ctx.emit('loader/volatile-update',[['memoryMode']]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(ctx.tools.get('memory_session_review'),active);
  assert.equal(ownedSections(await ctx.systemPrompt.assemble({session})).length,3);
  const check=new MemoryStore(database,{readOnly:true});
  try{assert.equal(check.list().length,0);}finally{check.close();}
  const beforeUnload=evidenceCheckpoint(ctx, session);
  await fiber.dispose();
  assert.equal(definitions(ctx.tools).length,0);
  assert.equal(ownedSections(await ctx.systemPrompt.assemble()).length,0);
  session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'卸载后不驱动投影。'}]}),{surfaceOp:'append'});
  assert.deepEqual(evidenceCheckpoint(ctx, session),beforeUnload);
  if (!sessionSdk.SessionStore) assert.equal(session.readonlyView().getStates().meta[SESSION_EVIDENCE_PROJECTION.key].registered, false);
  const unloaded=await createSession(ctx, 'mode-unloaded-session', directory);
  assert.equal(evidenceCheckpoint(ctx, unloaded),undefined);
  state.close();
});

test('switching mode cancels an in-flight model review and cannot acknowledge or save its window',async t=>{
  const {ctx,directory,database}=await fixture(t);
  let entered;const started=new Promise(resolve=>{entered=resolve;});
  let requestSignal;
  const planner=scriptedPlanner();
  planner.llm.stream=async function*(options){
    requestSignal=options.signal;entered();
    await new Promise(resolve=>{if(options.signal.aborted)resolve();else options.signal.addEventListener('abort',resolve,{once:true});});
    yield {type:'finish',reason:{kind:'stop'}};
  };
  ctx.provide('llm',planner.llm);
  const fiber=ctx.plugin(memoryPlugin,{path:database,memoryModel:selectedModel(),autoProjectScope:false});await fiber;
  const session=await createSession(ctx, 'mode-inflight', directory);const agent={session};
  session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'本项目的维护说明使用简体中文。'}]}),{surfaceOp:'append'});
  const pending=ctx.tools.get('memory_session_review').execute({},{agent,signal:new AbortController().signal});
  const cancelled=assert.rejects(pending,/cancelled|mode changed/);
  await started;
  await switchMode(ctx,fiber,'off',13);
  await cancelled;assert.equal(requestSignal.aborted,true);
  await switchMode(ctx,fiber,'automatic',18);
  const projection=evidenceState(ctx, session);
  assert.equal(projection.lastReviewedSeq,-1);
  const check=new MemoryStore(database,{readOnly:true});try{assert.equal(check.list().length,0);}finally{check.close();}
  await fiber.dispose();
});

test('configured model proposes from actual logged evidence, then native apply and finish preserve the original gates', async t => {
  const { ctx, directory, database, invoke } = await fixture(t);
  const quotation = '以后本项目的维护说明使用简体中文。';
  const planner = scriptedPlanner(() => [{ action: 'create', text: '本项目的维护说明使用简体中文。', kind: 'preference', reason: '用户明确说明了长期交流偏好。', evidence: [{ seq: userEvent.seq, quote: quotation }] }]);
  ctx.provide('llm', planner.llm);
  let configured = 0; let removed = 0; let configuredOwner;
  ctx.provide('settings', { configure(options, owner) { assert.deepEqual(options, { auto: false }); configuredOwner = owner; configured++; return () => { removed++; }; } });
  const fiber = ctx.plugin(memoryPlugin, { path: database, memoryModel: selectedModel(), autoProjectScope: false, defaultScope: 'model-runtime' });
  await fiber;
  const session = await createSession(ctx, 'synthetic-model-runtime', directory);
  let switches = 0;
  const agent = { session, model: { select() { switches++; throw new Error('Main model must not change.'); } } };
  const userEvent = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: quotation }] }), { surfaceOp: 'append' });
  const review = await invoke(agent, 'memory_session_review', {});
  assert.equal(configured, 1);
  assert.equal(configuredOwner?.uid, fiber.uid);
  assert.equal(definitions(ctx.tools).length, 18);
  assert.equal(review.modelPlan.status, 'ready');
  assert.equal(planner.requests.length, 1);
  assert.equal(planner.requests[0].provider, 'memory-provider');
  assert.equal(planner.requests[0].model, 'memory-model-a');
  assert.equal(switches, 0);
  const sent = JSON.stringify(planner.requests[0].messages);
  assert.ok(sent.includes(quotation));
  assert.equal(sent.includes(review.reviewId), false);
  assert.equal(sent.includes(session.id), false);
  const before = new MemoryStore(database, { readOnly: true });
  try { assert.equal(before.list().length, 0); } finally { before.close(); }
  const operation = review.modelPlan.operations[0];
  await assert.rejects(ctx.tools.get('memory_session_apply').execute({ ...operation, reviewId: review.reviewId, evidence: [{ seq: userEvent.seq, quote: '伪造来源' }] }, { agent, signal: new AbortController().signal }), /verbatim/);
  const failed = await invoke(agent, 'memory_session_status', { kind: 'unresolved' });
  assert.equal(failed.receipts.length, 1);
  const saved = await invoke(agent, 'memory_session_apply', { ...operation, reviewId: review.reviewId, resolveReceiptIds: failed.receipts.map(receipt => receipt.id) });
  assert.equal(saved.status, 'saved');
  assert.equal(saved.record.scope, 'model-runtime');
  const finished = await invoke(agent, 'memory_session_finish', { reviewId: review.reviewId });
  assert.equal(finished.status, 'review_completed');
  assert.equal(evidenceState(ctx, session).lastReviewedSeq, userEvent.seq);
  assert.match(ownedSections(await ctx.systemPrompt.assemble({ session })).find(section => section.name.endsWith('automatic-memory')).text, /只读 modelPlan/);
  await fiber.dispose();
  assert.equal(removed, 1);
});

test('default, no-source, paused and manual modes do not invoke a separate memory model', async t => {
  const { ctx, directory, database, invoke } = await fixture(t);
  const planner = scriptedPlanner();
  ctx.provide('llm', planner.llm);
  const config = { path: database, memoryModel: selectedModel(), autoProjectScope: false };
  const fiber = ctx.plugin(memoryPlugin, config);
  await fiber;
  const session = await createSession(ctx, 'synthetic-quiet-model', directory);
  const agent = { session };
  const empty = await invoke(agent, 'memory_session_review', {});
  assert.equal(empty.status, 'no_new_evidence');
  assert.equal(empty.modelPlan, undefined);
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '本项目只保存明确的长期约定。' }] }), { surfaceOp: 'append' });
  await fiber.update({ ...config, memoryModel: null });
  const inherited = await invoke(agent, 'memory_session_review', {});
  assert.equal(inherited.modelPlan, undefined);
  await fiber.update(config);
  await invoke(agent, 'memory_session_pause', { level: 'session' });
  const paused = await invoke(agent, 'memory_session_review', {});
  assert.equal(paused.status, 'saving_paused');
  assert.equal(planner.requests.length, 0);
  await fiber.dispose();
  const manual = ctx.plugin(memoryPlugin, { ...config, automaticMemoryEnabled: false, sessionMemoryEnabled: true });
  await manual;
  assert.equal(ctx.tools.get('memory_session_review'), undefined);
  assert.equal(planner.requests.length, 0);
  await manual.dispose();
});

test('unavailable selected models cannot write or acknowledge a window and never fall back', async t => {
  const { ctx, directory, database, invoke } = await fixture(t);
  const fiber = ctx.plugin(memoryPlugin, { path: database, memoryModel: selectedModel(), autoProjectScope: false });
  await fiber;
  const session = await createSession(ctx, 'synthetic-unavailable-model', directory);
  const agent = { session };
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '今后用简体中文。' }] }), { surfaceOp: 'append' });
  const review = await invoke(agent, 'memory_session_review', {});
  assert.equal(review.modelPlan.status, 'unavailable');
  assert.equal(review.modelPlan.code, 'llm_unavailable');
  await assert.rejects(ctx.tools.get('memory_session_apply').execute({ reviewId: review.reviewId, action: 'create', text: '今后用简体中文。', reason: '用户要求', evidence: [{ seq: review.events[0].seq, quote: '今后用简体中文。' }] }, { agent, signal: new AbortController().signal }), /planning is incomplete/);
  const finished = await invoke(agent, 'memory_session_finish', { reviewId: review.reviewId });
  assert.equal(finished.status, 'review_incomplete');
  assert.equal(finished.code, 'memory_model_plan_incomplete');
  assert.equal(evidenceState(ctx, session).lastReviewedSeq, -1);
  const check = new MemoryStore(database, { readOnly: true });
  try { assert.equal(check.list().length, 0); } finally { check.close(); }
  await fiber.dispose();
});

test('live model selection updates invalidate old reviews without remounting registered tools', async t => {
  const { ctx, directory, database, invoke } = await fixture(t);
  const planner = scriptedPlanner();
  ctx.provide('llm', planner.llm);
  const config = { path: database, memoryModel: selectedModel(), autoProjectScope: false };
  const fiber = ctx.plugin(memoryPlugin, config);
  await fiber;
  const session = await createSession(ctx, 'synthetic-changing-model', directory);
  const agent = { session };
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '今后用简体中文。' }] }), { surfaceOp: 'append' });
  const review = await invoke(agent, 'memory_session_review', {});
  const originalTool = ctx.tools.get('memory_session_review');
  updateVolatile(fiber.effectiveConfig.memoryModel, createVolatile(selectedModel('memory-model-b')));
  assert.equal(ctx.tools.get('memory_session_review'), originalTool);
  await assert.rejects(ctx.tools.get('memory_session_finish').execute({ reviewId: review.reviewId }, { agent, signal: new AbortController().signal }), /model selection changed/);
  const next = await invoke(agent, 'memory_session_review', {});
  assert.equal(next.modelPlan.model, 'memory-model-b');
  assert.deepEqual(planner.requests.map(request => request.model), ['memory-model-a', 'memory-model-b']);
  updateVolatile(fiber.effectiveConfig.memoryModel, createVolatile(null));
  await assert.rejects(ctx.tools.get('memory_session_finish').execute({ reviewId: next.reviewId }, { agent, signal: new AbortController().signal }), /model selection changed/);
  const inherited = await invoke(agent, 'memory_session_review', {});
  assert.equal(inherited.modelPlan, undefined);
  assert.equal(planner.requests.length, 2);
  await fiber.dispose();
});

test('changing model selection during a request discards the old proposals without falling back', async t => {
  const { ctx, directory, database, invoke } = await fixture(t);
  let entered; let release;
  const started = new Promise(resolve => { entered = resolve; });
  const response = new Promise(resolve => { release = resolve; });
  const planner = scriptedPlanner();
  planner.llm.stream = async function* (options) {
    planner.requests.push(options);
    entered();
    await response;
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'synthetic-delayed-plan', name: 'memory_plan', arguments: JSON.stringify({ operations: [] }) } };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  };
  ctx.provide('llm', planner.llm);
  const fiber = ctx.plugin(memoryPlugin, { path: database, memoryModel: selectedModel(), autoProjectScope: false });
  await fiber;
  const session = await createSession(ctx, 'synthetic-pending-selection', directory);
  const agent = { session };
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '今后用简体中文。' }] }), { surfaceOp: 'append' });
  const pending = invoke(agent, 'memory_session_review', {});
  await started;
  updateVolatile(fiber.effectiveConfig.memoryModel, createVolatile(null));
  release();
  const review = await pending;
  assert.equal(review.modelPlan.code, 'model_selection_changed');
  assert.equal(review.modelPlan.phase, 'validation');
  assert.ok(Number.isSafeInteger(review.modelPlan.elapsedMs));
  assert.ok(review.modelPlan.elapsedMs >= 0);
  assert.deepEqual(review.modelPlan.operations, []);
  assert.equal(planner.requests.length, 1);
  await assert.rejects(ctx.tools.get('memory_session_finish').execute({ reviewId: review.reviewId }, { agent, signal: new AbortController().signal }), /model selection changed/);
  assert.equal(evidenceState(ctx, session).lastReviewedSeq, -1);
  await fiber.dispose();
});
