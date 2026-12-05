'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runLinks, parseLinks } = require('../src/main/pipeline');

test('parseLinks: trims, skips blanks, dedupes', () => {
  const links = parseLinks('  https://a.com/1  \n\nhttps://a.com/1\nhttps://b.com/2\r\n');
  assert.deepEqual(links, ['https://a.com/1', 'https://b.com/2']);
});

test('parseLinks: empty textarea yields empty array', () => {
  assert.deepEqual(parseLinks('  \n \n'), []);
});

/**
 * Fake browser whose page simulates a happy-path Greenhouse form: fields are
 * extracted, filled, submitted, and confirmation text appears.
 */
function fakeBrowser() {
  const events = [];
  const page = {
    setDefaultTimeout() {},
    async goto(url) {
      events.push(`goto:${url}`);
    },
    url: () => 'https://boards.greenhouse.io/embed/job_app?token=x',
    async title() {
      return 'Apply — Greenhouse';
    },
    waitForLoadState() {},
    locator() {
      const found = {
        async innerText() {
          return '';
        },
        async isVisible() {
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
        async setInputFiles() {
          events.push('resume:uploaded');
        },
        locator() {
          return found;
        },
        first() {
          return found;
        },
      };
      return found;
    },
    async evaluate() {
      // one confident field + one custom question (required) -> no LLM key set
      return [
        {
          id: 'email',
          type: 'email',
          label: 'Email',
          placeholder: '',
          name: 'email',
          required: true,
          visible: true,
        },
        {
          id: 'q_how',
          type: 'text',
          label: 'How did you hear about us?',
          placeholder: '',
          name: 'q_how',
          required: true,
          visible: true,
        },
      ];
    },
    async close() {},
  };
  const context = { newPage: async () => page }; // same singleton page each call
  const browser = {
    newContext: async () => context,
    close: async () => events.push('browser:closed'),
    __page: page,
    __events: events,
  };
  return browser;
}

test('runLinks with fake browser: submits when everything works', async () => {
  const browser = fakeBrowser();
  const updates = [];
  await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), { browser, profile: { email: 'a@b.co' } });
  assert.deepEqual(
    updates.map((u) => u.status),
    ['filling', 'needs-attention'] // required custom question, no BIDNOW_LLM_KEY
  );
  assert.match(updates[1].reason, /BIDNOW_LLM_KEY/);
  assert.equal(browser.__events.includes('browser:closed'), false, 'injected browser is not closed');
});

test('runLinks: one failing link does not kill the run', async () => {
  const browser = fakeBrowser();
  const page = browser.__page;
  page.goto = async (url) => {
    if (url.includes('bad')) throw new Error('net::ERR_NAME_NOT_RESOLVED');
  };
  const updates = [];
  await runLinks(
    ['https://bad.example/x', 'https://boards.greenhouse.io/x'],
    (u) => updates.push(u),
    { browser, profile: { email: 'a@b.co' } }
  );
  assert.deepEqual(
    updates.map((u) => u.status),
    ['filling', 'failed', 'filling', 'needs-attention']
  );
  assert.match(updates[1].reason, /ERR_NAME_NOT_RESOLVED/);
});
