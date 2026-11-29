import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createScopeResolver, gitCommonDirectory, resolveProjectScope, visibleScopes } from '../lib/scope.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ltm-scope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('derives the same opaque scope from a repository common directory', t => {
  const root = fixture(t);
  execFileSync('git', ['init', '--quiet', root]);
  const nested = join(root, 'packages', 'demo');
  mkdirSync(nested, { recursive: true });
  const common = gitCommonDirectory(nested);
  const rootScope = resolveProjectScope(root);
  const nestedScope = resolveProjectScope(nested);
  assert.ok(common);
  assert.equal(rootScope, nestedScope);
  assert.match(rootScope, /^git:[0-9a-f]{32}$/);
  assert.doesNotMatch(rootScope, /\/|\\/);
  assert.deepEqual(visibleScopes(rootScope), ['', rootScope]);
});

test('isolates a non-git working directory without storing its path', t => {
  const directory = fixture(t);
  const scope = resolveProjectScope(directory);
  assert.match(scope, /^dir:[0-9a-f]{32}$/);
  assert.equal(scope.includes(directory), false);
});

test('resolves each tool context through the official session directory provider', () => {
  const sessions = new Map([['a', '/tmp/project-a'], ['b', '/tmp/project-b']]);
  const resolver = createScopeResolver({ workingDirectory: { get: session => sessions.get(session) }, run: (_command, _args) => '.git\n' });
  const a = resolver.scopeForExec({ agent: { session: 'a' } });
  const b = resolver.scopeForExec({ agent: { session: 'b' } });
  assert.notEqual(a, b);
  assert.deepEqual(resolver.visibleScopesForExec({ agent: { session: 'a' }}), ['', a]);
});

test('falls back to configured default scope when no agent session exists', () => {
  const resolver = createScopeResolver({ defaultScope: 'manual', workingDirectory: { get: () => '/tmp/project' } });
  assert.equal(resolver.scopeForExec({ signal: new AbortController().signal }), 'manual');
  assert.deepEqual(resolver.visibleScopesForContext({}), ['', 'manual']);
});
