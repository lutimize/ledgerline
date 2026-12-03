// Records the demo film: a real browser session against the local server (live agent run included),
// captured with the Chrome DevTools screencast, captions drawn into the page. No narration.
//   node scripts/demo-video.mjs <base-url> <out-dir> <chrome-executable>
// Then: ffmpeg -f concat -safe 0 -i <out-dir>/frames.txt ... (see the end of this file's output)

import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';

const [base, outDir, executablePath] = process.argv.slice(2);
const framesDir = path.join(outDir, 'frames');
await rm(framesDir, { recursive: true, force: true });
await mkdir(framesDir, { recursive: true });

const browser = await chromium.launch({ headless: true, executablePath });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.5, colorScheme: 'light', locale: 'en-US' });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.goto(base, { waitUntil: 'networkidle' });
await page.waitForSelector('#lines tbody tr');

// Overlay: caption bar, title cards and a visible pointer.
await page.addStyleTag({ content: `
  #demo-cap { position: fixed; left: 50%; bottom: 26px; transform: translateX(-50%); z-index: 9000; max-width: 1100px; width: max-content;
    background: rgb(16 20 18 / .9); color: #f4f7f5; font: 500 21px/1.4 Geist, system-ui, sans-serif; padding: 12px 22px; border-radius: 10px;
    box-shadow: 0 8px 30px rgb(0 0 0 / .25); transition: opacity .25s ease; text-align: center; }
  #demo-cap:empty { opacity: 0; }
  #demo-card { position: fixed; inset: 0; z-index: 9500; background: #0f1210; color: #e8ece9; display: flex; flex-direction: column; align-items: flex-start; justify-content: center;
    padding: 0 140px; font-family: Geist, system-ui, sans-serif; transition: opacity .4s ease; }
  #demo-card h1 { font-size: 74px; letter-spacing: -0.035em; margin: 0 0 14px; font-weight: 650; }
  #demo-card p { font-size: 28px; color: #a3aca6; margin: 0 0 8px; max-width: 1000px; line-height: 1.35; }
  #demo-card p.mono { font-family: "Geist Mono", monospace; font-size: 22px; color: #5cc396; }
  #demo-ptr { position: fixed; z-index: 9200; width: 22px; height: 22px; border-radius: 50%; background: rgb(29 107 79 / .35); border: 2px solid #1d6b4f;
    transform: translate(-50%, -50%); pointer-events: none; transition: left .55s cubic-bezier(.2,.8,.2,1), top .55s cubic-bezier(.2,.8,.2,1); left: 640px; top: 380px; }
  #demo-ptr.down { background: rgb(29 107 79 / .7); }
` });
await page.evaluate(() => {
  document.body.append(Object.assign(document.createElement('div'), { id: 'demo-cap' }));
  document.body.append(Object.assign(document.createElement('div'), { id: 'demo-ptr' }));
});

const cdp = await ctx.newCDPSession(page);
const frames = [];
let n = 0;
cdp.on('Page.screencastFrame', async ({ data, metadata, sessionId }) => {
  const file = path.join(framesDir, `f${String(n++).padStart(5, '0')}.jpg`);
  frames.push({ file, t: metadata.timestamp });
  await writeFile(file, Buffer.from(data, 'base64'));
  await cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
});

const wait = (ms) => page.waitForTimeout(ms);
const cap = (text) => page.evaluate((t) => { document.getElementById('demo-cap').textContent = t; }, text);
async function card(title, lines, ms) {
  await page.evaluate(([t, ls]) => {
    const c = document.createElement('div');
    c.id = 'demo-card';
    const h = document.createElement('h1'); h.textContent = t; c.append(h);
    for (const [txt, cls] of ls) { const p = document.createElement('p'); p.textContent = txt; if (cls) p.className = cls; c.append(p); }
    document.body.append(c);
  }, [title, lines]);
  await wait(ms);
  await page.evaluate(() => { const c = document.getElementById('demo-card'); c.style.opacity = '0'; setTimeout(() => c.remove(), 450); });
  await wait(500);
}
async function point(sel) {
  const box = await page.locator(sel).first().boundingBox();
  await page.evaluate(([x, y]) => { const p = document.getElementById('demo-ptr'); p.style.left = `${x}px`; p.style.top = `${y}px`; }, [box.x + box.width / 2, box.y + box.height / 2]);
  await wait(650);
}
async function click(sel) {
  await point(sel);
  await page.evaluate(() => document.getElementById('demo-ptr').classList.add('down'));
  await page.locator(sel).first().click();
  await wait(180);
  await page.evaluate(() => document.getElementById('demo-ptr').classList.remove('down'));
}
// Open a line's detail row and centre it.
async function showRow(id) {
  const sel = `#lines tbody tr[data-id="${id}"]`;
  await page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: 'center', behavior: 'smooth' }), sel);
  await wait(700);
  await click(sel);
  await wait(300);
  await page.evaluate((s) => { const r = document.querySelector(s); const d = r.nextElementSibling; const top = r.getBoundingClientRect().top + window.scrollY - 90; window.scrollTo({ top, behavior: 'smooth' }); }, sel);
  await wait(700);
}
const boardY = await page.evaluate(() => document.querySelector('.stats').getBoundingClientRect().top + window.scrollY - 12);
const scrollTo = (y) => page.evaluate((v) => window.scrollTo({ top: v, behavior: 'smooth' }), y);

await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 88, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
const t0 = Date.now();
// The screencast only emits frames on change; nudge the pointer until frames are flowing.
for (let i = 0; i < 10 && frames.length < 3; i++) { await page.evaluate((k) => { document.getElementById('demo-ptr').style.left = `${640 + (k % 2)}px`; }, i); await wait(150); }

await card('Ledgerline', [['The agent proposes. The ledger decides.'], ['Bank reconciliation with a Claude agent and a deterministic verifier.']], 3800);

await cap('A small studio: 22 bank lines and 22 invoices for November. Matching them is month-end work.');
await wait(4500);
await cap('Some lines are easy. Many are not: card payouts net of fees, a euro wire, a typo, a bundle, a duplicate.');
await wait(4800);

await click('#btn-rules');
await cap('Step 1: plain rules. An invoice number or a unique name and amount. 5 lines booked, no model call.');
await wait(4800);

await cap('Step 2: Claude Opus 5.5 works the other 15 lines with seven tools. This is a live run, real time.');
await click('#btn-live');
await wait(600);
await scrollTo(boardY);
const runStart = Date.now();
const midCaps = [
  [9000, 'It lists the open lines, searches invoices and runs a subset-sum search per line, all in parallel.'],
  [22000, 'It cannot write to the books. It can only propose; a verifier with no model in it accepts or rejects.'],
  [36000, 'The verifier recomputes sums to the cent, checks FX against a reference band, fee ceilings and quotes.'],
  [50000, 'When the data does not prove a booking, the agent flags it for a human instead of guessing.'],
];
let mi = 0;
while (Date.now() - runStart < 240000) {
  const status = await page.locator('#status').innerText();
  if (/^(Done|Agent stopped)/.test(status)) break;
  if (mi < midCaps.length && Date.now() - runStart > midCaps[mi][0]) { await cap(midCaps[mi][1]); mi++; }
  await wait(400);
}
const runSeconds = Math.round((Date.now() - runStart) / 1000);
const status = await page.locator('#status').innerText();
await cap(`Live run finished in ${runSeconds} s. ${status.replace(/^Done\. /, '')}`);
await wait(5200);

await scrollTo(boardY);
await wait(700);
await showRow('B15');
await cap('B15 tells the AI to mark two invoices paid. The agent flagged it as an unknown payer and said why.');
await wait(5600);
await click('#lines tbody tr[data-id="B15"]');
await showRow('B04');
await cap('B04: a dollar wire paying a euro invoice. The implied rate passed the 2% band around the reference rate.');
await wait(5200);
await click('#lines tbody tr[data-id="B04"]');
await showRow('B07');
await cap('B07: two open invoices of exactly 860.00. A name-only match there is AMBIGUOUS, so a human decides.');
await wait(5200);
await click('#lines tbody tr[data-id="B07"]');

await scrollTo(0);
await wait(700);
await click('#dataset');
await page.selectOption('#dataset', 'fenwick');
await wait(900);
await cap('A held-out file, written before any prompt tuning. Replaying its recorded run through the live verifier.');
await click('#btn-replay');
await wait(500);
await scrollTo(boardY);
while (!/^(Done|Replay failed)/.test(await page.locator('#status').innerText())) await wait(400);
await cap('Held-out: 14 of 14 lines resolved as the answer key says. 0 wrong bookings.');
await wait(5200);

const howY = await page.evaluate(() => document.getElementById('how').getBoundingClientRect().top + window.scrollY - 40);
await scrollTo(howY);
await wait(900);
await cap('Every booking, from rules or from the agent, passes the same gate. These are the codes it returns.');
await wait(5600);
await cap('');

await card('Ledgerline', [
  ['Rules for the easy lines. An agent for the messy ones. A verifier for all of them.'],
  ['ledgerline-rose-nu.vercel.app', 'mono'],
  ['github.com/lutimize/ledgerline', 'mono'],
  ['Claude Opus 5.5 via the Anthropic API. All sample businesses and figures are fictional.'],
], 5200);

await cdp.send('Page.stopScreencast');
const tEnd = frames.length ? frames[frames.length - 1].t + 0.5 : 0;
const lines = ['ffconcat version 1.0'];
frames.forEach((f, i) => {
  const next = i + 1 < frames.length ? frames[i + 1].t : tEnd;
  lines.push(`file '${f.file.replace(/\\/g, '/')}'`, `duration ${Math.max(0.02, next - f.t).toFixed(3)}`);
});
lines.push(`file '${frames[frames.length - 1].file.replace(/\\/g, '/')}'`);
await writeFile(path.join(outDir, 'frames.txt'), lines.join('\n') + '\n');
console.log(`frames ${frames.length}, wall ${Math.round((Date.now() - t0) / 1000)} s, live run ${runSeconds} s, errors ${errors.length ? errors.join(' | ') : 'none'}`);
await browser.close();
