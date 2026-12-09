'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { workModeLines, originalWorkMode } = require('../lib/fetch-posting');

test('workModeLines reads label and value on two lines or one', () => {
  assert.deepStrictEqual(workModeLines('Role ID\n216549\nWork Model\nHybrid\nDescription'), ['Work Model: Hybrid']);
  assert.deepStrictEqual(workModeLines('- Workplace type: Remote - US'), ['Workplace type: Remote - US']);
});

test('workModeLines ignores prose and labels without a work-mode value', () => {
  assert.deepStrictEqual(workModeLines('In this hybrid role, you will partner with artists.\nWork model\nSee below'), []);
});

test('originalWorkMode needs a link to another site', async () => {
  assert.strictEqual(await originalWorkMode('<html>no apply link</html>', 'https://hitmarker.net/jobs/x'), '');
  const self = '&quot;sprig:variables[url]&quot;:&quot;' + 'a'.repeat(64) + 'https:\\/\\/hitmarker.net\\/jobs\\/y&quot;';
  assert.strictEqual(await originalWorkMode(self, 'https://hitmarker.net/jobs/x'), '');
});
