import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/is-main.js';
import { MemoryStore, SCHEMA_VERSION } from '../lib/store.js';
import { AutomaticMemoryState } from '../lib/automatic-state.js';
import { isFactCurrent, withFactValidity } from '../lib/fact-validity.js';

const NOW = '2026-12-05T00:00:00.000Z';
const TARGET = 'project:benchmark-0';
const SESSION = 'synthetic-benchmark-session';
const SOURCE_FILES = ['../lib/store.js', '../lib/automatic-state.js', '../lib/fact-validity.js'];
const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const sourceHashes = () => Object.fromEntries(SOURCE_FILES.map(file => [file.slice(3), hash(readFileSync(new URL(file, import.meta.url), 'utf8'))]));
const number = (value, name, min, max) => { const result = Number(value); if (!/^[0-9]+$/u.test(String(value)) || !Number.isSafeInteger(result) || result < min || result > max) throw new TypeError(name + ' must be ' + min + '..' + max + '.'); return result; };

export function parseBenchmarkArguments(args) {
  const options = { sizes: [1000, 10000], layouts: ['single', 'mixed'], samples: 15, writeSamples: 5, warmup: 3 };
  const seen = new Set();
  for (let index = 0; index < args.length; index++) {
    const name = args[index], value = args[++index];
    if (!['--sizes', '--layouts', '--samples', '--write-samples', '--warmup', '--out', '--compare', '--worker'].includes(name) || !value || value.startsWith('--') || seen.has(name)) throw new TypeError('Usage: node scripts/benchmark-memory.mjs [--sizes 1000,10000] [--layouts single,mixed] [--samples 15] [--write-samples 5] [--warmup 3] [--out new-report.json] [--compare earlier-report.json]');
    seen.add(name);
    if (name === '--sizes') options.sizes = [...new Set(value.split(',').map(item => number(item, 'size', 8, 100000)))];
    else if (name === '--layouts') { options.layouts = [...new Set(value.split(','))]; if (!options.layouts.length || options.layouts.some(layout => !['single', 'mixed'].includes(layout))) throw new TypeError('layouts must contain single and/or mixed.'); }
    else if (name === '--samples') options.samples = number(value, 'samples', 1, 100);
    else if (name === '--write-samples') options.writeSamples = number(value, 'write-samples', 1, 30);
    else if (name === '--warmup') options.warmup = number(value, 'warmup', 0, 10);
    else options[name.slice(2)] = value;
  }
  return options;
}

/** One transaction imports a complete synthetic history, avoiding quadratic seed writes. */
export function syntheticSnapshot(size, layout) {
  number(size, 'size', 8, 100000);
  if (!['single', 'mixed'].includes(layout)) throw new TypeError('Unknown layout.');
  const cutoffEnd = Math.min(size - 2, 242);
  const memories = Array.from({ length: size }, (_, offset) => {
    const id = offset + 1, cutoff = id <= cutoffEnd;
    const lifecycle = cutoff || id === size ? 'active' : id % 19 === 0 ? 'retired' : id % 17 === 0 ? 'superseded' : 'active';
    const updatedAt = new Date(Date.parse('2026-12-04T00:00:00.000Z') + Math.floor(id / 5) * 1000).toISOString();
    const future = cutoff ? id !== 1 : id % 11 === 0;
    const expired = !future && !cutoff && id % 13 === 0;
    const sources = withFactValidity([], future ? { validFrom: '2026-12-06T00:00:00.000Z' } : expired ? { validUntil: '2026-12-01T00:00:00.000Z' } : {});
    return {
      id, title: cutoff ? 'Applicability cutoff fixture' : '合成项目约束 ' + id,
      content: cutoff ? 'temporalcutoff anchorphrase 项目约束，只有当前适用的记录可以召回。' : 'anchorphrase 项目约束 synthetic record ' + id + ' topic' + id % 29 + ' 保留条件与例外，部署前应先核验边界。' + (id % 3 === 0 ? '较长的中文上下文，包含回滚要求与操作顺序。'.repeat(10) : '') + (id === size ? ' raremarkerspecial' : ''),
      tier: id % 5 === 0 ? 'core' : 'archive', revision: 1,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt, deletedAt: lifecycle === 'retired' ? updatedAt : null,
      tags: [id % 2 === 0 ? 'bench-even' : 'bench-odd', 'synthetic'],
      scope: cutoff || id === size || layout === 'single' ? TARGET : id % 23 === 0 ? '' : 'project:benchmark-' + id % 10,
      pinned: id % 5 === 0, lastConfirmedAt: updatedAt, lifecycle, verifiedAt: null, reviewDueAt: null, kind: 'fact', sources,
    };
  });
  const revisions = memories.map(({ id: memoryId, createdAt, updatedAt: changedAt, deletedAt, ...record }) => ({ memoryId, ...record, deleted: deletedAt !== null, changedAt }));
  return { format: 'dsh-ltm-export', formatVersion: 2, schemaVersion: SCHEMA_VERSION, exportedAt: NOW, memories, revisions, maintenanceBatches: [] };
}

function seedOperationalState(path, size) {
  let now = Date.parse('2026-12-04T23:00:00.000Z');
  const state = new AutomaticMemoryState(path, { now: () => now });
  state.setPaused({ scope: TARGET, sessionId: SESSION, level: 'project', paused: true, throughSeq: 2 });
  now += 1000; state.setPaused({ scope: TARGET, sessionId: SESSION, level: 'project', paused: false });
  const db = new DatabaseSync(path);
  try {
    db.exec('BEGIN');
    const control = db.prepare("INSERT INTO controls VALUES('project',?,0,?,NULL)");
    const window = db.prepare("INSERT INTO pause_windows VALUES(?,'project',?,?,?,?,?)");
    const receipt = db.prepare("INSERT INTO receipts VALUES(?,?,?,?,0,'create','saved',NULL,NULL,'[]','[]',?,?,NULL)");
    for (let index = 0; index < size; index++) {
      const scope = 'unrelated:' + index;
      control.run(scope, NOW);
      window.run('window:' + index, scope, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', null, -1);
      receipt.run('receipt:' + index, scope, 'unrelated-session:' + index, 'synthetic-review', NOW, NOW);
    }
    db.exec('COMMIT');
  } finally { db.close(); }
  return state;
}

const eventsFor = size => Array.from({ length: size }, (_, seq) => ({ seq, ...(seq % 7 === 0 ? {} : { at: seq < 5 ? '2026-12-04T23:00:00.500Z' : NOW }), hash: hash('synthetic-event:' + seq) }));
const allowedEvents = events => events.filter(event => event.seq > 2 && event.at === NOW);
const canonicalWrite = result => ({ written: result.written, record: result.record && Object.fromEntries(Object.entries(result.record).filter(([key]) => !['createdAt', 'updatedAt', 'lastConfirmedAt'].includes(key))), dedupeHits: result.dedupeHits });

function freshContent(seed) {
  let value = seed + 104729;
  const next = () => { value ^= value << 13; value ^= value >>> 17; value ^= value << 5; return value >>> 0; };
  return Array.from({ length: 20 }, () => Array.from({ length: 10 }, () => String.fromCharCode(97 + next() % 26)).join('')).join(' ');
}

function measure(name, operation, options, { writes = false, normalize = value => value } = {}) {
  for (let index = 0; index < options.warmup; index++) operation();
  const durations = [], signatures = [];
  let heapUsedMax = process.memoryUsage().heapUsed, rssMax = process.memoryUsage().rss;
  for (let index = 0; index < (writes ? options.writeSamples : options.samples); index++) {
    const started = performance.now(), value = operation();
    durations.push(performance.now() - started);
    signatures.push(hash(normalize(value)));
    const memory = process.memoryUsage();
    heapUsedMax = Math.max(heapUsedMax, memory.heapUsed); rssMax = Math.max(rssMax, memory.rss);
  }
  if (!writes) assert.equal(new Set(signatures).size, 1, name + ' changed across identical reads.');
  const sorted = [...durations].sort((a, b) => a - b);
  return { name, samples: durations.length, medianMs: sorted[Math.floor(sorted.length / 2)], p95Ms: sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)], minMs: sorted[0], heapUsedMax, rssMax, resultHash: hash(signatures) };
}

export function runBenchmarkFixture(size, layout, options) {
  const before = sourceHashes(), directory = mkdtempSync(join(tmpdir(), 'dsh-ltm-benchmark-'));
  let store;
  try {
    const snapshot = syntheticSnapshot(size, layout), path = join(directory, 'synthetic.sqlite');
    store = new MemoryStore(path); store.importData(snapshot);
    const state = seedOperationalState(path + '.automatic.sqlite', size);
    const visible = snapshot.memories.filter(row => row.deletedAt === null && row.lifecycle === 'active' && row.scope === TARGET && isFactCurrent(row.sources, NOW)).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id - left.id);
    const pageOptions = { scopes: [TARGET], currentOnly: true, at: NOW, limit: 50 };
    const cursorAt = index => { const row = visible[Math.max(0, Math.min(index, visible.length - 1))]; return { id: row.id, updatedAt: row.updatedAt, scope: row.scope }; };
    const middle = Math.floor(visible.length / 2), last = Math.max(0, visible.length - 6);
    const assertions = [
      ['first-page', undefined, visible.slice(0, 50)],
      ['middle-page', cursorAt(middle), visible.slice(middle + 1, middle + 51)],
      ['last-page', cursorAt(last), visible.slice(last + 1, last + 51)],
    ];
    for (const [name, cursor, expected] of assertions) {
      const page = store.listPage({ ...pageOptions, ...(cursor ? { cursor } : {}) });
      assert.deepEqual(page.records.map(row => row.id), expected.map(row => row.id), name);
      const offset = cursor ? visible.findIndex(row => row.id === cursor.id) + 1 : 0;
      assert.equal(page.hasMore, offset + 50 < visible.length, name + ' hasMore');
      if (page.hasMore) assert.deepEqual(page.nextCursor, cursorAt(offset + 49), name + ' cursor');
    }
    assert.deepEqual(store.search('temporalcutoff', 8, undefined, { scopes: [TARGET], at: NOW }).map(row => row.id), [1], 'validity filtering must precede the 200-candidate limit');
    assert.deepEqual(store.search('anchorphrase', 8, undefined, { scopes: [] }), [], 'an empty scope set must not leak records');
    assert.deepEqual(state.filterSources({ scope: TARGET, sessionId: SESSION }, eventsFor(32)), allowedEvents(eventsFor(32)));
    const metrics = [];
    metrics.push(measure('list-current-50', () => store.list({ ...pageOptions }), options));
    metrics.push(measure('list-filtered-50', () => store.list({ ...pageOptions, tags: ['bench-even'], pinned: true, stale: true, now: Date.parse(NOW) }), options));
    metrics.push(measure('page-first-50', () => store.listPage(pageOptions), options));
    metrics.push(measure('page-middle-50', () => store.listPage({ ...pageOptions, cursor: cursorAt(middle) }), options));
    metrics.push(measure('page-last-50', () => store.listPage({ ...pageOptions, cursor: cursorAt(last) }), options));
    for (const [name, query, includeNonCurrent] of [['search-phrase', 'anchorphrase', false], ['search-short-cjk', '约束', false], ['search-rare', 'raremarkerspecial', false], ['search-validity-cutoff', 'temporalcutoff', false], ['search-explicit-history', 'temporalcutoff', true]]) {
      metrics.push(measure(name, () => store.search(query, 8, undefined, { scopes: [TARGET], at: NOW, includeNonCurrent }), options));
    }
    for (const count of [1, 8, 32]) {
      const events = eventsFor(count);
      metrics.push(measure('filter-sources-' + count, () => state.filterSources({ scope: TARGET, sessionId: SESSION }, events), options));
    }
    metrics.push(measure('dedupe-existing', () => { const result = store.writeMemory({ text: snapshot.memories[0].content, scope: TARGET }); assert.equal(result.written, false); assert.ok(result.dedupeHits.some(hit => hit.record.id === 1)); return result; }, options));
    let counter = 0;
    metrics.push(measure('dedupe-new-write', () => { const result = store.writeMemory({ text: freshContent(counter++), scope: TARGET }); assert.equal(result.written, true); return result; }, options, { writes: true, normalize: canonicalWrite }));
    const after = sourceHashes(); assert.deepEqual(after, before, 'Benchmark source files changed during the run.');
    return { size, layout, fixtureHash: hash(snapshot), visibleRecords: visible.length, unrelatedStateRowsPerTable: size, metrics, resultHash: hash(metrics.map(({ name, resultHash }) => [name, resultHash])), sourceHashes: before, maxRssKiB: process.resourceUsage().maxRSS };
  } finally { store?.close(); rmSync(directory, { recursive: true, force: true }); }
}

export function compareBenchmarkReports(current, previous) {
  assert.deepEqual(current.options, previous.options, 'Use identical benchmark options for comparison.');
  return current.fixtures.map(fixture => {
    const earlier = previous.fixtures.find(value => value.size === fixture.size && value.layout === fixture.layout);
    assert.ok(earlier, 'Missing comparison fixture.');
    assert.equal(fixture.fixtureHash, earlier.fixtureHash, 'Synthetic corpus changed.');
    assert.equal(fixture.resultHash, earlier.resultHash, 'Benchmark results changed; do not accept a speedup with different semantics.');
    return { size: fixture.size, layout: fixture.layout, resultsIdentical: true, metrics: fixture.metrics.map(metric => { const prior = earlier.metrics.find(value => value.name === metric.name); return { name: metric.name, beforeMedianMs: prior.medianMs, afterMedianMs: metric.medianMs, medianSpeedup: prior.medianMs / metric.medianMs }; }) };
  });
}

async function main() {
  const options = parseBenchmarkArguments(process.argv.slice(2));
  if (options.worker) {
    const request = JSON.parse(options.worker);
    process.stdout.write(JSON.stringify(runBenchmarkFixture(request.size, request.layout, request.options)));
    return;
  }
  const reportOptions = { sizes: options.sizes, layouts: options.layouts, samples: options.samples, writeSamples: options.writeSamples, warmup: options.warmup };
  const report = { format: 'dsh-ltm-synthetic-benchmark', formatVersion: 1, node: process.version, platform: process.platform, startedAt: new Date().toISOString(), syntheticOnly: true, applicableAt: NOW, options: reportOptions, fixtures: [] };
  for (const size of options.sizes) for (const layout of options.layouts) {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--worker', JSON.stringify({ size, layout, options: reportOptions })], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    if (child.error) throw child.error;
    if (child.status !== 0) throw new Error('Synthetic benchmark worker failed: ' + child.stderr.trim());
    const fixture = JSON.parse(child.stdout); report.fixtures.push(fixture);
    process.stderr.write('Measured synthetic ' + size + ' / ' + layout + ': result ' + fixture.resultHash + '\n');
  }
  report.finishedAt = new Date().toISOString();
  if (options.compare) report.comparison = compareBenchmarkReports(report, JSON.parse(readFileSync(resolve(options.compare), 'utf8')));
  if (options.out) writeFileSync(resolve(options.out), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  process.stdout.write(JSON.stringify(options.out ? { completed: true, report: resolve(options.out), fixtures: report.fixtures.map(({ size, layout, resultHash }) => ({ size, layout, resultHash })), ...(report.comparison ? { comparison: report.comparison } : {}) } : report, null, 2) + '\n');
}

if (isMain(import.meta.url)) main().catch(error => { console.error(String(error.message ?? error)); process.exitCode = 1; });
