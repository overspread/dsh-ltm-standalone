/** Fact applicability is independent of recording, verification and review time. */
const TYPE = 'fact_validity';
const REF = 'fact-validity:v1';
const keys = ['type', 'ref', 'version', 'sequence', 'validFrom', 'validUntil'];
const own = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isFactValiditySource = source => own(source) && (source.type === TYPE || (typeof source.ref === 'string' && source.ref.startsWith('fact-validity:')));

/** Accept explicit-zone ISO seconds/milliseconds, reject rollover dates, store UTC. */
export function normalizeFactTime(value, name = 'fact time') {
  if (value === null) return null;
  if (typeof value !== 'string') throw new TypeError(name + ' must be null or an ISO timestamp with an explicit time zone.');
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:[.]([0-9]{1,3}))?(Z|[+-][0-9]{2}:[0-9]{2})$/u.exec(value);
  if (!match) throw new TypeError(name + ' must be null or an ISO timestamp with an explicit time zone.');
  const [, year, month, day, hour, minute, second, , zone] = match;
  const y = Number(year), m = Number(month), d = Number(day);
  const days = m === 2 ? (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31;
  if (m < 1 || m > 12 || d < 1 || d > days || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59 || (zone !== 'Z' && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4, 6)) > 59))) throw new TypeError(name + ' contains an invalid calendar date or offset.');
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new TypeError(name + ' must be a valid timestamp.');
  const canonical = new Date(timestamp).toISOString();
  if (!/^[0-9]{4}-/u.test(canonical)) throw new TypeError(name + ' is outside the supported four-digit year range.');
  return canonical;
}

function interval(from, until) {
  if (from !== null && until !== null && Date.parse(from) >= Date.parse(until)) throw new TypeError('validFrom must be earlier than validUntil; applicability uses [validFrom, validUntil).');
}

/** Validate every reserved declaration, including ones preceding the latest. */
export function validateFactValiditySources(sources) {
  if (!Array.isArray(sources)) throw new TypeError('sources must be an array.');
  let previous = 0;
  for (const source of sources) {
    if (!isFactValiditySource(source)) continue;
    if (source.type !== TYPE || source.ref !== REF || source.version !== 1 || Object.keys(source).length !== keys.length || keys.some(key => !Object.hasOwn(source, key)) || !Number.isSafeInteger(source.sequence) || source.sequence !== previous + 1) throw new TypeError('Invalid or out-of-order reserved fact validity declaration.');
    const from = normalizeFactTime(source.validFrom, 'validFrom'), until = normalizeFactTime(source.validUntil, 'validUntil');
    if (from !== source.validFrom || until !== source.validUntil) throw new TypeError('Stored fact validity timestamps must use canonical UTC milliseconds.');
    interval(from, until); previous = source.sequence;
  }
  return sources;
}

export function factValidityOf(sources = []) {
  validateFactValiditySources(sources);
  const latest = sources.filter(isFactValiditySource).at(-1);
  return { validFrom: latest?.validFrom ?? null, validUntil: latest?.validUntil ?? null };
}

/** Caller-supplied source metadata cannot create or reorder applicability. */
export function assertFactValiditySourceAdditions(sources, existing = []) {
  validateFactValiditySources(sources); validateFactValiditySources(existing);
  const known = existing.filter(isFactValiditySource).map(source => JSON.stringify(keys.map(key => source[key])));
  for (const source of sources.filter(isFactValiditySource)) if (!known.includes(JSON.stringify(keys.map(key => source[key])))) throw new TypeError('Set validFrom/validUntil explicitly instead of supplying reserved fact validity sources.');
}

export function withFactValidity(sources, { validFrom, validUntil } = {}) {
  validateFactValiditySources(sources);
  const current = factValidityOf(sources);
  const next = { validFrom: validFrom === undefined ? current.validFrom : normalizeFactTime(validFrom, 'validFrom'), validUntil: validUntil === undefined ? current.validUntil : normalizeFactTime(validUntil, 'validUntil') };
  interval(next.validFrom, next.validUntil);
  if (next.validFrom === current.validFrom && next.validUntil === current.validUntil) return [...sources];
  const previous = sources.filter(isFactValiditySource).at(-1)?.sequence ?? 0;
  if (!Number.isSafeInteger(previous + 1)) throw new TypeError('Fact validity declaration sequence exhausted.');
  return [...sources, { type: TYPE, ref: REF, version: 1, sequence: previous + 1, ...next }];
}

function instant(at) {
  if (typeof at === 'number' && Number.isFinite(at)) return at;
  if (typeof at === 'string') return Date.parse(normalizeFactTime(at, 'at'));
  throw new TypeError('at must be a finite epoch-millisecond number or an ISO timestamp with an explicit time zone.');
}

export function isFactCurrent(sources, at = Date.now()) {
  const { validFrom, validUntil } = factValidityOf(sources), time = instant(at);
  return (validFrom === null || time >= Date.parse(validFrom)) && (validUntil === null || time < Date.parse(validUntil));
}

export function factValidityOverlaps(left, right) {
  const a = factValidityOf(left), b = factValidityOf(right);
  return !((a.validUntil !== null && b.validFrom !== null && Date.parse(a.validUntil) <= Date.parse(b.validFrom)) || (b.validUntil !== null && a.validFrom !== null && Date.parse(b.validUntil) <= Date.parse(a.validFrom)));
}
