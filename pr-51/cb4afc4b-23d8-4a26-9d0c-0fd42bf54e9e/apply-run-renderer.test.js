'use strict';

/**
 * Renderer wiring for issue #24: when applyNow resolves with a run-level
 * failure (ok:false) or rejects outright, the renderer must render a failed
 * entry in the link-status list instead of leaving the UI silent or throwing
 * an unhandled rejection.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (...segments) => fs.readFileSync(path.join(__dirname, '..', ...segments), 'utf8');

test('renderer catches applyNow rejection and renders a failed entry', () => {
  const src = read('src', 'renderer', 'renderer.js');
  // the applyNow call is wrapped in try/catch (no bare await)
  assert.match(src, /catch\s*\((\w+)\)\s*\{[^}]*showRunFailure/s);
  // rejection path renders a failed state row
  assert.match(src, /showRunFailure/);
  // the row gets the 'failed' state class so existing CSS styles it
  assert.match(src, /className = 'state failed'/);
});

test('renderer surfaces run-level failure (ok:false) returned from main', () => {
  const src = read('src', 'renderer', 'renderer.js');
  assert.match(src, /result\.ok === false/);
  assert.match(src, /showRunFailure\(result\.error\)/);
});

test('main APPLY_RUN no longer lets runLinks rejection escape (try/catch present)', () => {
  const src = read('src', 'main', 'index.js');
  const handler = src.slice(src.indexOf('APPLY_RUN'), src.indexOf('function createWindow'));
  // the runner is chosen by mode (deterministic runLinks / AI runAgentLinks)
  assert.match(handler, /try\s*\{[\s\S]*await (runLinks|runner)[\s\S]*\}\s*catch/);
});
