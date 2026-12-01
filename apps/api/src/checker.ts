import {
  AlpacaClient,
  createAlpacaHistory,
  createPriceHistorySource,
  FinnhubClient,
  MemoryCache,
  SecClient,
  checkPost,
  cleanPostText,
  createAnthropicExtractor,
  createAnthropicReleaseReader,
  createAnthropicScreenshotReader,
  InputError,
  parseImageDataUrl,
  newYorkDate,
  parsePostDate,
  parsePostTime,
  postDateInText,
  createEarningsReleases,
  createFinnhubCalendarSource,
  createFinnhubEarningsSource,
  createFinnhubMarketSource,
  createTickerSnapshots,
  normalizeTicker,
  type TickerSnapshot,
  createRuleBasedExtractor,
  createSecFigureSource,
  createSecRevenueSource,
  type CheckDeps,
  type CheckResult,
  type EvidenceSource,
} from '@verifi/check-core';
import { createAlpacaFixtureFetch, createFinnhubFixtureFetch, createFixtureFetch } from '@verifi/check-core/fixtures';
import { exp2Stats, nyMidnight, type Exp2Stats } from './stats';
import { createSupabaseStore, hashPost, type CheckSource, type CheckStore } from './store';
import { MARKET_SYMBOLS, cleanNews, cleanShared, isPostHash, marketCard, type ExploreFeed, type MarketCard, type NewsItem } from './explore';

// Bump this whenever verdict logic or a data source changes, so saved results
// from the old logic are recomputed instead of reused.
// 2: 8-K earnings releases, Finnhub earnings and market data, three new claim types.
// 3: fiscal labels for EPS quarters; month-to-date left out early in a month.
// 5: post dates, segment claims, named growth bases and quarters, "not filed yet", total revenue,
//    10% price tolerance, 52-week highs, EPS-only beats, operating income, market-value changes,
//    personal gains, ticker lookup by name, duplicate removal, temperature 0.
// 6: price claims from past days, from Alpaca price history.
// 7: a date line in the post ("Nov 9th 2026") sets the post date.
// 8: consensus estimates and earnings dates checked against Finnhub's earnings calendar.
// 9: claims whose company is only the cashtag keep their ticker.
// 10: false "Contradicted" verdicts: guessed dates and periods, other measures, guidance, GAAP misses.
// 11: with the post's exact time, moves end at the last trade before it, after hours included.
// 12: Part B re-test fixes: quarters announced by the post date, "yearly growth" as a rate, multi-day and
//     "single day" windows, no mid-session leeway after the close, borrowed periods past "a year earlier",
//     guidance vs consensus, same-quote duplicates.
export const RESULT_VERSION = 12;

// A saved result is reused for the same post for this long (matches the SEC evidence cache).
const REUSE_FOR_MS = 6 * 60 * 60 * 1000;
// Prices move all day, so a result with a price or market-value check is reused only briefly.
const REUSE_MARKET_FOR_MS = 5 * 60 * 1000;

function reuseWindow(result: CheckResult): number {
  // A past session never changes; today's can.
  const live = result.claims.some((c) => c.evidence?.kind === 'market' || (c.evidence?.kind === 'price_history' && !c.evidence.settled));
  return live ? REUSE_MARKET_FOR_MS : REUSE_FOR_MS;
}

export interface CheckerOptions {
  /** Serve the made-up demo company from memory instead of calling the SEC. */
  fixtures: boolean;
  env: Record<string, string | undefined>;
}

export interface CheckMeta {
  source?: CheckSource;
  /** When the post was written ("Nov 9", "2d ago", "2026-11-09"). "Today" in the post means that day. */
  postedAt?: string | null;
  /** Random id the web app keeps in the browser, used to count distinct devices. */
  device?: string | null;
  /** The ?ref= tag on the link this device first arrived from (e.g. "c2-07-a"). */
  ref?: string | null;
  /** Host of the site the click came from ("t.co", "reddit.com"), when the browser sent one. */
  referrer?: string | null;
}

export interface CheckOutcome {
  result: CheckResult;
  /** The saved post's id, which the app uses to add it to an account. Null when nothing was saved. */
  postHash: string | null;
}

/** The server can't read screenshots (no ANTHROPIC_API_KEY, or demo mode). */
export class NotConfiguredError extends Error {}

export interface Checker {
  check(text: string, meta?: CheckMeta): Promise<CheckOutcome>;
  /** Copy the post text out of a screenshot (a data URL). The screenshot itself is not kept anywhere. */
  /** postedAt: the post's date as YYYY-MM-DD, when the screenshot shows one. */
  /** postedTime: the exact moment (ISO), when the screenshot shows a clock time ("8:06 PM · Nov 11, 2026"). */
  readScreenshot(image: unknown): Promise<{ text: string; platform: string | null; postedAt: string | null; postedTime: string | null }>;
  /** Daily cards for followed tickers: price, earnings, new SEC filings. "AAPL,NVDA" or a list. */
  snapshots(tickers: unknown): Promise<TickerSnapshot[]>;
  /** Log that the app was opened, with the link tag and referring site. No-op without a database. */
  visit(meta: { device: string | null; ref: string | null; referrer: string | null }): Promise<void>;
  /** Experiment 2 counts since a day (YYYY-MM-DD, New York time). Null without a database. */
  stats(since: string, exclude?: string[]): Promise<Exp2Stats | null>;
  /** The Explore feed: market cards, news and shared posts. Parts that fail come back empty. */
  explore(): Promise<ExploreFeed>;
  /** Shares a saved post to Explore. False when no saved post has that id (or there's no database). */
  share(hash: unknown): Promise<boolean>;
  describe(): string;
}

/** Wires the pipeline together once per process, so the cache is shared across requests. */
export function createChecker({ fixtures, env }: CheckerOptions): Checker {
  const userAgent = env.SEC_USER_AGENT;
  if (!fixtures && !userAgent) {
    throw new Error(
      'SEC_USER_AGENT is not set. Locally, add it to .env (see .env.example). On Vercel, add it under Settings > Environment Variables and redeploy. Or use demo mode (npm run dev:demo, or VERIFI_DEMO=1 on Vercel).',
    );
  }

  const sec = new SecClient({
    userAgent: userAgent ?? 'Verifi demo',
    fetch: fixtures ? createFixtureFetch() : undefined,
  });

  const extractor = env.ANTHROPIC_API_KEY
    ? createAnthropicExtractor({ apiKey: env.ANTHROPIC_API_KEY, model: env.VERIFI_MODEL ?? env.HYPECHECK_MODEL })
    : createRuleBasedExtractor();

  // Earnings press releases need an LLM to read them. Without a key, filings alone are used.
  const releases =
    !fixtures && env.ANTHROPIC_API_KEY
      ? createEarningsReleases({ sec, reader: createAnthropicReleaseReader({ apiKey: env.ANTHROPIC_API_KEY, model: env.VERIFI_MODEL ?? env.HYPECHECK_MODEL }) })
      : undefined;

  // Finnhub (free tier): EPS vs estimates, prices, market value. Optional.
  const finnhub = fixtures
    ? new FinnhubClient({ apiKey: 'demo', fetch: createFinnhubFixtureFetch() })
    : env.FINNHUB_API_KEY
      ? new FinnhubClient({ apiKey: env.FINNHUB_API_KEY })
      : null;

  // Alpaca (free plan): daily and intraday prices since 2016, for price claims from past days. Optional.
  const alpaca = fixtures
    ? new AlpacaClient({ keyId: 'demo', secretKey: 'demo', fetch: createAlpacaFixtureFetch() })
    : env.ALPACA_API_KEY_ID && env.ALPACA_API_SECRET_KEY
      ? new AlpacaClient({ keyId: env.ALPACA_API_KEY_ID, secretKey: env.ALPACA_API_SECRET_KEY })
      : null;
  // Demo prices are dated Nov 3, 2026, so the demo's "today" is that day.
  const demoNow = () => new Date('2026-11-03T16:00:00Z');

  // Register new data sources here. The first source that supports a claim checks it.
  const sources: EvidenceSource[] = [createSecRevenueSource({ sec, releases }), createSecFigureSource({ sec, releases })];
  if (finnhub) sources.push(createFinnhubEarningsSource({ finnhub }), createFinnhubCalendarSource({ finnhub, now: fixtures ? demoNow : undefined }));
  // Before the live market source: it takes the claims a single current price can't answer.
  if (alpaca) {
    const now = fixtures ? demoNow : undefined;
    sources.push(createPriceHistorySource({ history: createAlpacaHistory({ alpaca, now }), finnhub, now }));
  }
  if (finnhub) sources.push(createFinnhubMarketSource({ finnhub }));

  // The SEC ticker list also finds tickers for companies a post names without one.
  const deps: CheckDeps = { extractor, sources, cache: new MemoryCache(), directory: sec };

  // Screenshots are read by the same model, with vision. Off without a key and in demo mode.
  const screenshots =
    !fixtures && env.ANTHROPIC_API_KEY ? createAnthropicScreenshotReader({ apiKey: env.ANTHROPIC_API_KEY, model: env.VERIFI_MODEL ?? env.HYPECHECK_MODEL }) : null;

  const tickerCards = createTickerSnapshots({ sec, finnhub });

  async function snapshots(raw: unknown): Promise<TickerSnapshot[]> {
    const list = (Array.isArray(raw) ? raw : String(raw ?? '').split(','))
      .map((t) => normalizeTicker(t))
      .filter((t): t is string => Boolean(t));
    if (list.length === 0) throw new InputError('Send tickers like ?tickers=AAPL,NVDA');
    return tickerCards.get(list);
  }

  async function readScreenshot(raw: unknown) {
    if (!screenshots) throw new NotConfiguredError("Screenshot reading isn't set up on this server. Paste the post's text instead.");
    const image = parseImageDataUrl(raw);
    if (!image) throw new InputError("That file isn't a supported image. Use a JPEG or PNG screenshot.");
    const reading = await screenshots.read(image);
    if (!reading.text) throw new InputError("Couldn't find a post in that screenshot. Try one that shows the post's text.");
    // "17h" or "Nov 9" as a day. A relative time is read against now, which is close
    // enough for a fresh screenshot; the person can fix the date before checking.
    const now = new Date();
    const time = reading.postedAt ? parsePostTime(reading.postedAt, now) : null;
    const day = time ? newYorkDate(new Date(time)) : reading.postedAt ? (postDateInText(reading.postedAt, now) ?? parsePostDate(reading.postedAt, now)) : null;
    const ok = day && day <= newYorkDate(now);
    return { text: reading.text, platform: reading.platform, postedAt: ok ? day : null, postedTime: ok ? time : null };
  }

  // Demo checks are never saved, so the made-up company stays out of the data.
  const store: CheckStore | null = fixtures ? null : createSupabaseStore(env);

  async function check(text: string, meta: CheckMeta = {}): Promise<CheckOutcome> {
    const options = { postedAt: meta.postedAt ?? null };
    if (!store) return { result: await checkPost(text, deps, options), postHash: null };

    // The same words posted on another day can get other verdicts ("up 12% today").
    const postedAt = typeof meta.postedAt === 'string' ? meta.postedAt.trim() : '';
    const hash = hashPost(postedAt ? `${text}\n\nposted: ${postedAt}` : text);
    const log = (cached: boolean) =>
      store
        .logCheck({ postHash: hash, source: meta.source ?? 'paste', device: meta.device ?? null, cached, ref: meta.ref ?? null, referrer: meta.referrer ?? null })
        .catch((error) => console.error(error));

    // 1. Same post checked recently with the same logic: reuse it (no LLM or SEC calls).
    let saved = null;
    try {
      saved = await store.findPost(hash);
    } catch (error) {
      console.error(error); // The database being down never blocks a check.
    }
    const fresh =
      saved &&
      saved.version === RESULT_VERSION &&
      saved.extractor === extractor.name &&
      Date.now() - Date.parse(saved.checkedAt) < reuseWindow(saved.result);
    if (saved && fresh) {
      await log(true);
      return { result: saved.result, postHash: hash };
    }

    // 2. Otherwise check it, save the result, and log the check.
    const result = await checkPost(text, deps, options);
    try {
      await store.savePost({ hash, text: cleanPostText(text), result, extractor: extractor.name, version: RESULT_VERSION });
    } catch (error) {
      console.error(error);
      return { result, postHash: null };
    }
    await log(false);
    return { result, postHash: hash };
  }

  async function visit(meta: { device: string | null; ref: string | null; referrer: string | null }): Promise<void> {
    if (!store) return;
    await store.logVisit(meta);
  }

  async function stats(since: string, exclude: string[] = []): Promise<Exp2Stats | null> {
    if (!store) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new InputError('Send the start day like ?stats=exp2&since=2026-11-20');
    const data = await store.activity(nyMidnight(since));
    return exp2Stats(data, { since, exclude });
  }

  // News and market cards change slowly: one set of Finnhub calls per 5 minutes per warm instance.
  const FEED_TTL_MS = 5 * 60 * 1000;
  let feedCache: { at: number; market: MarketCard[]; news: NewsItem[] } | null = null;

  async function marketAndNews(): Promise<{ market: MarketCard[]; news: NewsItem[] }> {
    if (feedCache && Date.now() - feedCache.at < FEED_TTL_MS) return feedCache;
    if (!finnhub || fixtures) return { market: [], news: [] };
    const [news, ...quotes] = await Promise.all([
      finnhub.marketNews().then((raw) => cleanNews(raw)).catch((error) => (console.error(error), [] as NewsItem[])),
      ...MARKET_SYMBOLS.map((m) => finnhub.quote(m.symbol).then((q) => marketCard(m.symbol, m.label, q)).catch(() => null)),
    ]);
    const market = quotes.filter((q): q is MarketCard => q !== null);
    // Cache only a full answer, so a failed call is retried on the next visit.
    if (news.length && market.length) feedCache = { at: Date.now(), market, news };
    return { market, news };
  }

  async function explore(): Promise<ExploreFeed> {
    const [feed, rows] = await Promise.all([
      marketAndNews(),
      store ? store.sharedPosts(30).catch((error) => (console.error(error), [])) : Promise.resolve([]),
    ]);
    return { ...feed, posts: cleanShared(rows).slice(0, 20), updatedAt: new Date().toISOString() };
  }

  async function share(hash: unknown): Promise<boolean> {
    if (!isPostHash(hash)) throw new InputError('Send the post id like {"event":"share","hash":"..."}');
    if (!store) return false;
    return store.sharePost(hash);
  }

  return {
    check,
    readScreenshot,
    snapshots,
    visit,
    stats,
    explore,
    share,
    describe: () =>
      [
        `extractor: ${extractor.name}`,
        `data: ${fixtures ? 'demo fixtures' : 'live SEC'}`,
        `earnings releases: ${releases ? 'on' : 'off'}`,
        `market data: ${finnhub ? (fixtures ? 'demo fixtures' : 'Finnhub') : 'off (set FINNHUB_API_KEY)'}`,
        `price history: ${alpaca ? (fixtures ? 'demo fixtures' : 'Alpaca') : 'off (set ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY)'}`,
        `screenshots: ${screenshots ? 'on' : 'off'}`,
        `saving: ${store ? 'Supabase' : 'off'}`,
      ].join(', '),
  };
}
