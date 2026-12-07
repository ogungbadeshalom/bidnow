'use strict';

/**
 * Issue #58: APPLY_RUN with empty/garbage input must resolve with a skip
 * report instead of "finishing" a run with 0 links and no feedback; runs
 * with valid links include the report additively.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseLinksWithReport } = require('../src/main/pipeline');

test('main APPLY_RUN handler: empty input short-circuits before any run starts', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'index.js'), 'utf8');
  const handler = src.slice(src.indexOf('APPLY_RUN'), src.indexOf('function createWindow'));
  // the 0-link path returns before the runner is invoked, with the report
  assert.match(handler, /urls\.length === 0[\s\S]*?return \{ ok: true, count: 0, report \}/);
  assert.match(handler, /urls\.length === 0[\s\S]*?runLog\.write\(/);
  // report is additive on both the failure and success returns
  assert.match(handler, /ok: false, count: urls\.length, error: reason, report \}/);
  assert.match(handler, /ok: true, count: urls\.length, report \}/);
});

test('parseLinksWithReport is what the handler uses (exported from pipeline)', () => {
  assert.equal(typeof parseLinksWithReport, 'function');
  const { urls, report } = parseLinksWithReport('https://a.com/1\n\nhttps://a.com/1\njunk');
  assert.deepEqual(urls, ['https://a.com/1']);
  assert.deepEqual(report, { empty: 1, invalid: 1, duplicate: 1, totalLines: 4 });
});
