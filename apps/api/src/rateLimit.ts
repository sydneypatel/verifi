// A small sliding-window limit kept in memory. On Vercel each warm instance keeps its own
// counts, so this stops a runaway script or a refresh loop, not a determined attacker.
// Pair it with a monthly spending limit on the Anthropic key.

export interface RateLimiter {
  /** True if this key may make another request now (and records it). */
  allow(key: string): boolean;
}

export function createRateLimiter({ limit, windowMs, now = () => Date.now() }: { limit: number; windowMs: number; now?: () => number }): RateLimiter {
  const hits = new Map<string, number[]>();
  let lastSweep = now();

  return {
    allow(key) {
      const t = now();
      // Drop idle keys now and then so the map doesn't grow without end.
      if (t - lastSweep > windowMs) {
        for (const [k, times] of hits) if (times[times.length - 1]! <= t - windowMs) hits.delete(k);
        lastSweep = t;
      }
      const recent = (hits.get(key) ?? []).filter((at) => at > t - windowMs);
      if (recent.length >= limit) {
        hits.set(key, recent);
        return false;
      }
      recent.push(t);
      hits.set(key, recent);
      return true;
    },
  };
}
