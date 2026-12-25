'use strict';

// Issue #60: Standard Answers — common application questions answered from
// stored facts, not LLM guesses.
//
// Matching order per question: (a) normal field mapping -> (b) standard-answer
// fuzzy match -> (c) LLM with standard answers as authoritative facts (+ the
// select option list) -> (d) LLM generates only for novel questions.
//
// Fixtures use Greenhouse/Lever/Ashby-style phrasings.

const test = require('node:test');
const assert = require('node:assert/strict');
const { runLinks } = require('../src/main/pipeline');
const { matchStandardAnswer, matchStandardKey, standardAnswersForPrompt, STANDARD_GROUPS, STANDARD_KEYS } = require('../src/main/standard-answers');

// --- unit: fuzzy matching against real ATS phrasings ---

test('greenhouse phrasing "Will you now or in the future require sponsorship?" matches visaSponsorship', () => {
  const q = { label: 'Will you now or in the future require sponsorship for employment visa status?', name: 'sponsorship', type: 'select' };
  const m = matchStandardAnswer(q, { standardAnswers: { visaSponsorship: 'No' } });
  assert.ok(m, 'should match');
  assert.equal(m.key, 'visaSponsorship');
  assert.equal(m.value, 'No');
});

test('lever phrasing "Are you legally authorized to work in the US?" matches workAuthorization', () => {
  const q = { label: 'Are you legally authorized to work in the US?', name: 'candidate_authorized', type: 'select' };
  const m = matchStandardAnswer(q, { standardAnswers: { workAuthorization: 'Yes, I am authorized to work in the US' } });
  assert.ok(m);
  assert.equal(m.key, 'workAuthorization');
});

test('ashby phrasing "How many years of relevant work experience do you have?" matches yearsOfExperience', () => {
  const q = { label: 'How many years of relevant work experience do you have?', name: 'years_experience', type: 'text' };
  const m = matchStandardAnswer(q, { standardAnswers: { yearsOfExperience: '5' } });
  assert.ok(m);
  assert.equal(m.key, 'yearsOfExperience');
});

test('greenhouse "Notice Period" and "When can you start?" both match noticePeriod', () => {
  assert.equal(matchStandardKey({ label: 'Notice Period', name: '' }), 'noticePeriod');
  assert.equal(matchStandardKey({ label: 'When can you start?', name: '' }), 'noticePeriod');
});

test('salary question matches only when stored (optional answer may be blank)', () => {
  const q = { label: 'What are your salary expectations?', name: 'salary' };
  assert.equal(matchStandardAnswer(q, { standardAnswers: {} }), null, 'no stored answer -> null, not a guess');
  const m = matchStandardAnswer(q, { standardAnswers: { salaryExpectation: '$150k' } });
  assert.ok(m);
  assert.equal(m.value, '$150k');
});

test('demographic "prefer not to say" is a valid stored answer', () => {
  const q = { label: 'Do you have a disability?', name: 'disability', type: 'select' };
  const m = matchStandardAnswer(q, { standardAnswers: { disability: 'Prefer not to say' } });
  assert.ok(m);
  assert.equal(m.value, 'Prefer not to say');
});

test('novel question does not match any standard key', () => {
  assert.equal(matchStandardKey({ label: 'Describe your ideal team culture', name: '' }), null);
  assert.equal(matchStandardKey({ label: 'What is your favorite debugging war story?', name: '' }), null);
});

test('standardAnswersForPrompt only carries stored answers', () => {
  const out = standardAnswersForPrompt({ standardAnswers: { gender: 'Female', visaSponsorship: '', githubUrl: ' ' } });
  assert.deepEqual(out, { gender: 'Female' });
  assert.deepEqual(standardAnswersForPrompt({}), {});
});

test('schema: seed set covers the issue list and groups are renderer-ready', () => {
  for (const key of [
    'country', 'city', 'workAuthorization', 'visaSponsorship', 'relocation',
    'yearsOfExperience', 'degree', 'university', 'graduationYear',
    'currentCompany', 'currentTitle', 'noticePeriod',
    'salaryExpectation', 'referralSource', 'gender', 'raceEthnicity', 'veteran', 'disability',
    'linkedinUrl', 'githubUrl', 'portfolioUrl',
  ]) {
    assert.ok(STANDARD_KEYS.includes(key), `missing standard key: ${key}`);
  }
  assert.ok(STANDARD_GROUPS.length >= 4);
});

// --- pipeline: matching order (b) standard answer before (c) LLM ---

const QUESTIONS = [
  { id: 'sponsor', type: 'select', label: 'Will you now or in the future require sponsorship?', placeholder: '', name: 'sponsorship', required: true, visible: true },
  { id: 'auth', type: 'select', label: 'Are you legally authorized to work in the US?', placeholder: '', name: 'authorized', required: true, visible: true },
  { id: 'yrs', type: 'text', label: 'How many years of relevant work experience do you have?', placeholder: '', name: 'years', required: true, visible: true },
  { id: 'novel', type: 'textarea', label: 'Describe your ideal team culture.', placeholder: '', name: 'culture', required: true, visible: true },
];

const OPTIONS = {
  sponsor: ['Select…', 'Yes', 'No'],
  auth: ['Select…', 'Yes', 'No', 'Need sponsorship'],
};

/** Greenhouse-style form with standard + novel questions. */
function standardFormBrowser(logs, opts = {}) {
  const unfillable = new Set(opts.unfillable || []);
  // issue #110: ids whose fill()/selectOption() throw — a fill that throws
  // must be reported as failed, not swallowed
  const fillThrows = new Set(opts.fillThrows || []);
  const selectThrows = new Set(opts.selectThrows || []);
  const questions = opts.questions || QUESTIONS;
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
          return !unfillable.has(id);
        },
        async count() {
          return 1;
        },
        async click() {},
        async fill(value) {
          if (fillThrows.has(id)) throw new Error(`fill failed for #${id}`);
          logs.fill.push([id, value]);
        },
        async selectOption({ label }) {
          if (selectThrows.has(id)) throw new Error(`selectOption failed for #${id}`);
          logs.select.push([id, label]);
        },
        locator(sub) {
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
      return questions;
    },
    async close() {},
  };
  return { browser: { newContext: async () => ({ newPage: async () => page }), close: async () => {} } };
}

function withMockedLlm(handler, fn) {
  const prevKey = process.env.BIDNOW_LLM_KEY;
  const prevFetch = globalThis.fetch;
  process.env.BIDNOW_LLM_KEY = 'test-key';
  globalThis.fetch = async (_url, opts) => handler(JSON.parse(opts.body));
  return fn().finally(() => {
    if (prevKey === undefined) delete process.env.BIDNOW_LLM_KEY;
    else process.env.BIDNOW_LLM_KEY = prevKey;
    globalThis.fetch = prevFetch;
  });
}

const PROFILE = {
  fullName: 'Ada Lovelace',
  email: 'ada@example.com',
  standardAnswers: {
    visaSponsorship: 'No',
    workAuthorization: 'Yes',
    yearsOfExperience: '5',
  },
  llm: { apiKey: 'test-key' },
};

test('issue #60: standard answers fill their questions from stored facts; LLM is only called for the novel question', async () => {
  const logs = { fill: [], select: [] };
  const prompts = [];
  await withMockedLlm(
    (body) => {
      prompts.push(body.messages.map((m) => m.content).join('\n'));
      return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ answer: 'A culture of curious, kind engineers' }) } }] }) };
    },
    async () => {
      const { browser } = standardFormBrowser(logs);
      const updates = [];
      await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), { browser, profile: PROFILE });
      assert.equal(updates[updates.length - 1].status, 'submitted');
    }
  );
  // selects were filled with the exact stored answer (matched against real options)
  assert.deepEqual(logs.select, [['sponsor', 'No'], ['auth', 'Yes']]);
  // text question got the stored fact verbatim; the novel question's fill came from the LLM
  assert.deepEqual(logs.fill, [['yrs', '5'], ['novel', 'A culture of curious, kind engineers']]);
  // LLM was called exactly once — for the novel question only
  assert.equal(prompts.length, 1, `LLM must not be called for standard questions; prompts: ${prompts.length}`);
  assert.match(prompts[0], /ideal team culture/);
});

test('issue #60: LLM prompt carries standard answers as authoritative facts and the select option list', async () => {
  const prompts = [];
  await withMockedLlm(
    (body) => {
      prompts.push(body.messages.map((m) => m.content).join('\n'));
      return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ answer: 'No' }) } }] }) };
    },
    async () => {
      const { browser } = standardFormBrowser(logsEmpty());
      const updates = [];
      await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), {
        browser,
        profile: { fullName: 'Ada Lovelace', standardAnswers: { visaSponsorship: 'No' }, llm: { apiKey: 'test-key' } },
      });
      assert.equal(updates[updates.length - 1].status, 'submitted');
    }
  );
  assert.ok(prompts.length >= 1);
  const prompt = prompts.join('\n');
  assert.match(prompt, /standardAnswers/, 'prompt must include the standardAnswers block');
  assert.match(prompt, /FACTS/i, 'system prompt must tell the model standard answers are facts');
  assert.match(prompt, /Options:/, 'select questions must carry the real option list');
  assert.match(prompt, /Need sponsorship/, 'option list must contain the actual form options');
});

function logsEmpty() {
  return { fill: [], select: [] };
}

test('issue #60: questions with no standard answer and no confident generation land in needs-attention', async () => {
  const logs = { fill: [], select: [] };
  await withMockedLlm(
    () => ({ ok: true, json: async () => ({ choices: [{ message: { content: 'NO_ANSWER' } }] }) }),
    async () => {
      const { browser } = standardFormBrowser(logs);
      const updates = [];
      await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), {
        browser,
        profile: { fullName: 'Ada Lovelace', llm: { apiKey: 'test-key' } },
      });
      const last = updates[updates.length - 1];
      assert.equal(last.status, 'needs-attention');
      assert.match(last.reason, /4 required question/);
    }
  );
});

test('issue #87: stored standard answer that cannot be filled on a required non-select field reports needs-attention, not a ReferenceError', async () => {
  const logs = { fill: [], select: [] };
  await withMockedLlm(
    () => ({ ok: true, json: async () => ({ choices: [{ message: { content: 'NO_ANSWER' } }] }) }),
    async () => {
      const { browser } = standardFormBrowser(logs, { unfillable: ['yrs'] });
      const updates = [];
      const logLines = [];
      await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), {
        browser,
        profile: PROFILE,
        runLog: { write: (m) => logLines.push(m) },
      });
      const last = updates[updates.length - 1];
      assert.equal(last.status, 'needs-attention', `unexpected failure: ${last.reason}`);
      assert.doesNotMatch(last.reason, /unexpected error/);
      assert.match(last.reason, /years of relevant work experience/i);
      assert.match(last.reason, /standard answer/i);
      assert.ok(logLines.some((l) => l.includes('[completeness]')), 'completeness audit must still run');
    }
  );
});

test('issue #60: stored standard answer that matches no form option falls through to the LLM, not to a wrong fill', async () => {
  const logs = { fill: [], select: [] };
  await withMockedLlm(
    () => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ answer: 'No' }) } }] }) }),
    async () => {
      const { browser } = standardFormBrowser(logs);
      const updates = [];
      await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), {
        browser,
        // stored answer 'Sponsorship not required' matches no option ('Yes'/'No')...
        profile: { fullName: 'Ada Lovelace', standardAnswers: { visaSponsorship: 'Sponsorship not required' }, llm: { apiKey: 'test-key' } },
      });
      assert.equal(updates[updates.length - 1].status, 'submitted');
      // ...so the select was still filled, via the LLM answer matched to a real option
      assert.deepEqual(logs.select, [['sponsor', 'No'], ['auth', 'No']]);
    }
  );
});

// --- issue #110: a fill/selectOption that throws must be reported, not swallowed ---

test('issue #110: required text question whose fill() throws is reported needs-attention, not submitted', async () => {
  const logs = { fill: [], select: [] };
  await withMockedLlm(
    () => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ answer: 'A culture of curious, kind engineers' }) } }] }) }),
    async () => {
      const { browser } = standardFormBrowser(logs, { fillThrows: ['yrs'] });
      const updates = [];
      await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), { browser, profile: PROFILE });
      const last = updates[updates.length - 1];
      // the fill itself never happened (mock throws before recording)...
      assert.ok(!logs.fill.some(([id]) => id === 'yrs'), 'yrs fill threw, so it must not appear as filled');
      // ...so the run must not report success
      assert.equal(last.status, 'needs-attention', `expected honest failure, got ${last.status} (${last.reason || 'no reason'})`);
      assert.match(last.reason, /years of relevant work experience/i);
    }
  );
});

test('issue #110: select whose selectOption() throws is reported needs-attention, not submitted', async () => {
  const logs = { fill: [], select: [] };
  await withMockedLlm(
    () => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ answer: 'No' }) } }] }) }),
    async () => {
      const { browser } = standardFormBrowser(logs, { selectThrows: ['sponsor'] });
      const updates = [];
      await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), { browser, profile: PROFILE });
      const last = updates[updates.length - 1];
      // the selection itself never happened (mock throws before recording)...
      assert.ok(!logs.select.some(([id]) => id === 'sponsor'), 'sponsor selectOption threw, so it must not appear as selected');
      // ...so the run must not report success
      assert.equal(last.status, 'needs-attention', `expected honest failure, got ${last.status} (${last.reason || 'no reason'})`);
      assert.match(last.reason, /sponsorship/i);
    }
  );
});

test('issue #110: optional question whose fill() throws is not reported as answered', async () => {
  const logs = { fill: [], select: [] };
  const logLines = [];
  const questions = [
    ...QUESTIONS,
    { id: 'yrsIntern', type: 'text', label: 'How many years of internship experience do you have?', placeholder: '', name: 'years_intern', required: false, visible: true },
  ];
  await withMockedLlm(
    () => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ answer: 'A culture of curious, kind engineers' }) } }] }) }),
    async () => {
      const { browser } = standardFormBrowser(logs, { questions, fillThrows: ['yrsIntern'] });
      const updates = [];
      await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), {
        browser,
        profile: PROFILE,
        runLog: { write: (m) => logLines.push(m) },
      });
      // the fill itself never happened (mock throws before recording)...
      assert.ok(!logs.fill.some(([id]) => id === 'yrsIntern'), 'yrsIntern fill threw, so it must not appear as filled');
      // ...and it must not be reported as answered
      assert.ok(
        !logLines.some((l) => l.includes('internship experience') && (l.includes('[standard] answered') || l.includes('[llm] answered'))),
        `a thrown fill must not be reported as answered; got: ${logLines.filter((l) => l.includes('internship')).join(' | ')}`
      );
      // optional questions never block the run
      assert.equal(updates[updates.length - 1].status, 'submitted');
    }
  );
});
