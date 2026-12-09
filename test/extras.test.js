'use strict';
// Conditional resume lines: Generate counts them as facts only when the posting asked for them.
const test = require('node:test');
const assert = require('node:assert/strict');
const ats = require('../lib/ats');

const resume = '# Test Candidate\n\n## Work Experience\n\n### Developer | 2020 - Now\n*Acme. Remote*\n- Built a web app in React used by 200 people\n';
const extras = 'When: the posting asks for AI coding\nWhere: bullets in the most recent job\n- Shipped 12 features with Claude Code agents\n';
const cv = resume + '- Shipped 12 features with Claude Code agents\n';
const kw = { role: 'Developer', required_skills: ['React', 'Claude Code'], preferred_skills: [], keywords: [] };

test('a used conditional line is backed by the facts', () => {
  const source = resume + '\n\n' + 'Conditional resume lines used in this CV:\n' + extras;
  assert.deepEqual(ats.factCheck(source, cv, kw), []);
});

test('an unused conditional line that slipped into the CV is flagged', () => {
  const flagged = ats.factCheck(resume + '\n\n', cv, kw).map(b => b.value);
  assert.ok(flagged.includes('12'), 'the number from the conditional line is flagged: ' + flagged.join(', '));
});
