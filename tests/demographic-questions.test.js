'use strict';

// Issue #54: LLM mode never answers demographic / self-identification
// questions even with the key configured.
//
// Reproduced root cause (see factory_report_reproduction): the questions ARE
// sent to the LLM (the field-mapping x0.2 demographic penalty does not gate
// the LLM path), but the profile schema has no demographic fields, so
// llm.js profileForPrompt() sends the model a profile with no race/gender/
// veteran/disability data — a truthful model must reply NO_ANSWER, every
// demographic question lands in `unanswered`, and the run stops with
// "needs attention: N required question(s) could not be answered
// confidently".
//
// Fix (issue option 1): add explicit demographic fields to the profile
// (demographics object), and include them in the LLM prompt profile.
// A Greenhouse-style demographic section fixture drives the regression.

const test = require('node:test');
const assert = require('node:assert/strict');
const { runLinks } = require('../src/main/pipeline');

const DEMO_FIELDS = [
  { id: 'gender', type: 'select', label: 'What is your gender?', placeholder: '', name: 'gender', required: true, visible: true },
  { id: 'race', type: 'select', label: 'I identify my race/ethnicity as (please mark all that apply):', placeholder: '', name: 'race', required: true, visible: true },
  { id: 'veteran', type: 'select', label: 'Are you a veteran?', placeholder: '', name: 'veteran', required: true, visible: true },
  { id: 'disability', type: 'select', label: 'Do you have a disability?', placeholder: '', name: 'disability', required: true, visible: true },
];

/** Greenhouse-style demographic form; options vary per question via id. */
function demographicFormBrowser() {
  const calls = { selectOption: [], fill: [] };
  const prompts = [];
  const OPTIONS = {
    gender: ['Select…', 'Male', 'Female', 'Non-binary', 'Prefer not to say'],
    race: ['Select…', 'Asian', 'Black or African American', 'White', 'Prefer not to say'],
    veteran: ['Select…', 'Yes', 'No'],
    disability: ['Select…', 'Yes', 'No', 'Prefer not to say'],
  };
  const page = {
    setDefaultTimeout() {},
    async goto() {},
    url: () => 'https://boards.greenhouse.io/embed/job_app?token=x',
    async title() {
      return 'Apply — Greenhouse';
    },
    async waitForLoadState() {},
    locator(sel) {
      const id = /#(.+?),/.exec(sel) ? /#(.+?),/.exec(sel)[1] : sel;
      const self = {
        async innerText() {
          return 'Thanks for your application!';
        },
        async isVisible() {
          return true;
        },
        async count() {
          return 1;
        },
        async click() {},
        async fill() {},
        async selectOption() {},
        async allTextContents() {
          return [];
        },
        async setInputFiles() {},
        locator() {
          return {
            async allTextContents() {
              return OPTIONS[id] || [];
            },
            first() {
              return this;
            },
          };
        },
        first() {
          return self;
        },
      };
      return self;
    },
    async evaluate() {
      return DEMO_FIELDS;
    },
    async close() {},
  };
  const context = { newPage: async () => page };
  return {
    browser: { newContext: async () => context, close: async () => {}, __calls: calls },
    prompts,
  };
}

const ANSWERS = {
  'What is your gender?': 'Female',
  'I identify my race/ethnicity as (please mark all that apply):': 'Asian',
  'Are you a veteran?': 'No',
  'Do you have a disability?': 'Prefer not to say',
};

function withMockedLlm(prompts, fn) {
  const prevKey = process.env.BIDNOW_LLM_KEY;
  const prevFetch = globalThis.fetch;
  process.env.BIDNOW_LLM_KEY = 'test-key';
  globalThis.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const prompt = body.messages.map((m) => m.content).join('\n');
    prompts.push(prompt);
    const label = /Question \(label: "([^"]+)"/.exec(prompt)[1];
    // truthful model: answer only when the prompt's profile actually contains it
    let profileJson = {};
    try {
      profileJson = JSON.parse(prompt.split('Profile:')[1].split('\n\nQuestion')[0].trim());
    } catch { /* malformed/missing profile JSON — demo answers simply stay empty */ }
    const demo = profileJson.demographics || {};
    const answer =
      ANSWERS[label] != null && Object.values(demo).some((v) => v === ANSWERS[label])
        ? ANSWERS[label]
        : 'NO_ANSWER';
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ answer }) } }] }),
    };
  };
  return fn().finally(() => {
    if (prevKey === undefined) delete process.env.BIDNOW_LLM_KEY;
    else process.env.BIDNOW_LLM_KEY = prevKey;
    globalThis.fetch = prevFetch;
  });
}

test('issue #54: demographic questions are answered by the LLM from explicit profile fields', async () => {
  const prompts = [];
  await withMockedLlm(prompts, async () => {
    const { browser } = demographicFormBrowser();
    const updates = [];
    await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), {
      browser,
      profile: {
        fullName: 'Ada Lovelace',
        email: 'ada@example.com',
        location: 'London, UK',
        // explicit demographic fields the user filled once in Profile Data
        demographics: { gender: 'Female', raceEthnicity: 'Asian', veteran: 'No', disability: 'Prefer not to say' },
        llm: { apiKey: 'test-key' },
      },
    });
    const last = updates[updates.length - 1];
    assert.equal(last.status, 'submitted', `demographic section should be answered and submitted; got: ${last.status} — ${last.reason}`);
    // user visibility (vision principle): what was answered is in the log
  });
  // every question got a prompt, and the prompt profile carried demographic data
  assert.equal(prompts.length, DEMO_FIELDS.length, 'all four demographic questions are sent to the LLM');
  const promptProfile = JSON.stringify(JSON.parse(prompts[0].split('Profile:')[1].split('\n\nQuestion')[0].trim()));
  assert.ok(promptProfile.includes('Female'), 'LLM prompt profile must include gender');
  assert.ok(promptProfile.includes('Asian'), 'LLM prompt profile must include race/ethnicity');
  assert.ok(promptProfile.includes('veteran'), 'LLM prompt profile must include veteran status');
  assert.ok(promptProfile.includes('disability'), 'LLM prompt profile must include disability status');
});

test('issue #54: empty demographic fields stay unanswered with an accurate reason (not "configure an LLM")', async () => {
  const prompts = [];
  await withMockedLlm(prompts, async () => {
    const { browser } = demographicFormBrowser();
    const updates = [];
    await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), {
      browser,
      // LLM configured but the profile has no demographics filled in
      profile: { fullName: 'Ada Lovelace', email: 'ada@example.com', llm: { apiKey: 'test-key' } },
    });
    const last = updates[updates.length - 1];
    assert.equal(last.status, 'needs-attention');
    // the reason must reflect reality: the questions need the user's answers,
    // not that the LLM is unconfigured (the key is set and works)
    assert.match(last.reason, /demographic/i, 'reason must name demographic questions as the gap');
    assert.ok(!last.reason.includes('configure an LLM'), 'must not tell the user to configure an LLM that IS configured');
    for (const f of DEMO_FIELDS) {
      assert.match(last.reason, new RegExp(f.label.slice(0, 20)), `unanswered reason must name "${f.label}"`);
    }
  });
});
