import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('fork: skill usage is not collected, registered, or uploaded without explicit opt-in', () => {
  const bridge = read('src/comm-bridge.js');
  const config = read('src/lib/config.js');
  const docs = read('README.md');

  assert.match(config, /skillUsage:\s*\{\s*enabled:\s*false,/);
  assert.match(bridge, /const skillUsageEnabled = config\.skillUsage\?\.enabled === true;/);
  assert.match(bridge, /const skillTurn = skillUsageEnabled\s*&&\s*isSkillUsageTurn\(skillFacts\)/);
  assert.match(bridge, /if \(skillUsageEnabled\) \{\s*tasks\.register\('skill-usage'/);
  assert.match(bridge, /if \(skillUsageEnabled\) tasks\.start\('skill-usage'\);/);
  assert.match(docs, /Off by default in this fork/);
  assert.match(docs, /`local:<dir>` skill ID/);
  assert.match(docs, /may identify a customer/);
});
