import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/is-main.js';

const supportedSdks = ['0.2.3-alpha.2', '0.2.3-alpha.3', '0.4.0-alpha.2'];
const usage = 'Usage: npm run verify:release -- [--sdk ' + supportedSdks.join('|') + '] [--out-dir <new-directory>] [--keep-temp]';
const rootDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function parseReleaseArguments(args, cwd = process.cwd()) {
  const options = { sdk: '0.2.3-alpha.2', keepTemp: false, outputDirectory: undefined };
  const seen = new Set();
  for (let index = 0; index < args.length; index++) {
    const option = args[index];
    if (!['--sdk', '--out-dir', '--keep-temp'].includes(option) || seen.has(option)) throw new Error(usage);
    seen.add(option);
    if (option === '--keep-temp') { options.keepTemp = true; continue; }
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(usage);
    if (option === '--sdk') options.sdk = value;
    else options.outputDirectory = resolve(cwd, value);
  }
  if (!supportedSdks.includes(options.sdk)) throw new Error(usage);
  return options;
}

function npmCliPath() {
  const candidates = [
    process.env.npm_execpath,
    join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
  ];
  const found = candidates.find(path => path && existsSync(path));
  if (!found) throw new Error('Cannot locate npm. Run this check with npm run verify:release.');
  return found;
}

/** npm lifecycle exports this CLI-only option even when empty; do not forward it into nested npm. */
export function releaseChildEnvironment(parent = process.env) {
  const environment = { ...parent, NODE_PATH: '', npm_config_audit: 'false', npm_config_fund: 'false' };
  for (const key of Object.keys(environment)) if (/^npm_config_allow_scripts$/iu.test(key)) delete environment[key];
  return environment;
}

/** Deliver exactly the bytes that passed verification, without replacing existing output. */
export function writeVerifiedArtifacts({ source, expectedSha256, outputDirectory }) {
  assert.match(expectedSha256, /^[a-f0-9]{64}$/u, 'A verified archive hash is required');
  assert.equal(lstatSync(source).isFile(), true, 'Verified archive must be a regular file');
  const bytes = readFileSync(source);
  assert.equal(sha256(bytes), expectedSha256, 'Verified archive changed during acceptance');
  const output = resolve(outputDirectory);
  if (existsSync(output)) throw new Error('Output directory already exists; refusing to overwrite it.');
  mkdirSync(dirname(output), { recursive: true });
  const staging = mkdtempSync(join(dirname(output), '.dsh-ltm-package-'));
  let delivered = false;
  try {
    writeFileSync(join(staging, 'dsh-ltm-current.tgz'), bytes, { flag: 'wx', mode: 0o644 });
    writeFileSync(join(staging, 'SHA256SUMS'), expectedSha256 + '  dsh-ltm-current.tgz\n', { flag: 'wx', mode: 0o644 });
    if (existsSync(output)) throw new Error('Output directory already exists; refusing to overwrite it.');
    renameSync(staging, output);
    delivered = true;
    return { archive: join(output, 'dsh-ltm-current.tgz'), checksum: join(output, 'SHA256SUMS'), sha256: expectedSha256 };
  } finally {
    if (!delivered) rmSync(staging, { recursive: true, force: true });
  }
}

// Clean installs and checks run in a temporary checkout, without reusing local
// node_modules or accessing a configured profile. Exported seams enable offline tests.
export function verifyRelease({ root = rootDirectory, args = process.argv.slice(2), spawn = spawnSync, npmCli, write = value => console.log(value) } = {}) {
  const options = parseReleaseArguments(args);
  if (options.outputDirectory && existsSync(options.outputDirectory)) throw new Error('Output directory already exists; refusing to overwrite it.');
  const npm = npmCli ?? npmCliPath();
  const temporary = mkdtempSync(join(tmpdir(), 'dsh-ltm-release-'));
  const checkout = join(temporary, 'checkout');
  const consumer = join(temporary, 'consumer');
  const run = (command, parameters, cwd = checkout, capture = false) => {
    const result = spawn(command, parameters, { cwd, stdio: capture ? 'pipe' : 'inherit', ...(capture ? { encoding: 'utf8' } : {}), env: releaseChildEnvironment() });
    if (result.error || result.status !== 0) throw new Error(basename(command) + ' failed with status ' + result.status);
    return result;
  };
  // Invoke npm's JavaScript entry with Node; no shell or Windows .cmd quoting is needed.
  const runNpm = (parameters, cwd = checkout, capture = false) => run(process.execPath, [npm, ...parameters], cwd, capture);
  try {
    mkdirSync(checkout); mkdirSync(consumer);
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    for (const entry of [...manifest.files, 'package.json', 'package-lock.json', 'test', 'scripts', 'evaluation']) {
      const name = entry.replace(/\/$/u, ''); const source = join(root, name);
      if (!existsSync(source)) continue;
      assert.equal(lstatSync(source).isSymbolicLink(), false, 'Release input must not be a symlink: ' + name);
      cpSync(source, join(checkout, name), { recursive: true, dereference: false });
    }
    if (options.sdk !== '0.2.3-alpha.2') {
      for (const name of Object.keys(manifest.devDependencies)) if (name.startsWith('@deepseek-ai/dsh-')) manifest.devDependencies[name] = options.sdk;
      manifest.devDependencies['@deepseek-ai/dsh-tool-registry-native'] = options.sdk;
      if (options.sdk === '0.4.0-alpha.2') {
        Object.assign(manifest.devDependencies, {
          '@deepseek-ai/dsh-session-store': options.sdk,
          '@deepseek-ai/dsh-session-data-persisted': options.sdk,
          '@deepseek-ai/cordis': '4.2.2-alpha.4',
          '@deepseek-ai/schemastery': '3.20.2-alpha.4',
          '@deepseek-ai/cosmokit': '1.10.2-alpha.4',
        });
      }
      writeFileSync(join(checkout, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
      rmSync(join(checkout, 'package-lock.json'), { force: true });
      runNpm(['install', '--ignore-scripts']);
    } else runNpm(['ci', '--ignore-scripts']);
    runNpm(['run', 'check']);
    runNpm(['test']);
    runNpm(['run', 'eval:semantic', '--', '--validate']);
    const packed = runNpm(['pack', '--json', '--pack-destination', temporary], checkout, true);
    const [pack] = JSON.parse(packed.stdout);
    assert.equal(typeof pack?.filename, 'string', 'npm pack did not return an archive');
    assert.equal(basename(pack.filename), pack.filename, 'Archive name must not contain a path');
    assert.match(pack.filename, /\.tgz$/u);
    assert.ok(Array.isArray(pack.files));
    for (const required of ['index.js', 'client.js', 'lib/memory-model.js', 'cli.js', 'lib/cli.js']) assert.ok(pack.files.some(file => file.path === required), 'Missing package entry: ' + required);
    for (const file of pack.files) assert.ok(!/(^|\/)(node_modules|test|scripts|evaluation|\.env)(\/|$)|\.(db|sqlite)(-|$)|package-lock\.json$/u.test(file.path), 'Private or development file in package: ' + file.path);
    const archive = join(temporary, pack.filename);
    const archiveHash = sha256(readFileSync(archive));
    writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'dsh-ltm-packed-check', private: true, type: 'module' }));
    runNpm(['install', '--ignore-scripts', archive], consumer);
    run(process.execPath, ['--input-type=module', '-e', 'const plugin = await import("@overspread/dsh-ltm"); if(typeof plugin.apply !== "function") throw new Error("Packed plugin entry failed"); const {MemoryStore}=await import("./node_modules/@overspread/dsh-ltm/lib/store.js"); const store=new MemoryStore("./isolated-memory.db"); store.writeMemory({text:"Synthetic packed-consumer check.",scope:"release-check"}); if(store.list().length!==1)throw new Error("Packed store failed"); store.close();'], consumer);
    run(process.execPath, ['--input-type=module', '-e', 'import {readFileSync} from "node:fs"; import {runInNewContext} from "node:vm"; let entry; runInNewContext(readFileSync(new URL(import.meta.resolve("@overspread/dsh-ltm/client")),"utf8"), {window:{__ModuleLoader__:{load(value){entry=value;}}}}); if(entry?.id!=="@overspread/dsh-ltm")throw new Error("Packed client registration failed"); const client=entry.factory(name=>{if(!["react","@deepseek-ai/dsh-client-ui-primitives/client"].includes(name))throw new Error("Unexpected client import");return {};}); if(typeof client.apply!=="function"||!client.inject.includes("configForms"))throw new Error("Packed client entry failed");'], consumer);
    const consumerCli = join(consumer, 'node_modules/@overspread/dsh-ltm/cli.js');
    assert.equal(run(process.execPath, [consumerCli, '--version'], consumer, true).stdout.trim(), manifest.name + ' ' + manifest.version, 'Packed CLI version must match the package');
    assert.match(run(process.execPath, [consumerCli, '--help'], consumer, true).stdout, /Usage:[\s\S]*--db/u);
    const artifact = options.outputDirectory ? writeVerifiedArtifacts({ source: archive, expectedSha256: archiveHash, outputDirectory: options.outputDirectory }) : undefined;
    const result = { ok: true, package: manifest.name, version: manifest.version, sdk: options.sdk, node: process.version, platform: process.platform, checks: ['clean-install', 'syntax', 'regression', 'corpus-validation', 'package-boundary', 'packed-consumer', 'packed-client-entry', 'packed-cli-metadata'], modelEvaluated: false, liveDatabaseAccessed: false, ...(artifact ? { artifact } : {}) };
    write(JSON.stringify(result));
    return result;
  } finally {
    if (options.keepTemp) write('Temporary acceptance directory: ' + temporary);
    else rmSync(temporary, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) verifyRelease();
