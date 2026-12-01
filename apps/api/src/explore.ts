import type { CheckResult } from '@verifi/check-core';

// The Explore tab's feed: market news, how the market is doing, and posts people chose to share.
// Pure helpers here, so the cleaning rules are tested without Finnhub or the database.

export interface NewsItem {
  id: string;
  headline: string;
  source: string;
  url: string;
  /** When it was published (ISO). */
  publishedAt: string;
  summary: string;
  /** Tickers Finnhub tagged the story with, at most 3. Often empty for general news. */
  tickers: string[];
}

export interface MarketCard {
  symbol: string;
  label: string;
  price: number;
  /** Percent change since the previous close. */
  changePercent: number;
}

export interface SharedPost {
  hash: string;
  text: string;
  tickers: string[];
  sharedAt: string;
  result: CheckResult;
}

export interface ExploreFeed {
  market: MarketCard[];
  news: NewsItem[];
  posts: SharedPost[];
  updatedAt: string;
}

/** Index funds that stand in for the whole market, in the order shown. */
export const MARKET_SYMBOLS: { symbol: string; label: string }[] = [
  { symbol: 'SPY', label: 'S&P 500' },
  { symbol: 'QQQ', label: 'Nasdaq 100' },
  { symbol: 'DIA', label: 'Dow' },
];

const MAX_NEWS = 15;
const MAX_SUMMARY = 280;
const MAX_POST_TEXT = 600;

export interface RawNews {
  id?: number | string;
  headline?: string;
  source?: string;
  url?: string;
  datetime?: number;
  summary?: string;
  related?: string;
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/** Finnhub's market news, cleaned: real https links only, no duplicates, newest first, at most 15. */
export function cleanNews(raw: unknown, now = Date.now()): NewsItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const items: NewsItem[] = [];
  for (const r of raw as RawNews[]) {
    const headline = typeof r?.headline === 'string' ? r.headline.trim() : '';
    const url = typeof r?.url === 'string' ? r.url.trim() : '';
    const seconds = typeof r?.datetime === 'number' ? r.datetime : NaN;
    if (!headline || !/^https:\/\//i.test(url) || !Number.isFinite(seconds)) continue;
    const ms = seconds * 1000;
    // Skip stories dated in the future (bad data) or older than a week.
    if (ms > now + 60 * 60 * 1000 || ms < now - 7 * 24 * 60 * 60 * 1000) continue;
    const key = headline.toLowerCase().replace(/\W+/g, ' ').trim();
    if (seen.has(key)) continue;
    seen.add(key);
    const tickers = (typeof r.related === 'string' ? r.related : '')
      .split(',')
      .map((t) => t.trim().toUpperCase())
      .filter((t) => /^[A-Z]{1,5}(\.[A-Z])?$/.test(t))
      .slice(0, 3);
    items.push({
      id: String(r.id ?? key),
      headline: clip(headline, 200),
      source: typeof r.source === 'string' && r.source.trim() ? r.source.trim() : 'News',
      url,
      publishedAt: new Date(ms).toISOString(),
      summary: clip(typeof r.summary === 'string' ? r.summary.trim() : '', MAX_SUMMARY),
      tickers,
    });
  }
  return items.sort((a, b) => (a.publishedAt < b.publishedAt ? 1 : -1)).slice(0, MAX_NEWS);
}

/** A market card from a Finnhub quote, or null when the quote is empty. */
export function marketCard(symbol: string, label: string, quote: { c?: number; dp?: number | null } | null): MarketCard | null {
  if (!quote || typeof quote.c !== 'number' || quote.c <= 0 || typeof quote.dp !== 'number') return null;
  return { symbol, label, price: quote.c, changePercent: Math.round(quote.dp * 100) / 100 };
}

export interface SharedRow {
  hash: string;
  text: string;
  tickers: string[] | null;
  result: CheckResult;
  shared_at: string;
}

/** Shared posts as Explore shows them: the text clipped, only posts with a stock and a checkable claim. */
export function cleanShared(rows: SharedRow[]): SharedPost[] {
  return rows
    .filter((r) => r.result && r.result.summary && r.result.summary.checkable > 0 && (r.tickers?.length || r.result.tickers?.length))
    .map((r) => ({
      hash: r.hash,
      text: clip(r.text, MAX_POST_TEXT),
      tickers: (r.tickers?.length ? r.tickers : r.result.tickers).slice(0, 4),
      sharedAt: r.shared_at,
      result: r.result,
    }));
}

/** A post id as the server makes them (sha-256, hex). Anything else is refused. */
export const isPostHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
