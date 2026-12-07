'use strict';

// Issue #74: browser-use 1.0.9 removed the 0.x action history
// (history.action_results / model_actions — the 1.0 agent runs Python cells),
// so the sidecar's extract_filled() always returns `filled: []` on a real
// 1.x run. The pipeline must then recover what the agent filled from the
// agent's own completeness report in `notes` (the task prompt requires
// "FILLED FIELDS:" / "Unfilled required fields: none") before it is allowed
// to say "could not confirm any filled fields".

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractFilledFromReport } = require('../src/main/filled-from-report');
const { runAgentLinks } = require('../src/main/agent-pipeline');

test('parser: recovers filled fields from the agent report', () => {
  const report = [
    'FILLED FIELDS:',
    '- First Name*: "San"',
    '- Last Name*: "Francisco"',
    '- Email*: "san@example.com"',
    'Unfilled required fields: none',
  ].join('\n');
  const filled = extractFilledFromReport(report);
  assert.ok(filled.length >= 3, `expected >=3 parsed fills, got ${JSON.stringify(filled)}`);
  assert.deepEqual(filled[0], { label: 'First Name', value: 'San' });
});

test('parser: unfilled fields stay out of the recovered fills', () => {
  const report = [
    'FILLED FIELDS:',
    '- First Name*: "San"',
    'Unfilled required fields: Cover Letter, Portfolio URL',
  ].join('\n');
  const filled = extractFilledFromReport(report);
  assert.equal(filled.length, 1);
  assert.deepEqual(filled[0], { label: 'First Name', value: 'San' });
});

test('parser: no report -> nothing recovered', () => {
  assert.deepEqual(extractFilledFromReport('form fill finished'), []);
  assert.deepEqual(extractFilledFromReport(''), []);
});

test('pipeline: filled=[] but notes list filled fields -> success messaging, not "could not confirm"', async () => {
  const updates = [];
  const notes = [
    'FILLED FIELDS:',
    '- First Name*: "San"',
    '- Email*: "san@example.com"',
    'Unfilled required fields: none',
  ].join('\n');
  const runImpl = async () => ({ ok: true, filled: [], notes });
  await runAgentLinks(['https://a.com/1'], (u) => updates.push(u), { profile: {}, sidecar: { runImpl } });
  assert.equal(updates[1].status, 'needs-attention');
  assert.doesNotMatch(updates[1].reason, /could not confirm any filled fields/);
  assert.match(updates[1].reason, /filled field/i);
});

test('pipeline: filled=[] and no recoverable report -> still says could not confirm', async () => {
  const updates = [];
  const runImpl = async () => ({ ok: true, filled: [], notes: 'form fill finished' });
  await runAgentLinks(['https://a.com/1'], (u) => updates.push(u), { profile: {}, sidecar: { runImpl } });
  assert.match(updates[1].reason, /could not confirm any filled fields/);
});
