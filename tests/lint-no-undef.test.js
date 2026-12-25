'use strict';

// Issue #101: `npm run lint` is the static guard against the #87/#98 defect
// class ("unanswered is not defined", "child is not defined"). These tests
// pin the repo's OWN committed eslint config so the guard cannot silently
// disappear: if no-undef stops firing or the environments drift, `npm test`
// fails alongside `npm run lint`.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Linter } = require('eslint');
const config = require('../eslint.config.js');

const linter = new Linter();

function lint(code, filename) {
  return linter.verify(code, config, { filename });
}

test('lint: an undefined identifier is reported as no-undef (the #87 defect class)', () => {
  const messages = lint('module.exports = () => unanswered;', 'src/main/example.js');
  const undef = messages.filter((m) => m.ruleId === 'no-undef');
  assert.equal(undef.length, 1);
  assert.equal(undef[0].message, "'unanswered' is not defined.");
});

test('lint: node globals (require, process, console, __dirname) pass clean', () => {
  const code = "const path = require('node:path');\nmodule.exports = () => path.join(__dirname, String(process.pid));\n";
  assert.deepEqual(lint(code, 'src/main/example.js'), []);
});

test('lint: document is a renderer global, not a main-process one', () => {
  const mainMessages = lint('module.exports = () => document.title;', 'src/main/example.js');
  assert.ok(mainMessages.some((m) => m.ruleId === 'no-undef' && m.message.includes("'document'")),
    'document must be undefined in main-process scope');
  assert.deepEqual(lint('document.title;', 'src/renderer/example.js'), []);
});

test('lint: the real #98 bug shape is caught — a closure referencing an out-of-scope let', () => {
  // Mirrors src/main/agent-sidecar.js runSidecar's default killImpl before
  // the fix: `child` is declared inside the Promise callback but referenced
  // by a closure declared outside it. Not a syntax error — only no-undef
  // sees it statically.
  const code = [
    'function outer(opts, kill, log) {',
    '  const killImpl = opts.killImpl || (() => kill(child, log));',
    '  return new Promise((resolve) => {',
    '    let child;',
    '    resolve(killImpl);',
    '  });',
    '}',
  ].join('\n');
  const undef = lint(code, 'src/main/example.js').filter((m) => m.ruleId === 'no-undef');
  assert.deepEqual(undef.map((m) => m.message), ["'child' is not defined."]);
});
