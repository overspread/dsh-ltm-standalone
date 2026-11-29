import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

function checkedScope(value, name) {
  if (typeof value !== 'string' || value.length > 240) throw new TypeError(name + ' must be a string of at most 240 characters.');
  return value;
}

function canonicalDirectory(directory) {
  if (typeof directory !== 'string' || !directory || !isAbsolute(directory)) throw new TypeError('working directory must be an absolute path.');
  try { return realpathSync(directory); } catch { return resolve(directory); }
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

export function gitCommonDirectory(directory, run = execFileSync) {
  const cwd = canonicalDirectory(directory);
  try {
    const output = run('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const value = String(output).trim();
    if (!value) return null;
    return canonicalDirectory(isAbsolute(value) ? value : resolve(cwd, value));
  } catch {
    return null;
  }
}

export function resolveProjectScope(directory, { run = execFileSync } = {}) {
  const cwd = canonicalDirectory(directory);
  const common = gitCommonDirectory(cwd, run);
  return common ? 'git:' + digest(common) : 'dir:' + digest(cwd);
}

export function visibleScopes(scope) {
  const value = checkedScope(scope, 'scope');
  return value === '' ? [''] : ['', value];
}

export function createScopeResolver({ defaultScope = '', autoProjectScope = true, workingDirectory, run = execFileSync } = {}) {
  const fallback = checkedScope(defaultScope, 'defaultScope');
  if (typeof autoProjectScope !== 'boolean') throw new TypeError('autoProjectScope must be a boolean.');
  const scopeFor = source => {
    if (!autoProjectScope) return fallback;
    const session = source?.agent?.session ?? source?.agent?.sessionId ?? source?.session;
    if (!session || !workingDirectory || typeof workingDirectory.get !== 'function') return fallback;
    return resolveProjectScope(workingDirectory.get(session), { run });
  };
  return {
    scopeForExec(exec) { return scopeFor(exec); },
    visibleScopesForExec(exec) { return visibleScopes(scopeFor(exec)); },
    visibleScopesForContext(context) { return visibleScopes(scopeFor(context)); },
  };
}
