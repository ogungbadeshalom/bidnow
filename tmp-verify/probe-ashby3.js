const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch({ headless: false });
  const p = await (await b.newContext({
    viewport: { width: 1280, height: 850 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  })).newPage();
  const failed = [];
  p.on('requestfailed', (r) => failed.push(`${r.url().slice(0, 100)} :: ${r.failure()?.errorText}`));
  p.on('response', (r) => { if (r.status() >= 400) console.log('[http', r.status(), ']', r.url().slice(0, 120)); });
  p.on('console', (m) => { if (m.type() === 'error') console.log('[console.err]', m.text().slice(0, 150)); });
  // track whether the main JS bundle ever loads
  p.on('request', (r) => { if (r.url().includes('index-')) console.log('[request]', r.url().slice(0, 120)); });
  p.on('requestfinished', (r) => { if (r.url().includes('index-')) console.log('[finished]', r.url().slice(0, 120)); });
  try {
    await p.goto('https://jobs.ashbyhq.com/plaid/8d8378cf-edf2-4c86-afcc-49df91ece2e4', { waitUntil: 'domcontentloaded', timeout: 60000 });
  } catch (e) { console.log('goto:', e.message.split('\n')[0]); }
  await p.waitForTimeout(15000);
  await p.waitForTimeout(20000);
  console.log('failed requests:'); failed.slice(0, 10).forEach((f) => console.log(' ', f));
  const state = await p.evaluate(() => ({
    readyState: document.readyState,
    inputs: document.querySelectorAll('input').length,
    rootHtml: (document.getElementById('root') || document.body).innerHTML.slice(0, 600),
    allScripts: [...document.querySelectorAll('script[src]')].map((s) => s.src).slice(0, 10),
    scripts: document.scripts.length,
  })).catch((e) => ({ err: e.message }));
  console.log('state:', JSON.stringify(state, null, 2));
  await b.close();
})();
