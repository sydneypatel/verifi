import { describe, expect, it } from 'vitest';
import { cleanNews, cleanShared, isPostHash, marketCard, type SharedRow } from '../src/explore';

const NOW = Date.parse('2026-11-30T20:00:00Z');
const at = (iso: string) => Date.parse(iso) / 1000;

describe('cleanNews', () => {
  it('keeps real stories, newest first, and drops duplicates, bad links, old and future items', () => {
    const news = cleanNews(
      [
        { id: 1, headline: 'Stocks rise', source: 'Reuters', url: 'https://r.com/a', datetime: at('2026-11-30T15:00:00Z'), summary: 'S', related: 'aapl,MSFT' },
        { id: 2, headline: 'Stocks rise!', source: 'CNBC', url: 'https://c.com/a', datetime: at('2026-11-30T16:00:00Z') },
        { id: 3, headline: 'Fed holds rates', source: '', url: 'https://x.com/b', datetime: at('2026-11-30T18:00:00Z') },
        { id: 4, headline: 'No link', url: 'http://insecure.com', datetime: at('2026-11-30T18:00:00Z') },
        { id: 5, headline: 'Ancient', url: 'https://old.com', datetime: at('2026-11-01T18:00:00Z') },
        { id: 6, headline: 'From the future', url: 'https://f.com', datetime: at('2026-12-05T18:00:00Z') },
        { id: 7, url: 'https://noheadline.com', datetime: at('2026-11-30T18:00:00Z') },
      ],
      NOW,
    );
    expect(news.map((n) => n.id)).toEqual(['3', '1']);
    expect(news[0]!.source).toBe('News');
    expect(news[1]!.tickers).toEqual(['AAPL', 'MSFT']);
  });

  it('returns nothing for a bad response', () => {
    expect(cleanNews(null)).toEqual([]);
    expect(cleanNews({ error: 'x' })).toEqual([]);
  });
});

describe('marketCard', () => {
  it('rounds the change and skips empty quotes', () => {
    expect(marketCard('SPY', 'S&P 500', { c: 600.5, dp: 0.4567 })).toEqual({ symbol: 'SPY', label: 'S&P 500', price: 600.5, changePercent: 0.46 });
    expect(marketCard('SPY', 'S&P 500', { c: 0, dp: 0 })).toBeNull();
    expect(marketCard('SPY', 'S&P 500', null)).toBeNull();
  });
});

describe('cleanShared', () => {
  const row = (over: Partial<SharedRow>, checkable = 1): SharedRow => ({
    hash: 'h',
    text: 'NVDA revenue up 50%',
    tickers: ['NVDA'],
    shared_at: '2026-11-30T19:00:00Z',
    result: { tickers: ['NVDA'], summary: { total: 1, checkable, holdsUp: 1 } } as SharedRow['result'],
    ...over,
  });

  it('shows only posts with a stock and at least one checkable claim', () => {
    const posts = cleanShared([row({}), row({ hash: 'opinion' }, 0), row({ hash: 'nostock', tickers: [], result: { tickers: [], summary: { total: 1, checkable: 1, holdsUp: 0 } } as unknown as SharedRow['result'] })]);
    expect(posts.map((p) => p.hash)).toEqual(['h']);
  });

  it('clips long posts', () => {
    expect(cleanShared([row({ text: 'x'.repeat(900) })])[0]!.text.length).toBe(600);
  });
});

describe('isPostHash', () => {
  it('accepts only sha-256 hex ids', () => {
    expect(isPostHash('a'.repeat(64))).toBe(true);
    expect(isPostHash('A'.repeat(64))).toBe(false);
    expect(isPostHash("x' or 1=1")).toBe(false);
    expect(isPostHash(42)).toBe(false);
  });
});
