'use strict';

/**
 * Issue #91: the "Remove saved key" row ignores its `hidden` attribute.
 *
 * styles.css sets `label { display: flex; ... }` — an author-origin rule that
 * beats the user-agent `[hidden] { display: none }` rule in the CSS cascade,
 * so the row renders even when the renderer correctly sets `hidden = true`
 * (e.g. no API key stored). styles.css has no `[hidden]` rule of its own.
 *
 * This needs real Chromium: the author-vs-UA-origin cascade is engine
 * behavior no DOM mock, vm stub, or CSS regex test can reproduce.
 */

const test = require('node:test');
const { before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');

const INDEX_HTML = path.join(__dirname, '..', 'src', 'renderer', 'index.html');
const FILE_URL = `file:///${encodeURI(INDEX_HTML.replace(/\\/g, '/'))}`;

// Stub the preload surface (contextBridge) — plain Chromium has no `bidnow`.
function bidnowStubScript(llm) {
  return `
    window.bidnow = {
      getProfile: () => Promise.resolve({ llm: ${JSON.stringify(llm)} }),
      saveProfile: () => Promise.resolve({}),
      parseResume: () => Promise.resolve({}),
      testLlm: () => Promise.resolve({ ok: true }),
      pickResume: () => Promise.resolve(null),
      applyNow: () => Promise.resolve({ ok: true }),
      resumeApply: () => Promise.resolve(),
      cancelApply: () => Promise.resolve({ ok: true }),
      onApplyStatus: () => {},
    };
  `;
}

// `apiKeySaved: false` is the exact scenario from the issue: no key stored,
// so syncKeySavedDisplay() sets hidden = true on the remove-key row.
const BIDNOW_STUB = bidnowStubScript({ baseUrl: '', apiKey: '', model: '', apiKeySaved: false });

// One browser for the file — each test gets its own page.
let browser;
before(async () => {
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser.close().catch(() => {});
});

async function withRendererPage(fn) {
  const page = await browser.newPage();
  try {
    await page.addInitScript(BIDNOW_STUB);
    await page.goto(FILE_URL);
    // Wait for renderer.js's getProfile().then() to have run
    // syncKeySavedDisplay() — the row's hidden property must be true
    // (the JS wiring works) before we judge what the CSS did with it.
    await page.waitForFunction(
      () => document.getElementById('llm-remove-key-row').hidden === true
    );
    return await fn(page);
  } finally {
    await page.close().catch(() => {});
  }
}

test('issue #91: Remove saved key row with hidden=true must not render (no key stored)', async () => {
  const state = await withRendererPage((page) =>
    page.evaluate(() => {
      const row = document.getElementById('llm-remove-key-row');
      return { hidden: row.hidden, display: getComputedStyle(row).display };
    })
  );
  assert.equal(
    state.hidden,
    true,
    'renderer must set hidden=true when no key is stored (JS side is correct)'
  );
  assert.equal(
    state.display,
    'none',
    'a hidden=true row must not render — author rule `label { display: flex }` overrides the `hidden` attribute without a `[hidden]` CSS rule'
  );
});

test('with a saved key the Remove saved key row renders (hidden=false -> flex)', async () => {
  const page = await browser.newPage();
  try {
    await page.addInitScript(
      bidnowStubScript({ baseUrl: 'https://api.deepseek.com', apiKey: '', model: 'deepseek-v4-flash', apiKeySaved: true })
    );
    await page.goto(FILE_URL);
    // syncKeySavedDisplay() shows the row when a key is stored
    await page.waitForFunction(
      () => document.getElementById('llm-remove-key-row').hidden === false
    );
    const display = await page.evaluate(
      () => getComputedStyle(document.getElementById('llm-remove-key-row')).display
    );
    assert.equal(display, 'flex', 'with a saved key the remove row must stay visible');
  } finally {
    await page.close().catch(() => {});
  }
});

test('control: elements with hidden and no author display rule do render as none', async () => {
  const state = await withRendererPage((page) =>
    page.evaluate(() => ({
      cancelBtn: getComputedStyle(document.getElementById('cancel-run')).display,
      applyTab: getComputedStyle(document.getElementById('tab-apply')).display,
    }))
  );
  assert.equal(state.cancelBtn, 'none', '#cancel-run[hidden] hides via the UA rule (no author display rule for buttons)');
  assert.equal(state.applyTab, 'none', '#tab-apply[hidden] hides via the UA rule (no author display rule for section)');
});
