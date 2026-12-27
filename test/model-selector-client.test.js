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
const textOf = node => typeof node === 'string' || typeof node === 'number' ? String(node) : Array.isArray(node) ? node.map(textOf).join('') : textOf(node?.children ?? []);
const menuInput = menu => menu.props.anchor.children.find(child => child?.type === 'input');
const key = value => value === null ? '' : JSON.stringify([value.provider, value.model]);
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function catalog(groups = [{ id: 'provider-a', name: 'Provider A', models: [{ id: 'model-a', name: 'Model A' }] }], failures = []) {
  return { ok: true, value: { default: route(), routableProviders: groups.filter(group => group.models.length > 0).map(group => group.id), groups, failures } };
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
  assert.equal(f.controller.getSnapshot().markdownEnabled, true);
  assert.equal(f.controller.getSnapshot().savedMarkdownEnabled, true);
  assert.equal(f.controller.getSnapshot().markdownPath, null);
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

test('catalog invalidation coalesces a burst into one follow-up request', async () => {
  const pending = [deferred(), deferred()];
  let calls = 0;
  const f = fixture({ loadCatalog: () => pending[calls++].promise });
  try {
    f.controller.invalidateCatalog();
    assert.equal(calls, 0);
    const first = f.controller.refreshCatalog();
    for (let i = 0; i < 20; i++) f.controller.invalidateCatalog();
    assert.equal(calls, 1);
    pending[0].resolve(catalog());
    await first;
    assert.equal(calls, 2);
    assert.equal(f.controller.getSnapshot().catalogStatus, 'loading');
    pending[1].resolve(catalog([]));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 2);
    assert.equal(f.controller.getSnapshot().catalogStatus, 'ready');
    assert.equal(f.controller.getSnapshot().candidates.length, 0);
  } finally { f.controller.dispose(); }
});

test('manual catalog refresh supersedes a queued invalidation and ignores the old result', async () => {
  const pending = [deferred(), deferred()];
  let calls = 0;
  const f = fixture({ loadCatalog: () => pending[calls++].promise });
  try {
    const first = f.controller.refreshCatalog();
    f.controller.invalidateCatalog();
    const forced = f.controller.refreshCatalog();
    assert.equal(calls, 2);
    pending[1].resolve(catalog([]));
    await forced;
    pending[0].resolve(catalog());
    await first;
    assert.equal(calls, 2);
    assert.equal(f.controller.getSnapshot().candidates.length, 0);
  } finally { f.controller.dispose(); }
});

test('connection reset and disposal cancel queued catalog refreshes', async () => {
  for (const finish of ['resetConnection', 'dispose']) {
    const pending = deferred();
    let calls = 0;
    const f = fixture({ loadCatalog: () => { calls++; return pending.promise; } });
    const first = f.controller.refreshCatalog();
    f.controller.invalidateCatalog();
    f.controller[finish]();
    pending.resolve(catalog());
    await first;
    assert.equal(calls, 1);
    assert.equal(f.controller.getSnapshot().candidates.length, 0);
    f.controller.dispose();
  }
});

test('reverting every staged field follows later external settings without a false conflict', async () => {
  const cases = [
    { edit: c => c.selectMode('off'), revert: c => c.selectMode('automatic'), value: { memoryMode: 'review' }, check: s => assert.equal(s.mode, 'review') },
    { edit: c => c.select(key(route())), revert: c => c.select(''), value: { memoryModel: route() }, check: s => assert.deepEqual(plain(s.selected), route()) },
    { edit: c => c.selectMarkdownEnabled(false), revert: c => c.selectMarkdownEnabled(true), value: { sessionMemoryMarkdownEnabled: false }, check: s => assert.equal(s.markdownEnabled, false) },
  ];
  for (const scenario of cases) {
    const f = fixture();
    try {
      await f.controller.refreshCatalog();
      scenario.edit(f.controller);
      assert.equal(f.controller.getSnapshot().dirty, true);
      scenario.revert(f.controller);
      assert.equal(f.controller.getSnapshot().dirty, false);
      f.update({ revision: 4, value: { ...f.host().value, ...scenario.value } });
      const state = f.controller.getSnapshot();
      assert.equal(state.dirty, false);
      assert.equal(state.conflicted, false);
      scenario.check(state);
      assert.equal(f.writes.length, 0);
    } finally { f.controller.dispose(); }
  }
});

test('reverting one field preserves another field that is still staged', async () => {
  const f = fixture();
  try {
    await f.controller.refreshCatalog();
    f.controller.select(key(route()));
    f.controller.selectMode('off');
    f.controller.selectMode('automatic');
    assert.equal(f.controller.getSnapshot().modelDirty, true);
    assert.equal(f.controller.getSnapshot().modeDirty, false);
    await f.controller.save();
    assert.deepEqual(f.writes, [{ revision: 3, ops: [{ op: 'set', path: ['memoryModel'], value: route() }] }]);
  } finally { f.controller.dispose(); }
});

test('reverting fields cannot clear an unconfirmed save', async () => {
  const f = fixture({ mutate: async () => { throw new Error('Synthetic acknowledgement loss'); } });
  try {
    f.controller.selectMode('off');
    await f.controller.save();
    f.controller.selectMode('automatic');
    assert.equal(f.controller.getSnapshot().uncertain, true);
    assert.equal(f.controller.getSnapshot().invalid, true);
    await f.controller.save();
    assert.equal(f.writes.length, 1);
  } finally { f.controller.dispose(); }
});

test('a rejected save with a recovered revision can retry after one explicit reselect', async () => {
  let attempts = 0;
  const f = fixture({ mutate: async ops => {
    attempts++;
    if (attempts === 1) {
      f.update({ revision: 4, value: { ...f.host().value, memoryMode: 'review' } });
      return false;
    }
    f.update({ revision: 5, value: { ...f.host().value, memoryMode: ops[0].value } });
    return true;
  } });
  try {
    f.controller.selectMode('off');
    await f.controller.save();
    assert.equal(f.controller.getSnapshot().failed, true);
    assert.equal(f.controller.getSnapshot().conflicted, true);
    assert.equal(f.controller.getSnapshot().invalid, true);
    assert.equal(f.controller.getSnapshot().uncertain, false);
    f.controller.selectMode('off');
    assert.equal(f.controller.getSnapshot().invalid, false);
    await f.controller.save();
    assert.deepEqual(f.writes.map(write => write.revision), [3, 4]);
    assert.equal(f.host().value.memoryMode, 'off');
    assert.equal(f.controller.getSnapshot().dirty, false);
  } finally { f.controller.dispose(); }
});

test('a rejected save adopts a recovered revision that already matches the desired settings', async () => {
  const f = fixture({ mutate: async () => {
    f.update({ revision: 4, value: { ...f.host().value, memoryMode: 'off' } });
    return false;
  } });
  try {
    f.controller.selectMode('off');
    await f.controller.save();
    assert.equal(f.controller.getSnapshot().dirty, false);
    assert.equal(f.controller.getSnapshot().failed, false);
    assert.equal(f.controller.getSnapshot().conflicted, false);
    f.update({ revision: 5, value: { ...f.host().value, memoryMode: 'review' } });
    assert.equal(f.controller.getSnapshot().mode, 'review');
    assert.equal(f.controller.getSnapshot().dirty, false);
    assert.equal(f.writes.length, 1);
  } finally { f.controller.dispose(); }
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

test('browser mode, model and Markdown sync share one atomic mutation and revision fence', async () => {
  const f = fixture({ value: { automaticMemoryEnabled: false, sessionMemoryEnabled: true, unrelated: 'preserve' } });
  await f.controller.refreshCatalog();
  f.controller.selectMode('automatic');
  f.controller.select(key(route()));
  f.controller.selectMarkdownEnabled(false);
  assert.equal(f.writes.length, 0);
  assert.equal(f.controller.getSnapshot().modeDirty, true);
  assert.equal(f.controller.getSnapshot().modelDirty, true);
  assert.equal(f.controller.getSnapshot().markdownDirty, true);
  await f.controller.save();
  assert.deepEqual(f.writes, [{ revision: 3, ops: [
    { op: 'set', path: ['memoryMode'], value: 'automatic' },
    { op: 'set', path: ['memoryModel'], value: route() },
    { op: 'set', path: ['sessionMemoryMarkdownEnabled'], value: false },
  ] }]);
  assert.equal(f.host().value.memoryMode, 'automatic');
  assert.deepEqual(f.host().value.memoryModel, route());
  assert.equal(f.host().value.automaticMemoryEnabled, false);
  assert.equal(f.host().value.sessionMemoryEnabled, true);
  assert.equal(f.host().value.unrelated, 'preserve');
  assert.equal(f.host().value.sessionMemoryMarkdownEnabled, false);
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

test('browser Markdown sync toggles independently of mode and a failing model catalog', async () => {
  const saved = route('unavailable', 'retired');
  const f = fixture({ memoryMode: 'off', memoryModel: saved, value: { sessionMemoryMarkdownPath: '/tmp/entries.md' }, loadCatalog: async () => { throw new Error('catalog unavailable'); } });
  await f.controller.refreshCatalog();
  f.controller.selectMarkdownEnabled('false');
  assert.equal(f.controller.getSnapshot().dirty, false);
  f.controller.selectMarkdownEnabled(false);
  assert.equal(f.controller.getSnapshot().invalid, false);
  assert.equal(f.controller.getSnapshot().markdownPath, '/tmp/entries.md');
  await f.controller.save();
  assert.deepEqual(f.writes, [{ revision: 3, ops: [{ op: 'set', path: ['sessionMemoryMarkdownEnabled'], value: false }] }]);
  assert.equal(f.host().value.memoryMode, 'off');
  assert.deepEqual(f.host().value.memoryModel, saved);
  assert.equal(f.host().value.sessionMemoryMarkdownPath, '/tmp/entries.md');
  assert.equal(f.controller.getSnapshot().markdownEnabled, false);
  assert.equal(f.controller.getSnapshot().dirty, false);
  f.controller.selectMarkdownEnabled(true);
  f.controller.discard();
  assert.equal(f.controller.getSnapshot().markdownEnabled, false);
  assert.equal(f.controller.getSnapshot().dirty, false);
  f.controller.dispose();
});

test('browser Markdown-only drafts respect read-only settings and stale revisions', async () => {
  const readonly = fixture({ writable: false });
  readonly.controller.selectMarkdownEnabled(false);
  await readonly.controller.save();
  assert.equal(readonly.writes.length, 0); assert.equal(readonly.controller.getSnapshot().markdownEnabled, true);
  readonly.controller.dispose();
  const f = fixture();
  f.controller.selectMarkdownEnabled(false);
  f.update({ revision: 4, value: { memoryMode: 'review', memoryModel: null, sessionMemoryMarkdownEnabled: true } });
  assert.equal(f.controller.getSnapshot().conflicted, true);
  await f.controller.save(); assert.equal(f.writes.length, 0);
  f.controller.selectMarkdownEnabled(false);
  await f.controller.save();
  assert.deepEqual(f.writes, [{ revision: 4, ops: [{ op: 'set', path: ['sessionMemoryMarkdownEnabled'], value: false }] }]);
  assert.equal(f.host().value.memoryMode, 'review');
  f.controller.dispose();
});

test('browser settings reselect after a conflict discards stale drafts of other fields', async () => {
  const f = fixture();
  await f.controller.refreshCatalog();
  f.controller.selectMode('review');
  f.controller.select(key(route()));
  f.controller.selectMarkdownEnabled(false);
  f.update({ revision: 4, value: { memoryMode: 'off', memoryModel: null } });
  assert.equal(f.controller.getSnapshot().conflicted, true);
  await f.controller.save();
  assert.equal(f.writes.length, 0);
  f.controller.select(key(route()));
  assert.equal(f.controller.getSnapshot().mode, 'off');
  assert.equal(f.controller.getSnapshot().modeDirty, false);
  assert.equal(f.controller.getSnapshot().markdownEnabled, true);
  assert.equal(f.controller.getSnapshot().markdownDirty, false);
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

test('browser Markdown save timeout blocks another mutation until the synchronized toggle is confirmed', async () => {
  const clock = fakeClock(); const response = deferred();
  const f = fixture({ controllerOptions: { ...clock, saveTimeoutMs: 5 }, mutate: () => response.promise });
  f.controller.selectMarkdownEnabled(false);
  const pending = f.controller.save(); clock.advance(5); await pending;
  assert.equal(f.controller.getSnapshot().uncertain, true);
  assert.equal(f.controller.getSnapshot().savedMarkdownEnabled, true);
  assert.equal(f.controller.getSnapshot().markdownEnabled, false);
  f.controller.checkCurrentSnapshot(); await f.controller.save();
  assert.equal(f.writes.length, 1);
  f.update({ revision: 4, value: { memoryMode: null, memoryModel: null, sessionMemoryMarkdownEnabled: false } });
  assert.equal(f.controller.getSnapshot().uncertain, false);
  assert.equal(f.controller.getSnapshot().dirty, false);
  assert.equal(f.controller.getSnapshot().savedMarkdownEnabled, false);
  response.resolve(true); await Promise.resolve();
  f.controller.dispose(); assert.equal(clock.pending(), 0);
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

test('saving only changed fields accepts unrelated updates before the acknowledgement', async () => {
  const reply = deferred();
  const f = fixture({ mutate: () => reply.promise });
  try {
    f.controller.selectMode('off');
    const saving = f.controller.save();
    f.update({ revision: 4, value: { ...f.host().value, memoryMode: 'off' } });
    f.update({ revision: 5, value: { ...f.host().value, memoryModel: route('other', 'new') } });
    reply.resolve(true); await saving;
    const state = f.controller.getSnapshot();
    assert.equal(state.uncertain, false);
    assert.equal(state.failed, false);
    assert.equal(state.dirty, false);
    assert.deepEqual(plain(state.selected), route('other', 'new'));
    assert.equal(f.writes.length, 1);
  } finally { f.controller.dispose(); }
});

test('a confirmed save superseded before acknowledgement reports an external update', async () => {
  const reply = deferred();
  const f = fixture({ mutate: () => reply.promise });
  try {
    f.controller.selectMode('off');
    const saving = f.controller.save();
    f.update({ revision: 4, value: { ...f.host().value, memoryMode: 'off' } });
    f.update({ revision: 5, value: { ...f.host().value, memoryMode: 'review' } });
    reply.resolve(true); await saving;
    const state = f.controller.getSnapshot();
    assert.equal(state.uncertain, false);
    assert.equal(state.conflicted, true);
    assert.equal(state.saveIssue, 'updated');
    await f.controller.save(); assert.equal(f.writes.length, 1);
  } finally { f.controller.dispose(); }
});

test('explicit rejection and transport uncertainty expose different recovery states', async () => {
  for (const [mutate, issue, uncertain] of [
    [async () => false, 'rejected', false],
    [async () => { throw new Error('synthetic transport'); }, 'unknown', true],
  ]) {
    const f = fixture({ mutate });
    try {
      f.controller.selectMode('off'); await f.controller.save();
      const state = f.controller.getSnapshot();
      assert.equal(state.saveIssue, issue); assert.equal(state.uncertain, uncertain);
    } finally { f.controller.dispose(); }
  }
});

test('catalog search metadata is reused and invalidated by catalog or unavailable selection changes', async () => {
  let name = 'Alpha';
  const f = fixture({ loadCatalog: async () => catalog([{ id: 'p', name: 'Provider', models: [{ id: 'm', name }] }]) });
  try {
    await f.controller.refreshCatalog();
    const rows = f.controller.getSnapshot().candidates;
    f.controller.setFilter('ＡＬＰＨＡ');
    assert.equal(f.controller.getSnapshot().candidates, rows);
    assert.equal(f.controller.getSnapshot().filteredCandidates.length, 1);
    f.controller.selectMode('off');
    assert.equal(f.controller.getSnapshot().candidates, rows);
    name = 'Beta'; await f.controller.refreshCatalog();
    assert.equal(f.controller.getSnapshot().filteredCandidates.length, 0);
    f.controller.setFilter('beta');
    assert.equal(f.controller.getSnapshot().filteredCandidates[0].name, 'Beta');
    f.update({ revision: 4, value: { memoryModel: route('gone', 'missing') } });
    f.controller.setFilter('missing');
    assert.equal(f.controller.getSnapshot().filteredCandidates[0].available, false);
    f.controller.resetConnection();
    assert.equal(f.controller.getSnapshot().candidates.some(row => row.name === 'Beta'), false);
  } finally { f.controller.dispose(); }
});

test('browser entry opens the model menu directly from the searchable input', async () => {
  let pickerOpen = false;
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    useState: () => [pickerOpen, value => { pickerOpen = value; }], useRef: () => ({ current: null }), useId: () => 'memory-model-field', useEffect() {},
  };
  const entry = browserEntry({ react, '@deepseek-ai/dsh-client-ui-primitives/client': { Menu: 'HostMenu', SettingsForm: 'HostSettingsForm' } });
  const f = fixture({ value: { sessionMemoryMarkdownPath: '/tmp/memory/entries.md' } });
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
    remote: { $on: () => () => {}, models: { catalog: async () => { queries++; return catalog(); } } },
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
  const markdownLabel = section.children.find(child => child?.type === 'label' && child.children.some(item => item?.type === 'input' && item.props.type === 'checkbox'));
  const markdownToggle = markdownLabel.children.find(child => child?.type === 'input');
  assert.equal(markdownToggle.props.id, 'memory-model-field-markdown');
  assert.equal(markdownToggle.props.checked, true);
  assert.equal(markdownLabel.props.htmlFor, markdownToggle.props.id);
  assert.equal(markdownToggle.props['aria-describedby'], 'memory-model-field-markdown-hint');
  markdownToggle.props.onChange({ target: { checked: false } });
  assert.equal(component({ view: 'page' }).props.state.markdownEnabled, false);
  assert.equal(component({ view: 'page' }).props.state.markdownDirty, true);
  const currentMenu = () => component({ view: 'page' }).children[0].children.find(child => child?.children?.some(node => node?.type === 'HostMenu')).children.find(child => child?.type === 'HostMenu');
  const menu = currentMenu();
  const filter = menuInput(menu);
  assert.equal(filter.type, 'input');
  assert.equal(filter.props.type, 'search');
  assert.equal(filter.props.id, 'memory-model-field');
  assert.equal(filter.props.maxLength, 200);
  assert.equal(filter.props.value, '跟随当前会话');
  assert.equal(menu.props.autoFocus, false);
  assert.equal(menu.props.selectedId, '');
  assert.equal(menuInput(menu).props.id, 'memory-model-field');
  assert.equal(menuInput(menu).props['aria-haspopup'], 'menu');
  assert.equal(menu.props.items.length, 1);
  assert.equal(menu.props.items[0].id, '');
  assert.equal(textOf(menu.props.items[0].label), '跟随当前会话, 已选择');
  assert.equal(section.children.some(child => child?.type === 'button' && child.children.includes('跟随当前会话')), false);
  const closedEscape = { key: 'Escape', preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  filter.props.onKeyDown(closedEscape);
  assert.equal(closedEscape.prevented, true);
  assert.equal(closedEscape.stopped, true);
  assert.equal(currentMenu().props.open, false);
  assert.equal(menuInput(currentMenu()).props.value, '跟随当前会话');
  filter.props.onClick();
  assert.equal(currentMenu().props.open, true);
  assert.equal(menuInput(currentMenu()).props.value, '');
  const openEscape = { key: 'Escape', preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  menuInput(currentMenu()).props.onKeyDown(openEscape);
  assert.equal(openEscape.prevented, undefined);
  assert.equal(openEscape.stopped, undefined);
  currentMenu().props.onClose();
  menuInput(currentMenu()).props.onKeyDown(closedEscape);
  assert.equal(currentMenu().props.open, false);
  menuInput(currentMenu()).props.onClick();
  const compositionInput = menuInput(currentMenu());
  assert.equal(typeof compositionInput.props.onCompositionStart, 'function');
  compositionInput.props.onCompositionStart();
  compositionInput.props.onCompositionEnd();
  const closingEnter = { key: 'Enter', keyCode: 13, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  compositionInput.props.onKeyDown(closingEnter);
  assert.equal(currentMenu().props.open, true);
  assert.equal(closingEnter.stopped, true);
  compositionInput.props.onKeyUp();
  section.children.find(child => child?.type === 'button' && child.children.includes('刷新模型')).props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  menuInput(currentMenu()).props.onChange({ target: { value: 'Model A' } });
  assert.equal(menuInput(currentMenu()).props.value, 'Model A');
  assert.equal(component({ view: 'page' }).props.state.selected, null);
  const clearMenu = currentMenu();
  const clearInput = menuInput(clearMenu);
  const clearButton = clearMenu.props.anchor.children.find(child => child?.type === 'button');
  assert.equal(clearButton.props['aria-label'], '清空筛选');
  const tabToClear = { key: 'Tab', preventDefault() { this.prevented = true; }, stopPropagation() {} };
  clearInput.props.onKeyDown(tabToClear);
  assert.equal(tabToClear.prevented, undefined);
  assert.equal(currentMenu().props.open, true);
  let inputFocuses = 0;
  clearInput.props.ref.current = { focus() { inputFocuses++; } };
  clearButton.props.onClick();
  assert.equal(inputFocuses, 1);
  assert.equal(currentMenu().props.open, true);
  assert.equal(menuInput(currentMenu()).props.value, '');
  assert.equal(component({ view: 'page' }).props.state.selected, null);
  assert.equal(f.writes.length, 0);
  menuInput(currentMenu()).props.onChange({ target: { value: 'not-a-model' } });
  const emptyMenu = currentMenu();
  assert.equal(emptyMenu.children[0].props.message, '没有匹配的模型，请调整筛选词。');
  const emptyInput = menuInput(emptyMenu);
  emptyInput.props.ref.current = { focus() { inputFocuses++; } };
  const emptyClear = emptyMenu.props.anchor.children.find(child => child?.type === 'button');
  emptyClear.props.onKeyDown({ key: 'Tab', shiftKey: true, stopPropagation() {} });
  assert.equal(currentMenu().props.open, true);
  emptyClear.props.onKeyDown({ key: 'Tab', stopPropagation() {} });
  assert.equal(currentMenu().props.open, false);
  assert.equal(inputFocuses, 2);
  assert.equal(menuInput(currentMenu()).props.value, '跟随当前会话');
  menuInput(currentMenu()).props.onClick();
  menuInput(currentMenu()).props.onChange({ target: { value: 'Model A' } });
  const enter = { key: 'Enter', preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  menuInput(currentMenu()).props.onKeyDown(enter);
  assert.equal(enter.prevented, true);
  assert.equal(enter.stopped, true);
  assert.equal(currentMenu().props.open, false);
  assert.equal(menuInput(currentMenu()).props.value, 'Model A · Provider A');
  assert.deepEqual(plain(component({ view: 'page' }).props.state.selected), route());
  assert.equal(textOf(currentMenu().props.items.find(item => item.id === key(route())).label), 'Model A, 提供方: Provider A, 已选择');
  assert.equal(f.host().value.memoryModel, null);
  assert.equal(f.writes.length, 0);
  menuInput(currentMenu()).props.onFocus({ currentTarget: { select() {} } });
  assert.equal(currentMenu().props.open, false);
  menuInput(currentMenu()).props.onClick();
  currentMenu().props.onSelect('');
  assert.equal(menuInput(currentMenu()).props.value, '跟随当前会话');
  assert.equal(component({ view: 'page' }).props.state.selected, null);
  const down = { key: 'ArrowDown', preventDefault() {}, stopPropagation() {} };
  menuInput(currentMenu()).props.onKeyDown(down);
  assert.equal(currentMenu().props.open, true);
  const home = { key: 'Home', preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  menuInput(currentMenu()).props.onKeyDown(home);
  assert.equal(home.prevented, undefined);
  assert.equal(home.stopped, true);
  const tab = { key: 'Tab', preventDefault() { this.prevented = true; }, stopPropagation() {} };
  menuInput(currentMenu()).props.onKeyDown(tab);
  assert.equal(tab.prevented, undefined);
  assert.equal(currentMenu().props.open, false);
  menuInput(currentMenu()).props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: true } });
  assert.equal(currentMenu().props.open, false);
  const repeat = { key: 'Enter', repeat: true, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  menuInput(currentMenu()).props.onKeyDown(repeat);
  assert.equal(repeat.prevented, true);
  assert.equal(repeat.stopped, true);
  assert.equal(currentMenu().props.open, false);
  f.update({ writable: false });
  assert.equal(menuInput(currentMenu()).props.disabled, true);
  menuInput(currentMenu()).props.onClick();
  assert.equal(currentMenu().props.open, false);
  f.update({ writable: true });
  assert.match(JSON.stringify(section), /关闭自动整理时不生效/);
  assert.match(JSON.stringify(section), /会话片段和候选记忆会发给该模型/);
  assert.match(JSON.stringify(section), /额外费用/);
  assert.match(JSON.stringify(section), /逐条确认/);
  assert.match(JSON.stringify(section), /同步到 Markdown/);
  assert.match(JSON.stringify(section), /后续实际保存的记忆/);
  assert.match(JSON.stringify(section), /关闭不会删除已有文件/);
  assert.match(JSON.stringify(section), /\/tmp\/memory\/entries.md/u);
  f.update({ revision: 4, value: { memoryMode: null, memoryModel: null, sessionMemoryMarkdownPath: null } });
  assert.match(JSON.stringify(component({ view: 'page' })), /未配置路径，开启后仍不会生成文件/);
  assert.match(copy.saveTimedOut, /结果尚未确认/);
  assert.match(copy.saveFailed, /未能确认保存结果/);
  assert.doesNotMatch(copy.saveFailed, /保持不变/);
  const renderPage = () => component({ view: 'page' });
  renderPage().props.onDiscard();
  modeSelect.props.onChange({ target: { value: 'review' } });
  f.form.mutate = async () => false;
  renderPage().props.onSave();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(renderPage().props.labels.saveFailed, copy.saveRejected);
  assert.equal(renderPage().props.state.dirty, true);
  f.form.mutate = async () => { throw new Error('connection lost'); };
  renderPage().props.onSave();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(renderPage().props.labels.saveFailed, copy.saveFailed);
  for (const dispose of effects.reverse()) dispose();
  f.controller.dispose();
  assert.equal(f.listeners.size, 0);
});

test('production browser entry loads models/catalog without a session namespace, recovers refresh, and saves the selected exact route', async t => {
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    useState: () => [false, () => {}], useRef: () => ({ current: null }), useId: () => 'catalog-integration', useEffect() {},
  };
  const entry = browserEntry({ react, '@deepseek-ai/dsh-client-ui-primitives/client': { Menu: 'HostMenu', SettingsForm: 'HostSettingsForm' } });
  assert.ok(entry.inject.includes('remote.models'));
  assert.equal(entry.inject.includes('remote.session'), false);
  const f = fixture(); const effects = [];
  t.after(() => { for (const dispose of effects.reverse()) dispose(); f.controller.dispose(); });
  const selected = route('configured-provider', 'configured-model');
  let component; let requests = 0; let fail = true;
  const remote = {
    $on: () => () => {},
    models: { async catalog() {
      requests++;
      if (fail) return { ok: false, error: { code: 'synthetic/catalog-unavailable', message: 'Synthetic failure' } };
      return { ok: true, value: {
        default: selected, routableProviders: [selected.provider],
        groups: [
          { id: selected.provider, name: 'Configured Provider', models: [{ id: selected.model, name: 'Configured Model' }] },
          { id: 'other-provider', name: 'Other Provider', models: [{ id: 'other-model', name: 'Configured Model' }] },
        ],
        failures: [],
      } };
    } },
  };
  assert.equal(Object.hasOwn(remote, 'session'), false);
  entry.apply({
    effect(effect) { const dispose = effect(); if (typeof dispose === 'function') effects.push(dispose); },
    configForms: { get: ns => { assert.equal(ns, 'dsh-ltm-standalone'); return f.form; }, whileServed: (_namespaces, register) => register() },
    locale: { register: () => () => {} },
    slots: { inject: (_slot, register) => register(), register(_options, render) { component = render; return () => {}; } },
    remote, on: () => () => {},
  });
  const page = () => component({ view: 'page' });
  const children = () => page().children[0].children;
  const refresh = () => children().find(child => child?.type === 'button' && child.children.includes('刷新模型')).props.onClick();
  const settle = () => new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 0);
  refresh(); await settle();
  assert.equal(requests, 1); assert.equal(page().props.state.catalogStatus, 'error');
  assert.match(JSON.stringify(page()), /暂时无法读取模型列表/u);

  // Catalog availability is independent of the two saving controls.
  children().find(child => child?.type === 'select').props.onChange({ target: { value: 'off' } });
  const markdownLabel = children().find(child => child?.type === 'label' && child.children.some(item => item?.type === 'input' && item.props.type === 'checkbox'));
  markdownLabel.children.find(child => child?.type === 'input').props.onChange({ target: { checked: false } });
  assert.equal(page().props.state.invalid, false);
  page().props.onSave(); await settle();
  assert.deepEqual(f.writes, [{ revision: 3, ops: [
    { op: 'set', path: ['memoryMode'], value: 'off' },
    { op: 'set', path: ['sessionMemoryMarkdownEnabled'], value: false },
  ] }]);
  assert.equal(f.host().value.memoryModel, null);

  fail = false; refresh(); await settle();
  assert.equal(requests, 2); assert.equal(page().props.state.catalogStatus, 'ready');
  const menu = children().find(child => child?.children?.some(node => node?.type === 'HostMenu')).children.find(child => child?.type === 'HostMenu');
  assert.ok(menu.props.items.some(item => item.type === 'label' && item.text === 'Configured Provider'));
  const model = menu.props.items.find(item => item.id === key(selected));
  const duplicate = menu.props.items.find(item => item.id === key(route('other-provider', 'other-model')));
  assert.equal(textOf(model.label), 'Configured Model, 提供方: Configured Provider');
  assert.equal(textOf(duplicate.label), 'Configured Model, 提供方: Other Provider');
  assert.notEqual(textOf(model.label), textOf(duplicate.label));
  assert.equal(model.disabled, false);
  menu.props.onSelect(model.id);
  assert.deepEqual(plain(page().props.state.selected), selected);
  page().props.onSave(); await settle();
  assert.deepEqual(f.writes[1], { revision: 4, ops: [{ op: 'set', path: ['memoryModel'], value: selected }] });
  assert.deepEqual(f.host().value.memoryModel, selected);
  assert.equal(f.host().value.memoryMode, 'off');
  assert.equal(f.host().value.sessionMemoryMarkdownEnabled, false);
  assert.equal(page().props.state.dirty, false);
});
