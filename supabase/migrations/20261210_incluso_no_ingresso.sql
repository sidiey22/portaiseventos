-- "Incluso no ingresso": itens que já vêm com o ingresso (ex.: copo e tirante), só para mostrar na página do evento.
-- Não são vendidos à parte e não entram em preço, estoque nem check-in.
create table public.event_inclusions (
  id          bigint generated always as identity primary key,
  event_id    bigint not null references public.events(id) on delete cascade,
  title       text not null check (char_length(title) between 2 and 80),
  description text not null default '' check (char_length(description) <= 200),
  image_path  text check (image_path is null or char_length(image_path) <= 200),
  position    integer not null default 0,
  created_at  timestamptz not null default now()
);
create index ix_event_inclusions_event on public.event_inclusions (event_id, position);
alter table public.event_inclusions enable row level security;
revoke all on public.event_inclusions from anon, authenticated;
