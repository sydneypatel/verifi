import { describe, expect, it } from 'vitest';
import { SecClient, type FetchLike } from '../src/sources/sec/client';

// A fake SEC that answers each request with the next scripted response.
function scripted(responses: Array<number | 'network'>) {
  const calls: string[] = [];
  const fetch: FetchLike = async (url) => {
    calls.push(url);
    const next = responses.shift();
    if (next === 'network' || next === undefined) throw new TypeError('fetch failed');
    return { ok: next >= 200 && next < 300, status: next, json: async () => ({ filings: { recent: { accessionNumber: ['a'] } } }) };
  };
  return { fetch, calls };
}

describe('SEC client retries', () => {
  it('retries a dropped connection and a 503, then succeeds', async () => {
    const { fetch, calls } = scripted(['network', 503, 200]);
    const sec = new SecClient({ userAgent: 'test', fetch, retryDelaysMs: [0, 0] });
    const data = await sec.getSubmissions(1);
    expect(data?.filings.recent.accessionNumber).toEqual(['a']);
    expect(calls).toHaveLength(3);
  });

  it('retries a rate limit (429)', async () => {
    const { fetch, calls } = scripted([429, 200]);
    const sec = new SecClient({ userAgent: 'test', fetch, retryDelaysMs: [0, 0] });
    expect(await sec.getSubmissions(1)).not.toBeNull();
    expect(calls).toHaveLength(2);
  });

  it('gives up after the retries run out', async () => {
    const { fetch, calls } = scripted([503, 503, 503, 200]);
    const sec = new SecClient({ userAgent: 'test', fetch, retryDelaysMs: [0, 0] });
    await expect(sec.getSubmissions(1)).rejects.toThrow('503');
    expect(calls).toHaveLength(3);
  });

  it('does not retry a missing filing (404) or a bad request (403)', async () => {
    const missing = scripted([404]);
    expect(await new SecClient({ userAgent: 'test', fetch: missing.fetch, retryDelaysMs: [0, 0] }).getSubmissions(1)).toBeNull();
    expect(missing.calls).toHaveLength(1);
    const refused = scripted([403, 200]);
    await expect(new SecClient({ userAgent: 'test', fetch: refused.fetch, retryDelaysMs: [0, 0] }).getSubmissions(1)).rejects.toThrow('403');
    expect(refused.calls).toHaveLength(1);
  });
});
