-- Verifi database, version 3: where visits and checks come from (Experiment 2).
--
-- visits   one row each time the app opens: a random device id, the ?ref= tag on the link
--          (e.g. c2-07-A), and the site the click came from (t.co, reddit.com), when the browser says.
-- checks   gains the same ref and referrer, so a check can be tied to the reply that sent it.
--
-- Nothing here identifies a person. Only the server writes or reads these rows.

alter table public.checks add column if not exists ref text;
alter table public.checks add column if not exists referrer text;
create index if not exists checks_device_idx on public.checks (device, created_at);

create table if not exists public.visits (
  id          uuid primary key default gen_random_uuid(),
  device      text,                               -- same random browser id as checks.device
  ref         text,                               -- the ?ref= tag on the link, if any
  referrer    text,                               -- host of the page the click came from, if the browser sent one
  env         text not null default 'production', -- production, preview or development
  created_at  timestamptz not null default now()
);
create index if not exists visits_created_at_idx on public.visits (created_at desc);
create index if not exists visits_device_idx on public.visits (device);

alter table public.visits enable row level security;
grant select, insert on public.visits to service_role;
