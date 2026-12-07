'use strict';

/**
 * Reproduction for issue #55: needs-attention reason says "configure an LLM"
 * even when one IS configured, and select-type custom questions are not filled
 * because the LLM is never shown the real option list.
 *
 * Root causes under test:
 * 1. pipeline.js hardcodes "(configure an LLM in Profile Data > AI, or set
 *    BIDNOW_LLM_KEY)" into the unanswered-required reason — wrong when the
 *    LLM answered other questions and fillField's select match failed.
 * 2. extractLiveFields does not extract <option> texts, so answerWithLlm
 *    cannot be prompted with the actual options for select-type questions.
 * 3. fillFrameField's select match is one-directional substring: an LLM
 *    answer "Yes" does not match option "Yes, immediately" only when the
 *    containment is reversed... — in practice answers like
 *    "United States of America" fail against option "United States".
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { runLinks } = require('../src/main/pipeline');

const EMAIL_FIELD = {
  id: 'email',
  type: 'email',
  label: 'Email',
  placeholder: '',
  name: 'email',
  required: true,
  visible: true,
};

/** A required select custom question (Greenhouse-style visa/country picker). */
const VISA_SELECT = {
  id: 'visa',
  type: 'select',
  label: 'Will you require Visa Sponsorship now, or in the future?',
  placeholder: '',
  name: 'visa',
  required: true,
  visible: true,
};

const VISA_OPTIONS = ['Select…', 'Yes, now', 'Yes, in the future', 'No, I will not require sponsorship'];

/**
 * Fake page with one auto-filled email field + one required select custom
 * question. LLM is configured via env key; the mock fetch records the prompt
 * so tests can assert the option list reached the LLM.
 */
function selectLlmBrowser({ options = VISA_OPTIONS } = {}) {
  const calls = { selectOption: [], fill: [] };
  const page = {
    setDefaultTimeout() {},
    async goto() {},
    url: () => 'https://boards.greenhouse.io/embed/job_app?token=x',
    async title() {
      return 'Apply — Greenhouse';
    },
    async waitForLoadState() {},
    locator() {
      const self = {
        async innerText() {
          return 'Your application was successfully submitted. Thank you!';
        },
        async isVisible() {
          return true; // form fields are visible so fillField can fill them
        },
        async count() {
          return 0;
        },
        async click() {},
        async fill() {
          calls.fill.push(1);
        },
        async selectOption(o) {
          calls.selectOption.push(o);
        },
        async allTextContents() {
          return [];
        },
        async setInputFiles() {},
        first() {
          return self;
        },
        locator(sub) {
          return {
            async allTextContents() {
              return sub === 'option' ? options : [];
            },
          };
        },
      };
      return self;
    },
    async evaluate() {
      return [EMAIL_FIELD, { ...VISA_SELECT, options: options }];
    },
    async close() {},
  };
  const context = { newPage: async () => page };
  return { browser: { newContext: async () => context, close: async () => {} }, calls };
}

/** Mock LLM that answers from the user message it receives. */
function mockLlm(answerFor) {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const user = body.messages.find((m) => m.role === 'user').content;
    const system = body.messages.find((m) => m.role === 'system').content;
    calls.push({ url, user, system });
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ answer: answerFor(user, system) }) } }] }),
    };
  };
  globalThis.fetch.calls = calls;
  return globalThis.fetch;
}

function withEnv(fn) {
  const prevKey = process.env.BIDNOW_LLM_KEY;
  const prevFetch = globalThis.fetch;
  process.env.BIDNOW_LLM_KEY = 'test-key';
  return Promise.resolve(fn()).finally(() => {
    if (prevKey === undefined) delete process.env.BIDNOW_LLM_KEY;
    else process.env.BIDNOW_LLM_KEY = prevKey;
    globalThis.fetch = prevFetch;
  });
}

const PROFILE = { email: 'ada@example.com', location: 'Lagos, Nigeria', llm: { apiKey: 'test-key' } };

test('issue 55: select custom question is filled when the LLM picks an option from the real list', async () => {
  await withEnv(async () => {
    const mock = mockLlm((user) => {
      assert.ok(user.includes('Will you require Visa Sponsorship'), 'question label must reach the LLM');
      return 'Yes, now';
    });
    const { browser, calls } = selectLlmBrowser();
    const updates = [];
    await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), { browser, profile: PROFILE });

    assert.equal(calls.selectOption.length, 1, 'select must be filled with the LLM-picked option');
    assert.deepEqual(calls.selectOption[0], { label: 'Yes, now' });
    assert.equal(updates[updates.length - 1].status, 'submitted');
  });
});

test('issue 55: the LLM prompt for a select question contains the actual option list', async () => {
  await withEnv(async () => {
    const mock = mockLlm(() => 'Yes, now');
    const { browser } = selectLlmBrowser();
    const updates = [];
    await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), { browser, profile: PROFILE });

    assert.ok(mock.calls.length >= 1, 'LLM must be called');
    const { system, user } = mock.calls[0];
    const prompt = system + '\n' + user;
    for (const opt of VISA_OPTIONS) {
      assert.ok(prompt.includes(opt), `prompt must list option "${opt}" so the LLM can pick exactly one`);
    }
  });
});

test('issue 55: LLM answer not matching any option -> needs-attention with the real reason (not "configure an LLM")', async () => {
  await withEnv(async () => {
    mockLlm(() => 'I would need sponsorship'); // no option contains this
    const { browser } = selectLlmBrowser();
    const updates = [];
    await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), { browser, profile: PROFILE });

    const last = updates[updates.length - 1];
    assert.equal(last.status, 'needs-attention');
    assert.doesNotMatch(last.reason, /configure an LLM/i, 'reason must not claim the LLM is unconfigured');
    assert.match(last.reason, /no option matched|did not match any option/i, 'reason must say the answer matched no option');
  });
});

test('issue 55: no LLM configured -> reason still says configure an LLM', async () => {
  delete process.env.BIDNOW_LLM_KEY;
  try {
    const { browser } = selectLlmBrowser();
    const updates = [];
    await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), {
      browser,
      profile: { email: 'ada@example.com' }, // no llm settings
    });
    const last = updates[updates.length - 1];
    assert.equal(last.status, 'needs-attention');
    assert.match(last.reason, /configure an LLM|BIDNOW_LLM_KEY/i);
  } finally {
    process.env.BIDNOW_LLM_KEY = 'test-key';
  }
});

test('issue 55: LLM HTTP failure -> reason names the LLM call failure', async () => {
  await withEnv(async () => {
    globalThis.fetch = async () => ({ ok: false, status: 401, text: async () => 'bad key' });
    const { browser } = selectLlmBrowser();
    const updates = [];
    await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), { browser, profile: PROFILE });

    const last = updates[updates.length - 1];
    assert.equal(last.status, 'needs-attention');
    assert.doesNotMatch(last.reason, /configure an LLM/i);
    assert.match(last.reason, /LLM call failed|LLM error/i, 'reason must surface the LLM failure');
  });
});

test('issue 55: fuzzy match — LLM answer "United States" fills option "United States of America"', async () => {
  await withEnv(async () => {
    mockLlm(() => 'United States');
    const { browser, calls } = selectLlmBrowser({ options: ['Select…', 'United States of America', 'Canada', 'United Kingdom'] });
    const updates = [];
    await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), { browser, profile: PROFILE });

    assert.equal(calls.selectOption.length, 1);
    assert.deepEqual(calls.selectOption[0], { label: 'United States of America' });
    assert.equal(updates[updates.length - 1].status, 'submitted');
  });
});
