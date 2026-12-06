'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/**
 * Issue #33: openApplicationForm's form probe accepted a single labeled
 * email input as "the application form". Stripe careers pages (both the
 * listing and the /careers/apply page) carry exactly that — an
 * "Enter work email" talent-pool input — so the pipeline stopped at the top
 * page, never clicked "Apply now" and never entered the Greenhouse iframe.
 *
 * The fix removes the emailish shortcut: a document qualifies as an
 * application form only with >= 2 labeled inputs.
 */
test('issue 33: form probe requires >=2 labeled inputs, no emailish shortcut', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '../src/main/form-probe.js'),
    'utf8'
  );
  assert.ok(
    src.includes('named.length >= 2'),
    'probe must require at least two labeled inputs'
  );
  assert.ok(!src.includes('emailish'), 'the lone-email shortcut must be gone');
});

test('issue 33: pipeline uses the shared form probe in openApplicationForm', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '../src/main/pipeline.js'),
    'utf8'
  );
  assert.ok(
    src.includes('isApplicationFormDocument'),
    'openApplicationForm must call the shared probe'
  );
});
