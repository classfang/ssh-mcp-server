import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('MCP Registry 清单与 npm 包名称和版本一致', () => {
  const read = file => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
  const pkg = read('../package.json');
  const server = read('../server.json');
  const entry = server.packages.find(item => item.registryType === 'npm');
  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version);
  assert.equal(entry.identifier, pkg.name);
  assert.equal(entry.version, pkg.version);
});
