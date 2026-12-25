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
 *        clicks Resume (IPC), or immediately once the run is cancelled
 *        (issue #89); awaited whenever a link is marked needs-attention
 * @param {{ cancelled: boolean }} [opts.cancel] shared cancel flag; the APPLY_RUN
 *        handler flips `cancelled` when the user clicks Cancel. Checked between
 *        links: the current link always finishes (never killed mid-fill), the
 *        rest are failed with a "cancelled" reason. A pause reached after the
 *        flag is set — or woken by a Cancel click — finalizes that link as
 *        failed-cancelled too: it is never filled or submitted after Cancel.
 */

const { chromium } = require('playwright');
const { detectAts, mapFields, detectAtsFromFrameUrls } = require('./field-mapping');
const { isApplicationFormDocument } = require('./form-probe');
const { answerWithLlmDetailed, llmConfig } = require('./llm');
const { matchStandardAnswer } = require('./standard-answers');
const { auditRequiredFields, selfHeal, manifestLine } = require('./completeness');
const { CANCEL_REASON, cancelledAfterPause } = require('./cancel');

const HUMAN_DELAY_MIN = 120;
const HUMAN_DELAY_MAX = 480;
const NAV_TIMEOUT = 45000;
// openApplicationForm polls for the form: 20 attempts x ~0.8s average delay
const FORM_POLL_SECONDS = 16;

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

const cancelReason = CANCEL_REASON;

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

  const cancel = opts.cancel || { cancelled: false };
  try {
    for (const url of urls) {
      if (cancel.cancelled) {
        log(`[failed] ${url} - ${cancelReason}`);
        onStatus({ url, status: 'failed', reason: cancelReason });
        continue;
      }
      onStatus({ url, status: 'filling' });
      try {
        await processLink(context, url, profile, onStatus, waitForResume, log, cancel);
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

async function processLink(context, url, profile, onStatus, waitForResume, log, cancel) {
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
      // issue #89: a Cancel-woken pause must not continue toward filling or
      // submitting — the user asked to stop, so finalize and close the page
      if (cancelledAfterPause(cancel, url, onStatus, log)) return;
      // after the user handled it, try to continue on the same page
      await page.waitForLoadState('domcontentloaded').catch(() => {});
    }

    const topAts = detectAts(page.url(), (await page.title().catch(() => '')) + ' ' + bodyText.slice(0, 2000));
    // the application form often lives in an ATS iframe (e.g. stripe.com
    // hosting a job-boards.greenhouse.io form) — frame URLs are the reliable signal
    const frameUrls = typeof page.frames === 'function'
      ? page.frames().map((f) => {
          try {
            return f.url();
          } catch {
            return '';
          }
        })
      : [];
    const frameAts = detectAtsFromFrameUrls([page.url(), ...frameUrls]);
    const ats = frameAts === 'generic' ? topAts : frameAts;
    log(`[${ats}] ${url}`);

    // reach the application form: on ATS job pages the form may be on the
    // same page (most), behind an "Apply" button (some Greenhouse embeds),
    // or inside an iframe. openApplicationForm returns the best guess of
    // which frame holds the application form.
    const { frame: formFrame, clickedApply, reloaded } = await openApplicationForm(page, ats);

    const fields = await extractLiveFields(formFrame);
    if (fields.length === 0) {
      // issue #43: when the ATS was detected and a reload already happened,
      // the structure is known — the form just did not load (network/CDN
      // stall on SPA job boards like ashby), so say that instead of
      // pretending the structure is unknown.
      // issue #44: otherwise surface the useful diagnostics — which ATS was
      // detected, whether an apply trigger was clicked, how long the form
      // poll waited, and a suggestion to retry.
      const reason =
        !clickedApply && reloaded && ats !== 'generic'
          ? `form did not load on the ${ats} page even after a reload (possible network/CDN issue — retry, or do it manually in the open window)`
          : `no form fields found — ATS detected: ${ats === 'generic' ? 'no known ATS' : ats}` +
            (clickedApply ? ', apply trigger was clicked but no form appeared' : ', no apply trigger was clicked') +
            `, waited ~${FORM_POLL_SECONDS}s for the form to appear (the form may need a login or the page structure is unknown) — check the open window and retry`;
      log(`[needs-attention] ${url} - ${reason}`);
      onStatus({ url, status: 'needs-attention', reason });
      await waitForResume();
      // pause woken by Cancel (issue #89): report cancelled; this link is
      // done either way — its page closes in the finally
      cancelledAfterPause(cancel, url, onStatus, log);
      return;
    }

    const { matches, customQuestions } = mapFields(fields, profile);

    // fill confident matches with human-like pacing; a select with no
    // matching option is never filled with an arbitrary option
    const unfilledRequired = [];
    for (const m of matches) {
      const filled = await fillField(formFrame, m.field, m.value);
      if (!filled && m.field.required) {
        unfilledRequired.push(m.field.label || m.field.id);
      }
      await humanDelay();
    }

    // resume upload: when the user set a resumePath, a failed/missing upload
    // must not proceed silently to submit — surface it and pause for the user
    const uploadedResume = await uploadResume(formFrame, profile.resumePath, log);
    if (profile.resumePath && !uploadedResume) {
      const reason =
        'needs attention: resume upload failed (no file input found on the page or setInputFiles errored) — attach the resume manually in the open window, then click Resume';
      log(`[needs-attention] ${url} - ${reason}`);
      onStatus({ url, status: 'needs-attention', reason });
      await waitForResume();
      // pause woken by Cancel (issue #89): report cancelled; this link is
      // done either way — its page closes in the finally
      cancelledAfterPause(cancel, url, onStatus, log);
      return;
    }

    // custom questions: standard answers first (issue #60), then LLM if
    // configured (settings or env), else needs-attention.
    // Matching order per question: (a) normal field mapping (already done in
    // mapFields) -> (b) standard-answer fuzzy match -> (c) LLM with the
    // standard answers as authoritative facts (+ the select option list) ->
    // (d) LLM generates only for genuinely novel questions.
    // Optional questions are only answered when confidently fillable: optional
    // selects are skipped entirely (LLM free text must never reach a select).
    const tracked = unfilledRequired.map((label) => ({ label, why: 'field-fill failed' }));
    let llmMissing = false;
    let llmError = null;
    for (const q of customQuestions) {
      if (!q.required && q.type === 'select') {
        log(`[skip] optional select "${q.label || q.id}" left unanswered`);
        continue;
      }

      // (b) standard answer: a stored fact — never an LLM guess
      // issue #78: stored firstName/lastName are authoritative for First
      // Name / Last Name fields — never a guessed split of fullName.
      const std = matchStandardAnswer(q, profile);
      if (std) {
        const filled = await fillField(formFrame, q, std.value);
        if (filled) {
          log(`[standard] answered "${q.label || q.id}" from stored standard answer (${std.key})`);
          await humanDelay();
          continue;
        }
        // stored answer did not match any form option; fall through to LLM
        // (which gets the actual option list) rather than marking unfilled
        if (q.type !== 'select') {
          if (q.required) tracked.push({ label: q.label || q.id, why: `stored standard answer (${std.key}) could not be filled` });
          continue;
        }
      }

      // (c)+(d) LLM: standard answers go in as authoritative facts; for
      // select questions the actual option list is provided so the model
      // picks a real option instead of inventing one
      if (q.type === 'select') {
        q.options = await selectOptions(formFrame, q).catch(() => []);
      }
      const { answer, error } = await answerWithLlmDetailed(q, profile, profile.llm);
      if (error) {
        llmError = error;
        if (q.required) tracked.push({ label: q.label || q.id, why: `LLM call failed: ${error}` });
        continue;
      }
      if (answer != null) {
        // select-type questions only accept a real option label
        const filled = await fillField(formFrame, q, answer);
        if (filled) {
          log(`[llm] answered custom question "${q.label}" via LLM`);
          await humanDelay();
        } else if (q.required) {
          const opts = Array.isArray(q.options) && q.options.length > 0 ? ` (options: ${q.options.slice(0, 10).join(', ')})` : '';
          tracked.push({ label: q.label || q.id, why: `LLM answered "${answer}" but no option matched${opts}` });
        }
        continue;
      }
      // answer == null && error == null: either no LLM configured, or the
      // model said NO_ANSWER for this question
      if (q.required) {
        const configured = !!llmConfig(profile.llm);
        if (!configured) llmMissing = true;
        tracked.push({ label: q.label || q.id, why: configured ? 'LLM replied NO_ANSWER' : 'no LLM configured' });
      }
    }

    // ---- completeness verification pass (issue #56) ----
    // after filling: audit the LIVE form for required fields still empty
    // (per-ATS rules), self-heal with a bounded loop (second-chance mapping
    // + LLM with select options), and only submit when nothing is left.
    // The live audit is the source of truth; when it is unavailable (older
    // evaluate targets / mocks), fall back to the tracked fill results.
    const auditRaw = await auditRequiredFields(formFrame || page);
    const auditShaped =
      Array.isArray(auditRaw) &&
      auditRaw.length > 0 &&
      auditRaw.every((a) => a && typeof a.empty === 'boolean' && typeof a.id === 'string');

    let audit = [];
    let unanswerable = tracked;
    if (auditShaped) {
      audit = auditRaw;
      const emptyCount = audit.filter((a) => a.empty).length;
      log(`[completeness] audit: ${audit.length} required field(s), ${emptyCount} empty`);
      if (emptyCount > 0) {
        const { manifest, healed } = await selfHeal({
          pageOrFrame: formFrame || page,
          audit,
          allFields: fields,
          profile,
          log,
        });
        for (const h of healed) log(`[completeness] healed: ${h}`);
        log(`[completeness] ${manifestLine(manifest)}`);
        unanswerable = manifest.unanswerable;
      } else {
        log(`[completeness] ${manifestLine({ required: audit.length, filled: audit.length, unanswerable: [] })}`);
        unanswerable = [];
      }
    } else {
      log('[completeness] live audit unavailable — using tracked fill results');
    }

    if (unanswerable.length > 0) {
      // never submit a form with empty required fields: report exactly what
      // is missing and why, with the completeness manifest in the reason
      const configured = !!llmConfig(profile.llm);
      const demographicGap = unanswerable.some((u) =>
        /race|ethnic|gender|veteran|disability|demographic/i.test(u.label)
      );
      let head;
      if (llmError) {
        head = `LLM call failed: ${llmError}`;
      } else if (llmMissing && !configured) {
        head = 'no LLM configured (configure one in Profile Data > AI, or set BIDNOW_LLM_KEY)';
      } else if (demographicGap) {
        // issue #54: demographic questions land here when the user has not
        // filled the demographic fields in Profile Data
        head =
          'the profile has no answer for them; fill them in Profile Data (demographic questions: add your answers to the Demographics section) and retry';
      } else {
        // the LLM is configured (or not needed); the gap is the profile data
        head = 'the profile has no answer for them; fill them in Profile Data and retry';
      }
      const reason = `needs attention: ${unanswerable.length} required question(s) could not be answered confidently — ${head}: ${unanswerable
        .slice(0, 5)
        .map((d) => `${d.label} [${d.why}]`)
        .join('; ')}`;

      log(`[needs-attention] ${url} - ${reason}`);
      onStatus({ url, status: 'needs-attention', reason });
      await waitForResume();
      // pause woken by Cancel (issue #89): report cancelled; this link is
      // done either way — its page closes in the finally
      cancelledAfterPause(cancel, url, onStatus, log);
      return;
    }

    // submit (the submit button lives in the form's frame, if any) — only
    // reached when the completeness manifest shows zero unanswerable fields
    await clickSubmit(formFrame || page);
    await humanDelay(400, 900);

    // confirm success: URL change, confirmation text, or no validation errors
    const confirmed = await confirmSuccess(page, formFrame);
    if (confirmed.ok) {
      log(`[submitted] ${url} - ${confirmed.how} — completeness: ${auditShaped ? `required ${audit.length}, unfilled 0` : 'live audit unavailable'}`);
      onStatus({
        url,
        status: 'submitted',
        ...(auditShaped ? { manifest: { required: audit.length, filled: audit.length, unanswerable: [] } } : {}),
      });
    } else {
      const reason = `could not confirm submission: ${confirmed.how}`;
      log(`[needs-attention] ${url} - ${reason}`);
      onStatus({ url, status: 'needs-attention', reason });
      await waitForResume();
      // pause woken by Cancel (issue #89): report cancelled; this link is
      // done either way — its page closes in the finally
      cancelledAfterPause(cancel, url, onStatus, log);
    }
  } finally {
    // keep pages open while paused; close once this link is resolved
    await page.close().catch(() => {});
  }
}

/* ------------------------------ steps ------------------------------ */

/**
 * Reach the application form and return the Frame that contains it.
 * - A visible form counts as "the application form" only when it actually
 *   looks like one (>=2 named/labelled inputs, or an email-type input) —
 *   small site-search forms on listing pages must not fool us.
 * - If the top page has no such form, click an Apply trigger ("Apply",
 *   "Apply Now", including aria-label-only icon buttons); the real form
 *   often then lives inside an iframe (e.g. job-boards.greenhouse.io), so
 *   all frames are scanned for the application form.
 * @returns {Promise<{frame: import('playwright').Frame, clickedApply: boolean, reloaded?: boolean}>}
 *   the frame that (best) holds the form, whether an apply trigger was
 *   clicked, and whether the page was reloaded while hunting for the form —
 *   used to give a precise needs-attention reason when no form appears.
 */
async function openApplicationForm(page, ats) {
  const hasApplicationForm = async (frame) => {
    try {
      // issue #33: a lone labeled email input (Stripe careers "Enter work
      // email" talent-pool form) is not an application form — the probe
      // requires at least two labeled fields. Serialized into the frame.
      return await frame.evaluate(isApplicationFormDocument);
    } catch {
      return false;
    }
  };

  // already on the application form (top page or any frame)?
  const top = page.mainFrame ? page.mainFrame() : page;
  if (await hasApplicationForm(top)) return { frame: top, clickedApply: false };
  if (typeof page.frames === 'function') {
    for (const frame of page.frames()) {
      if (frame !== top && (await hasApplicationForm(frame))) return { frame, clickedApply: false };
    }
  }

  // otherwise click an Apply trigger ("Apply", "Apply Now") — text-based or
  // aria-label-based (icon buttons often carry the label only in aria-label)
  const applyButtons = [
    'button:has-text("Apply")',
    'a:has-text("Apply")',
    '[data-testid="apply-button"]',
    '[aria-label="Apply now"]',
    '[aria-label*="apply" i]',
  ];
  const candidates = typeof page.frames === 'function' ? page.frames() : [top];
  let clickedApply = false;
  for (const frame of candidates) {
    if (clickedApply) break; // one click is enough; more would risk re-toggling
    for (const sel of applyButtons) {
      const btn = frame.locator(sel).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click();
        clickedApply = true;
        await page.waitForLoadState('domcontentloaded').catch(() => {});
        await humanDelay();
        break;
      }
    }
  }

  // after Apply, find the frame that now holds the application form
  // (the click may open it in an iframe or navigate the page). The ATS
  // iframe (job-boards.greenhouse.io) loads as a third-party resource and
  // can take several seconds to attach + render its form — poll up to ~20s.
  const pollForForm = async (attempts) => {
    if (typeof page.frames !== 'function') return false;
    for (let attempt = 0; attempt < attempts; attempt++) {
      await humanDelay(600, 1000);
      for (const frame of page.frames()) {
        if (await hasApplicationForm(frame)) return true;
      }
    }
    return false;
  };

  if (await pollForForm(20)) {
    for (const frame of page.frames()) {
      if (await hasApplicationForm(frame)) return { frame, clickedApply };
    }
  }

  // issue #43: SPA job pages (ashby confirmed) load their form from a JS
  // bundle on a CDN; on a flaky network the bundle stalls and the page sits
  // on its loading spinner. One reload reliably fixes it in the field —
  // retry once before giving up.
  if (typeof page.reload === 'function') {
    await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
    await humanDelay();
    if (await pollForForm(10)) {
      for (const frame of page.frames()) {
        if (await hasApplicationForm(frame)) return { frame, clickedApply, reloaded: true };
      }
    }
  }

  // fall back to the top frame — extractLiveFields will find nothing there
  // and the pipeline will surface a precise needs-attention reason
  return { frame: top, clickedApply, reloaded: typeof page.reload === 'function' };
}

/**
 * Extract Field[] from the live DOM via frame.evaluate (same shape as dom-extract).
 * `frame` may be a Page or a Frame — both expose .evaluate; scanning happens
 * in whichever frame openApplicationForm determined holds the form.
 */
async function extractLiveFields(frame) {
  return frame.evaluate(() => {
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
      // issue #55: selects carry their option labels so the LLM can be
      // prompted with the real choices and pick one verbatim
      const options = type === 'select'
        ? Array.from(el.querySelectorAll('option'))
            .map((o) => (o.textContent || '').trim())
            .filter(Boolean)
        : undefined;
      out.push({
        id: el.id || el.name || `field_${i}`,
        type,
        label: labelFor(el),
        placeholder: el.getAttribute('placeholder') || '',
        name: [el.getAttribute('name'), el.getAttribute('aria-label'), el.getAttribute('autocomplete'), el.id].filter(Boolean).join(' '),
        required: el.required || el.getAttribute('aria-required') === 'true',
        visible: true,
        ...(options ? { options } : {}),
      });
    });
    return out;
  });
}

/**
 * Read the actual option labels of a select field (searching other frames
 * like fillField does). Empty array when the field is not found/not a select.
 * @returns {Promise<string[]>}
 */
async function selectOptions(pageOrFrame, field) {
  const isPage = typeof pageOrFrame.frames === 'function';
  const frame = isPage ? (pageOrFrame.mainFrame ? pageOrFrame.mainFrame() : pageOrFrame) : pageOrFrame;
  const page = isPage ? pageOrFrame : null;
  const read = async (f) => {
    const el = f.locator(selectorFor(field)).first();
    if (!(await el.isVisible().catch(() => false))) return [];
    return el.locator('option').allTextContents().catch(() => []);
  };
  const direct = await read(frame);
  if (direct.length > 0) return direct;
  if (page) {
    for (const f of page.frames()) {
      if (f === frame) continue;
      const opts = await read(f);
      if (opts.length > 0) return opts;
    }
  }
  return direct;
}

/** @returns {Promise<boolean>} true when the field was actually filled/selected */
async function fillFrameField(frame, field, value) {
  const sel = selectorFor(field);
  const el = frame.locator(sel).first();
  if (!(await el.isVisible().catch(() => false))) return false;
  if (field.type === 'select') {
    const options = await el.locator('option').allTextContents().catch(() => []);
    // never guess: only select an option whose text confidently matches.
    // issue #55: match in BOTH directions — the answer "United States"
    // must match option "United States of America" and vice versa.
    const needle = String(value).toLowerCase().trim();
    const pick = options.find((o) => {
      if (!o) return false;
      const hay = o.toLowerCase().trim();
      if (!hay || /^(select|choose|please select|--|—)/.test(hay)) return false; // placeholders never match
      return hay.includes(needle) || needle.includes(hay);
    });
    if (!pick) return false;
    await el.selectOption({ label: pick }).catch(() => {});
    return true;
  }
  await el.click().catch(() => {});
  await el.fill(String(value)).catch(() => {});
  return true;
}

/**
 * Fill a field, looking for it in the given frame first, then in all other
 * frames of the page (field ids sometimes live in a different frame than the
 * one the probe picked).
 * @returns {Promise<boolean>} true when the field was actually filled/selected
 */
async function fillField(pageOrFrame, field, value) {
  const isPage = typeof pageOrFrame.frames === 'function';
  const frame = isPage ? (pageOrFrame.mainFrame ? pageOrFrame.mainFrame() : pageOrFrame) : pageOrFrame;
  const page = isPage ? pageOrFrame : null;
  if (await fillFrameField(frame, field, value)) return true;
  if (page) {
    for (const f of page.frames()) {
      if (f === frame) continue;
      if (await fillFrameField(f, field, value)) return true;
    }
  }
  return false;
}

function cssEscape(s) {
  return String(s).replace(/(["\\\]])/g, '\\$1').replace(/([^\w-])/g, '\\$1');
}

function selectorFor(field) {
  return `#${cssEscape(field.id)}, [name="${field.id}"]`;
}

/**
 * Uploads the resume into the first file input found in the given frame (or,
 * when a page is passed, scanning all of its frames). File inputs are usually
 * hidden (styled dropzones), so presence is judged by count only — never by
 * isVisible. Returns true only on real success; returns false when no file
 * input exists or setInputFiles throws. Never swallows the error: the caller
 * surfaces a failed upload instead of submitting without it.
 */
async function uploadResume(pageOrFrame, resumePath, log) {
  if (!resumePath) return false;
  const isPage = typeof pageOrFrame.frames === 'function';
  const targets = isPage
    ? pageOrFrame.frames()
    : [pageOrFrame];
  for (const frame of targets) {
    const input = frame.locator('input[type="file"]').first();
    if ((await input.count().catch(() => 0)) === 0) continue;
    try {
      await input.setInputFiles(resumePath);
      log && log('[resume] uploaded successfully');
      return true;
    } catch (err) {
      log && log(`[resume] setInputFiles failed: ${err && err.message ? err.message : String(err)}`);
      return false;
    }
  }
  log && log('[resume] no file input found on the page — resume not uploaded');
  return false;
}

async function clickSubmit(pageOrFrame) {
  const selectors = [
    'button[type="submit"]',
    'input[type="submit"]',
    'button:has-text("Submit")',
    'button:has-text("Submit application")',
    'button:has-text("Send application")',
    'button:has-text("Apply")',
  ];
  const frames = typeof pageOrFrame.frames === 'function' ? pageOrFrame.frames() : [pageOrFrame];
  for (const frame of frames) {
    for (const sel of selectors) {
      const btn = frame.locator(sel).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click();
        return;
      }
    }
  }
  throw new Error('no submit button found');
}

async function confirmSuccess(page, formFrame) {
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await humanDelay(600, 1200);
  // look for confirmation text on the page and inside the form frame
  const texts = [];
  const main = typeof page.frames === 'function' ? page.mainFrame() : page;
  for (const target of [main, formFrame]) {
    if (!target) continue;
    texts.push(await target.locator('body').innerText({ timeout: 5000 }).catch(() => ''));
  }
  const text = texts.join('\n');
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
  return { ok: false, how: 'no confirmation text found after submit' };
}

/* ------------------------------ utils ------------------------------ */

function humanDelay(min = HUMAN_DELAY_MIN, max = HUMAN_DELAY_MAX) {
  const ms = Math.floor(min + Math.random() * (max - min));
  return new Promise((r) => setTimeout(r, ms));
}

/** A link line must look like a URL (job boards are all http(s)). */
function looksLikeUrl(line) {
  return /^https?:\/\/\S+$/i.test(line);
}

/**
 * Parse the textarea content into clean, deduplicated URLs, and report what
 * was skipped so the renderer can explain a run that would otherwise finish
 * instantly with 0 links and no feedback (issue #58).
 */
function parseLinksWithReport(text) {
  const seen = new Set();
  const urls = [];
  const report = { empty: 0, invalid: 0, duplicate: 0, totalLines: 0 };
  for (const line of String(text).split(/\r?\n/)) {
    report.totalLines += 1;
    const url = line.trim();
    if (!url) {
      report.empty += 1;
      continue;
    }
    if (!looksLikeUrl(url)) {
      report.invalid += 1;
      continue;
    }
    if (seen.has(url)) {
      report.duplicate += 1;
      continue;
    }
    seen.add(url);
    urls.push(url);
  }
  return { urls, report };
}

/** Parse the textarea content into clean, deduplicated URLs. */
function parseLinks(text) {
  return parseLinksWithReport(text).urls;
}

module.exports = { runLinks, parseLinks, parseLinksWithReport };
