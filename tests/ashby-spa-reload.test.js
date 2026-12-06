'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runLinks } = require('../src/main/pipeline');

/**
 * Reproduction for issue #43: jobs.ashbyhq.com is an SPA whose JS bundle
 * sits on cdn.ashbyprd.com. On a flaky network the bundle stalls and the
 * page stays on its loading spinner indefinitely. The pipeline polls only
 * ~20s and then gives up with "no form fields found on the page (unknown
 * page structure or the form did not load)" — misleading, because the ATS
 * was detected and the page structure is known; the bundle just hadn't
 * loaded. A single reload fixes it every time.
 *
 * Two gaps:
 *  1. no page.reload() retry when the ATS is detected but no form appears
 *  2. the needs-attention reason doesn't distinguish "form did not load
 *     (network/CDN issue)" from "unknown page structure"
 */

function ashbySpaBrowser({ formAfterReload = true } = {}) {
  const events = [];
  const fields = [
    { id: 'first_name', type: 'text', label: 'First Name', placeholder: '', name: 'first_name', required: true, visible: true },
    { id: 'email', type: 'email', label: 'Email', placeholder: '', name: 'email', required: true, visible: true },
  ];
  let reloaded = false;

  const main = {
    url: () => 'https://jobs.ashbyhq.com/plaid/abc',
    async evaluate(fn) {
      const src = String(fn);
      if (src.includes('isApplicationFormDocument') || src.includes('named.length >= 2')) {
        return Boolean(reloaded) && formAfterReload;
      }
      return reloaded && formAfterReload ? fields : [];
    },
    locator(sel) {
      const self = {
        async isVisible() {
          if (reloaded && formAfterReload && sel === 'button[type="submit"]') return true;
          if (reloaded && formAfterReload && sel.startsWith('#')) return true;
          return false;
        },
        async count() {
          return 0;
        },
        async click() {},
        async fill() {},
        async selectOption() {},
        async allTextContents() {
          return [];
        },
        async innerText() {
          if (reloaded && formAfterReload) return 'Thank you for applying!';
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
      return 'Software Engineer at Plaid';
    },
    async reload() {
      events.push('page:reloaded');
      reloaded = true;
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
    __formAfterReload: formAfterReload,
    __fields: fields,
  };
}

test('issue 43: ashby SPA stuck on loader — pipeline reloads the page and finds the form', async () => {
  const browser = ashbySpaBrowser({ formAfterReload: true });
  const updates = [];
  await runLinks(['https://jobs.ashbyhq.com/plaid/abc'], (u) => updates.push(u), {
    browser,
    profile: { fullName: 'Ada Lovelace', email: 'ada@example.com' },
  });

  assert.ok(browser.__events.includes('page:reloaded'), 'must reload the page when no form appears on an detected-ATS SPA');
  assert.deepEqual(updates.map((u) => u.status), ['filling', 'submitted']);
});

test('issue 43: when the form still does not load, the reason names the network/CDN issue, not "unknown page structure"', async () => {
  const browser = ashbySpaBrowser({ formAfterReload: false });
  const updates = [];
  await runLinks(['https://jobs.ashbyhq.com/plaid/abc'], (u) => updates.push(u), {
    browser,
    profile: { email: 'ada@example.com' },
  });

  const last = updates[updates.length - 1];
  assert.equal(last.status, 'needs-attention');
  assert.match(last.reason, /form did not load/i, 'must say the form did not load');
  assert.match(last.reason, /network|cdn/i, 'must hint at a possible network/CDN issue');
  assert.ok(!/unknown page structure/i.test(last.reason), 'an detected ATS with known structure must not be called "unknown page structure"');
});
