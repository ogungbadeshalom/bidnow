'use strict';

// Issue #78: fullName 'San Francisco' (no spaces split) was misused as
// First 'San' / Last 'Francisco'. Stored Standard Answers firstName/lastName
// are authoritative for First/Last name fields; the fullName split is only a
// fallback when the user stored nothing.

const test = require('node:test');
const assert = require('node:assert/strict');
const { mapFields } = require('../src/main/field-mapping');
const { matchStandardAnswer, standardAnswersForPrompt, STANDARD_KEYS } = require('../src/main/standard-answers');
const { defaultProfile } = require('../src/main/profile-store');

const FIELDS = [
  { id: 'first', type: 'text', label: 'First Name', placeholder: '', name: 'first_name', required: true, visible: true },
  { id: 'last', type: 'text', label: 'Last Name', placeholder: '', name: 'last_name', required: true, visible: true },
  { id: 'full', type: 'text', label: 'Full Name', placeholder: '', name: 'full_name', required: true, visible: true },
];

const PROFILE = {
  fullName: 'San Francisco',
  email: 'sf@example.com',
  standardAnswers: { firstName: 'Ada', lastName: 'Lovelace' },
};

test('stored firstName/lastName win over the fullName whitespace split (issue #78)', () => {
  const { matches } = mapFields(FIELDS, PROFILE);
  const byId = Object.fromEntries(matches.map((m) => [m.field.id, m]));
  assert.equal(byId.first.value, 'Ada', 'First Name must be the stored firstName, not "San"');
  assert.equal(byId.last.value, 'Lovelace', 'Last Name must be the stored lastName, not "Francisco"');
});

test('without stored names the split fallback still fills First/Last', () => {
  const { matches } = mapFields(FIELDS, { fullName: 'Ada Lovelace', standardAnswers: {} });
  const byId = Object.fromEntries(matches.map((m) => [m.field.id, m]));
  assert.equal(byId.first.value, 'Ada');
  assert.equal(byId.last.value, 'Lovelace');
});

test('standard-answer matcher recognizes First/Last name questions', () => {
  assert.equal(matchStandardAnswer({ label: 'First Name*', name: 'candidate_first_name' }, PROFILE)?.key, 'firstName');
  assert.equal(matchStandardAnswer({ label: 'Last Name', name: 'last_name' }, PROFILE)?.key, 'lastName');
});

test('firstName/lastName are part of the standard answer keys/UI schema', () => {
  assert.ok(STANDARD_KEYS.includes('firstName'));
  assert.ok(STANDARD_KEYS.includes('lastName'));
  assert.deepEqual(standardAnswersForPrompt(PROFILE), { firstName: 'Ada', lastName: 'Lovelace' });
});

test('default profile still validates (schema unchanged, standardAnswers holds the new keys)', () => {
  const p = defaultProfile();
  assert.equal(typeof p.fullName, 'string');
  assert.deepEqual(p.standardAnswers, {});
});
