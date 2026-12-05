'use strict';

/**
 * Tests for the parse-resume status message (issue #19): the shared
 * buildParseStatusMessage helper must distinguish "parser extracted N fields,
 * M skipped because already filled" from "parser found nothing". Previously
 * the renderer only counted fields written into empty inputs, so with profile
 * fields already populated it claimed "found nothing new" although the parser
 * had extracted fullName, email and phone.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildParseStatusMessage } = require('../src/shared/ipc');

const fullParse = {
  fullName: 'Ada Lovelace',
  email: 'ada@example.com',
  phone: '+1 555 0100',
  location: '',
  experienceSummary: '',
  skills: [],
};

test('nothing extracted says so, regardless of filled count', () => {
  const msg = buildParseStatusMessage({}, 0);
  assert.match(msg, /found nothing/i);
  assert.doesNotMatch(msg, /Parsed \d+ fields/);
});

test('fields extracted AND filled reports the extraction count', () => {
  const msg = buildParseStatusMessage(fullParse, 3);
  assert.match(msg, /Parsed 3 fields from resume/);
});

test('fields extracted but all skipped (already filled) still reports extraction', () => {
  // the bug: filled === 0 used to produce "found nothing new"
  const msg = buildParseStatusMessage(fullParse, 0);
  assert.match(msg, /Parsed 3 fields from resume/);
  assert.match(msg, /already filled/i);
  assert.doesNotMatch(msg, /found nothing/i);
});

test('partial skip: reports both filled and skipped', () => {
  // location empty -> filled=1; fullName/email/phone already filled -> skipped=2
  const parse = { ...fullParse, location: 'London' };
  const msg = buildParseStatusMessage(parse, 1);
  assert.match(msg, /Parsed 4 fields from resume/);
  assert.match(msg, /3 already filled/i);
});

test('skills count as extracted fields', () => {
  const msg = buildParseStatusMessage({ ...fullParse, skills: ['Math'] }, 4);
  assert.match(msg, /Parsed 4 fields from resume/);
});

test('never throws on null/undefined', () => {
  assert.doesNotThrow(() => buildParseStatusMessage(null, 0));
  assert.doesNotThrow(() => buildParseStatusMessage(undefined, 0));
});
