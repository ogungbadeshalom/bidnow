const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch({ headless: false });
  for (let attempt = 1; attempt <= 3; attempt++) {
    const p = await (await b.newContext({ viewport: { width: 1280, height: 850 } })).newPage();
    try {
      await p.goto('https://jobs.ashbyhq.com/plaid/8d8378cf-edf2-4c86-afcc-49df91ece2e4', { waitUntil: 'domcontentloaded', timeout: 60000 });
    } catch (e) { console.log(`attempt ${attempt} goto:`, e.message.split('\n')[0]); }
    const appeared = await p.waitForSelector('button:has-text("Apply")', { timeout: 30000 }).then(() => true).catch(() => false);
    const counts = await p.evaluate(() => ({
      inputs: document.querySelectorAll('input').length,
      buttons: [...document.querySelectorAll('button')].map((x) => x.innerText.trim()).filter(Boolean).slice(0, 6),
    })).catch((e) => ({ err: e.message.split('\n')[0] }));
    console.log(`attempt ${attempt}: apply=${appeared} counts=${JSON.stringify(counts)}`);
    if (appeared) {
      // click Apply and watch for the form
      await p.locator('button:has-text("Apply")').first().click().catch((e) => console.log('click:', e.message.split('\n')[0]));
      for (let i = 0; i < 6; i++) {
        await p.waitForTimeout(3000);
        const c = await p.evaluate(() => ({ inputs: document.querySelectorAll('input').length, iframes: document.querySelectorAll('iframe').length, url: location.href })).catch(() => ({}));
        console.log(`  after-click+${(i + 1) * 3}s:`, JSON.stringify(c));
        if (c.inputs > 0) break;
      }
      await p.screenshot({ path: 'tmp-verify/ashby-after-apply.png', fullPage: false });
      await p.close();
      break;
    }
    await p.close();
  }
  await b.close();
})();
