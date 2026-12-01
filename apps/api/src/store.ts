import { createHash } from 'node:crypto';
import { cleanPostText, type CheckResult } from '@verifi/check-core';
import type { SharedRow } from './explore';

// Saves checks to Supabase and reuses recent results for the same post.
// Talks to Supabase's REST API with fetch, so the bundled serverless file has no extra dependencies.
//
// Settings (in .env locally, and in Vercel's Environment Variables):
//   SUPABASE_URL          https://<project>.supabase.co
//   SUPABASE_SECRET_KEY   the secret key (sb_secret_...). Server only: never put it in the web app.
// Without both, checks still work; nothing is saved.

export type CheckSource = 'paste' | 'screenshot' | 'share' | 'cli';

/** What the app may say a post came from. Anything else counts as a paste. */
export function cleanSource(value: unknown): CheckSource {
  return value === 'screenshot' ? 'screenshot' : 'paste';
}

/** A link tag like "c2-07-A" or "warm-sp". Anything else is dropped. */
export function cleanRef(value: unknown): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return null;
  const ref = raw.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._-]{0,47}$/.test(ref) ? ref : null;
}

/** The host a click came from ("t.co", "reddit.com"), never a full URL. */
export function cleanReferrer(value: unknown): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let host = raw.trim().toLowerCase();
  try {
    if (host.includes('/')) host = new URL(host).hostname;
  } catch {
    return null;
  }
  host = host.replace(/^www\./, '');
  return /^[a-z0-9.-]{1,100}$/.test(host) && host.includes('.') ? host : null;
}

export interface SavedPost {
  result: CheckResult;
  extractor: string;
  version: number;
  checkedAt: string;
}

/** One logged check or visit, as read back for the experiment counts. */
export interface ActivityRow {
  device: string | null;
  ref: string | null;
  referrer: string | null;
  created_at: string;
  post_hash?: string;
  cached?: boolean;
}

export interface CheckStore {
  findPost(hash: string): Promise<SavedPost | null>;
  savePost(post: { hash: string; text: string; result: CheckResult; extractor: string; version: number }): Promise<void>;
  logCheck(entry: { postHash: string; source: CheckSource; device: string | null; cached: boolean; ref?: string | null; referrer?: string | null }): Promise<void>;
  logVisit(entry: { device: string | null; ref: string | null; referrer: string | null }): Promise<void>;
  /** Marks a saved post as shared to Explore (first share wins). False if no saved post has that id. */
  sharePost(hash: string): Promise<boolean>;
  /** The newest posts shared to Explore and not hidden. Empty until 004_explore.sql is run. */
  sharedPosts(limit: number): Promise<SharedRow[]>;
  /** Production checks and visits since a moment, oldest first, for the Experiment 2 counts. */
  activity(sinceIso: string): Promise<{ checks: ActivityRow[]; visits: ActivityRow[]; firstSeen: Record<string, string> }>;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * Exact identity of a post: cleaned the way the pipeline cleans it, then case and spacing ignored.
 * Decides when a saved result is reused, so any change to words or numbers makes a new post.
 */
export function hashPost(text: string): string {
  return sha256(cleanPostText(text).toLowerCase().replace(/\s+/g, ' ').trim());
}

// Text social apps add around a post that isn't part of it.
const UI_NOISE = /\b(show more|show less|translate post|see translation|read more)\b/g;

/**
 * Looser identity, for counting how often "the same post" is checked: also ignores punctuation,
 * emoji and "Show more"-style labels. Never used to reuse a result.
 */
export function groupKeyOf(text: string): string {
  const loose = cleanPostText(text)
    .toLowerCase()
    .replace(UI_NOISE, ' ')
    .replace(/[^\p{L}\p{N}$%]+/gu, ' ')
    .trim();
  return sha256(loose);
}

/** Accept only the random id the web app makes; anything else is dropped. */
export function cleanDeviceId(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(value) ? value : null;
}

// Rows read back per table for the counts. Far above the class-project volume.
const ACTIVITY_LIMIT = 10000;

export function createSupabaseStore(env: Record<string, string | undefined>): CheckStore | null {
  const url = env.SUPABASE_URL?.replace(/\/+$/, '');
  const key = env.SUPABASE_SECRET_KEY;
  if (!url || !key) return null;

  const deployEnv = env.VERCEL_ENV ?? 'development';
  const headers: Record<string, string> = { apikey: key, 'content-type': 'application/json' };
  // Older projects use a JWT service_role key, which also goes in Authorization.
  if (key.startsWith('eyJ')) headers.authorization = `Bearer ${key}`;

  async function rest(path: string, init: RequestInit = {}): Promise<Response> {
    const res = await fetch(`${url}/rest/v1/${path}`, { ...init, headers: { ...headers, ...(init.headers as Record<string, string>) } });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Supabase ${init.method ?? 'GET'} ${path.split('?')[0]} failed (${res.status}): ${body.slice(0, 300)}`);
    }
    return res;
  }

  // Until 003_tracking.sql is run, the ref and referrer columns don't exist. Checks still log without them.
  let trackingColumns = true;

  return {
    async findPost(hash) {
      const res = await rest(`posts?hash=eq.${hash}&select=result,extractor,version,checked_at&limit=1`);
      const rows = (await res.json()) as { result: CheckResult; extractor: string; version: number; checked_at: string }[];
      const row = rows[0];
      return row ? { result: row.result, extractor: row.extractor, version: row.version, checkedAt: row.checked_at } : null;
    },

    async savePost({ hash, text, result, extractor, version }) {
      await rest('posts?on_conflict=hash', {
        method: 'POST',
        headers: { prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          hash,
          group_hash: groupKeyOf(text),
          text,
          tickers: result.tickers,
          result,
          extractor,
          version,
          checked_at: new Date().toISOString(),
        }),
      });
    },

    async logCheck({ postHash, source, device, cached, ref = null, referrer = null }) {
      const base = { post_hash: postHash, source, device, cached, env: deployEnv };
      const send = (row: Record<string, unknown>) => rest('checks', { method: 'POST', headers: { prefer: 'return=minimal' }, body: JSON.stringify(row) });
      if (!trackingColumns) return void (await send(base));
      try {
        await send({ ...base, ref, referrer });
      } catch (error) {
        // 003_tracking.sql not run yet: log the check the old way and stop sending the new columns.
        if (!String(error).includes('column')) throw error;
        trackingColumns = false;
        await send(base);
      }
    },

    async logVisit({ device, ref, referrer }) {
      await rest('visits', {
        method: 'POST',
        headers: { prefer: 'return=minimal' },
        body: JSON.stringify({ device, ref, referrer, env: deployEnv }),
      });
    },

    async sharePost(hash) {
      // Only the first share sets the time; sharing again changes nothing.
      const res = await rest(`posts?hash=eq.${hash}&shared_at=is.null`, {
        method: 'PATCH',
        headers: { prefer: 'return=representation' },
        body: JSON.stringify({ shared_at: new Date().toISOString() }),
      });
      if (((await res.json()) as unknown[]).length > 0) return true;
      const exists = await rest(`posts?hash=eq.${hash}&select=hash&limit=1`);
      return ((await exists.json()) as unknown[]).length > 0;
    },

    async sharedPosts(limit) {
      const res = await rest(`posts?shared_at=not.is.null&hidden=eq.false&select=hash,text,tickers,result,shared_at&order=shared_at.desc&limit=${limit}`);
      return (await res.json()) as SharedRow[];
    },

    async activity(sinceIso) {
      const since = encodeURIComponent(sinceIso);
      const read = async (path: string) => (await (await rest(path)).json()) as ActivityRow[];
      const readChecks = (cols: string) => read(`checks?env=eq.production&created_at=gte.${since}&select=${cols}&order=created_at.asc&limit=${ACTIVITY_LIMIT}`);
      const plain = 'device,created_at,post_hash,cached';
      const [checks, visits, earlier] = await Promise.all([
        // Before 003_tracking.sql the ref and referrer columns don't exist; read without them.
        trackingColumns ? readChecks(`${plain},ref,referrer`).catch(() => readChecks(plain)) : readChecks(plain),
        read(`visits?env=eq.production&created_at=gte.${since}&select=device,ref,referrer,created_at&order=created_at.asc&limit=${ACTIVITY_LIMIT}`).catch(() => []),
        // Devices already checking before the window: the team's own phones, set aside from the counts.
        read(`checks?env=eq.production&created_at=lt.${since}&device=not.is.null&select=device,created_at&order=created_at.asc&limit=${ACTIVITY_LIMIT}`),
      ]);
      const firstSeen: Record<string, string> = {};
      for (const row of earlier) if (row.device && !firstSeen[row.device]) firstSeen[row.device] = row.created_at;
      return {
        // Before 003_tracking.sql, checks have no ref or referrer columns.
        checks: checks.map((c) => ({ ...c, ref: c.ref ?? null, referrer: c.referrer ?? null })),
        visits,
        firstSeen,
      };
    },
  };
}
