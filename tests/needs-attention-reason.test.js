'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runLinks } = require('../src/main/pipeline');

/**
 * Reproduction for issue #44: the needs-attention reason for "no form fields
 * found" hides the most useful diagnostics. When the run DID detect the ATS
 * and DID click an Apply trigger, the reason must say so — plus how long the
 * form poll waited and a suggestion to retry — instead of the generic
 * "unknown page structure or the form did not load".
 */
function noFormBrowser({ url = 'https://jobs.ashbyhq.com/acme/engineer', applyClickable = true } = {}) {
  const events = [];
  let applied = false;

  const main = {
    url: () => url,
    async evaluate(fn) {
      const src = String(fn);
      if (src.includes('isApplicationFormDocument') || src.includes('named.length >= 2')) {
        return false; // never an application form -> pipeline ends at "no fields"
      }
      return [];
    },
    locator(sel) {
      const self = {
        async isVisible() {
          return !applied && applyClickable && /has-text\("Apply"\)/.test(sel);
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
          return '';
        },
        async setInputFiles() {},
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
    url: () => url,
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
    __events: events,
  };
}

test('issue 44: ATS detected + Apply clicked -> reason names the ATS, the click, the poll wait and a retry suggestion', async () => {
  const browser = noFormBrowser({ url: 'https://jobs.ashbyhq.com/acme/engineer' });
  const updates = [];
  await runLinks(['https://jobs.ashbyhq.com/acme/engineer'], (u) => updates.push(u), {
    browser,
    profile: { email: 'ada@example.com' },
  });

  assert.ok(browser.__events.includes('apply:clicked'), 'apply trigger must have been clicked');
  const last = updates[updates.length - 1];
  assert.equal(last.status, 'needs-attention');
  // must NOT be the misleading generic fallback
  assert.doesNotMatch(last.reason, /unknown page structure/i);
  // must surface the useful diagnostics
  assert.match(last.reason, /Ashby/i, 'reason must name the detected ATS');
  assert.match(last.reason, /clicked/i, 'reason must say an Apply trigger was clicked');
  assert.match(last.reason, /waited/i, 'reason must say how long the form poll waited');
  assert.match(last.reason, /retry/i, 'reason must suggest a retry');
});

test('issue 44: ATS detected, no apply click -> reason still names the ATS and suggests a retry', async () => {
  const browser = noFormBrowser({ url: 'https://jobs.lever.co/acme/engineer', applyClickable: false });
  const updates = [];
  await runLinks(['https://jobs.lever.co/acme/engineer'], (u) => updates.push(u), {
    browser,
    profile: { email: 'ada@example.com' },
  });

  const last = updates[updates.length - 1];
  assert.equal(last.status, 'needs-attention');
  assert.match(last.reason, /Lever/i, 'reason must name the detected ATS');
  // issue #43 reworded the retry suggestion to "try again" in the
  // detected-ATS no-apply-click branch — accept either phrasing.
  assert.match(last.reason, /retry|try again/i, 'reason must suggest a retry');
});
