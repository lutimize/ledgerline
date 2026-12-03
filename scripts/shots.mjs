// Headless checks and screenshots of the running site.
//   node scripts/shots.mjs <base-url> <out-dir> <chrome-executable>
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const [base, outDir, executablePath] = process.argv.slice(2);
await mkdir(outDir, { recursive: true });
const browser = await chromium.launch({ headless: true, executablePath });
const errors = [];

async function open(opts) {
  const ctx = await browser.newContext({ locale: 'en-US', ...opts });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.waitForSelector('#lines tbody tr');
  return page;
}

const page = await open({ viewport: { width: 1280, height: 800 }, colorScheme: 'light', reducedMotion: 'reduce' });
await page.screenshot({ path: `${outDir}/01_start.png` });
await page.click('#btn-replay');
await page.waitForFunction(() => /^Done\./.test(document.querySelector('#status').textContent), null, { timeout: 120000 });
await page.screenshot({ path: `${outDir}/02_done.png` });
await page.click('#trace button.linkish >> text=B09');
await page.waitForTimeout(800);
await page.screenshot({ path: `${outDir}/03_inspect.png` });
console.log('stats', await page.locator('#stats').innerText());

const dark = await open({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark', reducedMotion: 'reduce' });
await dark.click('#btn-replay');
await dark.waitForFunction(() => /^Done\./.test(document.querySelector('#status').textContent), null, { timeout: 120000 });
await dark.screenshot({ path: `${outDir}/04_dark.png` });

const mobile = await open({ viewport: { width: 375, height: 812 }, colorScheme: 'light', reducedMotion: 'reduce', isMobile: true });
const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
await mobile.screenshot({ path: `${outDir}/05_mobile.png`, fullPage: true });
console.log('mobile horizontal overflow px:', overflow);
console.log('console errors:', errors.length ? errors : 'none');
await browser.close();
