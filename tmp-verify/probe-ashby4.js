const { chromium } = require('playwright');
// Ashby CDN connections are flaky from this machine — retry navigation up to
// 6 times and wait for the Apply button each time (up to 90s).
(async () => {
  const b = await chromium.launch({ headless: false });
  const p = await (await b.newContext({ viewport: { width: 1280, height: 850 } })).newPage();
  let ok = false;
  for (let attempt = 1; attempt <= 6 && !ok; attempt++) {
    console.log(`attempt ${attempt}`);
    try { await p.goto('https://jobs.ashbyhq.com/plaid/8d8378cf-edf2-4c86-afcc-49df91ece2e4', { waitUntil: 'domcontentloaded', timeout: 60000 }); } catch (e) { console.log('  goto:', e.message.split('\n')[0]); }
    ok = await p.waitForSelector('button:has-text("Apply")', { timeout: 90000 }).then(() => true).catch(() => false);
    console.log('  apply button:', ok);
  }
  if (ok) {
    await p.locator('button:has-text("Apply")').first().click().catch((e) => console.log('click:', e.message.split('\n')[0]));
    for (let i = 0; i < 8; i++) {
      await p.waitForTimeout(3000);
      const c = await p.evaluate(() => ({ inputs: document.querySelectorAll('input').length, selects: document.querySelectorAll('select').length, textareas: document.querySelectorAll('textarea').length, url: location.href })).catch(() => ({}));
      console.log(`  after-click+${(i + 1) * 3}s:`, JSON.stringify(c));
      if ((c.inputs || 0) > 0) break;
    }
    await p.screenshot({ path: 'tmp-verify/ashby-after-apply.png', fullPage: false });
  }
  await b.close();
})();
