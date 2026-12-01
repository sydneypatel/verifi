import { useEffect, useMemo, useState } from 'react';
import { getExplore, type ExploreFeed, type NewsItem, type SharedPost } from '../api';
import { Chevron, Disclaimer, Logo, ThemeToggle, TopBar } from './ui';

// The Explore tab: how the market is doing, today's market news, and posts people chose to share
// with their verdicts. Tap a ticker to narrow everything to it.

interface ExploreProps {
  onOpenPost: (post: SharedPost) => void;
}

// Kept while the app is open, so going back to Explore shows the last feed at once.
let lastFeed: ExploreFeed | null = null;

function ago(iso: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function verdictLine(post: SharedPost): { text: string; tone: string } {
  const { checkable, holdsUp } = post.result.summary;
  if (holdsUp === checkable) return { text: checkable === 1 ? 'The checkable claim holds up' : `All ${checkable} checkable claims hold up`, tone: 'bg-mint text-teal-deep' };
  if (holdsUp === 0) return { text: checkable === 1 ? "The checkable claim doesn't hold up" : `None of ${checkable} checkable claims hold up`, tone: 'bg-contra-soft text-contra' };
  return { text: `${holdsUp} of ${checkable} checkable claims hold up`, tone: 'bg-line text-navy' };
}

const mentions = (item: NewsItem, ticker: string) =>
  item.tickers.includes(ticker) || new RegExp(`(^|[^A-Za-z])\\$?${ticker}([^A-Za-z]|$)`).test(item.headline);

export function Explore({ onOpenPost }: ExploreProps) {
  const [feed, setFeed] = useState<ExploreFeed | null>(lastFeed);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!lastFeed);
  const [ticker, setTicker] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const next = await getExplore();
      lastFeed = next;
      setFeed(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't load Explore.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  // Tickers people shared posts about come first, then tickers in the news.
  const tickers = useMemo(() => {
    if (!feed) return [];
    const list = [...feed.posts.flatMap((p) => p.tickers), ...feed.news.flatMap((n) => n.tickers)];
    return [...new Set(list)].slice(0, 12);
  }, [feed]);

  const posts = feed ? (ticker ? feed.posts.filter((p) => p.tickers.includes(ticker)) : feed.posts) : [];
  const news = feed ? (ticker ? feed.news.filter((n) => mentions(n, ticker)) : feed.news) : [];

  return (
    <>
      <TopBar
        left={
          <span className="flex items-center gap-2 pl-3">
            <Logo />
            <span className="text-[19px] font-extrabold tracking-tight text-navy">Explore</span>
          </span>
        }
        right={<ThemeToggle />}
      />

      <div className="flex flex-1 flex-col gap-5 px-4 pt-4 pb-6">
        {feed && feed.market.length > 0 && (
          <section aria-labelledby="market-heading" className="flex flex-col gap-2">
            <h2 id="market-heading" className="text-xs font-bold tracking-wider text-muted">
              THE MARKET TODAY
            </h2>
            <div className="grid grid-cols-3 gap-2">
              {feed.market.map((m) => {
                const up = m.changePercent >= 0;
                return (
                  <div key={m.symbol} className="flex flex-col gap-0.5 rounded-xl border border-line bg-surface px-3 py-2.5">
                    <span className="truncate text-[12px] font-semibold text-body">{m.label}</span>
                    <span className={`text-[15px] font-extrabold ${up ? 'text-teal-dark' : 'text-contra'}`}>
                      {up ? '▲ +' : '▼ '}
                      {m.changePercent.toFixed(2)}%
                    </span>
                    <span className="text-[11px] text-muted">{m.symbol} ${m.price.toFixed(2)}</span>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {tickers.length > 0 && (
          <div role="group" aria-label="Filter by ticker" className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1">
            <button
              type="button"
              aria-pressed={ticker === null}
              onClick={() => setTicker(null)}
              className={`h-9 shrink-0 cursor-pointer rounded-full px-3.5 text-sm font-semibold ${ticker === null ? 'bg-primary text-white' : 'border border-line bg-surface text-navy'}`}
            >
              All
            </button>
            {tickers.map((t) => (
              <button
                key={t}
                type="button"
                aria-pressed={ticker === t}
                onClick={() => setTicker(ticker === t ? null : t)}
                className={`h-9 shrink-0 cursor-pointer rounded-full px-3.5 text-sm font-bold tracking-wide ${ticker === t ? 'bg-primary text-white' : 'border border-line bg-surface text-navy'}`}
              >
                {t}
              </button>
            ))}
          </div>
        )}

        {ticker && (
          <a
            href={`https://x.com/search?q=${encodeURIComponent(`$${ticker}`)}&f=live`}
            target="_blank"
            rel="noreferrer"
            className="flex items-center justify-between rounded-xl border border-dash bg-surface px-3.5 py-3 text-sm font-semibold text-teal-dark"
          >
            See the latest posts about ${ticker} on X, then paste one into Check
            <Chevron />
          </a>
        )}

        <section aria-labelledby="shared-heading" className="flex flex-col gap-2">
          <h2 id="shared-heading" className="text-xs font-bold tracking-wider text-muted">
            CHECKS PEOPLE SHARED
          </h2>
          {posts.length > 0 ? (
            <ul className="flex flex-col gap-2">
              {posts.map((p) => {
                const v = verdictLine(p);
                return (
                  <li key={p.hash}>
                    <button
                      type="button"
                      onClick={() => onOpenPost(p)}
                      className="flex w-full cursor-pointer items-center gap-2.5 rounded-2xl border border-line bg-surface py-3 pr-2.5 pl-3.5 text-left"
                    >
                      <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                        <span className="flex flex-wrap items-center gap-1.5">
                          {p.tickers.map((t) => (
                            <span key={t} className="rounded bg-line px-1.5 py-0.5 text-[11px] font-extrabold tracking-wide text-navy">
                              {t}
                            </span>
                          ))}
                          <span className="ml-auto text-[11px] text-muted">shared {ago(p.sharedAt)}</span>
                        </span>
                        <span className="line-clamp-3 text-[14px] leading-snug text-ink">{p.text}</span>
                        <span className={`self-start rounded-md px-2 py-0.5 text-[12px] font-bold ${v.tone}`}>{v.text}</span>
                      </span>
                      <Chevron />
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="rounded-2xl border border-dashed border-dash bg-surface px-3.5 py-3 text-[13px] leading-normal text-body">
              {ticker ? `No one has shared a check about ${ticker} yet.` : 'No shared checks yet.'} Check a post, then tap{' '}
              <b className="text-ink">Share to Explore</b> on its result to add it here.
            </p>
          )}
        </section>

        <section aria-labelledby="news-heading" className="flex flex-col gap-2">
          <h2 id="news-heading" className="text-xs font-bold tracking-wider text-muted">
            {ticker ? `IN THE NEWS: ${ticker}` : 'IN THE NEWS'}
          </h2>
          {loading && !feed && <p className="text-sm text-muted">Loading the latest news…</p>}
          {error && (
            <div role="alert" className="flex items-center justify-between gap-3 rounded-lg bg-contra-soft px-3 py-2 text-sm font-medium text-contra">
              {error}
              <button type="button" onClick={() => void load()} className="min-h-11 shrink-0 cursor-pointer font-bold underline">
                Retry
              </button>
            </div>
          )}
          {feed && news.length === 0 && !error && (
            <p className="text-sm text-body">{ticker ? `No headlines about ${ticker} right now.` : 'No headlines right now. Check back soon.'}</p>
          )}
          <ul className="flex flex-col gap-2">
            {news.map((n) => (
              <li key={n.id}>
                <a href={n.url} target="_blank" rel="noreferrer" className="flex flex-col gap-1 rounded-2xl border border-line bg-surface px-3.5 py-3">
                  <span className="text-[11px] font-semibold text-muted">
                    {n.source} · {ago(n.publishedAt)}
                  </span>
                  <span className="text-[15px] leading-snug font-bold text-ink">{n.headline}</span>
                  {n.summary && <span className="line-clamp-2 text-[13px] leading-snug text-body">{n.summary}</span>}
                  {n.tickers.length > 0 && (
                    <span className="flex gap-1.5 pt-0.5">
                      {n.tickers.map((t) => (
                        <span key={t} className="rounded bg-line px-1.5 py-0.5 text-[11px] font-extrabold tracking-wide text-navy">
                          {t}
                        </span>
                      ))}
                    </span>
                  )}
                </a>
              </li>
            ))}
          </ul>
        </section>

        <Disclaimer>News from Finnhub. Shared checks show the post and its verdicts, never who shared them. Not financial advice.</Disclaimer>
      </div>
    </>
  );
}
