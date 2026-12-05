'use strict';

/**
 * Tests for the parsed-fields confirmation (issue #12): the shared
 * countParsedFields helper that defines "N" in "Parsed N fields from resume".
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { countParsedFields } = require('../src/shared/ipc');

const empty = { fullName: '', email: '', phone: '', location: '', experienceSummary: '', skills: [] };

test('counts 0 for an all-empty parse (empty/unreadable resume)', () => {
  assert.equal(countParsedFields(empty), 0);
});

test('counts each non-empty scalar field', () => {
  assert.equal(countParsedFields({ ...empty, fullName: 'Ada Lovelace' }), 1);
  assert.equal(countParsedFields({ ...empty, email: 'ada@example.com', phone: '+1 555 0100' }), 2);
  assert.equal(countParsedFields({ ...empty, location: 'London', experienceSummary: 'Engineer' }), 2);
});

test('counts a non-empty skills array as one field', () => {
  assert.equal(countParsedFields({ ...empty, skills: ['JavaScript', 'SQL'] }), 1);
  assert.equal(countParsedFields({ ...empty, skills: ['one'] }), 1);
  assert.equal(countParsedFields({ ...empty, skills: [] }), 0);
});

test('counts a full realistic parse: 5 scalar + skills = 6', () => {
  assert.equal(
    countParsedFields({
      fullName: 'Ada Lovelace',
      email: 'ada@example.com',
      phone: '+1 555 0100',
      location: 'London',
      experienceSummary: 'Built the first algorithm.',
      skills: ['Math', 'Writing'],
    }),
    6
  );
});

test('whitespace-only fields count as empty', () => {
  assert.equal(countParsedFields({ ...empty, fullName: '   ', email: '\t' }), 0);
});

test('never throws on null/undefined/missing fields', () => {
  assert.equal(countParsedFields(null), 0);
  assert.equal(countParsedFields(undefined), 0);
  assert.equal(countParsedFields({}), 0);
  assert.equal(countParsedFields({ skills: 'not-an-array' }), 0);
});
