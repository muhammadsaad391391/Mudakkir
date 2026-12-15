-- Run once in Supabase: SQL Editor -> New query -> paste -> Run
create table if not exists public.mudakkir_sync (
  id text primary key default 'primary',
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz default now()
);

alter table public.mudakkir_sync enable row level security;

drop policy if exists "mudakkir open access" on public.mudakkir_sync;
create policy "mudakkir open access" on public.mudakkir_sync
  for all using (true) with check (true);

-- Turn on realtime so other devices update instantly
alter publication supabase_realtime add table public.mudakkir_sync;
