-- Endereços (links) antigos de um evento que mudou de endereço: continuam funcionando e levam para o novo.
create table public.event_slug_history (
  slug       text primary key,
  event_id   bigint not null references public.events(id) on delete cascade,
  created_at timestamptz not null default now()
);
create index ix_event_slug_history_event on public.event_slug_history (event_id);
alter table public.event_slug_history enable row level security;
revoke all on public.event_slug_history from anon, authenticated;
