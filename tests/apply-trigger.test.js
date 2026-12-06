'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runLinks } = require('../src/main/pipeline');

/**
 * Reproduction for issue #31: on many ATS job pages (stripe.com confirmed)
 * the application form is hidden until an "Apply" / "Apply Now" button is
 * clicked. Covers two gaps in the current pipeline:
 *
 *  1. Apply triggers that carry their label only in aria-label (icon buttons
 *     with no visible text) are never found — the pipeline only matches
 *     literal button/link text via has-text("Apply").
 *  2. When an apply trigger IS clicked but no form appears afterwards, the
 *     pipeline reports the generic "no form fields found..." reason instead
 *     of the specific "clicked apply trigger but no form appeared".
 */
function applyGateBrowser({ ariaLabelOnly = false, formAppears = true } = {}) {
  const events = [];
  const fields = [
    { id: 'first_name', type: 'text', label: 'First Name', placeholder: '', name: 'first_name', required: true, visible: true },
    { id: 'email', type: 'email', label: 'Email', placeholder: '', name: 'email', required: true, visible: true },
  ];
  let applied = false;

  const main = {
    url: () => 'https://jobs.lever.co/acme/engineer',
    async evaluate(fn) {
      const src = String(fn);
      if (src.includes('isApplicationFormDocument') || src.includes('named.length >= 2')) {
        return Boolean(applied) && formAppears;
      }
      return applied && formAppears ? fields : [];
    },
    locator(sel) {
      const self = {
        async isVisible() {
          if (!applied && /has-text\("Apply"\)/.test(sel)) return true; // text Apply button
          if (!applied && sel === '[aria-label="Apply now"], [aria-label*="apply" i]') return true;
          if (applied && formAppears && sel === 'button[type="submit"]') return true;
          if (applied && formAppears && sel.startsWith('#')) return true; // form fields visible
          return false;
        },
        async count() {
          return 0;
        },
        async click() {
          if (!applied) {
            applied = true;
            events.push('apply:clicked');
          }
        },
        async fill() {},
        async selectOption() {},
        async allTextContents() {
          return [];
        },
        async innerText() {
          if (applied && formAppears) return 'Thank you for applying!';
          return '';
        },
        async setInputFiles() {
          events.push('resume:uploaded');
        },
        first() {
          return self;
        },
        locator() {
          return { async allTextContents() { return []; }, first() { return this; } };
        },
      };
      return self;
    },
  };

  const page = {
    setDefaultTimeout() {},
    async goto() {},
    url: () => main.url(),
    async title() {
      return 'Engineer at Acme';
    },
    waitForLoadState() {
      return Promise.resolve();
    },
    mainFrame: () => main,
    frames: () => [main],
    locator: (sel) => main.locator(sel),
    async close() {},
  };
  const context = { newPage: async () => page };
  return {
    newContext: async () => context,
    close: async () => {},
    __page: page,
    __events: events,
    __ariaLabelOnly: ariaLabelOnly,
    __formAppears: formAppears,
    __fields: fields,
  };
}

test('issue 31: aria-label-only "Apply now" trigger is clicked and the revealed form is filled', async () => {
  const browser = applyGateBrowser({ ariaLabelOnly: true });
  const updates = [];
  await runLinks(['https://jobs.lever.co/acme/engineer'], (u) => updates.push(u), {
    browser,
    profile: { fullName: 'Ada Lovelace', email: 'ada@example.com' },
  });

  assert.ok(browser.__events.includes('apply:clicked'), 'must click the aria-label-only apply trigger');
  assert.deepEqual(updates.map((u) => u.status), ['filling', 'submitted']);
});

test('issue 31: clicked apply trigger but no form appeared reports the specific needs-attention reason', async () => {
  const browser = applyGateBrowser({ formAppears: false });
  const updates = [];
  await runLinks(['https://jobs.lever.co/acme/engineer'], (u) => updates.push(u), {
    browser,
    profile: { email: 'ada@example.com' },
  });

  assert.ok(browser.__events.includes('apply:clicked'), 'apply trigger must have been clicked');
  const last = updates[updates.length - 1];
  assert.equal(last.status, 'needs-attention');
  assert.match(last.reason, /clicked apply trigger but no form appeared/i);
});
