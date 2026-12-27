import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root=dirname(dirname(fileURLToPath(import.meta.url)));const manifest=JSON.parse(readFileSync(join(root,'package.json'),'utf8'));const patch=readFileSync(join(root,manifest.dsh.bundle.patch),'utf8');

test('bundle targets an isolated database path and restores config defaults',()=>{
  assert.equal(manifest.name,'@overspread/dsh-ltm');
  assert.notEqual(manifest.private,true);
  assert.equal(manifest.publishConfig.access,'public');
  assert.equal(manifest.publishConfig.registry,'https://registry.npmjs.org/');
  assert.ok(patch.includes(`name: '${manifest.name}'`));assert.ok(patch.includes("dshHomePath('memory/ltm-standalone.db')"));
  for(const key of ['defaultScope','autoProjectScope','escapeSequences','promptRecentCount','promptMaxChars','promptMaxTokens','promptTokenizerPath','maxTextChars','searchLimitDefault','searchLimitMax','promptOrder','dedupeThreshold','dedupeCosineThreshold','staleAfterDays'])assert.match(patch,new RegExp('\\n\\s+'+key+':'));
  assert.match(patch,/memoryMode: null/u);
  assert.match(patch,/memoryModel: null/u);
  assert.match(patch,/sessionMemoryMarkdownEnabled: true/u);
  assert.equal(manifest.exports['./client'],'./client.js');
  assert.ok(manifest.files.includes('client.js'));
  assert.equal(manifest.dsh.client.platform,'web');
  for(const name of ['@deepseek-ai/dsh-client-ui-settings','@deepseek-ai/dsh-client-ui-plugin-manager','@deepseek-ai/dsh-api-remotes','@deepseek-ai/dsh-client-ui-primitives'])assert.ok(manifest.dsh.client.inject.includes(name));
});
