const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch({ headless: false });
  const p = await (await b.newContext({ viewport: { width: 1280, height: 850 } })).newPage();
  await p.goto('https://jobs.ashbyhq.com/plaid/8d8378cf-edf2-4c86-afcc-49df91ece2e4', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log('goto:', e.message.split('\n')[0]));
  // wait for the Apply button to actually appear (SPA render), up to 60s
  await p.waitForSelector('button:has-text("Apply")', { timeout: 60000 }).then(() => console.log('apply button appeared')).catch((e) => console.log('no apply button:', e.message.split('\n')[0]));
  await p.waitForTimeout(5000);
  // count inputs at various times
  for (const wait of [0, 5000, 10000]) {
    if (wait) await p.waitForTimeout(5000);
    const counts = await p.evaluate(() => ({
      inputs: document.querySelectorAll('input').length,
      forms: document.querySelectorAll('form').length,
      buttons: [...document.querySelectorAll('button')].map((x) => x.innerText.trim()).filter(Boolean).slice(0, 10),
      nonVisibleInputs: [...document.querySelectorAll('input')].filter((el) => { const r = el.getBoundingClientRect(); return r.width <= 0 || r.height <= 0; }).length,
    }));
    console.log(`t+${wait}:`, JSON.stringify(counts));
  }
  // try clicking the Apply button and see what happens
  const btn = p.locator('button:has-text("Apply")').first();
  console.log('apply visible:', await btn.isVisible().catch(() => false));
  await btn.click().catch((e) => console.log('click err', e.message));
  for (const wait of [3000, 8000]) {
    await p.waitForTimeout(wait);
    const counts = await p.evaluate(() => ({
      inputs: document.querySelectorAll('input').length,
      forms: document.querySelectorAll('form').length,
      iframes: document.querySelectorAll('iframe').length,
      url: location.href,
    }));
    console.log(`after-click+${wait}:`, JSON.stringify(counts));
  }
  await p.screenshot({ path: 'tmp-verify/ashby-debug.png', fullPage: false });
  await b.close();
})();
