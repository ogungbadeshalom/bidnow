'use strict';

/**
 * Real apply pipeline: launches headed Playwright Chromium from the main
 * process and walks each link: reach form -> detect ATS -> map fields ->
 * upload resume -> answer custom questions (LLM if BIDNOW_LLM_KEY set,
 * otherwise mark needs-attention) -> submit -> confirm.
 *
 * Principles (VISION.md): one bad link never kills the run; blocked states
 * (CAPTCHA / login wall / unknown step) pause and wait for the user;
 * human-like delays; always headed, never headless.
 *
 * Contract (same as the v1 placeholder):
 * @param {string[]} urls
 * @param {(update: import('../shared/ipc').LinkStatusUpdate) => void} onStatus
 * @param {Object} [opts]
 * @param {import('../shared/ipc').Profile} [opts.profile]
 * @param {import('./run-log').RunLog} [opts.runLog]
 * @param {() => Promise<void>} [opts.waitForResume] resolves when the user
 *        clicks Resume (IPC); awaited whenever a link is marked needs-attention
 */

const { chromium } = require('playwright');
const { detectAts, mapFields } = require('./field-mapping');
const { answerWithLlm } = require('./llm');

const HUMAN_DELAY_MIN = 120;
const HUMAN_DELAY_MAX = 480;
const NAV_TIMEOUT = 45000;

// page text snippets that mean "we are blocked, do not guess"
const BLOCKED_PATTERNS = [
  /captcha/i,
  /verify you are human/i,
  /are you a robot/i,
  /security check/i,
  /sign in to continue/i,
  /log in to apply/i,
  /please log in/i,
];

async function runLinks(urls, onStatus, opts = {}) {
  const profile = opts.profile || {};
  const runLog = opts.runLog;
  const waitForResume = opts.waitForResume || (() => Promise.resolve());
  const log = (m) => { runLog && runLog.write(m); };

  const browser =
    opts.browser ||
    (await chromium.launch({
      headless: false, // vision: the user watches the browser
      slowMo: 0, // pacing is done with human-like delays instead
    }));
  const context = await browser.newContext({
    viewport: { width: 1280, height: 850 },
    locale: 'en-US',
  });

  try {
    for (const url of urls) {
      onStatus({ url, status: 'filling' });
      try {
        await processLink(context, url, profile, onStatus, waitForResume, log);
      } catch (err) {
        // one bad link never kills the run
        const reason = `unexpected error: ${err && err.message ? err.message : String(err)}`;
        log(`[failed] ${url} - ${reason}`);
        onStatus({ url, status: 'failed', reason });
      }
    }
  } finally {
    // leave pages open only while paused; when the run ends, close everything
    if (!opts.browser) await browser.close().catch(() => {});
  }
}

async function processLink(context, url, profile, onStatus, waitForResume, log) {
  const page = await context.newPage();
  page.setDefaultTimeout(NAV_TIMEOUT);

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
    await humanDelay();

    // blocked-state detection
    const bodyText = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
    const blocked = BLOCKED_PATTERNS.find((re) => re.test(bodyText));
    if (blocked) {
      const reason = `blocked: page looks like a CAPTCHA/login wall (matched "${blocked}") — do it manually in the open window, then click Resume`;
      log(`[needs-attention] ${url} - ${reason}`);
      onStatus({ url, status: 'needs-attention', reason });
      await waitForResume();
      // after the user handled it, try to continue on the same page
      await page.waitForLoadState('domcontentloaded').catch(() => {});
    }

    const ats = detectAts(page.url(), (await page.title().catch(() => '')) + ' ' + bodyText.slice(0, 2000));
    log(`[${ats}] ${url}`);

    // reach the application form: on ATS job pages the form may be on the
    // same page (most) or behind an "Apply" button (some Greenhouse embeds)
    await openApplicationForm(page, ats);

    const fields = await extractLiveFields(page);
    if (fields.length === 0) {
      const reason = 'no form fields found on the page (unknown page structure or the form did not load)';
      log(`[needs-attention] ${url} - ${reason}`);
      onStatus({ url, status: 'needs-attention', reason });
      await waitForResume();
      return;
    }

    const { matches, customQuestions } = mapFields(fields, profile);

    // fill confident matches with human-like pacing; a select with no
    // matching option is never filled with an arbitrary option
    const unfilledRequired = [];
    for (const m of matches) {
      const filled = await fillField(page, m.field, m.value);
      if (!filled && m.field.required) {
        unfilledRequired.push(m.field.label || m.field.id);
      }
      await humanDelay();
    }

    // resume upload: when the user set a resumePath, a failed/missing upload
    // must not proceed silently to submit — surface it and pause for the user
    const uploadedResume = await uploadResume(page, profile.resumePath, log);
    if (profile.resumePath && !uploadedResume) {
      const reason =
        'needs attention: resume upload failed (no file input found on the page or setInputFiles errored) — attach the resume manually in the open window, then click Resume';
      log(`[needs-attention] ${url} - ${reason}`);
      onStatus({ url, status: 'needs-attention', reason });
      await waitForResume();
      return;
    }

    // custom questions: LLM if configured (settings or env), else needs-attention.
    // Optional questions are only answered when confidently fillable: optional
    // selects are skipped entirely (LLM free text must never reach a select).
    const unanswered = [...unfilledRequired];
    for (const q of customQuestions) {
      if (!q.required && q.type === 'select') {
        log(`[skip] optional select "${q.label || q.id}" left unanswered`);
        continue;
      }
      const answer = await answerWithLlm(q, profile, profile.llm);
      if (answer != null) {
        if (q.type === 'select') {
          // select-type questions only accept a real option label
          const filled = await fillField(page, q, answer);
          if (filled) {
            log(`[llm] answered custom question "${q.label}" via LLM`);
            await humanDelay();
          } else if (q.required) {
            unanswered.push(q.label || q.id);
          }
          continue;
        }
        log(`[llm] answered custom question "${q.label}" via LLM`);
        await fillField(page, q, answer);
        await humanDelay();
      } else if (q.required) {
        unanswered.push(q.label || q.id);
      }
    }

    if (unanswered.length > 0) {
      const reason = `needs attention: ${unanswered.length} required question(s) could not be answered confidently (configure an LLM in Profile Data > AI, or set BIDNOW_LLM_KEY): ${unanswered.slice(0, 5).join('; ')}`;
      log(`[needs-attention] ${url} - ${reason}`);
      onStatus({ url, status: 'needs-attention', reason });
      await waitForResume();
      return;
    }

    // submit
    await clickSubmit(page);
    await humanDelay(400, 900);

    // confirm success: URL change, confirmation text, or no validation errors
    const confirmed = await confirmSuccess(page);
    if (confirmed.ok) {
      log(`[submitted] ${url} - ${confirmed.how}`);
      onStatus({ url, status: 'submitted' });
    } else {
      const reason = `could not confirm submission: ${confirmed.how}`;
      log(`[needs-attention] ${url} - ${reason}`);
      onStatus({ url, status: 'needs-attention', reason });
      await waitForResume();
    }
  } finally {
    // keep pages open while paused; close once this link is resolved
    await page.close().catch(() => {});
  }
}

/* ------------------------------ steps ------------------------------ */

async function openApplicationForm(page, ats) {
  // Greenhouse embeds: application form often behind "Apply Here" button
  const applyButtons = [
    'button:has-text("Apply")',
    'a:has-text("Apply")',
    '[data-testid="apply-button"]',
  ];
  const formVisible = await page
    .locator('form input:not([type=hidden]), form textarea, form [role="textbox"]')
    .first()
    .isVisible({ timeout: 2000 })
    .catch(() => false);
  if (formVisible) return;
  for (const sel of applyButtons) {
    const btn = page.locator(sel).first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click();
      await page.waitForLoadState('domcontentloaded').catch(() => {});
      await humanDelay();
      return;
    }
  }
}

/** Extract Field[] from the live DOM via page.evaluate (same shape as dom-extract). */
async function extractLiveFields(page) {
  return page.evaluate(() => {
    function visible(el) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const st = window.getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
    }
    function labelFor(el) {
      if (el.id) {
        const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (l) return l.innerText.trim();
      }
      let wrap = el.closest('label');
      if (wrap) return wrap.innerText.trim();
      wrap = el.closest('div, section, li, fieldset');
      if (wrap) {
        const l = wrap.querySelector('label');
        if (l) return l.innerText.trim();
      }
      return el.getAttribute('aria-label') || '';
    }
    const out = [];
    document.querySelectorAll('input, textarea, select').forEach((el, i) => {
      const type = el.tagName === 'TEXTAREA' ? 'textarea' : el.tagName === 'SELECT' ? 'select' : (el.getAttribute('type') || 'text').toLowerCase();
      if (['hidden', 'submit', 'button', 'checkbox', 'radio'].includes(type)) return;
      if (!visible(el)) return;
      out.push({
        id: el.id || el.name || `field_${i}`,
        type,
        label: labelFor(el),
        placeholder: el.getAttribute('placeholder') || '',
        name: [el.getAttribute('name'), el.getAttribute('aria-label'), el.getAttribute('autocomplete'), el.id].filter(Boolean).join(' '),
        required: el.required || el.getAttribute('aria-required') === 'true',
        visible: true,
      });
    });
    return out;
  });
}

/** @returns {Promise<boolean>} true when the field was actually filled/selected */
async function fillField(page, field, value) {
  const sel = selectorFor(field);
  const el = page.locator(sel).first();
  if (!(await el.isVisible().catch(() => false))) return false;
  if (field.type === 'select') {
    const options = await el.locator('option').allTextContents().catch(() => []);
    // never guess: only select an option whose text confidently matches
    const pick = options.find((o) => o && o.toLowerCase().includes(String(value).toLowerCase()));
    if (!pick) return false;
    await el.selectOption({ label: pick }).catch(() => {});
    return true;
  }
  await el.click().catch(() => {});
  await el.fill(String(value)).catch(() => {});
  return true;
}

function cssEscape(s) {
  return String(s).replace(/(["\\\]])/g, '\\$1').replace(/([^\w-])/g, '\\$1');
}

function selectorFor(field) {
  return `#${cssEscape(field.id)}, [name="${field.id}"]`;
}

/**
 * Uploads the resume into the first file input on the page.
 * File inputs are usually hidden (styled dropzones), so presence is judged by
 * count only — never by isVisible. Returns true only on real success; returns
 * false when no file input exists or setInputFiles throws. Never swallows the
 * error: the caller surfaces a failed upload instead of submitting without it.
 */
async function uploadResume(page, resumePath, log) {
  if (!resumePath) return false;
  const input = page.locator('input[type="file"]').first();
  if ((await input.count().catch(() => 0)) === 0) {
    log && log('[resume] no file input found on the page — resume not uploaded');
    return false;
  }
  try {
    await input.setInputFiles(resumePath);
    log && log('[resume] uploaded successfully');
    return true;
  } catch (err) {
    log && log(`[resume] setInputFiles failed: ${err && err.message ? err.message : String(err)}`);
    return false;
  }
}

async function clickSubmit(page) {
  const selectors = [
    'button[type="submit"]',
    'input[type="submit"]',
    'button:has-text("Submit")',
    'button:has-text("Submit application")',
    'button:has-text("Send application")',
    'button:has-text("Apply")',
  ];
  for (const sel of selectors) {
    const btn = page.locator(sel).first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click();
      return;
    }
  }
  throw new Error('no submit button found');
}

async function confirmSuccess(page) {
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await humanDelay(600, 1200);
  const text = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
  const success = [
    /application (was |has been )?(successfully )?(submitted|received)/i,
    /thanks?( you)? (for )?(your )?appl/i,
    /your application is (in|complete|on its way)/i,
    /we (have |'ve )?received your application/i,
  ];
  if (success.some((re) => re.test(text))) return { ok: true, how: 'confirmation text shown' };
  const errors = await page
    .locator('[class*="error"], [role="alert"]')
    .allTextContents()
    .catch(() => []);
  if (errors.some((e) => String(e).trim())) {
    return { ok: false, how: `validation errors: ${errors.filter(Boolean).slice(0, 3).join(' | ')}` };
  }
  if (page.url() !== text) {
    // URL changed after submit is weak evidence; treat unknown as needing attention
  }
  return { ok: false, how: 'no confirmation text found after submit' };
}

/* ------------------------------ utils ------------------------------ */

function humanDelay(min = HUMAN_DELAY_MIN, max = HUMAN_DELAY_MAX) {
  const ms = Math.floor(min + Math.random() * (max - min));
  return new Promise((r) => setTimeout(r, ms));
}

/** Parse the textarea content into clean, deduplicated URLs. */
function parseLinks(text) {
  const seen = new Set();
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const url = line.trim();
    if (url && !seen.has(url)) {
      seen.add(url);
      out.push(url);
    }
  }
  return out;
}

module.exports = { runLinks, parseLinks };
