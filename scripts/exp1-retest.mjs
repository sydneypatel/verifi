#!/usr/bin/env node
// Experiment 1 Part B runner: puts every case through the real Verifi app, the way a person would
// (paste the post, set "Posted on", tap Check claims), and saves a screenshot and the verdicts of each.
//
//   npm run exp1                                   live site, cases in experiments/exp1-partB/cases.json
//   npm run exp1 -- --base https://<old deployment>.vercel.app --label build-a
//                                                  same cases on another build, to compare builds
//   npm run exp1 -- --only H7,H9                   just some cases
//
// Output: experiments/exp1-partB/runs/<date>-<label>/  one PNG per case, results.json, verdicts.csv.
// Uses the Google Chrome already on this computer (no browser download). Needs: npm i -D playwright-core
// Checks are tagged with device id "exp1-..." so the Experiment 2 counts leave them out.
// Times are read in this computer's time zone, like the app's "Posted on" field.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const base = opt('base', 'https://getverifi.vercel.app').replace(/\/+$/, '');
const label = opt('label', new URL(base).hostname.split('.')[0]);
const only = opt('only', '')
  .split(',')
  .map((s) => s.trim().toUpperCase())
  .filter(Boolean);
const casesFile = resolve(root, opt('cases', 'experiments/exp1-partB/cases.json'));
const today = new Date().toISOString().slice(0, 10);
const outDir = resolve(root, 'experiments/exp1-partB/runs', `${today}-${label}`);
const device = `exp1-partB-${label}-${today}`.replace(/[^A-Za-z0-9-]/g, '-').slice(0, 64);

let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  console.error('Missing playwright-core. Run: npm i -D playwright-core   (it uses your installed Google Chrome)');
  process.exit(1);
}

const cases = JSON.parse(readFileSync(casesFile, 'utf8')).filter((c) => !only.length || only.includes(c.id.toUpperCase()));
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 430, height: 932 }, deviceScaleFactor: 2 });
// Tag this run's checks before the app loads, so they're left out of the Experiment 2 counts.
await context.addInitScript((id) => localStorage.setItem('verifi.device.v1', JSON.stringify(id)), device);
const page = await context.newPage();

const results = [];
for (const c of cases) {
  process.stdout.write(`${c.id.padEnd(4)} `);
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.fill('#post', c.text);
  if (c.date) await page.fill('#posted-at', c.date);
  if (c.date && c.time) await page.fill('#posted-time', c.time);

  const response = page.waitForResponse((r) => r.url().includes('/api/check') && r.request().method() === 'POST' && (r.request().postData() ?? '').includes('"text"'), { timeout: 90_000 });
  await page.click('button[type=submit]');
  const res = await response;
  const body = await res.json().catch(() => null);

  if (!res.ok() || !body?.claims) {
    console.log(`failed (${res.status()}): ${body?.error ?? 'no result'}`);
    results.push({ id: c.id, status: res.status(), error: body?.error ?? 'no result' });
    await page.screenshot({ path: resolve(outDir, `${c.id}.png`), fullPage: true });
    continue;
  }
  await page.waitForSelector('#post-heading', { timeout: 30_000 });
  await page.screenshot({ path: resolve(outDir, `${c.id}.png`), fullPage: true });
  results.push({ id: c.id, posted: [c.date, c.time].filter(Boolean).join(' '), base, result: body });
  const s = body.summary;
  console.log(`${s.holdsUp} of ${s.checkable} checkable hold up (${s.total} claims)`);
}
await browser.close();

writeFileSync(resolve(outDir, 'results.json'), JSON.stringify(results, null, 2));

const LABELS = { holds_up: 'Holds up', misleading: 'Misleading', contradicted: 'Contradicted', cant_check: "Can't be checked" };
const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
const rows = [['Case', 'Claim #', 'Quote', 'Verdict', 'Reason', 'Source'].map(q).join(',')];
for (const r of results) {
  if (!r.result) {
    rows.push([r.id, '', '', 'ERROR', r.error, ''].map(q).join(','));
    continue;
  }
  r.result.claims.forEach((cl, i) => rows.push([r.id, i + 1, cl.claim.quote, LABELS[cl.verdict] ?? cl.verdict, cl.reason, cl.evidence?.citation?.label ?? ''].map(q).join(',')));
}
writeFileSync(resolve(outDir, 'verdicts.csv'), rows.join('\n') + '\n');
console.log(`\nSaved ${results.length} screenshots, results.json and verdicts.csv to ${outDir}`);
