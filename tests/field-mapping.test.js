'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { mapFields, detectAts, splitName } = require('../src/main/field-mapping');
const { extractFields, extractFormHtml } = require('../src/main/dom-extract');

const FIXTURES = path.join(__dirname, 'fixtures');
const PROFILE = {
  fullName: 'Ada Lovelace',
  email: 'ada@example.com',
  phone: '+1 555 010 2030',
  location: 'London, UK',
  resumePath: 'C:/resumes/ada.pdf',
  linkedinUrl: 'https://linkedin.com/in/ada',
  portfolioUrl: 'https://ada.dev',
  coverLetter: 'I love building things.',
  customAnswers: {},
};

function fixtureFields(file) {
  const html = fs.readFileSync(path.join(FIXTURES, file), 'utf8');
  return extractFields(html);
}

test('field mapping: greenhouse fixture', () => {
  const fields = fixtureFields('greenhouse-form.html');
  assert.equal(detectAts('https://boards.greenhouse.io/embed/job_app?token=x', ''), 'greenhouse');
  const { matches, customQuestions } = mapFields(fields, PROFILE);
  const byKey = Object.fromEntries(matches.map((m) => [m.field.id, m]));
  assert.equal(byKey.first_name.value, 'Ada');
  assert.equal(byKey.last_name.value, 'Lovelace');
  assert.equal(byKey.email.value, 'ada@example.com');
  assert.equal(byKey.phone.value, '+1 555 010 2030');
  assert.equal(byKey.job_location.value, 'London, UK');
  assert.equal(byKey.linkedin_url.value, 'https://linkedin.com/in/ada');
  assert.equal(byKey.website.value, 'https://ada.dev');
  assert.equal(byKey.cover_letter.value, 'I love building things.');
  // no-confident-match fields become custom questions; file input excluded
  const ids = customQuestions.map((f) => f.id);
  assert.ok(ids.includes('question_how'), 'custom question collected');
  assert.ok(!ids.includes('resume'), 'file input not in custom questions');
  assert.ok(byKey.first_name.confidence >= 0.85);
});

test('field mapping: lever fixture', () => {
  const fields = fixtureFields('lever-form.html');
  assert.equal(detectAts('https://jobs.lever.co/acme/abc-123', ''), 'lever');
  const { matches, customQuestions } = mapFields(fields, PROFILE);
  const byKey = Object.fromEntries(matches.map((m) => [m.field.id, m]));
  assert.equal(byKey.name.value, 'Ada Lovelace');
  assert.equal(byKey.email.value, 'ada@example.com');
  assert.equal(byKey.phone.value, '+1 555 010 2030');
  assert.equal(byKey['links-linkedin'].value, 'https://linkedin.com/in/ada');
  assert.equal(byKey['links-portfolio'].value, 'https://ada.dev');
  assert.equal(byKey.location.value, 'London, UK');
  assert.equal(byKey.comments.value, 'I love building things.');
  assert.ok(customQuestions.map((f) => f.id).includes('eeo-gender'));
  // required fields with no profile value are surfaced
  const required = customQuestions.filter((f) => f.required).map((f) => f.id);
  assert.deepEqual(required, []);
});

test('field mapping: ashby fixture', () => {
  const fields = fixtureFields('ashby-form.html');
  assert.equal(detectAts('https://jobs.ashbyhq.com/acme/abc', ''), 'ashby');
  assert.equal(detectAts('https://example.com/x', 'ran on Ashby'), 'ashby');
  const { matches, customQuestions } = mapFields(fields, PROFILE);
  const byKey = Object.fromEntries(matches.map((m) => [m.field.id, m]));
  assert.equal(byKey.name.value, 'Ada Lovelace');
  assert.equal(byKey.email.value, 'ada@example.com');
  assert.equal(byKey.phone.value, '+1 555 010 2030');
  assert.equal(byKey.location.value, 'London, UK');
  assert.equal(byKey.linkedin.value, 'https://linkedin.com/in/ada');
  assert.equal(byKey.portfolio.value, 'https://ada.dev');
  assert.equal(byKey.coverLetter.value, 'I love building things.');
  assert.ok(customQuestions.map((f) => f.id).includes('q-work-auth'));
});

test('mapFields: empty profile values yield custom questions, not empty fills', () => {
  const fields = fixtureFields('lever-form.html');
  const { matches, customQuestions } = mapFields(fields, { ...PROFILE, phone: '' });
  assert.ok(!matches.some((m) => m.field.id === 'phone'));
  assert.ok(customQuestions.some((f) => f.id === 'phone'));
});

test('mapFields: first/last do not steal the full-name field', () => {
  const fields = fixtureFields('lever-form.html');
  const { matches } = mapFields(fields, PROFILE);
  const nameMatch = matches.find((m) => m.field.id === 'name');
  assert.equal(nameMatch.value, 'Ada Lovelace');
});

test('mapFields: invisible fields are skipped', () => {
  const html = `<form><label for="a">Email</label><input id="a" type="email"></form>`;
  const fields = extractFields(html).map((f) => ({ ...f, visible: false }));
  const { matches } = mapFields(fields, PROFILE);
  assert.equal(matches.length, 0);
});

test('mapFields: fullName does not match labels merely ending in "name"', () => {
  const html = `
    <form>
      <label for="c">Company name</label><input id="c" type="text">
      <label for="s">School name</label><input id="s" type="text">
      <label for="r">Reference name</label><input id="r" type="text">
      <label for="f">Full name</label><input id="f" type="text">
    </form>`;
  const fields = extractFields(html).map((f) => ({ ...f, visible: true }));
  const { matches } = mapFields(fields, PROFILE);
  const byId = Object.fromEntries(matches.map((m) => [m.field.id, m]));
  assert.equal(byId.f.value, 'Ada Lovelace', 'Full name still maps to fullName');
  for (const id of ['c', 's', 'r']) {
    assert.ok(!byId[id] || byId[id].confidence < 0.5, `${id} must not map to fullName`);
  }
});

test('lastName is not matched into employer "Current/Last Company" field', () => {
  // regression for issue #41 (Ashby/Plaid)
  const fields = [
    { id: 'company', type: 'text', label: 'Current/Last Company', placeholder: '', name: 'company', required: true, visible: true },
  ];
  const { matches, customQuestions } = mapFields(fields, PROFILE);
  assert.equal(matches.length, 0, 'Current/Last Company must not match lastName');
  assert.equal(customQuestions.length, 1);
});

test('location is not matched into demographic self-identification fields', () => {
  // regression for issue #41 (Greenhouse/Chime)
  const labels = [
    'I identify my race/ethnicity as (please mark all that apply):',
    'Gender',
    'Are you a veteran?',
    'Do you have a disability?',
  ];
  for (const label of labels) {
    const fields = [{ id: 'demo', type: 'textarea', label, placeholder: '', name: '', required: false, visible: true }];
    const { matches } = mapFields(fields, PROFILE);
    assert.equal(matches.length, 0, `"${label}" must not map to any profile field`);
  }
});

test('splitName handles single-part and empty names', () => {
  assert.deepEqual(splitName('Cher'), { first: 'Cher', last: '' });
  assert.deepEqual(splitName(''), { first: '', last: '' });
  assert.deepEqual(splitName('Grace Brewster Murray Hopper'), { first: 'Grace', last: 'Hopper' });
});

test('generic detection falls back', () => {
  assert.equal(detectAts('https://careers.example.com/apply/1', ''), 'generic');
});

test('extractFormHtml returns innerHTML of first form (save for debugging)', () => {
  const html = fs.readFileSync(path.join(FIXTURES, 'lever-form.html'), 'utf8');
  const inner = extractFormHtml(html);
  assert.ok(inner.includes('name="name"'));
});

// ---- issue #96: GitHub URL fields must use the stored GitHub Standard Answer,
// never the top-level Portfolio URL ----

const GH_FIELD = {
  id: 'gh', type: 'url', label: 'GitHub URL', placeholder: 'https://github.com/you',
  name: 'github', required: false, visible: true,
};

test('issue #96: github field maps to stored standardAnswers.githubUrl, not the portfolio URL', () => {
  const profile = { ...PROFILE, portfolioUrl: 'https://mysite.dev', standardAnswers: { githubUrl: 'https://github.com/me' } };
  const { matches } = mapFields([GH_FIELD], profile);
  assert.equal(matches.length, 1, 'github field should fill from the stored GitHub answer');
  assert.equal(matches[0].value, 'https://github.com/me');
});

test('issue #96: github field is not filled with the portfolio URL when no github answer is stored', () => {
  const profile = { ...PROFILE, portfolioUrl: 'https://mysite.dev' };
  const { matches, customQuestions } = mapFields([GH_FIELD], profile);
  assert.equal(matches.length, 0, 'github field must not be filled with the portfolio URL');
  assert.deepEqual(customQuestions.map((f) => f.id), ['gh']);
});

test('issue #96: portfolio/website fields keep mapping to portfolioUrl alongside a github field', () => {
  const profile = { ...PROFILE, portfolioUrl: 'https://mysite.dev', standardAnswers: { githubUrl: 'https://github.com/me' } };
  const fields = [
    GH_FIELD,
    { id: 'pf', type: 'url', label: 'Portfolio', placeholder: '', name: 'portfolio', required: false, visible: true },
    { id: 'ws', type: 'url', label: 'Website', placeholder: '', name: 'website', required: false, visible: true },
  ];
  const { matches } = mapFields(fields, profile);
  const byId = Object.fromEntries(matches.map((m) => [m.field.id, m]));
  assert.equal(byId.gh && byId.gh.value, 'https://github.com/me');
  const pfOrWs = byId.pf || byId.ws;
  assert.ok(pfOrWs, 'a portfolio/website field still maps to portfolioUrl');
  assert.equal(pfOrWs.value, 'https://mysite.dev');
});

test('issue #96: generic unlabeled url input keeps the portfolioUrl type-hint floor', () => {
  const fields = [{ id: 'u', type: 'url', label: '', placeholder: '', name: '', required: false, visible: true }];
  const { matches } = mapFields(fields, { ...PROFILE, portfolioUrl: 'https://mysite.dev' });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].value, 'https://mysite.dev');
  assert.equal(matches[0].confidence, 0.55);
});

test('issue #96: a linkedin url input still beats the portfolioUrl type-hint floor', () => {
  const fields = [{ id: 'li', type: 'url', label: 'LinkedIn URL', placeholder: '', name: 'linkedin', required: false, visible: true }];
  const { matches } = mapFields(fields, { ...PROFILE, portfolioUrl: 'https://mysite.dev' });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].value, 'https://linkedin.com/in/ada');
});
