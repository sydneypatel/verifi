import type { IncomingMessage, ServerResponse } from 'node:http';
import { InputError } from '@verifi/check-core';
import { NotConfiguredError, createChecker, type Checker } from './checker';
import { createRateLimiter } from './rateLimit';
import { cleanDeviceId, cleanRef, cleanReferrer, cleanSource } from './store';

// The Vercel serverless version of the API. `npm run build:api` bundles this
// file and everything it imports into api/check.js, the single file Vercel runs.
//
//   GET  /api/check                          -> { ok, mode }  (the web app reads this)
//   GET  /api/check?tickers=AAPL,NVDA         -> { snapshots }: daily cards for followed tickers
//   GET  /api/check?stats=exp2&since=2026-11-20[&exclude=<device>,<device>]
//                                             -> Experiment 2 counts (no posts, no people)
//   POST /api/check  { "text": "...",        -> CheckResult plus postHash (the saved post's id, or null)
//                      "source"?: "screenshot" }
//   POST /api/check  { "image": "data:..." } -> { text, platform }: the post text read from a screenshot.
//                                               Nothing is checked or saved; the app shows the text first.
//   POST /api/check  { "event": "visit" }    -> { ok }: logs that the app opened (device, ?ref= tag, referring site)
//   GET  /api/check?explore=1                 -> the Explore feed: market cards, news, posts people shared
//   POST /api/check  { "event": "share", "hash": "..." } -> { ok }: shares a checked post to Explore
//
// Headers the web app sends: x-verifi-device (random browser id), x-verifi-ref (the ?ref= tag it
// first arrived with) and x-verifi-referrer (the site the click came from).
//
// Settings come from Vercel's environment variables:
//   VERIFI_DEMO=1     serve the made-up demo company, no SEC or LLM calls
//   SEC_USER_AGENT       required for live mode: "Verifi your-email@example.com"
//   ANTHROPIC_API_KEY    optional: with it, an LLM reads the post, earnings releases and screenshots
//   VERIFI_MODEL      optional
//   FINNHUB_API_KEY      optional: earnings vs estimates, prices, market value
//   SUPABASE_URL         optional: with SUPABASE_SECRET_KEY, checks are saved and reused
//   SUPABASE_SECRET_KEY  optional, server only
//   VERIFI_STATS_KEY     optional: when set, ?stats= also needs &key=<this value>

// Vercel caps a request at 4.5 MB. The app shrinks screenshots to well under 1 MB.
const MAX_BODY_BYTES = 4.5 * 1024 * 1024;

// Kept between requests while the function stays warm, so the cache is shared.
let checker: Checker | null = null;

// Each check or screenshot can cost an LLM call, and the link is public. Per warm instance:
// 30 checks and 10 screenshots per device every 10 minutes, and 150 requests per network.
// A class or study room on one Wi-Fi stays well under the network limit.
const checksPerDevice = createRateLimiter({ limit: 30, windowMs: 10 * 60 * 1000 });
const screenshotsPerDevice = createRateLimiter({ limit: 10, windowMs: 10 * 60 * 1000 });
const sharesPerDevice = createRateLimiter({ limit: 20, windowMs: 10 * 60 * 1000 });
const perNetwork = createRateLimiter({ limit: 150, windowMs: 10 * 60 * 1000 });
const TOO_MANY = "You've run a lot of checks in the last few minutes. Wait a few minutes and try again.";

type VercelRequest = IncomingMessage & { body?: unknown };

function send(res: ServerResponse, status: number, body: unknown, cache = 'no-store'): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.setHeader('cache-control', cache);
  res.end(JSON.stringify(body));
}

async function readPayload(req: VercelRequest): Promise<Record<string, unknown> | null> {
  // Vercel usually parses JSON bodies already.
  if (req.body && typeof req.body === 'object') return req.body as Record<string, unknown>;
  let raw = typeof req.body === 'string' ? req.body : '';
  if (!raw) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new InputError('That request is too large.');
      chunks.push(chunk);
    }
    raw = Buffer.concat(chunks).toString('utf8');
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The caller's network address, as Vercel passes it on. Used only for the rate limit, never stored. */
function networkOf(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim();
  return first || req.socket?.remoteAddress || 'unknown';
}

export default async function handler(req: VercelRequest, res: ServerResponse): Promise<void> {
  const demo = (process.env.VERIFI_DEMO ?? process.env.HYPECHECK_DEMO) === '1';

  try {
    checker ??= createChecker({ fixtures: demo, env: process.env });
  } catch (error) {
    // Usually a missing SEC_USER_AGENT; the message says how to fix it.
    return send(res, 500, { error: error instanceof Error ? error.message : 'Server is not configured.' });
  }

  if (req.method === 'GET') {
    const params = new URL(req.url ?? '/', 'http://x').searchParams;
    const tickers = params.get('tickers');

    if (params.get('stats') === 'exp2') {
      const key = process.env.VERIFI_STATS_KEY;
      if (key && params.get('key') !== key) return send(res, 403, { error: 'Add &key=<VERIFI_STATS_KEY> to see the counts.' });
      try {
        const exclude = (params.get('exclude') ?? '').split(',').map((d) => d.trim()).filter(Boolean);
        const stats = await checker.stats(params.get('since') ?? '', exclude);
        if (!stats) return send(res, 503, { error: 'Counts need the database (SUPABASE_URL and SUPABASE_SECRET_KEY).' });
        return send(res, 200, stats);
      } catch (error) {
        if (error instanceof InputError) return send(res, 400, { error: error.message });
        console.error(error);
        // Counts only, so the database's error text is safe to show and saves a trip to the logs.
        const detail = (error instanceof Error ? error.message : String(error)).slice(0, 300);
        return send(res, 500, { error: "Couldn't load the counts. Try again in a minute.", detail });
      }
    }

    if (params.get('explore')) {
      try {
        // Vercel's edge keeps the feed for a minute, so a full room opening Explore costs one call.
        return send(res, 200, await checker.explore(), 'public, s-maxage=60, stale-while-revalidate=300');
      } catch (error) {
        console.error(error);
        return send(res, 500, { error: "Couldn't load Explore. Try again in a minute." });
      }
    }

    if (!tickers) return send(res, 200, { ok: true, mode: demo ? 'demo' : 'live' });
    try {
      // Vercel's edge keeps each ticker list for 10 minutes, so many phones cost one set of Finnhub calls.
      return send(res, 200, { snapshots: await checker.snapshots(tickers) }, 'public, s-maxage=600, stale-while-revalidate=1800');
    } catch (error) {
      if (error instanceof InputError) return send(res, 400, { error: error.message });
      console.error(error);
      return send(res, 500, { error: "Couldn't load ticker data. Try again in a minute." });
    }
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'Use POST.' });

  const device = cleanDeviceId(req.headers['x-verifi-device'] ?? req.headers['x-hypecheck-device']);
  const ref = cleanRef(req.headers['x-verifi-ref']);
  const referrer = cleanReferrer(req.headers['x-verifi-referrer']);
  const network = networkOf(req);

  try {
    const payload = await readPayload(req);

    if (payload?.event === 'visit') {
      // Logging never blocks the app: a failed write is only logged here.
      await checker.visit({ device, ref, referrer }).catch((error) => console.error(error));
      return send(res, 200, { ok: true });
    }

    if (!perNetwork.allow(network)) return send(res, 429, { error: TOO_MANY });

    if (payload?.event === 'share') {
      if (!sharesPerDevice.allow(device ?? network)) return send(res, 429, { error: TOO_MANY });
      const ok = await checker.share(payload.hash);
      return ok ? send(res, 200, { ok: true }) : send(res, 404, { error: "That check isn't saved, so it can't be shared. Check the post again, then share." });
    }

    if (payload && 'image' in payload) {
      if (!screenshotsPerDevice.allow(device ?? network)) return send(res, 429, { error: TOO_MANY });
      return send(res, 200, await checker.readScreenshot(payload.image));
    }
    const text = payload?.text;
    if (typeof text !== 'string') throw new InputError('Send JSON like {"text": "..."}');
    if (!checksPerDevice.allow(device ?? network)) return send(res, 429, { error: TOO_MANY });

    const { result, postHash } = await checker.check(text, {
      source: cleanSource(payload?.source),
      device,
      ref,
      referrer,
      postedAt: typeof payload?.postedAt === 'string' ? payload.postedAt : null,
    });
    send(res, 200, { ...result, postHash });
  } catch (error) {
    if (error instanceof InputError) return send(res, 400, { error: error.message });
    if (error instanceof NotConfiguredError) return send(res, 503, { error: error.message });
    console.error(error);
    send(res, 500, { error: "The check couldn't be completed. Try again in a minute." });
  }
}
