-- Verifi database, version 4: the Explore tab.
--
-- A checked post appears in Explore only after someone taps "Share to Explore" on its result.
-- posts.shared_at  when it was first shared (null = never shared, so never shown)
-- posts.hidden     set to true to take a post out of Explore (for example, from the Table Editor)
--
-- Explore shows the post text and its verdicts, never who checked or shared it.

alter table public.posts add column if not exists shared_at timestamptz;
alter table public.posts add column if not exists hidden boolean not null default false;
create index if not exists posts_shared_at_idx on public.posts (shared_at desc) where shared_at is not null;
