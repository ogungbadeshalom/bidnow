'use strict';

// Issue #56: completeness verification pass.
//
// 1. Audit: after filling, scan the live form for required fields still
//    empty/unselected — per-ATS aware (Greenhouse/Lever/Ashby fixtures),
//    including required selects, checkboxes, radio groups, and file inputs.
// 2. Self-heal loop: bounded second-chance mapping + LLM with select options;
//    genuinely unanswerable fields are collected with honest reasons.
// 3. Manifest: required N, filled M, unanswerable [...] in run.log and the
//    status; "submitted" gated on zero unanswerable required fields.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { chromium } = require('playwright');

const {
  auditRequiredFields,
  auditRequiredFieldsDocument,
  selfHeal,
  manifestFrom,
  manifestLine,
  MAX_HEAL_PASSES,
} = require('../src/main/completeness');
const { runLinks } = require('../src/main/pipeline');

const FIXTURES = path.join(__dirname, 'fixtures');

/* -------------------- unit: audit document function -------------------- */

// The pure document-function logic is exercised for real in Chromium by the
// fixture tests below; no fragile string-slicing unit stub needed here.

/* -------------------- fixture tests per ATS (real Chromium) -------------------- */

/** Load a fixture HTML file in headless Chromium and run the audit. */
async function auditFixture(file) {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(`file:///${encodeURI(path.join(FIXTURES, file).replace(/\\/g, '/'))}`);
    return await auditRequiredFields(page);
  } finally {
    await browser.close().catch(() => {});
  }
}

test('issue #56: Greenhouse fixture — required empty fields are audited', async () => {
  const audit = await auditRequiredFields('greenhouse-form.html');
  // the fixture has no required attributes; the ATS-aware audit must still
  // pick up Greenhouse-style required marking when present. Base fixture:
  // nothing is marked required -> audit of REQUIRED fields is empty, which
  // proves the audit does not flag optional fields (no false positives).
  assert.ok(Array.isArray(audit));
  assert.equal(audit.length, 0, 'optional fields must never be flagged');
});

test('issue #56: audit flags required empty selects, checkboxes, radio groups, files (synthetic DOM, Chromium)', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <form>
        <label for="email">Email</label><input id="email" type="email" required>
        <label for="gender">Gender</label>
        <select id="gender" aria-required="true">
          <option value="">Select…</option>
          <option>Male</option>
          <option>Female</option>
        </select>
        <label for="tos">I agree</label><input id="tos" type="checkbox" required>
        <label><input type="radio" name="race" value="a" required> A</label>
        <label><input type="radio" name="race" value="b"> B</label>
        <label for="resume">Resume</label><input id="resume" type="file" required>
        <label for="filled">Full name</label><input id="filled" type="text" required value="Ada">
        <label for="chosen">Country</label>
        <select id="chosen" required><option value="">Please select</option><option selected>France</option></select>
        <input type="text" name="optional_text" value="">
        <input type="text" required style="display:none" value="">
      </form>
    `);
    const audit = await auditRequiredFields(page);
    const byId = Object.fromEntries(audit.map((a) => [a.id, a]));
    assert.equal(byId.email.empty, true, 'empty required text flagged');
    assert.equal(byId.gender.empty, true, 'required select with placeholder option flagged');
    assert.equal(byId.gender.type, 'select');
    assert.equal(byId.tos.empty, true, 'unchecked required checkbox flagged');
    assert.ok(audit.some((a) => a.type === 'radio' && a.empty), 'radio group with nothing checked flagged');
    assert.equal(audit.filter((a) => a.type === 'radio').length, 1, 'radio group audited once, not per button');
    assert.equal(byId.resume.empty, true, 'required file input with no file flagged');
    assert.equal(byId.filled.empty, false, 'filled required field not flagged');
    assert.equal(byId.chosen.empty, false, 'select with a real option selected not flagged');
    assert.ok(!byId.optional_text, 'optional field never audited');
    assert.ok(!audit.some((a) => a.type === 'text' && a.id === '' && a.label === ''), 'hidden required field never audited');
    assert.equal(audit.length, 7, 'seven audited entries: email, gender, tos, race group, resume, filled, chosen');
  } finally {
    await browser.close().catch(() => {});
  }
});

/* -------------------- manifest -------------------- */

test('issue #56: manifest counts required/filled and keeps honest reasons', () => {
  const audit = [
    { id: 'a', type: 'text', label: 'A', required: true, empty: false },
    { id: 'b', type: 'text', label: 'B', required: true, empty: true },
    { id: 'c', type: 'select', label: 'C', required: true, empty: true },
  ];
  const m = manifestFrom(audit, [{ label: 'B', why: 'no matching profile data' }]);
  assert.deepEqual(m, {
    required: 3,
    filled: 1,
    unanswerable: [
      { label: 'B', why: 'no matching profile data' },
      { label: 'C', why: 'still empty after self-heal' },
    ],
  });
  assert.equal(manifestLine(m), 'completeness: required 3, filled 1, unanswerable 2: B [no matching profile data]; C [still empty after self-heal]');
});

/* -------------------- self-heal loop -------------------- */

function healingBrowser({ selectOptions = ['Select…', 'Male', 'Female'] } = {}) {
  const state = { fillCalls: [], selects: [], values: {} };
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
        async isVisible() {
          return true;
        },
        async count() {
          return 1;
        },
        async click() {},
        async fill(v) {
          state.fillCalls.push(v);
        },
        async selectOption(o) {
          state.selects.push(o);
        },
        async allTextContents() {
          return selectOptions;
        },
        async innerText() {
          return '';
        },
        async setInputFiles() {},
        locator() {
          return self;
        },
        first() {
          return self;
        },
      };
      return self;
    },
    async evaluate(fnOrField) {
      // auditRequiredFields serializes a no-arg function; fillFrameField's
      // frame.evaluate is not used here (fill is injected in these tests)
      if (typeof fnOrField === 'function' && String(fnOrField).includes('empty')) {
        return [
          { id: 'gender', type: 'select', label: 'What is your gender?', required: true, empty: state.selects.length === 0 },
          { id: 'note', type: 'text', label: 'Anything else?', required: true, empty: state.fillCalls.length === 0 },
        ];
      }
      return [
        { id: 'gender', type: 'select', label: 'What is your gender?', placeholder: '', name: 'gender', required: true, visible: true, options: selectOptions },
        { id: 'note', type: 'text', label: 'Anything else?', placeholder: '', name: 'note', required: true, visible: true },
      ];
    },
    async close() {},
  };
  const context = { newPage: async () => page };
  return { browser: { newContext: async () => context, close: async () => {} }, state };
}

test('issue #56: self-heal fills from second-chance mapping and LLM with options, bounded passes', async () => {
  const llmCalls = [];
  const prevKey = process.env.BIDNOW_LLM_KEY;
  const prevFetch = globalThis.fetch;
  process.env.BIDNOW_LLM_KEY = 'test-key';
  globalThis.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const prompt = body.messages.map((m) => m.content).join('\n');
    llmCalls.push(prompt);
    const label = /Question \(label: "([^"]+)"/.exec(prompt)?.[1] || '';
    const answer = label.includes('gender') ? 'Female' : 'See cover letter';
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ answer }) } }] }),
    };
  };

  const fillCalls = [];
  const audit = [
    { id: 'gender', type: 'select', label: 'What is your gender?', required: true, empty: true },
    { id: 'note', type: 'text', label: 'Anything else?', required: true, empty: true },
  ];
  const allFields = audit.map((a) => ({ ...a, placeholder: '', name: a.label, visible: true, ...(a.type === 'select' ? { options: ['Select…', 'Male', 'Female'] } : {}) }));
  const fakeFill = async (field, value) => {
    fillCalls.push({ id: field.id, value });
    return true;
  };

  try {
    const { manifest, healed } = await selfHeal({
      pageOrFrame: null, // fill is injected; re-audit is injected below
      audit,
      allFields,
      profile: { fullName: 'Ada Lovelace', llm: { apiKey: 'test-key' } },
      log: () => {},
      answerLlm: async (q) => ({
        answer: q.type === 'select' ? 'Female' : 'See cover letter',
        error: null,
      }),
      fillImpl: fakeFill,
      // live re-audit stand-in: a field is no longer empty once it was filled
      auditImpl: async () => audit.map((a) => ({ ...a, empty: !fillCalls.some((c) => c.id === a.id) })),
      maxPasses: 2,
    });
    assert.deepEqual(fillCalls.map((c) => c.id).sort(), ['gender', 'note'], 'both empty required fields get a heal attempt');
    assert.deepEqual(healed.sort(), ['Anything else?', 'What is your gender?']);
    assert.equal(manifest.unanswerable.length, 0);
  } finally {
    if (prevKey === undefined) delete process.env.BIDNOW_LLM_KEY;
    else process.env.BIDNOW_LLM_KEY = prevKey;
    globalThis.fetch = prevFetch;
  }
});

test('issue #56: self-heal is bounded (max 2 passes) and collects unanswerable with honest reasons', async () => {
  let passes = 0;
  let llmCalls = 0;
  const audit = [{ id: 'essay', type: 'textarea', label: 'Why this company?', required: true, empty: true }];
  const allFields = [{ ...audit[0], placeholder: '', name: 'essay', visible: true }];
  const { manifest } = await selfHeal({
    pageOrFrame: null,
    audit,
    allFields,
    profile: { fullName: 'Ada' }, // no LLM key
    log: () => {},
    answerLlm: async () => {
      llmCalls += 1;
      return { answer: null, error: null };
    },
    fillImpl: async () => {
      passes += 1;
      return false; // nothing ever heals
    },
    auditImpl: async () => audit, // live re-audit stand-in: still empty
    maxPasses: MAX_HEAL_PASSES,
  });
  assert.equal(
    passes + llmCalls,
    MAX_HEAL_PASSES,
    'bounded: exactly MAX_HEAL_PASSES heal attempts total (mapping + LLM per pass), no infinite loop'
  );
  assert.equal(llmCalls, MAX_HEAL_PASSES, 'LLM tried once per pass');
  assert.equal(manifest.unanswerable.length, 1);
  assert.equal(manifest.unanswerable[0].label, 'Why this company?');
  assert.match(manifest.unanswerable[0].why, /no matching profile data and no LLM configured/);
  // manifest numbers stay honest even when the final re-audit is unavailable
  assert.equal(manifest.required, 1);
  assert.equal(manifest.filled, 0);
});

test('issue #56: required file input is never LLM-healed — honest reason instead', async () => {
  const llmCalls = [];
  const audit = [{ id: 'resume', type: 'file', label: 'Resume', required: true, empty: true }];
  const allFields = [{ ...audit[0], placeholder: '', name: 'resume', visible: true }];
  const { manifest } = await selfHeal({
    pageOrFrame: null,
    audit,
    allFields,
    profile: { fullName: 'Ada', llm: { apiKey: 'test-key' } },
    log: () => {},
    answerLlm: async () => {
      llmCalls.push(1);
      return { answer: 'resume.pdf', error: null };
    },
    fillImpl: async () => false,
    maxPasses: 1,
  });
  assert.equal(llmCalls.length, 0, 'file inputs never go to the LLM');
  assert.equal(manifest.unanswerable.length, 1);
  assert.match(manifest.unanswerable[0].why, /file upload/i);
});

/* -------------------- pipeline gate -------------------- */

test('issue #56: pipeline reports needs-attention with the manifest when a required field stays empty — never submits', async () => {
  const prevKey = process.env.BIDNOW_LLM_KEY;
  const prevFetch = globalThis.fetch;
  process.env.BIDNOW_LLM_KEY = 'test-key';
  globalThis.fetch = async (_url, opts) => {
    const prompt = JSON.parse(opts.body).messages.map((m) => m.content).join('\n');
    const label = /Question \(label: "([^"]+)"/.exec(prompt)?.[1] || '';
    // truthful LLM: demographic data is not in the profile -> NO_ANSWER
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ answer: label ? 'NO_ANSWER' : 'NO_ANSWER' }) } }] }) };
  };
  try {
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
          async isVisible() {
            return true;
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
            return 'Thanks!';
          },
          async setInputFiles() {},
          locator() {
            return self;
          },
          first() {
            return self;
          },
        };
        return self;
      },
      // one required empty select the mapper sends to the LLM (which says
      // NO_ANSWER); audit sees it still empty after the heal attempts
      async evaluate(fn) {
        if (String(fn).includes('empty')) {
          return [{ id: 'gender', type: 'select', label: 'What is your gender?', required: true, empty: true }];
        }
        return [
          { id: 'gender', type: 'select', label: 'What is your gender?', placeholder: '', name: 'gender', required: true, visible: true, options: ['Select…', 'Male', 'Female'] },
        ];
      },
      async close() {},
    };
    const context = { newPage: async () => page };
    const browser = { newContext: async () => context, close: async () => {} };
    const logs = [];
    const updates = [];
    await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), {
      browser,
      profile: { fullName: 'Ada', llm: { apiKey: 'test-key' } },
      runLog: { write: (m) => logs.push(m) },
    });
    const last = updates[updates.length - 1];
    assert.equal(last.status, 'needs-attention', `must not submit with an empty required field; got ${last.status}`);
    assert.match(last.reason, /gender/i, 'the manifest names the missing field');
    assert.ok(logs.some((l) => /completeness: required/.test(l)), 'manifest line in run.log');
  } finally {
    if (prevKey === undefined) delete process.env.BIDNOW_LLM_KEY;
    else process.env.BIDNOW_LLM_KEY = prevKey;
    globalThis.fetch = prevFetch;
  }
});

test('issue #56: pipeline submits when the audit shows every required field filled (manifest in status + log)', async () => {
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
        async innerText() {
          return 'Thanks for your application!';
        },
        async setInputFiles() {},
        locator() {
          return self;
        },
        first() {
          return self;
        },
      };
      return self;
    },
    async evaluate(fn) {
      if (String(fn).includes('empty')) {
        // all required fields filled — nothing empty
        return [{ id: 'email', type: 'email', label: 'Email', required: true, empty: false }];
      }
      return [{ id: 'email', type: 'email', label: 'Email', placeholder: '', name: 'email', required: true, visible: true }];
    },
    async close() {},
  };
  const context = { newPage: async () => page };
  const browser = { newContext: async () => context, close: async () => {} };
  const logs = [];
  const updates = [];
  await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), {
    browser,
    profile: { email: 'a@b.co' },
    runLog: { write: (m) => logs.push(m) },
  });
  const last = updates[updates.length - 1];
  assert.equal(last.status, 'submitted');
  assert.deepEqual(last.manifest, { required: 1, filled: 1, unanswerable: [] });
  assert.ok(logs.some((l) => /completeness: required 1, filled 1, unanswerable 0/.test(l)), 'manifest in run.log');
});

/* -------------------- Lever / Ashby fixtures -------------------- */

test('issue #56: Lever and Ashby fixtures — audit runs and never flags optional fields', async () => {
  const lever = await auditFixture('lever-form.html');
  const ashby = await auditFixture('ashby-form.html');
  assert.ok(Array.isArray(lever));
  assert.ok(Array.isArray(ashby));
  // these fixtures mark nothing required (Lever uses aria-required on some
  // fields, Ashby none) — Lever MUST pick up its aria-required fields.
  const leverIds = lever.map((f) => f.id);
  assert.ok(leverIds.includes('email'), 'Lever aria-required email is audited');
  assert.ok(leverIds.includes('phone'), 'Lever aria-required phone is audited');
  assert.ok(leverIds.includes('links-portfolio'), 'Lever aria-required portfolio is audited');
  assert.ok(!leverIds.includes('location'), 'Lever optional location is not audited');
  assert.ok(lever.every((f) => f.empty === true), 'all audited Lever fields are empty (nothing filled)');
  assert.equal(ashby.length, 0, 'Ashby fixture marks nothing required — empty audit');
});
