'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { parseResume } = require('../src/main/resume-parser');

const fixture = (name) => path.join(__dirname, 'fixtures', name);

test('parses PDF resume into name, email, phone and skills', async () => {
  const r = await parseResume(fixture('sample-resume.pdf'));
  assert.equal(r.fullName, 'Jordan A. Reyes');
  assert.equal(r.email, 'jordan.reyes@example.com');
  assert.ok(r.phone.includes('555'), `phone: ${r.phone}`);
  assert.ok(r.location.includes('San Francisco'), `location: ${r.location}`);
  assert.ok(r.skills.length >= 1, `skills: ${JSON.stringify(r.skills)}`);
  assert.ok(r.skills.includes('JavaScript'));
  assert.ok(r.experienceSummary.length > 0);
  assert.equal(r.error, undefined);
});

test('parses DOCX resume likewise', async () => {
  const r = await parseResume(fixture('sample-resume.docx'));
  assert.equal(r.fullName, 'Jordan A. Reyes');
  assert.equal(r.email, 'jordan.reyes@example.com');
  assert.ok(r.phone.includes('555'), `phone: ${r.phone}`);
  assert.ok(r.location.includes('San Francisco'));
  assert.ok(r.skills.includes('Playwright'));
  assert.ok(r.experienceSummary.length > 0);
  assert.equal(r.error, undefined);
});

test('parses plain-text resume', async () => {
  const r = await parseResume(fixture('sample-resume.txt'));
  assert.equal(r.fullName, 'Jordan A. Reyes');
  assert.equal(r.email, 'jordan.reyes@example.com');
  assert.ok(r.skills.includes('Node.js'));
});

test('corrupt PDF returns empty result with error, never throws', async () => {
  const r = await parseResume(fixture('corrupt-resume.pdf'));
  assert.deepEqual(
    { fullName: r.fullName, email: r.email, phone: r.phone, location: r.location, experienceSummary: r.experienceSummary, skills: r.skills },
    { fullName: '', email: '', phone: '', location: '', experienceSummary: '', skills: [] },
  );
  assert.ok(r.error);
});

test('empty file returns empty result', async () => {
  const r = await parseResume(fixture('empty-resume.txt'));
  assert.ok(r.error);
  assert.equal(r.skills.length, 0);
  assert.equal(r.fullName, '');
});

test('missing file returns empty result, never throws', async () => {
  const r = await parseResume(fixture('does-not-exist.pdf'));
  assert.ok(r.error);
  assert.equal(r.email, '');
});

test('missing path returns empty result', async () => {
  const r = await parseResume('');
  assert.ok(r.error);
});

test('resume resumeResume with no skills section returns empty skills', async () => {
  const r = await parseResume(fixture('no-sections-resume.txt'));
  assert.deepEqual(r.skills, []);
  assert.equal(r.email, 'jane@example.com');
});
