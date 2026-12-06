'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runLinks } = require('../src/main/pipeline');

/**
 * Reproduction for issue #23: pipeline never reaches the Greenhouse form on
 * stripe.com job links.
 *
 * Simulates the two root causes:
 *  1. The listing page (stripe.com/jobs/search?gh_jid=...) contains a small
 *     site-search <form> with one visible <input> — the old
 *     openApplicationForm treated any visible form input as "the application
 *     form is already open" and never clicked "Apply now".
 *  2. After clicking Apply, the real form (with the resume file input) lives
 *     in an iframe at job-boards.greenhouse.io/embed/job_app — the old
 *     extractLiveFields / uploadResume only looked at the top frame.
 */
function stripeLikeBrowser() {
  const events = [];
  const fills = [];
  let applied = false;

  // top frame before Apply: listing page with a site-search form (1 input)
  // top frame after Apply: careers/apply page, 2 stray inputs, NO form fields
  const searchFields = [
    { id: 'q', type: 'text', label: 'Search jobs', placeholder: 'Search', name: 'q', required: false, visible: true },
    { id: 'loc', type: 'text', label: 'Location', placeholder: '', name: 'loc', required: false, visible: true },
  ];

  // Greenhouse iframe: the real application form
  const ghFields = [
    { id: 'first_name', type: 'text', label: 'First Name', placeholder: '', name: 'first_name', required: true, visible: true },
    { id: 'last_name', type: 'text', label: 'Last Name', placeholder: '', name: 'last_name', required: true, visible: true },
    { id: 'email', type: 'email', label: 'Email', placeholder: '', name: 'email', required: true, visible: true },
    { id: 'phone', type: 'tel', label: 'Phone', placeholder: '', name: 'phone', required: true, visible: true },
  ];

  function makeFrame({ url, fields, hasFileInput, isSearch }) {
    return {
      url: () => url,
      async evaluate(fn) {
        const src = String(fn);
        if (src.includes('isApplicationFormDocument') || src.includes('named.length >= 2')) {
          // probe: does this frame contain a form that looks like an
          // application form? The top page has no labeled inputs; the
          // GH iframe form has 4 labeled fields.
          return isSearch ? false : Boolean(applied) && fields.length >= 2;
        }
        return isSearch ? (applied ? [] : searchFields) : fields;
      },
      locator(sel) {
        const self = {
          async isVisible() {
            if (isSearch && !applied && sel.startsWith('form input')) return true; // site-search input visible
            if (isSearch && !applied && /has-text\("Apply"\)/.test(sel)) return true; // Apply button visible
            if (!isSearch && applied && sel.startsWith('button[type="submit"]')) return true;
            if (!isSearch && applied && sel.startsWith('#')) return true; // form fields visible in iframe
            return false;
          },
          async count() {
            if (!isSearch && hasFileInput && sel === 'input[type="file"]') return 1;
            return 0;
          },
          async click() {
            if (isSearch && /has-text\("Apply"\)/.test(sel)) {
              applied = true;
              events.push('apply:clicked');
            }
            if (!isSearch && sel.startsWith('button[type="submit"]')) events.push('submit:clicked');
          },
          async fill(v) {
            fills.push([sel, v]);
          },
          async selectOption() {},
          async allTextContents() {
            return [];
          },
          async innerText() {
            if (!isSearch && applied && sel === 'body') return 'Thank you for your application!';
            return '';
          },
          async setInputFiles(p) {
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
  }

  const main = makeFrame({ url: () => '', fields: [], isSearch: true });
  // keep url() in sync with applied state
  main.url = () =>
    applied
      ? 'https://stripe.com/careers/apply/8346417'
      : 'https://stripe.com/jobs/search?gh_jid=8346417';
  const iframe = makeFrame({
    url: 'https://job-boards.greenhouse.io/embed/job_app?for=stripe&token=t',
    fields: ghFields,
    hasFileInput: true,
    isSearch: false,
  });

  const page = {
    setDefaultTimeout() {},
    async goto() {},
    url: () => main.url(),
    async title() {
      return 'Job at Stripe';
    },
    waitForLoadState() {
      return Promise.resolve();
    },
    mainFrame: () => main,
    frames: () => (applied ? [main, iframe] : [main]),
    locator: (sel) => main.locator(sel),
    evaluate: main.evaluate,
    async close() {},
  };
  const context = { newPage: async () => page };
  return { newContext: async () => context, close: async () => {}, __page: page, __events: events, __fills: fills };
}

test('issue 23: stripe listing page reaches the greenhouse iframe form, fills it and uploads the resume', async () => {
  const browser = stripeLikeBrowser();
  const updates = [];
  await runLinks(['https://stripe.com/jobs/search?gh_jid=8346417'], (u) => updates.push(u), {
    browser,
    profile: {
      fullName: 'Ada Lovelace',
      email: 'ada@example.com',
      phone: '+234 800 000 0000',
      resumePath: 'C:/resume.pdf',
    },
  });

  const statuses = updates.map((u) => u.status);
  assert.deepEqual(statuses, ['filling', 'submitted']);

  // must actually have clicked Apply (never stopped at the listing page)
  assert.ok(browser.__events.includes('apply:clicked'), 'must click the Apply button on the listing page');
  // resume must be uploaded into the iframe file input
  assert.ok(browser.__events.includes('resume:uploaded'), 'must upload the resume into the iframe file input');
  assert.ok(browser.__events.includes('submit:clicked'), 'must submit the application');
  // profile fields filled inside the iframe
  const filledIds = browser.__fills.map(([sel]) => sel);
  assert.ok(filledIds.some((s) => s.includes('email')), 'email field must be filled');
  assert.ok(filledIds.some((s) => s.includes('first_name')), 'first name field must be filled');
});
