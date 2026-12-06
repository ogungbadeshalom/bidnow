'use strict';
/**
 * Live verification harness (does NOT ship; tmp only).
 * Reuses the real pipeline internals but STOPS at the submit step:
 *  - never clicks final submit on a real application
 *  - screenshots the filled form before stopping
 *  - supports the error-handling test (closing the tab mid-run)
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');
const { detectAts, detectAtsFromFrameUrls, mapFields } = require('../src/main/field-mapping');
const { isApplicationFormDocument } = require('../src/main/form-probe');
const { answerWithLlm } = require('../src/main/llm');

const SHOTS = path.join(__dirname, '..', 'verification-screenshots');
const SHOT_SLUG = {
  'https://boards.greenhouse.io/chime/jobs/8614188002?gh_jid=8614188002': '1-greenhouse-chime',
  'https://jobs.lever.co/palantir/a576c5ef-2a51-4522-9c98-bca5ac2abbb3': '2-lever-palantir',
  'https://jobs.ashbyhq.com/plaid/8d8378cf-edf2-4c86-afcc-49df91ece2e4': '3-ashby-plaid-a',
  'https://jobs.ashbyhq.com/plaid/ba9d3d9d-7df9-4cbe-98e8-0f33f3ccc847': '4-ashby-plaid-b',
  'https://www.asana.com/jobs/apply/7964297?gh_jid=7964297': '5-asana-greenhouse',
};
const CLOSE_TAB_URL = 'https://jobs.lever.co/palantir/a576c5ef-2a51-4522-9c98-bca5ac2abbb3'; // error-handling test target

const PROFILE = JSON.parse(fs.readFileSync(path.join(__dirname, 'profile.json'), 'utf8'));

function humanDelay(min = 120, max = 480) {
  return new Promise((r) => setTimeout(r, Math.floor(min + Math.random() * (max - min))));
}

// ---- pipeline internals copied verbatim from src/main/pipeline.js ----
async function openApplicationForm(page, ats) {
  const hasApplicationForm = async (frame) => {
    try { return await frame.evaluate(isApplicationFormDocument); } catch { return false; }
  };
  const top = page.mainFrame ? page.mainFrame() : page;
  if (await hasApplicationForm(top)) return { frame: top, clickedApply: false };
  if (typeof page.frames === 'function') {
    for (const frame of page.frames()) {
      if (frame !== top && (await hasApplicationForm(frame))) return { frame, clickedApply: false };
    }
  }
  const applyButtons = [
    'button:has-text("Apply")', 'a:has-text("Apply")', '[data-testid="apply-button"]',
    '[aria-label="Apply now"]', '[aria-label*="apply" i]',
  ];
  const candidates = typeof page.frames === 'function' ? page.frames() : [top];
  let clickedApply = false;
  for (const frame of candidates) {
    if (clickedApply) break;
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
  if (typeof page.frames === 'function') {
    for (let attempt = 0; attempt < 20; attempt++) {
      await humanDelay(600, 1000);
      for (const frame of page.frames()) {
        if (await hasApplicationForm(frame)) return { frame, clickedApply };
      }
    }
  }
  return { frame: top, clickedApply };
}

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

async function fillFrameField(frame, field, value) {
  const sel = `#${String(field.id).replace(/(["\\\]])/g, '\\$1').replace(/([^\w-])/g, '\\$1')}, [name="${field.id}"]`;
  const el = frame.locator(sel).first();
  if (!(await el.isVisible().catch(() => false))) return false;
  if (field.type === 'select') {
    const options = await el.locator('option').allTextContents().catch(() => []);
    const pick = options.find((o) => o && o.toLowerCase().includes(String(value).toLowerCase()));
    if (!pick) return false;
    await el.selectOption({ label: pick }).catch(() => {});
    return true;
  }
  await el.click().catch(() => {});
  await el.fill(String(value)).catch(() => {});
  return true;
}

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

async function uploadResume(pageOrFrame, resumePath, log) {
  if (!resumePath) return false;
  const isPage = typeof pageOrFrame.frames === 'function';
  const targets = isPage ? pageOrFrame.frames() : [pageOrFrame];
  for (const frame of targets) {
    const input = frame.locator('input[type="file"]').first();
    if ((await input.count().catch(() => 0)) === 0) continue;
    try {
      await input.setInputFiles(resumePath);
      log('[resume] uploaded successfully');
      return true;
    } catch (err) {
      log(`[resume] setInputFiles failed: ${err && err.message ? err.message : String(err)}`);
      return false;
    }
  }
  log('[resume] no file input found on the page — resume not uploaded');
  return false;
}

// ---- harness-specific ----
async function shot(frame, name, note) {
  const target = frame || page;
  const file = path.join(SHOTS, `${name}.png`);
  try {
    // frame === page? screenshot page; else screenshot the frame's element? simplest: full page
    await page.screenshot({ path: file, fullPage: true });
    console.log(`  [shot] ${file}`);
  } catch (e) {
    console.log(`  [shot FAILED] ${name}: ${e.message}`);
  }
}

let page = null;
let results = [];
let closeTabAfterNav = false;

async function processLink(context, url) {
  page = await context.newPage();
  page.setDefaultTimeout(45000);
  const slug = SHOT_SLUG[url] || url.replace(/[^a-z0-9]+/gi, '-').slice(0, 40);
  const res = { url, slug, ats: '?', filled: 0, skipped: 0, customQuestions: 0, resumeUploaded: false, stoppedAt: '', reason: '', shot: '' };
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => console.log(`  goto: ${e.message.split('\n')[0]}`));
    // Ashby CDN is flaky from this machine: give the SPA up to 90s to render,
    // reloading once more if the Apply button never shows (user-level retry)
    let ashbyReady = await page.waitForSelector('button:has-text("Apply")', { timeout: 90000 }).then(() => true).catch(() => false);
    if (!ashbyReady && /ashbyhq\.com/.test(url)) {
      console.log('  [retry] Apply button never rendered; reloading once');
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      ashbyReady = await page.waitForSelector('button:has-text("Apply")', { timeout: 90000 }).then(() => true).catch(() => false);
      console.log(`  [retry] second try: ${ashbyReady}`);
    }
    await humanDelay();

    if (closeTabAfterNav && url === CLOSE_TAB_URL && !process.argv.includes('--midfill')) {
      console.log(`  [TEST] closing the pipeline's tab mid-run for ${slug}...`);
      await page.close();
      closeTabAfterNav = false;
      // wait like the pipeline would if it kept working with a dead page
      try {
        await page.waitForLoadState('domcontentloaded', { timeout: 5000 });
      } catch (e) {
        console.log(`  [TEST] waitForLoadState after close: ${e.message.split('\n')[0]}`);
      }
      try {
        await page.title();
        console.log('  [TEST] page.title() after close: resolved (!)');
      } catch (e) {
        console.log(`  [TEST] page.title() after close throws: ${e.message.split('\n')[0]}`);
      }
      res.stoppedAt = 'error-test: tab closed';
      res.reason = 'tab closed mid-run (error-handling test)';
      results.push(res);
      page = null;
      return;
    }

    await humanDelay();
    const bodyText = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
    const topAts = detectAts(page.url(), (await page.title().catch(() => '')) + ' ' + bodyText.slice(0, 2000));
    const frameUrls = page.frames().map((f) => { try { return f.url(); } catch { return ''; } });
    const frameAts = detectAtsFromFrameUrls([page.url(), ...frameUrls]);
    const ats = frameAts === 'generic' ? topAts : frameAts;
    res.ats = ats;
    console.log(`  [ats] ${ats}`);

    const { frame: formFrame, clickedApply } = await openApplicationForm(page, ats);
    res.clickedApply = clickedApply;
    console.log(`  [form] clickedApply=${clickedApply}`);

    const fields = await extractLiveFields(formFrame);
    console.log(`  [fields] ${fields.length} visible`);
    if (fields.length === 0) {
      res.stoppedAt = 'needs-attention';
      res.reason = clickedApply ? 'clicked apply trigger but no form appeared' : 'no form fields found';
      await shot(formFrame, `${slug}-no-form`);
      results.push(res);
      return;
    }

    const { matches, customQuestions } = mapFields(fields, PROFILE);
    res.customQuestions = customQuestions.length;
    console.log(`  [map] matches=${matches.length} custom=${customQuestions.length}`);

    const unfilledRequired = [];
    for (const m of matches) {
      const filled = await fillField(formFrame, m.field, m.value);
      console.log(`    fill "${m.field.label || m.field.id}" (${m.field.type}) <- "${m.value}" => ${filled ? 'OK' : 'SKIP'} (conf ${m.confidence})`);
      if (filled) res.filled++; else res.skipped++;
      if (!filled && m.field.required) unfilledRequired.push(m.field.label || m.field.id);
      await humanDelay();
    }

    const uploadedResume = await uploadResume(formFrame, PROFILE.resumePath, console.log);
    res.resumeUploaded = uploadedResume;
    if (closeTabAfterNav && url === CLOSE_TAB_URL) {
      console.log(`  [TEST] closing tab MID-FILL (after ${res.filled} fields filled + resume)...`);
      await page.close();
      closeTabAfterNav = false;
      // pipeline would now try LLM calls / screenshot against a dead page
      try {
        await page.waitForTimeout(1000);
        console.log('  [TEST] waitForTimeout after close: resolved');
      } catch (e) { console.log(`  [TEST] waitForTimeout after close throws: ${e.message.split('\n')[0]}`); }
      res.stoppedAt = 'error-test: tab closed mid-fill';
      res.reason = 'tab closed mid-fill (error-handling test)';
      results.push(res);
      return;
    }

    const unanswered = [...unfilledRequired];
    for (const q of customQuestions) {
      if (!q.required && q.type === 'select') { console.log(`    skip optional select "${q.label}"`); continue; }
      const answer = await answerWithLlm(q, PROFILE, PROFILE.llm);
      if (answer != null) {
        const ok = await fillField(formFrame, q, answer);
        res.filled += ok ? 1 : 0;
        console.log(`    llm "${q.label}" => filled=${ok} (value "${String(answer).slice(0, 60)}")`);
      } else if (q.required) {
        unanswered.push(q.label || q.id);
        console.log(`    unanswered required "${q.label || q.id}"`);
      }
    }

    // screenshot BEFORE submit — the critical user requirement
    await shot(formFrame, `${slug}-filled`);
    res.shot = `${slug}-filled.png`;

    if (unanswered.length > 0) {
      res.stoppedAt = 'needs-attention (before submit)';
      res.reason = `${unanswered.length} required unanswered: ${unanswered.slice(0, 5).join('; ')}`;
    } else {
      res.stoppedAt = 'submit step (NOT clicked)';
      res.reason = 'form fully filled; submit intentionally not clicked';
    }
    results.push(res);
  } catch (err) {
    console.log(`  [FAILED] ${err.message.split('\n')[0]}`);
    res.stoppedAt = 'failed';
    res.reason = err.message.split('\n')[0];
    try { await page.screenshot({ path: path.join(SHOTS, `${slug}-error.png`), fullPage: true }); } catch {}
    results.push(res);
  } finally {
    if (page) { await page.close().catch(() => {}); page = null; }
  }
}

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const urls = Object.keys(SHOT_SLUG);
  const closeTab = process.argv.includes('--close-tab');
  closeTabAfterNav = closeTab;
  const subset = process.argv.filter((a) => SHOT_SLUG[a]);
  const list = subset.length ? subset : urls;

  const browser = await chromium.launch({ headless: false, slowMo: 0 });
  const context = await browser.newContext({ viewport: { width: 1280, height: 850 }, locale: 'en-US' });
  for (const url of list) {
    console.log(`\n=== ${SHOT_SLUG[url] || url} ===`);
    await processLink(context, url);
  }
  await browser.close().catch(() => {});
  fs.writeFileSync(path.join(__dirname, 'results.json'), JSON.stringify(results, null, 2));
  console.log('\n=== RESULTS ===');
  for (const r of results) {
    console.log(`${r.slug}: ats=${r.ats} filled=${r.filled} resume=${r.resumeUploaded} stopped=${r.stoppedAt} :: ${r.reason}`);
  }
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(1); });
