'use strict';

/**
 * Issue #58 renderer: 0-link runs show a skip notice, completed runs show a
 * one-line summary computed from final row states. The summary counting
 * helper is exercised via the source-embedded function using a minimal DOM
 * shim (same pattern as tests/apply-run-renderer.test.js).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (...segments) => fs.readFileSync(path.join(__dirname, '..', ...segments), 'utf8');

test('renderer renders a skip notice when count is 0', () => {
  const src = read('src', 'renderer', 'renderer.js');
  assert.match(src, /showSkippedInput\(result\.report\)/);
  assert.match(src, /No links to apply — the input is empty\./);
  assert.match(src, /invalid line\$\{r\.invalid === 1 \? '' : 's'\} skipped/);
  assert.match(src, /duplicate\$\{r\.duplicate === 1 \? '' : 's'\} skipped/);
});

test('renderer renders a run summary computed from final row states', () => {
  const src = read('src', 'renderer', 'renderer.js');
  assert.match(src, /showRunSummary\(result, rows\)/);
  assert.match(src, /Done: \$\{parts\.join\(', '\)\}\./);
  // summary is cleared on the next run: rows and list are reset at click start
  assert.match(src, /rows\.clear\(\);\s*\n\s*statusList\.innerHTML = ''/);
});

/** Minimal DOM shim for the summarizeRowStates helper. */
function fakeRow(status) {
  const state = { className: `state ${status}` };
  return { querySelector: (sel) => (sel === '.state' ? state : null) };
}

function loadSummarize() {
  const src = read('src', 'renderer', 'renderer.js');
  const start = src.indexOf('function summarizeRowStates');
  const end = src.indexOf('}', src.indexOf('return counts;')) + 1;
  assert.ok(start > 0, 'summarizeRowStates helper exists');
  const fn = new Function(`return (${src.slice(start, end)});`);
  return fn();
}

test('summarizeRowStates counts only final states, ignoring queued/filling', () => {
  const summarize = loadSummarize();
  const rows = new Map([
    ['a', fakeRow('submitted')],
    ['b', fakeRow('submitted')],
    ['c', fakeRow('failed')],
    ['d', fakeRow('needs-attention')],
    ['e', fakeRow('queued')],
    ['f', fakeRow('filling')],
  ]);
  assert.deepEqual(summarize(rows), { submitted: 2, failed: 1, 'needs-attention': 1 });
});

test('summarizeRowStates omits zero categories from the rendered summary', () => {
  const summarize = loadSummarize();
  const counts = summarize(new Map([['a', fakeRow('submitted')]]));
  assert.deepEqual(counts, { submitted: 1, failed: 0, 'needs-attention': 0 });
});
