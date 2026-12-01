import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { createRateLimiter } from '../src/rateLimit';
import { exp2Stats, nyMidnight } from '../src/stats';
import { cleanReferrer, cleanRef, type ActivityRow } from '../src/store';

describe('link tags and referrers', () => {
  it('keeps simple tags, lowercased, and drops anything else', () => {
    expect(cleanRef('C2-07-A')).toBe('c2-07-a');
    expect(cleanRef(['warm-sp'])).toBe('warm-sp');
    expect(cleanRef('<script>')).toBeNull();
    expect(cleanRef('')).toBeNull();
    expect(cleanRef(42)).toBeNull();
  });

  it('keeps only the host of a referrer', () => {
    expect(cleanReferrer('https://t.co/abc123')).toBe('t.co');
    expect(cleanReferrer('www.reddit.com')).toBe('reddit.com');
    expect(cleanReferrer('not a host')).toBeNull();
    expect(cleanReferrer(undefined)).toBeNull();
  });
});

describe('rate limit', () => {
  it('allows up to the limit per key in the window, then frees up', () => {
    let t = 0;
    const limiter = createRateLimiter({ limit: 2, windowMs: 1000, now: () => t });
    expect(limiter.allow('a')).toBe(true);
    expect(limiter.allow('a')).toBe(true);
    expect(limiter.allow('a')).toBe(false);
    expect(limiter.allow('b')).toBe(true);
    t = 1001;
    expect(limiter.allow('a')).toBe(true);
  });
});

describe('New York day boundaries', () => {
  it('finds midnight in winter and summer time', () => {
    expect(nyMidnight('2026-11-20')).toBe('2026-11-20T05:00:00.000Z');
    expect(nyMidnight('2026-07-01')).toBe('2026-07-01T04:00:00.000Z');
  });
});

describe('Experiment 2 counts', () => {
  const check = (device: string | null, at: string, post = 'p1', extra: Partial<ActivityRow> = {}): ActivityRow => ({
    device,
    created_at: at,
    post_hash: post,
    cached: false,
    ref: null,
    referrer: null,
    ...extra,
  });
  const visit = (device: string, at: string, extra: Partial<ActivityRow> = {}): ActivityRow => ({ device, created_at: at, ref: null, referrer: null, ...extra });

  it('leaves out team phones, tagged devices and listed devices', () => {
    const stats = exp2Stats(
      {
        checks: [
          check('team-phone-1', '2026-11-21T15:00:00Z'),
          check('exp1-partB-retest-1130', '2026-11-30T01:19:00Z'),
          check('reader-aaaa1', '2026-11-21T16:00:00Z'),
          check('listed-bbbb2', '2026-11-22T16:00:00Z'),
          check('study-cccc3', '2026-11-30T16:00:00Z', 'p1', { ref: 'c3-p01' }),
        ],
        visits: [],
        firstSeen: { 'team-phone-1': '2026-11-01T12:00:00Z' },
      },
      { since: '2026-11-20', until: new Date('2026-11-30T12:00:00Z'), exclude: ['listed-bbbb2'] },
    );
    expect(stats.totals.checkingDevices).toBe(1);
    expect(stats.excluded).toMatchObject({ teamDevices: 1, taggedDevices: 2, listedDevices: 1, checksLeftOut: 4 });
  });

  it('counts a return only for a different post, 1 hour to 7 days after the first check', () => {
    const stats = exp2Stats(
      {
        checks: [
          // Returned two days later with a new post.
          check('reader-aaaa1', '2026-11-20T15:00:00Z', 'p1'),
          check('reader-aaaa1', '2026-11-22T15:00:00Z', 'p2'),
          // Same post again: not a return.
          check('reader-bbbb2', '2026-11-20T15:00:00Z', 'p1'),
          check('reader-bbbb2', '2026-11-23T15:00:00Z', 'p1'),
          // New post ten minutes later: same sitting, not a return.
          check('reader-cccc3', '2026-11-20T15:00:00Z', 'p1'),
          check('reader-cccc3', '2026-11-20T15:10:00Z', 'p3'),
          // First check too recent to have had 7 days.
          check('reader-dddd4', '2026-11-29T15:00:00Z', 'p1'),
        ],
        visits: [],
        firstSeen: {},
      },
      { since: '2026-11-20', until: new Date('2026-11-30T12:00:00Z') },
    );
    expect(stats.returns).toMatchObject({ eligibleDevices: 3, returnedWithNewPost: 1, allDevicesReturned: 1 });
    expect(stats.returns.percent).toBe(33.3);
    expect(stats.byDay[0]).toMatchObject({ date: '2026-11-20', checks: 4, checkingDevices: 3, newCheckingDevices: 3 });
  });

  it('splits own-check rates by reply copy from the first tag a device arrived with', () => {
    const stats = exp2Stats(
      {
        checks: [check('reader-aaaa1', '2026-12-01T15:05:00Z'), check('reader-cccc3', '2026-12-01T16:05:00Z')],
        visits: [
          visit('reader-aaaa1', '2026-12-01T15:00:00Z', { ref: 'c2-07-a', referrer: 't.co' }),
          visit('reader-bbbb2', '2026-12-01T15:30:00Z', { ref: 'c2-08-b', referrer: 'reddit.com' }),
          visit('reader-cccc3', '2026-12-01T16:00:00Z', { ref: 'c2-09-b' }),
          visit('reader-aaaa1', '2026-12-02T15:00:00Z', { ref: 'c2-11-b' }),
        ],
        firstSeen: {},
      },
      { since: '2026-12-01', until: new Date('2026-12-03T12:00:00Z') },
    );
    expect(stats.totals).toMatchObject({ visitDevices: 3, visitDevicesThatChecked: 2 });
    expect(stats.ownCheckRate.percent).toBe(66.7);
    const a = stats.byVariant.find((v) => v.variant === 'A')!;
    const b = stats.byVariant.find((v) => v.variant === 'B')!;
    expect(a).toMatchObject({ visitDevices: 1, checkingDevices: 1, ownCheckPercent: 100 });
    expect(b).toMatchObject({ visitDevices: 2, checkingDevices: 1, ownCheckPercent: 50 });
    expect(stats.byReferrer.find((r) => r.referrer === 't.co')).toMatchObject({ visitDevices: 1, checkingDevices: 1 });
  });
});

describe('API handler', () => {
  async function call(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      method,
      url,
      headers: { 'x-forwarded-for': '10.0.0.1', ...headers },
      socket: {},
    }) as unknown as IncomingMessage;
    let status = 0;
    let out = '';
    const res = {
      set statusCode(code: number) {
        status = code;
      },
      setHeader() {},
      end(data: string) {
        out = data;
      },
    } as unknown as ServerResponse;
    await handler(req, res);
    return { status, body: JSON.parse(out) as Record<string, unknown> };
  }

  it('logs visits, explains missing counts, and limits a runaway device', async () => {
    process.env.VERIFI_DEMO = '1';
    const { default: handler } = await import('../src/vercel');

    expect(await call(handler, 'POST', '/api/check', { event: 'visit' }, { 'x-verifi-ref': 'c2-01-a' })).toEqual({ status: 200, body: { ok: true } });
    expect((await call(handler, 'GET', '/api/check?stats=exp2&since=2026-11-20')).status).toBe(503);

    const device = { 'x-verifi-device': 'test-device-0001' };
    for (let i = 0; i < 30; i++) {
      const res = await call(handler, 'POST', '/api/check', { text: `$TGSR revenue is up 300% this quarter ${i}` }, device);
      expect(res.status).toBe(200);
    }
    const blocked = await call(handler, 'POST', '/api/check', { text: '$TGSR revenue is up 300% this quarter' }, device);
    expect(blocked.status).toBe(429);
    // Another device on the same network still gets through.
    expect((await call(handler, 'POST', '/api/check', { text: '$TGSR revenue is up 300% this quarter' }, { 'x-verifi-device': 'test-device-0002' })).status).toBe(200);
  }, 30000);
});
