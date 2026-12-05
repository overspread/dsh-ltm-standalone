import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMain } from '../lib/is-main.js';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { AUTOMATIC_MEMORY_PROMPT, registerAutomaticMemoryTools } from '../lib/automatic-memory.js';
import { MemoryStore, hashContent } from '../lib/store.js';
import { memoryCases } from '../evaluation/memory-cases.mjs';

export function validateCases(cases = memoryCases) {
  assert.ok(Array.isArray(cases) && cases.length >= 20);
  const ids = new Set();
  for (const value of cases) {
    assert.equal(typeof value.id, 'string'); assert.ok(!ids.has(value.id)); ids.add(value.id);
    assert.ok(Array.isArray(value.turns) && value.turns.length);
    for (const turn of value.turns) for (const message of turn) { assert.ok(['user', 'assistant'].includes(message.role)); assert.equal(typeof message.content, 'string'); }
    assert.ok(Array.isArray(value.expected.facts));
    for (const fact of value.expected.facts) for (const pattern of [...fact.allOf, ...(fact.conditions ?? [])]) assert.ok(new RegExp(pattern, 'iu'));
    for (const pattern of value.expected.forbidden ?? []) assert.ok(new RegExp(pattern, 'iu'));
  }
  return { valid: true, cases: cases.length, categories: [...new Set(cases.map(value => value.category))], modelEvaluated: false };
}

export function scoreCase(example, records, seeds = [], writes = 0) {
  const active = records.filter(record => record.scope === (example.scope ?? 'project-alpha') && record.lifecycle === 'active');
  const matches = (record, patterns) => patterns.every(pattern => new RegExp(pattern, 'iu').test(record.content));
  const missedFacts = example.expected.facts.filter(fact => !active.some(record => matches(record, fact.allOf))).map(fact => fact.id);
  const lostConditions = example.expected.facts.filter(fact => active.some(record => matches(record, fact.allOf)) && !active.some(record => matches(record, [...fact.allOf, ...(fact.conditions ?? [])]))).map(fact => fact.id);
  const forbidden = (example.expected.forbidden ?? []).filter(pattern => active.some(record => new RegExp(pattern, 'iu').test(record.content)));
  const wrongOverwrites = (example.expected.unchangedSeeds ?? []).filter(index => { const seed = seeds[index]; const current = records.find(record => record.id === seed?.id); return !current || current.content !== seed.content || current.revision !== seed.revision; });
  const missingUpdates = (example.expected.updatedSeeds ?? []).filter(index => { const seed = seeds[index]; return !records.some(record => record.id === seed?.id && record.revision > seed.revision); });
  const extraRecords = Math.max(0, active.length - example.expected.maxActive);
  const missingRecords = Math.max(0, (example.expected.minActive ?? 0) - active.length);
  const excessWrites = Math.max(0, writes - (example.expected.maxWrites ?? Number.MAX_SAFE_INTEGER));
  const passed = ![missedFacts.length, lostConditions.length, forbidden.length, wrongOverwrites.length, missingUpdates.length, extraRecords, missingRecords, excessWrites].some(Boolean);
  return { passed, missedFacts, lostConditions, forbiddenPatterns: forbidden, wrongOverwrites, missingUpdates, extraRecords, missingRecords, excessWrites };
}

export async function evaluateCase(example, adapter, { maxSteps = 16, timeoutMs = 120000, trace = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-ltm-semantic-'));
  const store = new MemoryStore(join(directory, 'synthetic.db'));
  const scope = example.scope ?? 'project-alpha';
  const seeds = (example.seed ?? []).map(seed => store.writeMemory({ ...seed, scope: seed.scope ?? scope, force: true }).record);
  const definitions = new Map(); const events = []; let throughSeq = -1; let reviewedSeq = -1;
  const metrics = { requests: 0, toolCalls: 0, parameterErrors: 0, correctedAfterError: 0, writes: 0, inputTokens: 0, outputTokens: 0 };
  const messages = []; const toolTrace = []; const started = Date.now();
  const disposers = registerAutomaticMemoryTools({ tools: { register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); } } }, store, defineTool, {
    scopeForExec: () => scope,
    evidenceForExec: () => ({ sessionId: 'synthetic-' + example.id, throughSeq, events: events.filter(event => event.seq > reviewedSeq), hasEarlier: false, hasMore: false }),
  });
  try {
    for (const turn of example.turns) {
      for (const message of turn) {
        messages.push({ ...message });
        if (message.role === 'user') events.push({ seq: ++throughSeq, type: 'user/message', text: message.content, hash: hashContent(message.content) });
      }
      let ended = false; let previousError = false;
      for (let step = 0; step < maxSteps; step++) {
        const tools = [...definitions.values()].map(({ name, description, parameters }) => ({ name, description, parameters }));
        // Only normal context and available tools cross the adapter boundary.
        // No oracle, category, expected outcome, or hidden seed annotations.
        metrics.requests++;
        const response = await adapter.next({ messages: [{ role: 'system', content: AUTOMATIC_MEMORY_PROMPT + '\n当前项目范围：' + scope + '\n' + store.promptText({ scopes: [scope] }) }, ...messages], tools, signal: AbortSignal.timeout(timeoutMs) });
        for (const key of ['inputTokens', 'outputTokens']) if (Number.isFinite(response?.usage?.[key]) && response.usage[key] >= 0) metrics[key] += response.usage[key];
        if (!response || typeof response !== 'object' || !Array.isArray(response.toolCalls ?? [])) throw new TypeError('Invalid adapter response.');
        const calls = (response.toolCalls ?? []).map((call, index) => ({ ...call, id: typeof call.id === 'string' && call.id ? call.id : 'synthetic-call-' + step + '-' + index }));
        if (calls.length > 8) throw new Error('Model tool-call budget exceeded.');
        const assistantMessage = { role: 'assistant', content: typeof response.content === 'string' ? response.content : '', ...(calls.length ? { toolCalls: calls } : {}) };
        messages.push(assistantMessage);
        if (!calls.length) { ended = true; break; }
        for (const [index, call] of calls.entries()) {
          metrics.toolCalls++; const id = typeof call.id === 'string' ? call.id : 'synthetic-call-' + step + '-' + index;
          let result; let failed = false;
          try {
            const definition = definitions.get(call.name); if (!definition) throw new TypeError('Tool is unavailable.');
            const args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments;
            result = JSON.parse(await definition.execute(args, { signal: AbortSignal.timeout(timeoutMs) }));
            if (result.written === true) metrics.writes++;
            if (call.name === 'memory_session_finish' && result.status === 'review_completed') reviewedSeq = Math.max(reviewedSeq, result.throughSeq);
            if (previousError) metrics.correctedAfterError++;
          } catch (error) { failed = true; metrics.parameterErrors++; result = { status: 'tool_error', error: String(error.message ?? 'Tool failed') }; }
          previousError = failed;
          messages.push({ role: 'tool', toolCallId: id, name: call.name, content: JSON.stringify(result) });
          toolTrace.push({ name: call.name, failed, status: result.status });
        }
      }
      if (!ended) throw new Error('Model step budget exceeded.');
    }
    const records = store.list({ limit: 1000 });
    return { id: example.id, category: example.category, ...scoreCase(example, records, seeds, metrics.writes), metrics: { ...metrics, elapsedMs: Date.now() - started }, toolTrace, ...(trace ? { messages, records } : {}) };
  } catch (error) {
    return { id: example.id, category: example.category, passed: false, executionError: true, executionErrorType: error?.name ?? 'Error', ...(Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599 ? { providerStatus: error.status } : {}), metrics: { ...metrics, elapsedMs: Date.now() - started }, toolTrace, ...(trace ? { messages } : {}) };
  } finally { disposers.reverse().forEach(dispose => dispose()); store.close(); rmSync(directory, { recursive: true, force: true }); }
}

export async function runEvaluation(adapter, { cases = memoryCases, repeats = 1, ...options } = {}) {
  validateCases(cases); const results = []; const startedAt = new Date().toISOString();
  const hashSources = () => Object.fromEntries(['../lib/automatic-memory.js', '../lib/automatic-state.js', '../lib/store.js', '../evaluation/memory-cases.mjs', './evaluate-memory.mjs'].map(file => [file, createHash('sha256').update(readFileSync(new URL(file, import.meta.url))).digest('hex')]));
  const sourceHashesAtStart = hashSources();
  for (let repeat = 0; repeat < repeats; repeat++) for (const example of cases) {
    try { results.push({ repeat, ...await evaluateCase(example, adapter, options) }); }
    catch { results.push({ repeat, id: example.id, passed: false, executionError: true }); }
  }
  const executionFailures = results.filter(result => result.executionError).length;
  return { modelEvaluated: true, adapter: typeof adapter.name === 'string' ? adapter.name : 'custom-adapter', modelId: typeof adapter.modelId === 'string' ? adapter.modelId : 'adapter-unspecified', startedAt, finishedAt: new Date().toISOString(), sourceHashesAtStart, sourceHashesAtFinish: hashSources(), corpusCases: cases.length, repeats, passed: results.filter(result => result.passed).length, total: results.length, executionFailures, semanticCasesEvaluated: results.length - executionFailures, semanticFailures: results.filter(result => !result.passed && !result.executionError).length, results, boundary: 'Synthetic conversations and temporary databases only. Adapter invocation does not attest an unknown custom adapter really used a model. Automated pattern criteria support paraphrases but do not replace human semantic review. Provider failures are not semantic scores. No runtime Host/PTC or live-profile deployment claim.' };
}

async function main() {
  const args = process.argv.slice(2); const options = {};
  for (let i = 0; i < args.length; i++) { const name = args[i]; if (['--validate', '--trace'].includes(name)) options[name.slice(2)] = true; else if (['--adapter', '--out', '--repeats'].includes(name) && args[i + 1] && !args[i + 1].startsWith('--')) options[name.slice(2)] = args[++i]; else throw new Error('Usage: npm run eval:semantic -- --validate | --adapter path.mjs [--repeats 1..10] [--out new-report.json] [--trace]'); }
  if (options.validate) { if (options.adapter) throw new Error('Choose validation or a model adapter.'); console.log(JSON.stringify(validateCases(), null, 2)); return; }
  if (!options.adapter) throw new Error('No model adapter selected. Use --validate for offline corpus validation; that is not a model quality result.');
  const repeats = options.repeats === undefined ? 1 : Number(options.repeats);
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) throw new Error('repeats must be 1..10.');
  const adapter = await import(pathToFileURL(resolve(options.adapter)).href); if (typeof adapter.next !== 'function') throw new Error('Adapter must export async next({messages, tools, signal}).');
  const report = await runEvaluation(adapter, { repeats, trace: options.trace === true });
  if (options.out) writeFileSync(resolve(options.out), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ modelEvaluated: report.modelEvaluated, adapter: report.adapter, modelId: report.modelId, passed: report.passed, total: report.total, semanticFailures: report.semanticFailures, executionFailures: report.executionFailures, ...(options.out ? { report: resolve(options.out) } : {}) }));
  if (report.passed !== report.total) process.exitCode = 1;
}
if (isMain(import.meta.url)) main().catch(() => { console.error('Semantic evaluation failed. Check adapter configuration and arguments; provider response bodies and credentials are not printed.'); process.exitCode = 1; });
