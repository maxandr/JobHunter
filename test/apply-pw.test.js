'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { pickOption, pickSelectOption, isNextButton, hasStepIndicator, pickEngine, available } = require('../lib/apply-pw');
const { collectFields } = require('../extension/form-scripts');

test('pickOption: exact, then starts with, then contains', () => {
  const opts = ['Canada', 'United Kingdom', 'United States of America', 'Russian Federation'];
  assert.equal(pickOption(opts, 'united states'), 2);
  assert.equal(pickOption(opts, '  CANADA '), 0);
  assert.equal(pickOption(opts, 'Federation'), 3);
  assert.equal(pickOption(['Other', 'United States'], 'United States'), 1);
  assert.equal(pickOption(['Other', 'United States of America', 'United States'], 'United States'), 2);
  assert.equal(pickOption(opts, 'Mars'), -1);
  assert.equal(pickOption(opts, ''), -1);
  assert.equal(pickOption(['a b'], 'a'), -1);
  assert.equal(pickOption([], 'x'), -1);
});

test('pickSelectOption: text, then value, then text containing the answer', () => {
  const opts = [{ text: 'Select...', value: '' }, { text: 'Yes, I am authorized', value: 'y' }, { text: 'No', value: 'n' }];
  assert.equal(pickSelectOption(opts, 'no'), 2);
  assert.equal(pickSelectOption(opts, 'Y'), 1);
  assert.equal(pickSelectOption(opts, 'authorized'), 1);
  assert.equal(pickSelectOption(opts, 'maybe'), -1);
});

test('isNextButton: steps forward, never sends', () => {
  for (const t of ['Next', ' next step ', 'Continue', 'Save and Continue', 'Save & Continue', 'Proceed', 'Далее', 'Продолжить', 'Следующий шаг']) {
    assert.equal(isNextButton(t), true, t);
  }
  for (const t of ['Submit', 'Submit application', 'Apply', 'Apply now', 'Send', 'Continue and submit', 'Отправить', 'Подать заявку', 'Back', 'Save draft', '',
    'Continue with Google', 'Continue with LinkedIn', 'Continue with Indeed', 'Continue with Apple', 'Continue as Guest', 'Continue to sign in',
    'Продолжить через Google', 'Продолжить как гость через Яндекс']) {
    assert.equal(isNextButton(t), false, t);
  }
});

test('hasStepIndicator: Next is pressed only on pages that look multi-step', () => {
  const none = { text: 'Apply for Designer Name Continue', current: 0, progressbars: 0, stepItems: 0 };
  assert.equal(hasStepIndicator(none), false);
  assert.equal(hasStepIndicator(null), false);
  assert.equal(hasStepIndicator({ ...none, text: 'Step 2 of 5 My information' }), true);
  assert.equal(hasStepIndicator({ ...none, text: 'step 1/3' }), true);
  assert.equal(hasStepIndicator({ ...none, text: 'Шаг 2 из 4' }), true);
  assert.equal(hasStepIndicator({ ...none, text: 'Next steps for you' }), false);
  assert.equal(hasStepIndicator({ ...none, current: 1 }), true);
  assert.equal(hasStepIndicator({ ...none, progressbars: 1 }), true);
  assert.equal(hasStepIndicator({ ...none, stepItems: 5 }), true);
  assert.equal(hasStepIndicator({ ...none, stepItems: 1 }), false);
});

test('engine: Playwright only when installed and not pinned to the built-in one', () => {
  assert.equal(pickEngine({ applyEngine: 'auto' }, false), 'cdp');
  assert.equal(pickEngine({}, false), 'cdp');
  assert.equal(pickEngine({ applyEngine: 'auto' }, true), 'playwright');
  assert.equal(pickEngine({ applyEngine: 'cdp' }, true), 'cdp');
  assert.equal(typeof available(), 'boolean');
});

test('collectFields marks comboboxes and reads their ready-made options', () => {
  // Minimal DOM stand-in: only what collectFields touches.
  const node = (props = {}) => ({
    getBoundingClientRect: () => ({ width: 10, height: 10 }), dataset: {}, labels: [], parentElement: null,
    getAttribute() { return null; }, ...props,
  });
  const attrs = a => ({ getAttribute: k => a[k] ?? null });
  const list = node({ querySelectorAll: () => [node({ innerText: 'Berlin' }), node({ innerText: ' Paris ' })] });
  const inputs = [
    node({ tagName: 'INPUT', type: 'text', name: 'city', value: '', ...attrs({ role: 'combobox', 'aria-controls': 'lb' }) }),
    node({ tagName: 'INPUT', type: 'text', name: 'q', value: '', ...attrs({ 'aria-autocomplete': 'list' }) }),
    node({ tagName: 'INPUT', type: 'text', name: 'plain', value: '', ...attrs({}) }),
  ];
  const doc = { querySelectorAll: () => inputs, getElementById: id => id === 'lb' ? list : null, body: {} };
  const g = { document: doc, getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) };
  const run = new Function('document', 'getComputedStyle', `return (${collectFields})('t')`);
  const out = run(g.document, g.getComputedStyle);
  assert.deepEqual(out.map(f => f.kind), ['combobox', 'combobox', 'text']);
  assert.deepEqual(out[0].options, ['Berlin', 'Paris']);
  assert.equal(out[1].options, undefined);
});
