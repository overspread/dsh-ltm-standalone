import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

function browserEntry(imports = {}) {
  let declaration;
  runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load(value) { declaration = value; } } },
    setTimeout, clearTimeout,
  });
  assert.equal(declaration.id, '@overspread/dsh-ltm');
  return declaration.factory(name => {
    if (Object.hasOwn(imports, name)) return imports[name];
    if (name === 'react') return {};
    if (name === '@deepseek-ai/dsh-client-ui-primitives/client') return {};
    throw new Error('Unexpected browser import: ' + name);
  });
}

const { createModelSettingsController } = browserEntry();
const route = (provider = 'provider-a', model = 'model-a') => ({ provider, model });
const plain = value => JSON.parse(JSON.stringify(value));
const key = value => value === null ? '' : JSON.stringify([value.provider, value.model]);
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function catalog(groups = [{ id: 'provider-a', name: 'Provider A', models: [{ id: 'model-a', name: 'Model A' }] }], failures = []) {
  return { ok: true, value: { groups, failures } };
}
function fixture({ memoryModel = null, memoryMode = null, value = {}, writable = true, loadCatalog = async () => catalog(), mutate, controllerOptions = {} } = {}) {
  const listeners = new Set();
  let host = { status: 'ready', writable, revision: 3, value: { memoryModel, memoryMode, ...value } };
  const writes = [];
  const form = {
    getSnapshot: () => host,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async mutate(ops, revision) {
      writes.push({ ops: plain(ops), revision });
      if (mutate) return mutate(ops, revision);
      assert.equal(revision, host.revision);
      const value = { ...host.value };
      for (const op of ops) {
        assert.equal(op.op, 'set');
        assert.equal(op.path.length, 1);
        value[op.path[0]] = plain(op.value);
      }
      host = { ...host, revision: host.revision + 1, value };
      for (const listener of listeners) listener();
      return true;
    },
  };
  const controller = createModelSettingsController({ form, loadCatalog, ...controllerOptions });
  return {
    controller, form, writes, host: () => host, listeners,
    update(next) { host = { ...host, ...next }; for (const listener of listeners) listener(); },
  };
}

function fakeClock() {
  let now = 0;
  let nextId = 0;
  const pending = new Map();
  return {
    schedule(callback, delay) { const id = ++nextId; pending.set(id, { at: now + delay, callback }); return id; },
    unschedule(id) { pending.delete(id); },
    advance(duration) {
      now += duration;
      for (;;) {
        const due = [...pending].filter(([, item]) => item.at <= now).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) return;
        pending.delete(due[0]);
        due[1].callback();
      }
    },
    pending: () => pending.size,
  };
}

test('browser model selector defaults to the session and does not request a catalog before entry', async () => {
  let calls = 0;
  const f = fixture({ loadCatalog: async () => { calls++; return catalog(); } });
  assert.equal(f.controller.getSnapshot().selected, null);
  assert.equal(f.controller.getSnapshot().selectedKey, '');
  assert.equal(f.controller.getSnapshot().dirty, false);
  assert.equal(calls, 0);
  await f.controller.save();
  assert.equal(f.writes.length, 0);
  f.controller.dispose();
});

test('browser model selector groups exact routes, so identical model names never collide', async () => {
  const f = fixture({ loadCatalog: async () => catalog([
    { id: 'a', name: 'One', models: [{ id: 'same', name: 'Same' }, { id: 'same', name: 'Duplicate' }] },
    { id: 'b', name: 'Two', models: [{ id: 'same', name: 'Same' }] },
  ]) });
  await f.controller.refreshCatalog();
  const rows = f.controller.getSnapshot().candidates;
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].key, rows[1].key);
  f.controller.select(rows[1].key);
  assert.deepEqual(plain(f.controller.getSnapshot().selected), route('b', 'same'));
  assert.equal(f.writes.length, 0);
  await f.controller.save();
  assert.deepEqual(f.writes, [{ ops: [{ op: 'set', path: ['memoryModel'], value: route('b', 'same') }], revision: 3 }]);
  assert.deepEqual(f.host().value.memoryModel, route('b', 'same'));
  assert.equal(f.controller.getSnapshot().dirty, false);
  f.controller.dispose();
});

test('browser model selector explicitly stores null to follow the session again', async () => {
  const f = fixture({ memoryModel: route() });
  f.controller.select('');
  await f.controller.save();
  assert.equal(f.host().value.memoryModel, null);
  assert.deepEqual(f.writes[0].ops, [{ op: 'set', path: ['memoryModel'], value: null }]);
  f.controller.dispose();
});

test('browser model selector retains unavailable saved selections without picking a replacement', async () => {
  const saved = route('retired', 'model-old');
  const f = fixture({ memoryModel: saved });
  await f.controller.refreshCatalog();
  const state = f.controller.getSnapshot();
  assert.deepEqual(plain(state.selected), saved);
  assert.equal(state.candidates.find(candidate => candidate.key === key(saved)).available, false);
  assert.equal(state.dirty, false);
  f.controller.select(key(saved));
  assert.equal(f.writes.length, 0);
  assert.deepEqual(plain(f.controller.getSnapshot().selected), saved);
  f.controller.dispose();
});

test('browser model selector surfaces catalog failures without raw internal error text and can refresh', async () => {
  let fail = true;
  const f = fixture({ loadCatalog: async () => {
    if (fail) throw new Error('Bearer private-test-token /internal/config');
    return catalog(undefined, [{ message: 'secret provider diagnostic' }]);
  } });
  await f.controller.refreshCatalog();
  assert.equal(f.controller.getSnapshot().catalogStatus, 'error');
  assert.doesNotMatch(JSON.stringify(f.controller.getSnapshot()), /private-test-token|internal|secret/);
  f.controller.select(key(route()));
  assert.equal(f.controller.getSnapshot().selected, null);
  fail = false;
  await f.controller.refreshCatalog();
  assert.equal(f.controller.getSnapshot().catalogStatus, 'ready');
  assert.equal(f.controller.getSnapshot().catalogPartial, true);
  assert.doesNotMatch(JSON.stringify(f.controller.getSnapshot()), /secret provider diagnostic/);
  f.controller.dispose();
});

test('browser model selector keeps the saved value after rejected writes and sanitizes transport errors', async () => {
  const saved = route('previous', 'old');
  const f = fixture({ memoryModel: saved, mutate: async () => { throw new Error('private credential'); } });
  await f.controller.refreshCatalog();
  f.controller.select(key(route()));
  await f.controller.save();
  assert.deepEqual(f.host().value.memoryModel, saved);
  assert.deepEqual(plain(f.controller.getSnapshot().saved), saved);
  assert.equal(f.controller.getSnapshot().failed, true);
  assert.doesNotMatch(JSON.stringify(f.controller.getSnapshot()), /private credential/);
  assert.equal(f.controller.getSnapshot().saving, false);
  f.controller.dispose();
});

test('browser model selector fences stale drafts and only lets advertised models be saved', async () => {
  let present = true;
  const f = fixture({ loadCatalog: async () => present ? catalog() : catalog([]) });
  await f.controller.refreshCatalog();
  f.controller.select(key(route()));
  f.update({ revision: 4 });
  assert.equal(f.controller.getSnapshot().conflicted, true);
  await f.controller.save();
  assert.equal(f.writes.length, 0);
  f.controller.select(key(route()));
  assert.equal(f.controller.getSnapshot().conflicted, false);
  present = false;
  await f.controller.refreshCatalog();
  assert.equal(f.controller.getSnapshot().invalid, true);
  assert.deepEqual(plain(f.controller.getSnapshot().selected), route());
  await f.controller.save();
  assert.equal(f.writes.length, 0);
  f.controller.select('');
  assert.equal(f.controller.getSnapshot().invalid, false);
  f.controller.dispose();
});

test('browser model selector ignores superseded directory responses and cleans subscriptions', async () => {
  const slow = deferred();
  let calls = 0;
  const f = fixture({ loadCatalog: async () => ++calls === 1 ? slow.promise : catalog([]) });
  const first = f.controller.refreshCatalog();
  await f.controller.refreshCatalog();
  slow.resolve(catalog());
  await first;
  assert.equal(f.controller.getSnapshot().candidates.length, 0);
  assert.equal(f.listeners.size, 1);
  f.controller.dispose();
  assert.equal(f.listeners.size, 0);
});

test('browser model selector refuses readonly writes and resets pending state on reconnect', async () => {
  const readonly = fixture({ writable: false });
  await readonly.controller.refreshCatalog();
  readonly.controller.select(key(route()));
  await readonly.controller.save();
  assert.equal(readonly.writes.length, 0);
  readonly.controller.dispose();
  const pending = deferred();
  const f = fixture({ mutate: () => pending.promise });
  await f.controller.refreshCatalog();
  f.controller.select(key(route()));
  const saving = f.controller.save();
  assert.equal(f.controller.getSnapshot().saving, true);
  f.controller.resetConnection();
  assert.equal(f.controller.getSnapshot().saving, false);
  assert.equal(f.controller.getSnapshot().catalogStatus, 'idle');
  pending.resolve(false);
  await saving;
  assert.equal(f.controller.getSnapshot().failed, false);
  f.controller.dispose();
});

test('browser model selector treats a lost save acknowledgement as uncertain rather than rolling back a committed route', async () => {
  let f;
  f = fixture({ mutate: async ops => {
    f.update({ revision: 4, value: { memoryModel: plain(ops[0].value) } });
    throw new Error('Synthetic transport acknowledgement was lost.');
  } });
  await f.controller.refreshCatalog();
  f.controller.select(key(route()));
  await f.controller.save();
  const state = f.controller.getSnapshot();
  assert.equal(state.failed, true);
  assert.equal(state.uncertain, true);
  assert.equal(state.saving, false);
  assert.deepEqual(plain(state.saved), route());
  assert.equal(f.writes.length, 1);
  assert.doesNotMatch(JSON.stringify(state), /acknowledgement/);
  f.controller.checkCurrentSnapshot();
  assert.equal(f.controller.getSnapshot().uncertain, false);
  assert.equal(f.controller.getSnapshot().failed, false);
  f.controller.dispose();
});

test('browser mode selector preserves inherited legacy choices until an explicit edit', async () => {
  for (const [value, expected] of [
    [{}, 'automatic'],
    [{ memoryMode: null, sessionMemoryEnabled: true }, 'review'],
    [{ automaticMemoryEnabled: false }, 'off'],
    [{ automaticMemoryEnabled: false, sessionMemoryEnabled: true }, 'review'],
    [{ automaticMemoryEnabled: false, sessionMemoryEnabled: false }, 'off'],
    [{ memoryMode: 'off', automaticMemoryEnabled: true, sessionMemoryEnabled: false }, 'off'],
    [{ memoryMode: 'automatic', automaticMemoryEnabled: false, sessionMemoryEnabled: true }, 'automatic'],
  ]) {
    const f = fixture({ value });
    assert.equal(f.controller.getSnapshot().mode, expected, JSON.stringify(value));
    assert.equal(f.controller.getSnapshot().dirty, false);
    await f.controller.save();
    assert.equal(f.writes.length, 0);
    f.controller.dispose();
  }
});

test('browser mode and model share one atomic mutation and revision fence', async () => {
  const f = fixture({ value: { automaticMemoryEnabled: false, sessionMemoryEnabled: true, unrelated: 'preserve' } });
  await f.controller.refreshCatalog();
  f.controller.selectMode('automatic');
  f.controller.select(key(route()));
  assert.equal(f.writes.length, 0);
  assert.equal(f.controller.getSnapshot().modeDirty, true);
  assert.equal(f.controller.getSnapshot().modelDirty, true);
  await f.controller.save();
  assert.deepEqual(f.writes, [{ revision: 3, ops: [
    { op: 'set', path: ['memoryMode'], value: 'automatic' },
    { op: 'set', path: ['memoryModel'], value: route() },
  ] }]);
  assert.equal(f.host().value.memoryMode, 'automatic');
  assert.deepEqual(f.host().value.memoryModel, route());
  assert.equal(f.host().value.automaticMemoryEnabled, false);
  assert.equal(f.host().value.sessionMemoryEnabled, true);
  assert.equal(f.host().value.unrelated, 'preserve');
  assert.equal(f.controller.getSnapshot().dirty, false);
  f.controller.dispose();
});

test('browser mode can be disabled without a model catalog or rewriting a saved route', async () => {
  const saved = route('unavailable', 'retired');
  const f = fixture({ memoryModel: saved, loadCatalog: async () => { throw new Error('catalog not available'); } });
  await f.controller.refreshCatalog();
  f.controller.selectMode('off');
  assert.equal(f.controller.getSnapshot().invalid, false);
  await f.controller.save();
  assert.deepEqual(f.writes, [{ revision: 3, ops: [{ op: 'set', path: ['memoryMode'], value: 'off' }] }]);
  assert.deepEqual(f.host().value.memoryModel, saved);
  f.controller.dispose();
});

test('browser settings reselect after a conflict discards stale drafts of other fields', async () => {
  const f = fixture();
  await f.controller.refreshCatalog();
  f.controller.selectMode('review');
  f.controller.select(key(route()));
  f.update({ revision: 4, value: { memoryMode: 'off', memoryModel: null } });
  assert.equal(f.controller.getSnapshot().conflicted, true);
  await f.controller.save();
  assert.equal(f.writes.length, 0);
  f.controller.select(key(route()));
  assert.equal(f.controller.getSnapshot().mode, 'off');
  assert.equal(f.controller.getSnapshot().modeDirty, false);
  await f.controller.save();
  assert.deepEqual(f.writes, [{ revision: 4, ops: [{ op: 'set', path: ['memoryModel'], value: route() }] }]);
  f.controller.dispose();
});

test('browser mode rejects unknown choices and permits explicit recovery of invalid legacy combinations', async () => {
  const f = fixture({ value: { automaticMemoryEnabled: true, sessionMemoryEnabled: true } });
  assert.equal(f.controller.getSnapshot().mode, null);
  assert.equal(f.controller.getSnapshot().invalid, true);
  f.controller.selectMode('typo');
  await f.controller.save();
  assert.equal(f.writes.length, 0);
  f.controller.selectMode('review');
  await f.controller.save();
  assert.deepEqual(f.writes, [{ revision: 3, ops: [{ op: 'set', path: ['memoryMode'], value: 'review' }] }]);
  f.controller.dispose();
});

test('browser catalog timeout releases loading, permits refresh and ignores a late old response', async () => {
  const clock = fakeClock();
  const first = deferred();
  let calls = 0;
  const f = fixture({ controllerOptions: { ...clock, catalogTimeoutMs: 5 }, loadCatalog: () => ++calls === 1 ? first.promise : Promise.resolve(catalog([])) });
  const pending = f.controller.refreshCatalog();
  assert.equal(f.controller.getSnapshot().catalogStatus, 'loading');
  clock.advance(5);
  await pending;
  assert.equal(f.controller.getSnapshot().catalogStatus, 'error');
  assert.equal(f.controller.getSnapshot().catalogTimedOut, true);
  assert.equal(clock.pending(), 0);
  await f.controller.refreshCatalog();
  assert.equal(f.controller.getSnapshot().catalogStatus, 'ready');
  assert.equal(f.controller.getSnapshot().catalogTimedOut, false);
  first.resolve(catalog());
  await Promise.resolve();
  assert.equal(f.controller.getSnapshot().candidates.length, 0);
  f.controller.dispose();
  assert.equal(clock.pending(), 0);
});

test('browser save timeout keeps the result unknown and blocks retries until synchronized state settles it', async () => {
  const clock = fakeClock();
  const response = deferred();
  const f = fixture({ controllerOptions: { ...clock, saveTimeoutMs: 5 }, mutate: () => response.promise });
  f.controller.selectMode('off');
  const pending = f.controller.save();
  assert.equal(f.controller.getSnapshot().saving, true);
  clock.advance(5);
  await pending;
  const state = f.controller.getSnapshot();
  assert.equal(state.saving, false);
  assert.equal(state.failed, true);
  assert.equal(state.uncertain, true);
  assert.equal(state.saveTimedOut, true);
  assert.equal(state.savedMode, 'automatic');
  assert.equal(state.mode, 'off');
  f.controller.checkCurrentSnapshot();
  f.controller.discard();
  await f.controller.save();
  assert.equal(f.controller.getSnapshot().uncertain, true);
  assert.equal(f.writes.length, 1);
  f.update({ revision: 4, value: { memoryMode: 'off', memoryModel: null } });
  assert.equal(f.controller.getSnapshot().uncertain, false);
  assert.equal(f.controller.getSnapshot().dirty, false);
  response.resolve(true);
  await Promise.resolve();
  assert.equal(f.controller.getSnapshot().failed, false);
  f.controller.dispose();
  assert.equal(clock.pending(), 0);
});

test('browser timed-out mode saves recover by reconnecting without accepting an old settlement', async () => {
  const clock = fakeClock();
  const response = deferred();
  const f = fixture({ controllerOptions: { ...clock, saveTimeoutMs: 5 }, mutate: () => response.promise });
  f.controller.selectMode('off');
  const pending = f.controller.save();
  clock.advance(5);
  await pending;
  assert.equal(f.controller.getSnapshot().uncertain, true);
  f.controller.resetConnection();
  assert.equal(f.controller.getSnapshot().mode, 'automatic');
  assert.equal(f.controller.getSnapshot().uncertain, false);
  response.reject(new Error('late private transport error'));
  await Promise.resolve();
  assert.equal(f.controller.getSnapshot().failed, false);
  assert.doesNotMatch(JSON.stringify(f.controller.getSnapshot()), /private|transport/);
  f.controller.dispose();
  assert.equal(clock.pending(), 0);
});

test('browser controller releases pending catalog and save timers on disposal', async () => {
  const clock = fakeClock();
  const catalogReply = deferred();
  const saveReply = deferred();
  const f = fixture({ controllerOptions: clock, loadCatalog: () => catalogReply.promise, mutate: () => saveReply.promise });
  const loading = f.controller.refreshCatalog();
  f.controller.selectMode('review');
  const saving = f.controller.save();
  assert.equal(clock.pending(), 2);
  f.controller.dispose();
  await Promise.all([loading, saving]);
  assert.equal(clock.pending(), 0);
  assert.equal(f.listeners.size, 0);
  catalogReply.reject(new Error('late private catalog'));
  saveReply.reject(new Error('late private save'));
  await Promise.resolve();
});

test('browser model filtering disambiguates duplicate names and preserves the selected route', async () => {
  const f = fixture({ loadCatalog: async () => catalog([
    { id: 'provider-a', name: 'Shared', models: [{ id: 'glm-1', name: 'GLM' }, { id: 'glm-2', name: 'GLM' }] },
    { id: 'provider-b', name: 'Shared', models: [{ id: 'glm-1', name: 'GLM' }] },
  ]) });
  await f.controller.refreshCatalog();
  const rows = f.controller.getSnapshot().candidates;
  assert.deepEqual(plain(rows.map(row => [row.providerLabel, row.label])), [
    ['Shared · provider-a', 'GLM · glm-1'], ['Shared · provider-a', 'GLM · glm-2'], ['Shared · provider-b', 'GLM'],
  ]);
  f.controller.select(key(route('provider-a', 'glm-2')));
  f.controller.setFilter('ＰＲＯＶＩＤＥＲ－Ｂ ＧＬＭ');
  let state = f.controller.getSnapshot();
  assert.equal(state.filteredCandidates.length, 1);
  assert.equal(state.filteredCandidates[0].provider, 'provider-b');
  assert.deepEqual(plain(state.selected), route('provider-a', 'glm-2'));
  f.controller.setFilter('no-match');
  state = f.controller.getSnapshot();
  assert.equal(state.filteredCandidates.length, 0);
  assert.equal(state.invalid, false);
  assert.equal(f.writes.length, 0);
  await f.controller.save();
  assert.deepEqual(f.host().value.memoryModel, route('provider-a', 'glm-2'));
  f.controller.dispose();
});

test('browser entry registers a native plugin settings page with an accessible model menu', () => {
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    useState: () => [false, () => {}], useId: () => 'memory-model-field', useEffect() {},
  };
  const entry = browserEntry({ react, '@deepseek-ai/dsh-client-ui-primitives/client': { Menu: 'HostMenu', SettingsForm: 'HostSettingsForm' } });
  const f = fixture();
  const effects = [];
  let copy;
  let registration;
  let component;
  let queries = 0;
  entry.apply({
    effect(effect) { const dispose = effect(); if (typeof dispose === 'function') effects.push(dispose); },
    configForms: { get: ns => { assert.equal(ns, 'dsh-ltm-standalone'); return f.form; }, whileServed: (_namespaces, register) => register() },
    locale: { register(_ns, dictionaries) { copy = dictionaries.zh; return () => {}; }, bind: () => key => copy[key] },
    slots: { inject: (_slot, register) => register(), register(options, render) { registration = options; component = render; return () => {}; } },
    remote: { $on: () => () => {}, session: { modelCatalog: async () => { queries++; return catalog(); } } },
    on: () => () => {},
  });
  assert.equal(registration.key, '@overspread/dsh-ltm');
  assert.equal(registration.name, 'plugins.bundle.config');
  assert.equal(queries, 0);
  assert.match(component({ view: 'summary' }), /本地保存长期记忆/);
  const page = component({ view: 'page' });
  assert.equal(page.type, 'HostSettingsForm');
  const section = page.children[0];
  const modeSelect = section.children.find(child => child?.type === 'select');
  assert.equal(modeSelect.props.value, 'automatic');
  assert.equal(modeSelect.props.id, 'memory-model-field-mode');
  assert.deepEqual(plain(modeSelect.children.flat().filter(Boolean).map(child => child.props.value)), ['automatic', 'review', 'off']);
  const filter = section.children.find(child => child?.type === 'input');
  assert.equal(filter.props.type, 'search');
  assert.equal(filter.props.id, 'memory-model-field-filter');
  assert.equal(filter.props.maxLength, 200);
  const menu = section.children.find(child => child?.type === 'HostMenu');
  assert.equal(menu.props.selectedId, '');
  assert.equal(menu.props.anchor.props.id, 'memory-model-field');
  assert.equal(menu.props.anchor.props['aria-haspopup'], 'menu');
  assert.deepEqual(plain(menu.props.items), [{ id: '', label: '跟随当前会话' }]);
  assert.match(JSON.stringify(section), /关闭自动整理时不生效/);
  assert.match(JSON.stringify(section), /会话片段和候选记忆会发给该模型/);
  assert.match(JSON.stringify(section), /额外费用/);
  assert.match(JSON.stringify(section), /逐条确认/);
  assert.match(copy.saveTimedOut, /结果尚未确认/);
  assert.match(copy.saveFailed, /未能确认保存结果/);
  assert.doesNotMatch(copy.saveFailed, /保持不变/);
  for (const dispose of effects.reverse()) dispose();
  f.controller.dispose();
  assert.equal(f.listeners.size, 0);
});
