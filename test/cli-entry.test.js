import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMain } from '../lib/is-main.js';

const projectDirectory = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const entries = ['cli.js', 'scripts/verify-release.mjs', 'scripts/evaluate-memory.mjs', 'scripts/benchmark-memory.mjs'];

function invoke(args) {
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 15000, shell: false, cwd: projectDirectory });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function directoryAlias(t) {
  const temporary = mkdtempSync(join(tmpdir(), 'dsh-ltm-entry-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const alias = join(temporary, 'project with spaces');
  symlinkSync(projectDirectory, alias, process.platform === 'win32' ? 'junction' : 'dir');
  return alias;
}

function checkMetadata(entry, flags = []) {
  const version = invoke([...flags, entry, '--version']);
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout, manifest.name + ' ' + manifest.version + '\n');
  const help = invoke([...flags, entry, '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage:[\s\S]*--db/u);
}

test('real CLI entry prints help and version without a database argument', () => {
  checkMetadata(join(projectDirectory, 'cli.js'));
});

test('CLI entry handles directory links with spaces and preserved symlinks', t => {
  const alias = directoryAlias(t);
  for (const flags of [[], ['--preserve-symlinks-main']]) checkMetadata(join(alias, 'cli.js'), flags);
});

test('development script entries reject invalid arguments through direct and linked paths', t => {
  const alias = directoryAlias(t);
  for (const entry of entries.slice(1)) {
    for (const [directory, flags] of [[projectDirectory, []], [alias, []], [alias, ['--preserve-symlinks-main']]]) {
      const result = invoke([...flags, join(directory, entry), '--not-a-valid-option']);
      assert.equal(result.status, 1, entry + ': ' + result.stderr);
      assert.equal(result.stdout, '', entry);
      assert.match(result.stderr, /Usage:|Semantic evaluation failed/u);
    }
  }
});

test('importing entries has no execution side effects for missing, invalid or unrelated argv paths', t => {
  const alias = directoryAlias(t);
  for (const entry of entries) {
    for (const argvEntry of [null, join(alias, 'not-present.mjs'), join(projectDirectory, 'package.json')]) {
      const source = `import assert from 'node:assert/strict';
        process.argv = [process.execPath, ${JSON.stringify(argvEntry)}, '--not-a-valid-option'];
        if (process.argv[1] === null) delete process.argv[1];
        process.exitCode = 7;
        await import(${JSON.stringify(pathToFileURL(join(projectDirectory, entry)).href)});
        assert.equal(process.exitCode, 7);
        process.exitCode = 0;`;
      const result = invoke(['--input-type=module', '--eval', source]);
      assert.equal(result.status, 0, entry + ': ' + result.stderr);
      assert.equal(result.stdout, '', entry);
    }
  }
});

test('entry identity rejects unresolvable module and process paths', () => {
  assert.equal(isMain(import.meta.url, ''), false);
  assert.equal(isMain(import.meta.url, join(projectDirectory, 'not-present.mjs')), false);
  assert.equal(isMain('data:text/javascript,export{}', join(projectDirectory, 'cli.js')), false);
});
