'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { pickOption, pickSelectOption, isNextButton, hasStepIndicator, pickEngine, available, isOpenFormCandidate, foreignHost, pickOpener, employerSite, isPhonePrefix, nationalPart } = require('../lib/apply-pw');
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

test('collectFields groups Google Forms radios and checkboxes (role=radio/checkbox, no inputs)', () => {
  const node = (props = {}, a = {}) => ({
    getBoundingClientRect: () => ({ width: 10, height: 10 }), dataset: {}, parentElement: null, tagName: 'DIV', innerText: '',
    getAttribute: k => a[k] ?? null, closest: () => null, ...props,
  });
  const q1 = node({}, { role: 'radiogroup', 'aria-labelledby': 'h1', 'aria-required': 'true' });
  const q2 = node({}, { role: 'list', 'aria-labelledby': 'h2' });
  const opt = (box, role, label, checked) => node({ closest: () => box }, { role, 'aria-label': label, 'aria-checked': String(checked) });
  const aria = [opt(q1, 'radio', 'Yes', false), opt(q1, 'radio', 'No', true), opt(q2, 'checkbox', 'C++', true), opt(q2, 'checkbox', 'Blueprints', false)];
  const heads = { h1: { innerText: 'Are you over 18?' }, h2: { innerText: 'Skills' } };
  const doc = { querySelectorAll: s => /role=radio/.test(s) ? aria : [], getElementById: id => heads[id] || null, body: {} };
  const run = new Function('document', 'getComputedStyle', `return (${collectFields})('t')`);
  const out = run(doc, () => ({ display: 'block', visibility: 'visible' }));
  assert.deepEqual(out.map(f => [f.kind, f.label, f.options, f.checked, f.required]), [
    ['radio', 'Are you over 18?', ['Yes', 'No'], ['No'], true],
    ['checkbox', 'Skills', ['C++', 'Blueprints'], ['C++'], false],
  ]);
  assert.equal(aria[0].dataset.jhId, aria[1].dataset.jhId);
});

test('collectFields reports a phone box holding only a country code as "prefix", not "current"', () => {
  const node = (props = {}) => ({
    getBoundingClientRect: () => ({ width: 10, height: 10 }), dataset: {}, labels: [], parentElement: null,
    getAttribute() { return null; }, ...props,
  });
  const inputs = [
    node({ tagName: 'INPUT', type: 'tel', name: 'candidate.phone', value: '+49' }),
    node({ tagName: 'INPUT', type: 'text', name: 'mobile_number', value: ' 49 ' }),
    node({ tagName: 'INPUT', type: 'tel', name: 'phone', value: '+49 151 2345678' }),
    node({ tagName: 'INPUT', type: 'text', name: 'graduation_year', value: '2019' }),
    node({ tagName: 'INPUT', type: 'text', name: 'hotel', value: '12' }),
  ];
  const doc = { querySelectorAll: () => inputs, getElementById: () => null, body: {} };
  const run = new Function('document', 'getComputedStyle', `return (${collectFields})('t')`);
  const out = run(doc, () => ({ display: 'block', visibility: 'visible' }));
  assert.equal(out[0].prefix, '+49');
  assert.equal(out[0].current, undefined);
  assert.equal(inputs[0].dataset.jhPrefix, '+49');
  assert.equal(out[1].prefix, '49');
  assert.equal(out[2].prefix, undefined);
  assert.equal(out[2].current, '+49 151 2345678');
  assert.equal(out[3].current, '2019', 'a short number outside a phone field is a real value');
  assert.equal(out[4].current, '12');
});

test('isPhonePrefix / nationalPart: typing a number over the site country code', () => {
  assert.equal(isPhonePrefix('+49', '+49'), true);
  assert.equal(isPhonePrefix('+49 ', '+49'), true);
  assert.equal(isPhonePrefix('+49 151', '+49'), false);
  assert.equal(isPhonePrefix('+49', undefined), false);
  assert.equal(isPhonePrefix('+44', '+49'), false);
  assert.equal(nationalPart('+49 151 2345678', '+49'), '151 2345678');
  assert.equal(nationalPart('+55 11 91234-5678', '+49'), null);
  assert.equal(nationalPart('151 2345678', '+49'), null);
  assert.equal(nationalPart('+49', '+49'), null);
});

test('isOpenFormCandidate: opens a hidden form, never sends or signs in', () => {
  const tab = { text: 'Apply', tag: 'div', role: 'tab' };
  assert.equal(isOpenFormCandidate(tab), true);
  assert.equal(isOpenFormCandidate({ text: ' Apply now ->', tag: 'a', href: 'https://x.example/o/job/c/new' }), true);
  assert.equal(isOpenFormCandidate({ text: 'Apply for this position', tag: 'button', type: 'button', inForm: true, formHasInputs: true }), true);
  assert.equal(isOpenFormCandidate({ text: 'Apply For Position →', tag: 'a', href: 'https://forms.gle/x' }), true);
  assert.equal(isOpenFormCandidate({ text: 'Apply to the role', tag: 'button' }), true);
  assert.equal(isOpenFormCandidate({ text: 'Application', tag: 'button', inForm: false }), true);
  assert.equal(isOpenFormCandidate({ text: 'Jetzt bewerben', tag: 'a', href: '#apply' }), true);
  assert.equal(isOpenFormCandidate({ text: 'Откликнуться', tag: 'button' }), true);
  assert.equal(isOpenFormCandidate({ text: "I’m interested", tag: 'a', href: 'https://x.example/apply' }), true);
  for (const text of ['Apply with LinkedIn', 'Apply with Indeed', 'Apply with Google', 'Submit application', 'Sign in to apply', 'Apply later', 'Save', '', 'Send application']) {
    assert.equal(isOpenFormCandidate({ text, tag: 'button' }), false, text);
  }
  // A submit button, or a typeless button in a form that already has inputs, would send the application.
  assert.equal(isOpenFormCandidate({ text: 'Apply', tag: 'button', type: 'submit', inForm: true, formHasInputs: true }), false);
  assert.equal(isOpenFormCandidate({ text: 'Apply', tag: 'button', type: 'submit', inForm: false }), false);
  assert.equal(isOpenFormCandidate({ text: 'Apply', tag: 'button', type: '', inForm: true, formHasInputs: true }), false);
  assert.equal(isOpenFormCandidate({ text: 'Apply', tag: 'button', type: '', inForm: true, formHasInputs: false }), true);
  assert.equal(isOpenFormCandidate({ text: 'Apply', tag: 'button', type: '', inForm: false }), true);
  assert.equal(isOpenFormCandidate({ text: 'Apply', tag: 'a', href: 'mailto:hr@example.com' }), false);
  assert.equal(isOpenFormCandidate({ text: 'Apply', tag: 'span' }), false);
  assert.equal(isOpenFormCandidate(), false);
});

test('foreignHost: follow only the same site or a known ATS', () => {
  const page = 'https://careers.acme.example/o/job';
  assert.equal(foreignHost('https://careers.acme.example/o/job/c/new', [page]), '');
  assert.equal(foreignHost('https://www.acme.example/apply', [page]), '');
  assert.equal(foreignHost('https://acme.recruitee.com/o/job/c/new', ['https://other.example/']), '');
  assert.equal(foreignHost('https://jobs.lever.co/acme/1/apply', ['https://other.example/']), '');
  assert.equal(foreignHost('https://www.linkedin.com/jobs/view/1', [page]), 'linkedin.com');
  assert.equal(foreignHost('https://b.co.uk/x', ['https://a.co.uk/']), 'b.co.uk');
  assert.equal(foreignHost('#apply', [page]), '');
  assert.equal(foreignHost('https://forms.gle/abc', [page]), '');
  assert.equal(foreignHost('https://docs.google.com/forms/d/e/x/viewform', [page]), '');
  assert.equal(foreignHost('https://docs.google.com/document/d/x', [page]), 'docs.google.com');
  assert.equal(foreignHost('', [page]), '');
});

test('pickOpener: tab first, no foreign links, no unsafe buttons', () => {
  const page = 'https://acme.recruitee.com/o/job';
  const tab = { text: 'Apply', tag: 'a', role: 'tab', href: page + '#apply' };
  const link = { text: 'Apply now', tag: 'a', href: page + '/c/new' };
  const btn = { text: 'Apply', tag: 'button', type: 'button' };
  const li = { text: 'Apply', tag: 'a', href: 'https://www.linkedin.com/jobs/view/1' };
  const sub = { text: 'Apply', tag: 'button', type: 'submit', inForm: true, formHasInputs: true };
  assert.equal(pickOpener([btn, link, tab], page).item, tab);
  assert.equal(pickOpener([btn, link], page).item, link);
  assert.equal(pickOpener([li, btn], page).item, btn);
  assert.deepEqual(pickOpener([li, sub], page), { away: 'linkedin.com' });
  assert.equal(pickOpener([sub, { text: 'Apply with LinkedIn', tag: 'button', type: 'button' }], page), null);
  assert.equal(pickOpener([], page), null);
  // Alderon Games: the only Apply link goes to a Google Form; it is followed.
  const gform = { text: 'Apply For Position →', tag: 'a', href: 'https://forms.gle/jvathbL3EHC5SkxTA' };
  assert.equal(pickOpener([gform], 'https://alderongames.com/work-with-us/senior-unreal-engine-developer').item, gform);
});

test('employerSite: the company name in the domain', () => {
  assert.equal(employerSite('acmegamedesign.com', 'Acme Game Design'), true);
  assert.equal(employerSite('careers.acme.co.uk', 'Acme Ltd'), true);
  assert.equal(employerSite('alderongames.com', 'Alderon'), true);
  assert.equal(employerSite('linkedin.com', 'Acme Game Design'), false);
  assert.equal(employerSite('ea.com', 'EA'), false); // too short to tell
  assert.equal(employerSite('acme.com', ''), false);
});

test('pickOpener: job board to the employer site, then the hidden Apply of a careers page', () => {
  // WorkinGames: "Apply ↗" leads to the studio's careers page.
  const board = 'https://workingames.com/jobs/unreal-developer-acme-1';
  const toSite = { text: 'Apply ↗', tag: 'a', href: 'https://acmegamedesign.com/careers/' };
  const job = { company: 'Acme Game Design', title: 'Senior Unreal Developer' };
  assert.equal(pickOpener([toSite], board, job).item, toSite);
  assert.deepEqual(pickOpener([toSite], board), { away: 'acmegamedesign.com' });
  // Studio careers page: every job's dialog is closed, all Apply links go to one Google Form.
  const careers = 'https://acmegamedesign.com/careers/';
  const gf = 'https://docs.google.com/forms/d/e/1FAIpQLSc/viewform';
  const hid = (context, href = gf) => ({ text: 'Apply Now', tag: 'a', href, hidden: true, context });
  const a = hid('Senior Unreal Developer Requirements ... Apply Now'), b = hid('Game Designer ... Apply Now');
  assert.equal(pickOpener([a, b], careers, job).item, a);
  // Different links: only the one next to this job's title.
  const c = hid('Game Designer ... Apply Now', 'https://acmegamedesign.com/apply/designer');
  assert.equal(pickOpener([c, a], careers, job).item, a);
  assert.equal(pickOpener([c, hid('Artist', 'https://acmegamedesign.com/apply/artist')], careers, job), null);
  // A visible opener beats any hidden one; a hidden link to another site is never followed.
  const btn = { text: 'Apply', tag: 'button', type: 'button' };
  assert.equal(pickOpener([a, btn], careers, job).item, btn);
  assert.equal(pickOpener([hid('Senior Unreal Developer', 'https://www.linkedin.com/jobs/1')], careers, job), null);
});
