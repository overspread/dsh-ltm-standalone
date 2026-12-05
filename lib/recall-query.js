// These aliases improve candidate discovery only. They are not equivalence rules
// for duplicate detection, confirmation, merging or replacing an existing fact.
const ALIASES = [
  ['简体中文', '简中', 'Simplified Chinese'],
  ['繁体中文', '繁中', 'Traditional Chinese'],
  ['长期记忆', '长时记忆', 'long-term memory', 'long term memory'],
  ['自动整理记忆', '自动总结记忆', 'memory consolidation'],
  ['会话摘要', '会话总结', 'session summary'],
  ['去重', '去重复', 'deduplication', 'dedupe'],
  ['服务端口', '监听端口', 'service port', 'listening port'],
  ['只监听本机', '仅监听本机', 'loopback only', 'localhost only'],
  ['只读模式', 'read-only mode', 'read only mode'],
  ['离线运行', '离线使用', 'offline operation'],
  ['向后兼容', '向下兼容', 'backward compatibility', 'backwards compatibility'],
  ['乐观锁', '乐观并发控制', 'optimistic locking', 'optimistic concurrency control'],
  ['包管理器', 'package manager'],
  ['用户偏好', '个人偏好', 'user preference', 'personal preference'],
  ['暂停保存记忆', '暂停记忆保存', 'pause memory saving'],
  ['恢复保存记忆', '恢复记忆保存', 'resume memory saving'],
];

const MAX_INPUTS = 4;
const MAX_CHARACTERS = 200;
const MAX_VARIANTS_PER_INPUT = 2;
const MAX_TOTAL = 12;
const cjk = /[\u3400-\u9fff]/u;
const identifier = /[\p{L}\p{N}_]/u;
const count = value => Array.from(value).length;
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function occurrence(query, aliases) {
  // Prefer the longest explicit alias. In particular 去重复 must not match 去重
  // first. Latin aliases use identifier boundaries rather than ASCII-only \b.
  for (const alias of [...aliases].sort((a, b) => b.length - a.length)) {
    const pattern = new RegExp(escape(alias), 'giu');
    for (const match of query.matchAll(pattern)) {
      const before = Array.from(query.slice(0, match.index)).at(-1) ?? '';
      const after = Array.from(query.slice(match.index + match[0].length))[0] ?? '';
      if (!cjk.test(alias) && (identifier.test(before) || identifier.test(after))) continue;
      return { alias, index: match.index, length: match[0].length };
    }
  }
  return null;
}

/**
 * Return at most twelve literal lookup phrases: up to four originals, followed
 * by at most two conservative alias substitutions for each original. Originals
 * retain their spelling/case and their priority. Context, numbers, negation and
 * conditions are never removed or translated. Cross-language recall therefore
 * works best with concise concept queries, not whole-sentence translation.
 *
 * This function never examines evidence or memory records and cannot authorize
 * a write. The caller must retain its normal scope, lifecycle, validity, budget
 * and revision/evidence checks on every candidate returned by these queries.
 */
export function expandRecallQueries(phrases = []) {
  if (!Array.isArray(phrases) || phrases.length > MAX_INPUTS) throw new TypeError('Recall queries must contain at most four strings.');
  const originals = [...new Set(phrases.map(phrase => {
    if (typeof phrase !== 'string' || !phrase.trim() || count(phrase.trim()) > MAX_CHARACTERS) throw new TypeError('Each recall query must be non-empty and at most 200 characters.');
    return phrase.trim();
  }))];
  const queries = new Set(originals);
  for (const original of originals) {
    const variants = ALIASES.flatMap(aliases => {
      const match = occurrence(original, aliases);
      if (!match) return [];
      // Try an alias in the other language first; the fixed alias order breaks
      // ties. Round-robin below gives a second concept a chance before adding
      // several variants of the first concept.
      const remaining = aliases.filter(alias => alias.toLocaleLowerCase() !== match.alias.toLocaleLowerCase());
      const crossLanguage = remaining.filter(alias => cjk.test(alias) !== cjk.test(match.alias));
      const sameLanguage = remaining.filter(alias => cjk.test(alias) === cjk.test(match.alias));
      const alternatives = [];
      for (let index = 0; index < Math.max(crossLanguage.length, sameLanguage.length); index++) {
        if (crossLanguage[index]) alternatives.push(crossLanguage[index]);
        if (sameLanguage[index]) alternatives.push(sameLanguage[index]);
      }
      return [alternatives.map(alias => original.slice(0, match.index) + alias + original.slice(match.index + match.length))];
    });
    let added = 0;
    for (let round = 0; round < 3 && added < MAX_VARIANTS_PER_INPUT; round++) {
      for (const alternatives of variants) {
        const variant = alternatives[round];
        if (!variant || count(variant) > MAX_CHARACTERS || queries.has(variant)) continue;
        queries.add(variant);
        added++;
        if (added >= MAX_VARIANTS_PER_INPUT || queries.size >= MAX_TOTAL) break;
      }
    }
    if (queries.size >= MAX_TOTAL) break;
  }
  return [...queries];
}
