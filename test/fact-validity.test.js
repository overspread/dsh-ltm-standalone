import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { MemoryStore, SCHEMA_VERSION, hashContent } from '../lib/store.js';
import { factValidityOf, isFactCurrent, isFactValiditySource, normalizeFactTime, validateFactValiditySources, withFactValidity } from '../lib/fact-validity.js';

const begin = '2026-12-01T00:00:00.000Z';
const middle = '2026-12-03T00:00:00.000Z';
const end = '2026-12-05T00:00:00.000Z';
const later = '2026-12-09T00:00:00.000Z';
const source = { type: 'user_statement', ref: 'fixture:explicit-time' };
const declarations = record => record.sources.filter(isFactValiditySource);

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-ltm-validity-'));
  const path = join(directory, 'memory.db'), store = new MemoryStore(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { directory, path, store };
}

test('explicit-zone timestamps normalize to UTC and calendar rollover or ambiguous input is rejected', () => {
  assert.equal(normalizeFactTime('2026-12-03T08:00:00+08:00'), middle);
  assert.equal(normalizeFactTime('2024-02-29T00:00:00Z'), '2024-02-29T00:00:00.000Z');
  assert.equal(normalizeFactTime(null), null);
  for (const bad of ['2026-12-03', '2026-12-03T00:00:00', '2026-02-29T00:00:00Z', '2026-04-31T00:00:00Z', '2026-13-01T00:00:00Z', '2026-12-03T24:00:00Z', '2026-12-03T00:00:60Z', '2026-12-03T00:00:00+24:00', '2026-12-03T00:00:00.1234Z', 0, false, {}]) assert.throws(() => normalizeFactTime(bad), TypeError);
});

test('fact validity is a half-open interval independent of record and verification timestamps', t => {
  const { store } = fixture(t);
  const record = store.save({ text: 'Trial uses plan A.', tier: 'core', validFrom: begin, validUntil: end, reviewDueAt: middle, sources: [source] });
  assert.deepEqual(factValidityOf(record.sources), { validFrom: begin, validUntil: end });
  assert.equal(record.verifiedAt, null);
  assert.equal(record.reviewDueAt, middle);
  assert.equal(isFactCurrent(record.sources, Date.parse(begin) - 1), false);
  assert.equal(isFactCurrent(record.sources, begin), true);
  assert.equal(isFactCurrent(record.sources, Date.parse(end) - 1), true);
  assert.equal(isFactCurrent(record.sources, end), false);
  assert.equal(store.get(record.id).lifecycle, 'active');
});

test('search, current-only listing and prompt agree while management and history retain non-current facts', t => {
  const { store } = fixture(t);
  const current = store.save({ text: 'alpha currently applies.', tier: 'core', validFrom: begin, validUntil: end });
  const future = store.save({ text: 'alpha future scheduling decision.', tier: 'core', validFrom: later });
  const expired = store.save({ text: 'alpha historical migration outcome.', tier: 'core', validUntil: begin });
  assert.deepEqual(store.search('alpha', 8, undefined, { at: middle }).map(record => record.id), [current.id]);
  assert.deepEqual(store.list({ currentOnly: true, at: middle }).map(record => record.id), [current.id]);
  assert.deepEqual(store.listPage({ currentOnly: true, at: middle }).records.map(record => record.id), [current.id]);
  const prompt = store.promptResult({ at: middle });
  assert.deepEqual(prompt.includedIds, [current.id]);
  assert.deepEqual(prompt.omittedIds, [], 'Out-of-time facts are not budget omissions.');
  assert.equal(store.list().length, 3);
  assert.equal(store.search('alpha', 8, undefined, { at: middle, includeNonCurrent: true }).length, 3);
  for (const record of [future, expired]) { assert.equal(store.get(record.id).id, record.id); assert.equal(store.history(record.id).length, 1); }
});

test('partial endpoint updates inherit the other endpoint, null clears explicitly, and history preserves declarations', t => {
  const { store } = fixture(t);
  const one = store.save({ text: 'A bounded preference.', validFrom: begin, validUntil: end });
  const two = store.update(one.id, { validUntil: later }, one.revision);
  assert.deepEqual(factValidityOf(two.sources), { validFrom: begin, validUntil: later });
  const three = store.save({ id: one.id, expectedRevision: two.revision, validFrom: null });
  assert.deepEqual(factValidityOf(three.sources), { validFrom: null, validUntil: later });
  const four = store.update(one.id, { validUntil: null }, three.revision);
  assert.deepEqual(factValidityOf(four.sources), { validFrom: null, validUntil: null });
  assert.deepEqual(declarations(four).map(item => item.sequence), [1, 2, 3, 4]);
  assert.equal(store.history(one.id).at(-1).revision, 1);
  assert.deepEqual(factValidityOf(store.history(one.id).at(-1).sources), { validFrom: begin, validUntil: end });
});

test('A to B to A endpoint corrections are not erased by source de-duplication', t => {
  const { store } = fixture(t);
  let record = store.save({ text: 'Reversible scheduling preference.', validUntil: end });
  record = store.update(record.id, { validUntil: later }, record.revision);
  record = store.update(record.id, { validUntil: end }, record.revision);
  assert.equal(declarations(record).length, 3);
  assert.equal(factValidityOf(record.sources).validUntil, end);
});

test('validity corrections clear verification while preserving prior verification history', t => {
  const { store } = fixture(t);
  const record = store.save({ text: 'Verified applicable preference.', validFrom: begin });
  const verified = store.confirm(record.id, record.revision, { sources: [source] });
  assert.ok(verified.verifiedAt);
  const changed = store.update(record.id, { validUntil: end }, verified.revision);
  assert.equal(changed.verifiedAt, null);
  assert.equal(store.history(record.id)[1].verifiedAt, verified.verifiedAt);
  assert.equal(changed.lastConfirmedAt, verified.lastConfirmedAt);
});

test('reserved source declarations cannot be forged through normal write, update or confirmation paths', t => {
  const { store } = fixture(t);
  const marker = withFactValidity([], { validUntil: end })[0];
  assert.throws(() => store.save({ text: 'Forged applicability.', sources: [marker] }), /explicitly/u);
  const record = store.save({ text: 'Controlled applicability.', validUntil: end });
  const forged = { ...marker, validUntil: later };
  assert.throws(() => store.update(record.id, { sources: [forged] }, record.revision), /explicitly/u);
  assert.throws(() => store.confirm(record.id, record.revision, { sources: [marker] }), /explicitly/u);
  assert.equal(store.get(record.id).revision, 1);
});

test('invalid, ambiguous, missing or reordered reserved declarations fail closed', () => {
  const marker = withFactValidity([], { validFrom: begin, validUntil: end })[0];
  for (const bad of [
    { ...marker, version: 2 }, { ...marker, ref: 'fact-validity:v2' }, { ...marker, type: 'external' },
    { ...marker, sequence: 2 }, { ...marker, validFrom: end }, { ...marker, validUntil: null, extra: true },
    { ...marker, validUntil: '2026-12-05T00:00:00Z' }, { ...marker, validUntil: undefined },
  ]) assert.throws(() => validateFactValiditySources([bad]), TypeError);
  assert.throws(() => validateFactValiditySources([marker, marker]), TypeError);
  assert.throws(() => isFactCurrent([{ ...marker, validUntil: 'bad' }], middle), TypeError);
});

test('invalid or reversed endpoint writes and conflicting validity expansions leave the original revision unchanged', t => {
  const { store } = fixture(t);
  const record = store.save({ text: 'Same fact in distinct periods.', validFrom: begin, validUntil: end });
  store.save({ text: record.content, validFrom: end, validUntil: later });
  assert.throws(() => store.update(record.id, { validUntil: later }, record.revision), /Related active/u);
  assert.throws(() => store.update(record.id, { validUntil: begin }, record.revision), /earlier/u);
  assert.equal(store.get(record.id).revision, 1);
  assert.deepEqual(factValidityOf(store.get(record.id).sources), { validFrom: begin, validUntil: end });
});

test('same text can coexist for disjoint periods and is rejected only for overlapping periods', t => {
  const { store } = fixture(t);
  const first = store.save({ text: 'Use plan A.', validFrom: begin, validUntil: end });
  const second = store.save({ text: first.content, validFrom: end, validUntil: later });
  assert.notEqual(first.id, second.id);
  assert.equal(store.search('plan', 8, undefined, { at: middle })[0].id, first.id);
  assert.equal(store.search('plan', 8, undefined, { at: end })[0].id, second.id);
  assert.throws(() => store.save({ text: first.content, validFrom: middle, validUntil: later }), /Related active/u);
});

test('merge preserves target applicability and refuses to collapse differently timed facts', t => {
  const { store } = fixture(t);
  const a = store.save({ text: 'Merge target fact.', validFrom: begin, validUntil: end });
  const b = store.save({ text: 'Merge source fact.', validFrom: begin, validUntil: end });
  const merged = store.merge(a.id, [b.id], { text: 'Merged fact covers both participants.', expectedRevision: a.revision, expectedSourceRevisions: [{ id: b.id, revision: b.revision }] });
  assert.deepEqual(factValidityOf(merged.record.sources), { validFrom: begin, validUntil: end });
  assert.equal(declarations(merged.record).length, 1);
  const future = store.save({ text: 'Future differently timed fact.', validFrom: end });
  assert.throws(() => store.merge(a.id, [future.id], { text: 'Must not conflate periods.', expectedRevision: merged.record.revision, expectedSourceRevisions: [{ id: future.id, revision: future.revision }] }), /same fact validity interval/u);
});

test('maintenance update and split preserve inheritance and accept only explicit validity changes', t => {
  const { store } = fixture(t);
  const record = store.save({ text: 'Parent contains a preference and a constraint.', validFrom: begin, validUntil: end });
  const plan = { batchId: 'validity-split', items: [{ id: record.id, expectedRevision: record.revision, expectedContentHash: hashContent(record.content), action: 'split', facts: [{ text: 'Independent preference fact.' }, { text: 'Independent constraint fact.', validUntil: later }] }] };
  const result = store.applyMaintenance(plan);
  const [a, b] = result.items[0].createdIds.map(id => store.get(id));
  assert.deepEqual(factValidityOf(a.sources), { validFrom: begin, validUntil: end });
  assert.deepEqual(factValidityOf(b.sources), { validFrom: begin, validUntil: later });
  store.applyMaintenance({ batchId: 'validity-update', items: [{ id: a.id, expectedRevision: a.revision, expectedContentHash: hashContent(a.content), action: 'update', validFrom: null }] });
  assert.deepEqual(factValidityOf(store.get(a.id).sources), { validFrom: null, validUntil: end });
});

test('schema-3 export shape and complete applicability histories roundtrip without top-level schema changes', t => {
  const { store, directory, path } = fixture(t);
  let record = store.save({ text: 'Exported bounded fact.', validFrom: begin, validUntil: end });
  record = store.update(record.id, { validUntil: later }, record.revision);
  const exported = store.exportData();
  assert.equal(exported.schemaVersion, 3);
  assert.equal(SCHEMA_VERSION, 3);
  assert.equal(Object.hasOwn(exported.memories[0], 'validFrom'), false);
  assert.equal(Object.hasOwn(exported.revisions[0], 'validUntil'), false);
  const sql = new DatabaseSync(path, { readOnly: true });
  try { assert.equal(sql.prepare('PRAGMA user_version').get().user_version, 3); assert.equal(sql.prepare('PRAGMA table_info(memories)').all().some(column => column.name === 'valid_from'), false); } finally { sql.close(); }
  const restored = new MemoryStore(join(directory, 'restored.db'));
  try { restored.importData(exported); assert.deepEqual(restored.exportData().memories, exported.memories); assert.deepEqual(restored.exportData().revisions, exported.revisions); } finally { restored.close(); }
});

test('imports validate every reserved marker rather than trusting an external invalid flag or latest value', t => {
  const { store, directory } = fixture(t);
  store.save({ text: 'Import validation fact.', validFrom: begin, validUntil: end });
  const snapshot = store.exportData();
  snapshot.memories[0].sources[0].validUntil = 'bad';
  snapshot.revisions[0].sources[0].validUntil = 'bad';
  const restored = new MemoryStore(join(directory, 'invalid-import.db'));
  try { assert.throws(() => restored.importData(snapshot), TypeError); assert.equal(restored.list().length, 0); } finally { restored.close(); }
});

test('time filtering precedes the search candidate cap and cannot be starved by future records', t => {
  const { store } = fixture(t);
  const current = store.save({ text: 'sharedvalidphrase currently applicable fact.', tier: 'core' });
  for (let index = 0; index < 205; index++) store.writeMemory({ text: 'sharedvalidphrase future fact ' + index, validFrom: later, force: true });
  assert.deepEqual(store.search('sharedvalidphrase', 8, undefined, { at: middle }).map(record => record.id), [current.id]);
  assert.deepEqual(store.listPage({ currentOnly: true, at: middle }).records.map(record => record.id), [current.id]);
});
