'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runLinks, parseLinks, parseLinksWithReport } = require('../src/main/pipeline');

test('parseLinks: trims, skips blanks, dedupes', () => {
  const links = parseLinks('  https://a.com/1  \n\nhttps://a.com/1\nhttps://b.com/2\r\n');
  assert.deepEqual(links, ['https://a.com/1', 'https://b.com/2']);
});

test('parseLinks: empty textarea yields empty array', () => {
  assert.deepEqual(parseLinks('  \n \n'), []);
});

/* ---- issue #58: parse reporting ---- */

test('parseLinksWithReport: empty input reports empty lines, no run', () => {
  const { urls, report } = parseLinksWithReport('');
  assert.deepEqual(urls, []);
  assert.equal(report.empty, 1);
  assert.equal(report.invalid, 0);
  assert.equal(report.duplicate, 0);
  assert.equal(report.totalLines, 1);
});

test('parseLinksWithReport: whitespace-only textarea counts empty lines', () => {
  const { urls, report } = parseLinksWithReport('  \n \n');
  assert.deepEqual(urls, []);
  assert.equal(report.empty, 3);
  assert.equal(report.totalLines, 3);
});

test('parseLinksWithReport: mixed input reports each skip category', () => {
  const { urls, report } = parseLinksWithReport(
    'https://a.com/1\n\nnot a url\nhttps://a.com/1\n  \nhttps://b.com/2\njunk line'
  );
  assert.deepEqual(urls, ['https://a.com/1', 'https://b.com/2']);
  assert.equal(report.empty, 2);
  assert.equal(report.invalid, 2);
  assert.equal(report.duplicate, 1);
  assert.equal(report.totalLines, 7);
});

test('parseLinksWithReport: non-http junk (e.g. "hello", "jobs/a") is invalid, not a link', () => {
  const { urls, report } = parseLinksWithReport('hello\nwww.google.com\nftp://x.com/f');
  assert.deepEqual(urls, []);
  assert.equal(report.invalid, 3);
});

test('parseLinksWithReport: all-valid input has a clean report', () => {
  const { urls, report } = parseLinksWithReport('https://a.com/1\nhttps://b.com/2');
  assert.equal(urls.length, 2);
  assert.deepEqual(report, { empty: 0, invalid: 0, duplicate: 0, totalLines: 2 });
});

test('parseLinks stays backward compatible (array of urls)', () => {
  const links = parseLinks('https://a.com/1\njunk\nhttps://a.com/1');
  assert.deepEqual(links, ['https://a.com/1']);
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

/**
 * Page simulating a form with a required <select> (Location) whose options do
 * NOT contain the profile's location, plus a fillable email input.
 */
function selectFormBrowser(optionLabels) {
  const calls = { selectOption: [], fill: [] };
  const page = {
    setDefaultTimeout() {},
    async goto() {},
    url: () => 'https://boards.greenhouse.io/embed/job_app?token=x',
    async title() {
      return 'Apply — Greenhouse';
    },
    async waitForLoadState() {},
    locator(sel) {
      const isBody = sel === 'body';
      const isSelect =
        sel.includes('location') ||
        (sel.startsWith('#') && optionLabels && sel !== '#email' && sel !== 'form input:not([type=hidden]), form textarea, form [role="textbox"]');
      const self = {
        async innerText() {
          return '';
        },
        async isVisible() {
          return !isBody && sel !== 'form input:not([type=hidden]), form textarea, form [role="textbox"]';
        },
        async count() {
          return 1;
        },
        async click() {},
        async fill(v) {
          calls.fill.push([sel, v]);
        },
        async selectOption(o) {
          calls.selectOption.push([sel, o]);
        },
        async allTextContents() {
          if (sel.includes('option')) return optionLabels || [];
          return [];
        },
        async setInputFiles() {},
        locator(sub) {
          return self._sub(sub);
        },
        _sub(sub) {
          // sub-locator for <option> elements inside the select
          const subObj = {
            async allTextContents() {
              return optionLabels || [];
            },
          };
          return subObj;
        },
        first() {
          return self;
        },
      };
      // route option sub-locator through _sub
      const origLocator = self.locator;
      self.locator = (sub) => (sub === 'option' ? self._sub(sub) : origLocator(sub));
      return self;
    },
    async evaluate() {
      return [
        { id: 'email', type: 'email', label: 'Email', placeholder: '', name: 'email', required: true, visible: true },
        { id: 'location', type: 'select', label: 'Location', placeholder: '', name: 'location', required: true, visible: true },
      ];
    },
    async close() {},
  };
  const context = { newPage: async () => page };
  const browser = { newContext: async () => context, close: async () => {}, __page: page, __calls: calls };
  return browser;
}

test('bug 1: select with no matching option is skipped, not filled with an arbitrary option', async () => {
  const browser = selectFormBrowser(['Select…', 'France', 'Germany']);
  const updates = [];
  await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), {
    browser,
    profile: { email: 'a@b.co', location: 'Lagos, Nigeria' },
  });
  assert.equal(browser.__calls.selectOption.length, 0, 'selectOption must never fire with an arbitrary fallback');
  const last = updates[updates.length - 1];
  assert.equal(last.status, 'needs-attention');
  assert.match(last.reason, /Location/);
});

function optionalSelectBrowser() {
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
          return false;
        },
        async count() {
          return 1;
        },
        async click() {},
        async fill() {},
        async selectOption(o) {
          calls.selectOption.push(o);
        },
        async allTextContents() {
          return [];
        },
        async setInputFiles() {},
        locator() {
          return { async allTextContents() { return ['Yes', 'No']; }, first() { return this; } };
        },
        first() {
          return self;
        },
      };
      return self;
    },
    async evaluate() {
      return [
        { id: 'q_referral', type: 'select', label: 'How did you hear about us?', placeholder: '', name: 'q_referral', required: false, visible: true },
      ];
    },
    async close() {},
  };
  const context = { newPage: async () => page };
  const browser = { newContext: async () => context, close: async () => {}, __calls: calls };
  return browser;
}

test('bug 2: optional select custom question is skipped even when an LLM is configured', async () => {
  const prevKey = process.env.BIDNOW_LLM_KEY;
  const prevFetch = globalThis.fetch;
  process.env.BIDNOW_LLM_KEY = 'test-key';
  let llmCalls = 0;
  globalThis.fetch = async () => {
    llmCalls += 1;
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: '{"answer": "Yes"}' } }] }),
    };
  };
  try {
    const browser = optionalSelectBrowser();
    const updates = [];
    await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), {
      browser,
      profile: { email: 'a@b.co', llm: { apiKey: 'test-key' } },
    });
    assert.equal(llmCalls, 0, 'optional select question must not be sent to the LLM');
    assert.equal(browser.__calls.selectOption.length, 0, 'free text must never be fed into a select');
  } finally {
    if (prevKey === undefined) delete process.env.BIDNOW_LLM_KEY;
    else process.env.BIDNOW_LLM_KEY = prevKey;
    globalThis.fetch = prevFetch;
  }
});

/**
 * Fake page for a simple form with NO custom questions: with a working resume
 * upload the run should reach 'submitted'. Here the file input exists but
 * setInputFiles throws — uploadResume() must not report success.
 */
function fakeBrowserWithBrokenResumeUpload({ uploadThrows = true } = {}) {
  const events = [];
  const fileInput = {
    async isVisible() {
      return false; // hidden file inputs are normal and still accept files
    },
    async count() {
      return 1;
    },
    async setInputFiles() {
      if (uploadThrows) {
        events.push('resume:setInputFiles:threw');
        throw new Error('setInputFiles: target closed');
      }
      events.push('resume:uploaded');
    },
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
      if (sel === 'input[type="file"]') return { first: () => fileInput };
      return {
        async innerText() {
          return 'Thanks for your application!';
        },
        async isVisible() {
          return true; // submit buttons are visible
        },
        async count() {
          return 0;
        },
        async click() {
          events.push('submit:clicked');
        },
        async fill() {},
        async selectOption() {},
        async allTextContents() {
          return [];
        },
        first() {
          return this;
        },
      };
    },
    async evaluate() {
      return [
        { id: 'email', type: 'email', label: 'Email', placeholder: '', name: 'email', required: true, visible: true },
      ];
    },
    async close() {},
  };
  const context = { newPage: async () => page };
  return {
    newContext: async () => context,
    close: async () => {},
    __page: page,
    __events: events,
  };
}

test('uploadResume failure is surfaced: setInputFiles throwing must not report success', async () => {
  const browser = fakeBrowserWithBrokenResumeUpload();
  const updates = [];
  await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), {
    browser,
    profile: { email: 'a@b.co', resumePath: 'C:/resume.pdf' },
  });
  const last = updates[updates.length - 1];
  assert.notEqual(last.status, 'submitted', 'must not claim submitted when the resume never attached');
  assert.match(last.reason, /resume/i);
});

test('uploadResume success path: hidden file input + working setInputFiles reaches submitted', async () => {
  const browser = fakeBrowserWithBrokenResumeUpload({ uploadThrows: false });
  const updates = [];
  await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), {
    browser,
    profile: { email: 'a@b.co', resumePath: 'C:/resume.pdf' },
  });
  assert.deepEqual(updates.map((u) => u.status), ['filling', 'submitted']);
  assert.ok(browser.__events.includes('resume:uploaded'));
});

test('uploadResume failure is surfaced: no file input on page must not report success', async () => {
  const browser = fakeBrowserWithBrokenResumeUpload();
  // simulate a form with no file input at all
  const page = browser.__page;
  const noFileInput = {
    async isVisible() {
      return false;
    },
    async count() {
      return 0;
    },
    async setInputFiles() {
      throw new Error('should not be called');
    },
  };
  noFileInput.first = () => noFileInput;
  const origLocator = page.locator.bind(page);
  page.locator = (sel) => (sel === 'input[type="file"]' ? noFileInput : origLocator(sel));

  const updates = [];
  await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), {
    browser,
    profile: { email: 'a@b.co', resumePath: 'C:/resume.pdf' },
  });
  const last = updates[updates.length - 1];
  assert.notEqual(last.status, 'submitted', 'must not claim submitted when no file input exists');
  assert.match(last.reason, /resume/i);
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

test('cancel flag: cancelling during a needs-attention pause finalizes the paused link as cancelled and fails the rest (issue #89)', async () => {
  const browser = fakeBrowser();
  const updates = [];
  const cancel = { cancelled: false };
  const urls = ['https://boards.greenhouse.io/1', 'https://boards.greenhouse.io/2', 'https://boards.greenhouse.io/3'];
  // cancel while the first link sits paused at needs-attention: Cancel wakes
  // the pause, so link 1 is finalized as cancelled too — never left hanging
  const onStatus = (u) => {
    updates.push(u);
    if (u.status === 'needs-attention') cancel.cancelled = true;
  };
  await runLinks(urls, onStatus, { browser, profile: { email: 'a@b.co' }, cancel });
  assert.deepEqual(
    updates.map((u) => u.status),
    // link 1: filling, needs-attention, then Cancel wakes the pause and
    // finalizes it as failed-cancelled (issue #89); 2 and 3 are failed with a
    // cancelled reason and never even start filling
    ['filling', 'needs-attention', 'failed', 'failed', 'failed']
  );
  assert.ok(updates.slice(2).every((u) => /cancelled/i.test(u.reason)));
  assert.deepEqual(updates.slice(2).map((u) => u.url), urls, 'each link keeps its own url');
});

test('cancel flag: cancel set before the run fails every link immediately', async () => {
  const browser = fakeBrowser();
  const updates = [];
  await runLinks(['https://boards.greenhouse.io/1'], (u) => updates.push(u), {
    browser,
    profile: { email: 'a@b.co' },
    cancel: { cancelled: true },
  });
  assert.deepEqual(updates.map((u) => u.status), ['failed']);
  assert.match(updates[0].reason, /cancelled/i);
});

/**
 * Bug 3 (issue #42): a non-select custom question whose fillField fails must
 * not be logged as "answered via LLM" — the failure must land in unanswered
 * (when required) instead of being claimed as success.
 *
 * Page: a required text field whose id makes it a custom question (no profile
 * match), and whose locator is invisible so fillFrameField returns false.
 */
function failedFillTextQuestionBrowser() {
  const updates = [];
  const logs = [];
  const page = {
    setDefaultTimeout() {},
    async goto() {},
    url: () => 'https://boards.greenhouse.io/embed/job_app?token=x',
    async title() { return 'Apply — Greenhouse'; },
    async waitForLoadState() {},
    locator(sel) {
      if (sel === 'input[type="file"]') return { first: () => ({ async count() { return 0; } }) };
      const self = {
        async innerText() { return 'Thanks for your application!'; },
        async isVisible() { return false; }, // fillFrameField -> false
        async count() { return 1; },
        async click() {},
        async fill() {},
        async selectOption() {},
        async allTextContents() { return []; },
        async setInputFiles() {},
        locator() { return { async allTextContents() { return []; }, first() { return this; } }; },
        first() { return self; },
      };
      return self;
    },
    async evaluate() {
      return [
        { id: 'portfolio_url', type: 'text', label: 'Portfolio URL', placeholder: '', name: 'portfolio_url', required: true, visible: true },
      ];
    },
    async close() {},
  };
  const context = { newPage: async () => page };
  const browser = {
    newContext: async () => context,
    close: async () => {},
    __updates: updates,
  };
  return { browser, updates, logs };
}

test('bug 3 (issue 42): failed LLM fill of a text custom question is not logged as answered', async () => {
  const prevKey = process.env.BIDNOW_LLM_KEY;
  const prevFetch = globalThis.fetch;
  process.env.BIDNOW_LLM_KEY = 'test-key';
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: '{"answer": "https://example.com/me"}' } }] }),
  });
  try {
    const { browser, updates, logs } = failedFillTextQuestionBrowser();
    const runLog = { write: (d) => logs.push(d) };
    await runLinks(['https://boards.greenhouse.io/x'], (u) => updates.push(u), {
      browser,
      profile: { email: 'a@b.co', llm: { apiKey: 'test-key' } },
      runLog,
    });
    const answeredLogs = logs.filter((l) => l.includes('answered custom question'));
    assert.equal(answeredLogs.length, 0, `must not claim success when fillField failed; got: ${JSON.stringify(logs)}`);
    const last = updates[updates.length - 1];
    assert.equal(last.status, 'needs-attention');
    assert.match(last.reason, /Portfolio URL/);
  } finally {
    if (prevKey === undefined) delete process.env.BIDNOW_LLM_KEY;
    else process.env.BIDNOW_LLM_KEY = prevKey;
    globalThis.fetch = prevFetch;
  }
});
