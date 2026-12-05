import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareBenchmarkReports, parseBenchmarkArguments, runBenchmarkFixture, syntheticSnapshot } from '../scripts/benchmark-memory.mjs';

test('synthetic benchmark inputs are deterministic and reject accidental large or malformed runs', () => {
  assert.deepEqual(syntheticSnapshot(24, 'mixed'), syntheticSnapshot(24, 'mixed'));
  assert.deepEqual(parseBenchmarkArguments([]).sizes, [1000, 10000]);
  for (const args of [['--sizes', '0'], ['--sizes', '100001'], ['--samples', '0'], ['--layouts', 'unknown'], ['--out'], ['--sizes', '24', '--sizes', '24']]) assert.throws(() => parseBenchmarkArguments(args));
});

test('isolated benchmarks validate pagination, applicability and pauses with reproducible result hashes', () => {
  const options = { sizes: [24], layouts: ['mixed'], samples: 1, writeSamples: 1, warmup: 0 };
  const first = runBenchmarkFixture(24, 'mixed', options);
  const second = runBenchmarkFixture(24, 'mixed', options);
  assert.equal(first.fixtureHash, second.fixtureHash);
  assert.equal(first.resultHash, second.resultHash);
  assert.equal(first.metrics.length, 15);
  const report = { options, fixtures: [first] }, same = { options, fixtures: [second] };
  assert.equal(compareBenchmarkReports(same, report)[0].resultsIdentical, true);
  const changed = structuredClone(same); changed.fixtures[0].resultHash = 'different';
  assert.throws(() => compareBenchmarkReports(changed, report), /results changed/);
});
