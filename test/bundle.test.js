import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root=dirname(dirname(fileURLToPath(import.meta.url)));const manifest=JSON.parse(readFileSync(join(root,'package.json'),'utf8'));const patch=readFileSync(join(root,manifest.dsh.bundle.patch),'utf8');

test('bundle targets the compatibility database path and restores config defaults',()=>{
  assert.equal(manifest.name,'@overspread/dsh-ltm');assert.equal(manifest.private,true);assert.ok(patch.includes(`name: '${manifest.name}'`));assert.ok(patch.includes("dshHomePath('memory/ltm.db')"));
  for(const key of ['defaultScope','autoProjectScope','escapeSequences','promptRecentCount','promptMaxChars','promptMaxTokens','promptTokenizerPath','maxTextChars','searchLimitDefault','searchLimitMax','promptOrder','dedupeThreshold','dedupeCosineThreshold','staleAfterDays'])assert.match(patch,new RegExp('\\n\\s+'+key+':'));
});
