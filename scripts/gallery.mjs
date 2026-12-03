// 3:2 gallery images for the Devpost page (1800x1200).
//   node scripts/gallery.mjs <base-url> <out-dir> <chrome-executable>
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const [base, outDir, executablePath] = process.argv.slice(2);
await mkdir(outDir, { recursive: true });
const browser = await chromium.launch({ headless: true, executablePath });
const page = await (await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1.5, colorScheme: 'light', reducedMotion: 'reduce' })).newPage();
await page.goto(base, { waitUntil: 'networkidle' });
await page.click('#btn-replay');
await page.waitForFunction(() => /^Done\./.test(document.querySelector('#status').textContent), null, { timeout: 120000 });
const y = (sel, off = 12) => page.evaluate(([s, o]) => document.querySelector(s).getBoundingClientRect().top + window.scrollY - o, [sel, off]);
await page.evaluate(() => window.scrollTo(0, 0));
await page.screenshot({ path: `${outDir}/01_overview.png` });
await page.evaluate((v) => window.scrollTo(0, v), await y('.stats'));
await page.evaluate(() => { const l = document.querySelector('#trace'); l.scrollTop = l.scrollHeight * 0.45; });
await page.screenshot({ path: `${outDir}/02_trace.png` });
await page.click('#lines tbody tr[data-id="B15"]');
await page.evaluate((v) => window.scrollTo(0, v), await y('#lines tbody tr[data-id="B15"]', 120));
await page.screenshot({ path: `${outDir}/03_detail.png` });
await page.evaluate((v) => window.scrollTo(0, v), await y('#how', 30));
await page.screenshot({ path: `${outDir}/04_how.png` });
await browser.close();
console.log('ok');
