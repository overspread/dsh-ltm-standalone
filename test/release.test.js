import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { parseReleaseArguments, releaseChildEnvironment, verifyRelease, writeVerifiedArtifacts } from '../scripts/verify-release.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-ltm-package-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, 'source');
  mkdirSync(join(root, 'lib'), { recursive: true });
  const manifest = { name: '@overspread/dsh-ltm', version: '7.8.9', files: ['index.js', 'client.js', 'cli.js', 'lib/'], devDependencies: { '@deepseek-ai/dsh-tools': '0.2.3-alpha.2' } };
  writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
  for (const file of ['index.js', 'client.js', 'cli.js', 'lib/memory-model.js', 'lib/cli.js']) writeFileSync(join(root, file), '// synthetic release fixture\n');
  return { directory, root, manifest, output: join(directory, 'current') };
}

function fakeRunner(manifest, { failAt, tamperAt, extraFile, npmCli = '/synthetic/npm-cli.js' } = {}) {
  const calls = [];
  const bytes = Buffer.from('Synthetic archive for offline orchestration tests only.');
  let archive;
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    if (calls.length === failAt) return { status: 1 };
    if (calls.length === tamperAt && archive) writeFileSync(archive, 'changed after packing');
    if (args[0] === npmCli && args[1] === 'pack') {
      const temporary = args[args.indexOf('--pack-destination') + 1];
      const filename = 'synthetic-current.tgz';
      archive = join(temporary, filename);
      writeFileSync(archive, bytes);
      const files = ['index.js', 'client.js', 'cli.js', 'lib/memory-model.js', 'lib/cli.js', ...(extraFile ? [extraFile] : [])].map(path => ({ path }));
      return { status: 0, stdout: JSON.stringify([{ filename, files }]) };
    }
    if (args.at(-1) === '--version') return { status: 0, stdout: manifest.name + ' ' + manifest.version + '\n' };
    if (args.at(-1) === '--help') return { status: 0, stdout: 'Usage: node cli.js --db <path> <command>\n' };
    return { status: 0 };
  };
  return { spawn, calls, bytes, npmCli };
}

test('release arguments validate SDK, output and duplicate options before running checks', () => {
  assert.equal(parseReleaseArguments(['--sdk', '0.4.0-alpha.2']).sdk, '0.4.0-alpha.2');
  assert.deepEqual(parseReleaseArguments([]), { sdk: '0.2.3-alpha.2', keepTemp: false, outputDirectory: undefined });
  assert.deepEqual(parseReleaseArguments(['--sdk', '0.2.3-alpha.3', '--out-dir', 'new output', '--keep-temp']), { sdk: '0.2.3-alpha.3', keepTemp: true, outputDirectory: resolve('new output') });
  for (const args of [['--sdk'], ['--out-dir'], ['--sdk', 'unsupported'], ['--out-dir', '--keep-temp'], ['--sdk', '0.2.3-alpha.2', '--sdk', '0.2.3-alpha.3'], ['--keep-temp', '--keep-temp'], ['--unknown']]) assert.throws(() => parseReleaseArguments(args), /Usage:/);
});

test('release child environments exclude lifecycle allow-scripts flags without mutating the parent', () => {
  const parent = Object.freeze({ npm_config_allow_scripts: '', NPM_CONFIG_ALLOW_SCRIPTS: 'synthetic-policy', Npm_Config_Allow_Scripts: 'mixed-case-policy', npm_config_ignore_scripts: 'true', PATH: 'synthetic-path', NODE_PATH: 'inherited-module-path' });
  const before = { ...parent };
  const child = releaseChildEnvironment(parent);
  assert.deepEqual(parent, before);
  assert.equal(Object.keys(child).some(key => /^npm_config_allow_scripts$/iu.test(key)), false);
  assert.equal(child.npm_config_ignore_scripts, 'true');
  assert.equal(child.PATH, 'synthetic-path');
  assert.equal(child.NODE_PATH, '');
});

test('artifact delivery preserves verified bytes and writes a matching current checksum', t => {
  const f = fixture(t);
  const source = join(f.directory, 'verified.tgz');
  const bytes = Buffer.from('verified synthetic bytes');
  writeFileSync(source, bytes);
  const result = writeVerifiedArtifacts({ source, expectedSha256: digest(bytes), outputDirectory: f.output });
  assert.deepEqual(readdirSync(f.output).sort(), ['SHA256SUMS', 'dsh-ltm-current.tgz']);
  assert.deepEqual(readFileSync(result.archive), bytes);
  assert.equal(readFileSync(result.checksum, 'utf8'), digest(bytes) + '  dsh-ltm-current.tgz\n');
  assert.equal(result.sha256, digest(bytes));
});

test('artifact delivery refuses changed archives and existing output without changing either', t => {
  const f = fixture(t);
  const source = join(f.directory, 'verified.tgz');
  writeFileSync(source, 'current bytes');
  const before = readdirSync(f.directory).sort();
  assert.throws(() => writeVerifiedArtifacts({ source, expectedSha256: digest('other bytes'), outputDirectory: f.output }), /changed during acceptance/);
  assert.deepEqual(readdirSync(f.directory).sort(), before);
  mkdirSync(f.output);
  writeFileSync(join(f.output, 'keep.txt'), 'unrelated content');
  assert.throws(() => writeVerifiedArtifacts({ source, expectedSha256: digest('current bytes'), outputDirectory: f.output }), /refusing to overwrite/);
  assert.equal(readFileSync(join(f.output, 'keep.txt'), 'utf8'), 'unrelated content');
  assert.deepEqual(readdirSync(f.output), ['keep.txt']);
});

test('release delivers only after every stage including packed CLI metadata passes', t => {
  const f = fixture(t);
  const runner = fakeRunner(f.manifest, { npmCli: String.raw`C:\Program Files\nodejs\npm-cli.js` });
  const written = [];
  const result = verifyRelease({ root: f.root, args: ['--out-dir', f.output], spawn: runner.spawn, npmCli: runner.npmCli, write: value => written.push(value) });
  assert.equal(runner.calls.length, 10);
  assert.equal(result.ok, true);
  assert.equal(result.version, f.manifest.version);
  assert.equal(result.liveDatabaseAccessed, false);
  assert.ok(result.checks.includes('packed-cli-metadata'));
  assert.equal(result.artifact.sha256, digest(runner.bytes));
  assert.deepEqual(readFileSync(result.artifact.archive), runner.bytes);
  assert.equal(written.length, 1);
  assert.equal(JSON.parse(written[0]).ok, true);
  assert.equal(existsSync(runner.calls[0].options.cwd), false);
  for (const call of runner.calls) {
    assert.equal(call.command, process.execPath); assert.notEqual(call.options.shell, true);
    assert.equal(Object.keys(call.options.env).some(key => /^npm_config_allow_scripts$/iu.test(key)), false);
  }
  assert.equal(runner.calls[0].args[0], runner.npmCli);
});

test('release never delivers or announces success when any verification stage fails', t => {
  const f = fixture(t);
  for (const failAt of [1, 3, 5, 6, 7, 8, 9, 10]) {
    const runner = fakeRunner(f.manifest, { failAt });
    const written = [];
    assert.throws(() => verifyRelease({ root: f.root, args: ['--out-dir', f.output], spawn: runner.spawn, npmCli: runner.npmCli, write: value => written.push(value) }), /failed with status/);
    assert.equal(existsSync(f.output), false, 'artifact exists after failed stage ' + failAt);
    assert.equal(written.length, 0);
    assert.equal(existsSync(runner.calls[0].options.cwd), false);
  }
});

test('release rejects private package files and post-pack mutations before delivery', t => {
  const f = fixture(t);
  for (const options of [{ extraFile: '.env' }, { extraFile: 'private.sqlite' }, { extraFile: 'test/private.js' }, { tamperAt: 8 }]) {
    const runner = fakeRunner(f.manifest, options);
    assert.throws(() => verifyRelease({ root: f.root, args: ['--out-dir', f.output], spawn: runner.spawn, npmCli: runner.npmCli, write() {} }), /Private or development file|changed during acceptance/);
    assert.equal(existsSync(f.output), false);
  }
});

test('release defaults to verification only and refuses existing output before invoking npm', t => {
  const f = fixture(t);
  const runner = fakeRunner(f.manifest);
  const result = verifyRelease({ root: f.root, args: [], spawn: runner.spawn, npmCli: runner.npmCli, write() {} });
  assert.equal(result.artifact, undefined);
  assert.equal(existsSync(f.output), false);
  mkdirSync(f.output);
  assert.throws(() => verifyRelease({ root: f.root, args: ['--out-dir', f.output], spawn() { throw new Error('npm must not run'); }, npmCli: runner.npmCli }), /refusing to overwrite/);
});
