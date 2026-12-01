// Fixes from the Experiment 1 Part B re-test (Nov 30, 2026). Each test rebuilds a real failure
// in miniature: the claim the extractor produced and the shape of the data it was checked against.
import { describe, expect, it } from 'vitest';
import {
  EMPTY_CLAIM,
  FinnhubClient,
  MemoryCache,
  SecClient,
  checkPost,
  createFinnhubEarningsSource,
  createFinnhubMarketSource,
  createSecFigureSource,
  createSecRevenueSource,
  dedupeClaims,
  evaluateCalendarClaim,
  evaluateFigureClaim,
  evaluatePriceHistoryClaim,
  evaluateRevenueClaim,
  measureHistory,
  type ClaimExtractor,
  type DailyBar,
} from '../src';
import { createFinnhubFixtureFetch, createFixtureFetch } from '../src/fixtures';
import { reportedBy } from '../src/sources/sec/periods';
import type { CalendarEvidence, Claim, ExtractedClaim, FigureEvidence, ReportedPeriod, RevenueEvidence } from '../src/types';

const B = 1_000_000_000;
const M = 1_000_000;
const claim = (o: Partial<Claim>): Claim => ({ ...EMPTY_CLAIM, id: 'c1', quote: 'q', type: 'revenue_growth', ticker: 'CRWV', ...o });
const ex = (o: Partial<ExtractedClaim>): ExtractedClaim => ({ ...EMPTY_CLAIM, quote: 'q', type: 'other', ...o });

const quarter = (start: string, end: string, value: number, filed: string, fy: number, fq: 1 | 2 | 3 | 4): ReportedPeriod => ({
  kind: 'quarter',
  start,
  end,
  value,
  fiscalYear: fy,
  fiscalQuarter: fq,
  derived: false,
  filing: { accession: `acc-${end}`, form: '10-Q', filed },
});
const year = (start: string, end: string, value: number, filed: string, fy: number): ReportedPeriod => ({
  kind: 'year',
  start,
  end,
  value,
  fiscalYear: fy,
  fiscalQuarter: null,
  derived: false,
  filing: { accession: `acc-${end}`, form: '10-K', filed },
});

// CoreWeave as the SEC data had it on Nov 30: Q3 2026 filed Nov 12, two days after the Nov 10 earnings release.
const CRWV_REVENUE = [
  quarter('2026-07-01', '2026-09-30', 3.661 * B, '2026-11-12', 2026, 3),
  quarter('2026-04-01', '2026-06-30', 2.58 * B, '2026-08-12', 2026, 2),
  quarter('2026-01-01', '2026-03-31', 2.1 * B, '2026-05-13', 2026, 1),
  quarter('2025-10-01', '2025-12-31', 1.6 * B, '2026-03-02', 2025, 4),
  quarter('2025-07-01', '2025-09-30', 1.365 * B, '2025-11-13', 2025, 3),
  quarter('2025-04-01', '2025-06-30', 1.21 * B, '2025-08-14', 2025, 2),
  quarter('2024-07-01', '2024-09-30', 0.584 * B, '2024-11-15', 2024, 3),
];
const CRWV_YEARS = [year('2025-01-01', '2025-12-31', 5.1 * B, '2026-03-02', 2025), year('2024-01-01', '2024-12-31', 1.9 * B, '2025-03-03', 2024)];
const base = { sourceId: 'sec', ticker: 'CRWV', entityName: 'CoreWeave', asOf: '2026-09-30', figures: [], citation: { label: 'Form 10-Q', url: 'https://sec.gov' } };
const revenue: RevenueEvidence = { ...base, kind: 'revenue_growth', bases: [], quarters: CRWV_REVENUE, years: CRWV_YEARS };

describe('quarters announced by the post date (H7, CoreWeave)', () => {
  it('counts a quarter whose earnings release came out around the post, before its 10-Q', () => {
    const post = '2026-11-10';
    expect(reportedBy(CRWV_REVENUE, post)[0]!.end).toBe('2026-09-30');
    // Five days after a quarter ends, it can't have been announced yet.
    expect(reportedBy(CRWV_REVENUE, '2026-10-05')[0]!.end).toBe('2026-06-30');
    // Filed months after the post: not this post's quarter.
    expect(reportedBy([quarter('2026-07-01', '2026-09-30', 1, '2027-01-15', 2026, 3)], post)).toEqual([]);
  });

  it('checks "reported Q3 today, up 168%" against Q3 2026, not last year\'s Q3', () => {
    const r = evaluateRevenueClaim(
      claim({ quote: 'Revenue was $3.66B, up 168% from a year ago', claimedPercent: 168, direction: 'up', comparison: 'yoy', fiscalQuarter: 3, period: 'quarter', postedAt: '2026-11-10' }),
      revenue,
    );
    expect(r.verdict).toBe('holds_up');
    expect(r.reason).toContain('quarter ended Sep 30, 2026');
    expect(r.reason).toContain('earnings release');
  });

  it('checks "net loss was still $709M" for Q3 instead of saying it isn\'t filed', () => {
    const loss: FigureEvidence = {
      ...base,
      kind: 'financial_figure',
      metric: 'net_income',
      cik: 1769628,
      quarters: [quarter('2026-07-01', '2026-09-30', -709 * M, '2026-11-12', 2026, 3), quarter('2026-04-01', '2026-06-30', -626 * M, '2026-08-12', 2026, 2), quarter('2025-07-01', '2025-09-30', -110 * M, '2025-11-13', 2025, 3)],
      years: [year('2025-01-01', '2025-12-31', -1.17 * B, '2026-03-02', 2025)],
    };
    const r = evaluateFigureClaim(
      claim({ type: 'financial_figure', metric: 'net_income', quote: 'the net loss was still $709M', claimedAmount: -709 * M, fiscalQuarter: 3, period: 'quarter', postedAt: '2026-11-10' }),
      loss,
    );
    expect(r.verdict).toBe('holds_up');
    expect(r.reason).toContain('quarter ended Sep 30, 2026');
  });
});

describe('"yearly revenue growth" is a growth rate (H9, Google and SanDisk)', () => {
  const google: RevenueEvidence = {
    ...base,
    ticker: 'GOOGL',
    kind: 'revenue_growth',
    bases: [],
    quarters: [quarter('2026-07-01', '2026-09-30', 127.6 * B, '2026-10-29', 2026, 3), quarter('2026-04-01', '2026-06-30', 119.8 * B, '2026-07-23', 2026, 2), quarter('2025-07-01', '2025-09-30', 102.3 * B, '2025-10-30', 2025, 3)],
    years: [year('2025-01-01', '2025-12-31', 402.8 * B, '2026-02-04', 2025), year('2024-01-01', '2024-12-31', 350 * B, '2025-02-05', 2024)],
  };

  it('holds up when the latest quarter grew that much from a year earlier', () => {
    const r = evaluateRevenueClaim(claim({ ticker: 'GOOGL', quote: 'Reported 25% yearly revenue growth', claimedPercent: 25, direction: 'up', comparison: 'yoy', period: 'year', postedAt: '2026-10-30' }), google);
    expect(r.verdict).toBe('holds_up');
    expect(r.reason).toContain('quarter ended Sep 30, 2026, compared with a year earlier');
  });

  it('still holds a named fiscal year to that year', () => {
    const r = evaluateRevenueClaim(
      claim({ ticker: 'GOOGL', quote: 'revenue grew 25% in fiscal 2025', claimedPercent: 25, direction: 'up', comparison: 'yoy', period: 'year', fiscalYear: 2025, postedAt: '2026-10-30' }),
      google,
    );
    expect(r.verdict).not.toBe('holds_up');
  });
});

describe('a growth figure borrows the quarter named in the same post (T1, NVIDIA)', () => {
  const deps = (claims: ExtractedClaim[]) => {
    const sec = new SecClient({ userAgent: 'test test@example.com', fetch: createFixtureFetch() });
    const finnhub = new FinnhubClient({ apiKey: 'test', fetch: createFinnhubFixtureFetch() });
    const extractor: ClaimExtractor = { name: 'stub', extractClaims: async () => claims };
    return {
      extractor,
      sources: [createSecRevenueSource({ sec }), createSecFigureSource({ sec }), createFinnhubEarningsSource({ finnhub }), createFinnhubMarketSource({ finnhub })],
      cache: new MemoryCache(),
      directory: sec,
      now: () => new Date('2026-11-12T15:00:00Z'),
    };
  };

  it('reads "up 27.5% from a year earlier" as the Q1 2026 the post names, not an undated guess', async () => {
    const r = await checkPost(
      '$TGSR reported revenue for its first quarter of 2026, up 27.5% from a year earlier.',
      deps([
        ex({ quote: '$TGSR reported revenue for its first quarter of 2026', type: 'financial_figure', ticker: 'TGSR', metric: 'revenue', fiscalYear: 2026, fiscalQuarter: 1, period: 'quarter', claimedAmount: 44 * M }),
        ex({ quote: 'up 27.5% from a year earlier', type: 'revenue_growth', ticker: 'TGSR', claimedPercent: 27.5, direction: 'up', comparison: 'yoy', period: 'quarter' }),
      ]),
    );
    const growth = r.claims[1]!;
    expect(growth.claim.fiscalQuarter).toBe(1);
    expect(growth.verdict).toBe('holds_up');
    expect(growth.reason).toContain('quarter ended Mar 31, 2026');
  });
});

describe('price moves (H3 BRIA, H9 Alphabet)', () => {
  const bar = (date: string, close: number, high = close, low = close): DailyBar => ({ date, open: close, high, low, close });
  // Oct 28 close 100. Oct 29: down 13% (the earnings drop). Oct 30 morning: flat.
  const BARS: DailyBar[] = [bar('2023-03-01', 40), bar('2026-10-27', 101), bar('2026-10-28', 100), bar('2026-10-29', 87, 98, 86), bar('2026-10-30', 86.5, 88, 85), bar('2026-11-11', 100)];
  const check = (o: Partial<Claim>, marketCap?: number) => {
    const c = claim({ type: 'price_move', ticker: 'GOOGL', ...o });
    const e = measureHistory(c, BARS, { today: '2026-11-30', marketCap, entityName: 'Alphabet Inc.' });
    return { ...evaluatePriceHistoryClaim(c, e), e };
  };

  it('measures "-14.5% in the last 48 hours" over two days, even when tagged as a day', () => {
    const r = check({ quote: '$GOOGL: -14.5%', claimedPercent: 14.5, direction: 'down', window: 'day', windowDays: 2, postedAt: '2026-10-30', postedTime: '2026-10-30T15:14:00Z' });
    expect(r.verdict).toBe('holds_up');
    expect(r.reason).toContain('over the 2 days');
  });

  it('checks "$500B wiped out in a single day" against the session before a morning post', () => {
    // Worth $3.45T at a price of 100 (Nov 11), so the Oct 29 drop from 100 to 87 is about $449B.
    const r = check(
      { type: 'market_cap', quote: 'Nearly $500 BILLION was wiped out from its market value in a single day', claimedAmount: 450 * B, direction: 'down', window: 'day', postedAt: '2026-10-30', postedTime: '2026-10-30T15:14:00Z' },
      3.45e12,
    );
    expect(r.verdict).toBe('holds_up');
    expect(r.reason).toContain('on Oct 29, 2026, the full session before the post');
  });

  it('keeps "today" on the post\'s own day', () => {
    const r = check({ type: 'market_cap', quote: '$450B wiped out today', claimedAmount: 450 * B, direction: 'down', window: 'day', postedAt: '2026-10-30', postedTime: '2026-10-30T15:14:00Z' }, 3.45e12);
    expect(r.verdict).not.toBe('holds_up');
  });

  it('applies "single day" to percent moves too', () => {
    const r = check({ quote: 'Alphabet fell 13% in a single day', claimedPercent: 13, direction: 'down', window: 'day', postedAt: '2026-10-30', postedTime: '2026-10-30T15:14:00Z' });
    expect(r.verdict).toBe('holds_up');
  });

  it('gives no mid-session leeway to a post written after the close (BRIA)', () => {
    // Oct 29 traded as low as -14%, but closed -13%; a post at 4:50 PM saw -13%.
    const afterClose = check({ quote: 'Down 14% today', claimedPercent: 14, direction: 'down', window: 'day', postedAt: '2026-10-29', postedTime: '2026-10-29T20:50:00Z' });
    expect(afterClose.e.postedAfterClose).toBe(true);
    expect(afterClose.verdict).toBe('holds_up'); // 13% is within 10% of 14%
    const bigger = check({ quote: 'Down 16% today', claimedPercent: 16, direction: 'down', window: 'day', postedAt: '2026-10-29', postedTime: '2026-10-29T20:50:00Z' });
    expect(bigger.verdict).not.toBe('holds_up');
  });

  it('calls a move only reached during the day Misleading when the post came after the close', () => {
    // Nov 9 style: prior close 1.32, high 1.54 (+16.7%), close 1.47 (+11.4%), post at 4:50 PM.
    const bria: DailyBar[] = [bar('2023-03-01', 1), bar('2026-11-06', 1.32), bar('2026-11-09', 1.47, 1.54, 1.1), bar('2026-11-11', 1.4)];
    const c = claim({ type: 'price_move', ticker: 'BRIA', quote: 'Up 16.67% today', claimedPercent: 16.67, direction: 'up', window: 'day', postedAt: '2026-11-09', postedTime: '2026-11-09T21:50:00Z' });
    const r = evaluatePriceHistoryClaim(c, measureHistory(c, bria, { today: '2026-11-30', entityName: 'BrilliA Inc' }));
    expect(r.verdict).toBe('misleading');
    expect(r.reason).toContain('after the close');
    // The same post written at 1 PM, during the session, holds up.
    const midday = { ...c, postedTime: '2026-11-09T18:00:00Z' };
    expect(evaluatePriceHistoryClaim(midday, measureHistory(midday, bria, { today: '2026-11-30', entityName: 'BrilliA Inc' })).verdict).toBe('holds_up');
  });
});

describe('guidance is not the consensus (H7, CoreWeave)', () => {
  const calendar: CalendarEvidence = {
    ...base,
    kind: 'earnings_calendar',
    reports: [{ date: '2026-11-10', hour: 'amc', fiscalYear: 2026, fiscalQuarter: 3, epsEstimate: -1.18, revenueEstimate: 3.62 * B, epsActual: -0.95, revenueActual: 3.66 * B }],
  };
  const consensus = (o: Partial<Claim>) =>
    evaluateCalendarClaim(claim({ type: 'consensus_estimate', metric: 'revenue', postedAt: '2026-11-10', ...o }), calendar, '2026-11-30');

  it("never compares a Q4 figure with the Q3 report's consensus", () => {
    const r = consensus({ quote: 'implies $4.7B to $5.0B in Q4', claimedAmount: 4.7 * B, fiscalQuarter: 4, period: 'quarter' });
    expect(r.verdict).toBe('cant_check');
  });

  it('treats "implies" and "raised to" as the company\'s outlook', () => {
    expect(consensus({ quote: 'which implies $4.7B in revenue', claimedAmount: 4.7 * B }).verdict).toBe('cant_check');
    expect(consensus({ quote: 'raised its revenue to $13.0B', claimedAmount: 13 * B }).verdict).toBe('cant_check');
    expect(consensus({ quote: 'Street expects $3.62B in revenue', claimedAmount: 3.62 * B }).verdict).toBe('holds_up');
  });
});

describe('duplicate cards (H7)', () => {
  it('shows a range read as two figures once', () => {
    const range = (claimedAmount: number) => ex({ quote: 'implies $4.7B to $5.0B in Q4', type: 'consensus_estimate', ticker: 'CRWV', metric: 'revenue', claimedAmount });
    expect(dedupeClaims([range(4.7 * B), range(5 * B)])).toHaveLength(1);
  });
});
