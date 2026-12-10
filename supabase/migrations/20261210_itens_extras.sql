-- =====================================================================
-- Itens extras (2026-12-10): copo, camiseta etc. vendidos junto com o ingresso.
-- Um de cada item por ingresso, com estoque limitado. Entrega marcada no check-in.
-- O preço e o estoque são calculados e conferidos pelo banco (mesma conta da compra).
-- Não muda nada nas compras já feitas: orders.extras_cents começa em 0.
-- =====================================================================
-- 1. Itens do evento e itens escolhidos em cada ingresso
create table public.extras (
  id          bigint generated always as identity primary key,
  event_id    bigint not null references public.events(id) on delete cascade,
  name        text not null check (char_length(name) between 2 and 80),
  description text not null default '' check (char_length(description) <= 200),
  price_cents integer not null check (price_cents > 0 and price_cents <= 10000000),
  quantity    integer not null check (quantity >= 1),
  active      boolean not null default true,
  position    integer not null default 0,
  created_at  timestamptz not null default now()
);
create index ix_extras_event on public.extras (event_id, position);

create table public.ticket_extras (
  ticket_id    bigint not null references public.tickets(id) on delete cascade,
  extra_id     bigint not null references public.extras(id),
  price_cents  integer not null check (price_cents >= 0),
  delivered_at timestamptz,
  delivered_by uuid references public.profiles(id) on delete set null,
  primary key (ticket_id, extra_id)
);
create index ix_ticket_extras_extra on public.ticket_extras (extra_id);
create index ix_ticket_extras_delivered_by on public.ticket_extras (delivered_by) where delivered_by is not null;

alter table public.orders add column extras_cents integer not null default 0 check (extras_cents >= 0);

alter table public.extras        enable row level security;
alter table public.ticket_extras enable row level security;
revoke all on public.extras, public.ticket_extras from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;

-- 2. Unidades de um item que já estão com compras que seguram vaga (confirmadas ou aguardando pagamento).
create function public.extra_sold(p_extra bigint) returns integer
language sql stable set search_path = '' as $$
  select count(*)::int from public.ticket_extras te
    join public.tickets t on t.id = te.ticket_id
    join public.orders o on o.id = t.order_id
   where te.extra_id = p_extra and public.holds_seat(o.status, o.expires_at, o.offered_until)
$$;

-- 3. Preço da compra com os itens extras (cada pessoa pode ter "extras": [id, id]).
create or replace function public.price_quote(p_event bigint, p_people jsonb, p_combos jsonb, p_coupon text)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  ev public.events;
  n integer := jsonb_array_length(p_people);
  ref date;
  t jsonb := '[]'::jsonb;          -- ingressos calculados
  cur public.lots; i integer := 0;
  base integer; disc integer; age integer; band public.age_bands;
  covered integer := 0; combo record; k integer; share integer; idx integer;
  order_idx integer[];
  subtotal integer := 0; age_disc integer := 0; combo_disc integer := 0; combo_total integer := 0;
  after_combo integer; cp public.coupons; cp_disc integer := 0; uses integer;
  xid bigint; xr public.extras; seen bigint[]; per jsonb; ex_total integer := 0; ex_lines jsonb := '[]'::jsonb; cnt integer;
begin
  select * into ev from public.events where id = p_event;
  if not found then raise exception 'event_not_found' using errcode = 'P0001'; end if;
  if n < 1 or n > 20 then raise exception 'bad_quantity' using errcode = 'P0001'; end if;
  ref := coalesce(ev.age_ref_date, (ev.starts_at at time zone 'America/Sao_Paulo')::date);

  -- 1. Lote: todos os ingressos da compra pagam o preço do lote vigente (decidido em 2026-11-04).
  --    Se a compra passar da quantidade que resta no lote, o lote passa um pouco; o próximo começa depois.
  if ev.kind = 'paid' then
    cur := public.current_lot(p_event);
    if cur.id is null then raise exception 'no_lot' using errcode = 'P0001'; end if;
    for i in 0 .. n - 1 loop
      t := t || jsonb_build_object('position', i, 'lot_id', cur.id, 'base', cur.price_cents);
    end loop;
  else
    for i in 0 .. n - 1 loop
      t := t || jsonb_build_object('position', i, 'lot_id', null, 'base', 0);
    end loop;
  end if;

  -- 2. Desconto por idade
  for i in 0 .. n - 1 loop
    base := (t -> i ->> 'base')::int;
    age := public.age_on((p_people -> i ->> 'birth_date')::date, ref);
    if age is null or age < 0 then raise exception 'bad_birth_date' using errcode = 'P0001'; end if;
    select * into band from public.age_bands
     where event_id = p_event and age between min_age and max_age
     order by min_age limit 1;
    disc := case when band.id is null then 0
                 when band.discount_type = 'free' then base
                 when band.discount_type = 'percent' then round(base * band.discount_value / 100.0)::int
                 else least(band.discount_value, base) end;
    t := jsonb_set(t, array[i::text], (t -> i) || jsonb_build_object('age', age, 'age_band_id', band.id, 'age_discount', disc, 'price', base - disc, 'combo_id', null, 'extras', '[]'::jsonb));
    subtotal := subtotal + base;
  end loop;

  -- 3. Combos: entram no combo os participantes que sairiam mais caros avulsos
  if ev.kind = 'paid' and jsonb_array_length(coalesce(p_combos, '[]'::jsonb)) > 0 then
    select array_agg(pos order by price desc, pos) into order_idx
      from (select (x ->> 'position')::int pos, (x ->> 'price')::int price from jsonb_array_elements(t) x) s;
    for combo in
      select c.*, (r ->> 'quantity')::int as qty
        from jsonb_array_elements(p_combos) r
        join public.combos c on c.id = (r ->> 'combo_id')::bigint
       where (r ->> 'quantity')::int > 0
    loop
      if combo.event_id <> p_event or not combo.active then raise exception 'combo_invalid' using errcode = 'P0001'; end if;
      for k in 1 .. combo.qty loop
        if covered + combo.ticket_count > n then raise exception 'combo_too_big' using errcode = 'P0001'; end if;
        for j in 0 .. combo.ticket_count - 1 loop
          idx := order_idx[covered + j + 1];
          share := combo.price_cents / combo.ticket_count + case when j = 0 then combo.price_cents % combo.ticket_count else 0 end;
          combo_disc := combo_disc + (t -> idx ->> 'base')::int - share;
          t := jsonb_set(t, array[idx::text], (t -> idx) || jsonb_build_object('combo_id', combo.id, 'age_discount', 0, 'price', share));
        end loop;
        covered := covered + combo.ticket_count;
        combo_total := combo_total + combo.price_cents;
      end loop;
    end loop;
  end if;

  -- 3b. Itens extras: no máximo um de cada item por ingresso, pelo preço do item.
  --     Não entram no desconto por idade, no combo nem no cupom. O estoque é conferido aqui.
  for i in 0 .. n - 1 loop
    per := '[]'::jsonb; seen := '{}';
    if jsonb_typeof(p_people -> i -> 'extras') = 'array' then
      for xid in select ex.v::bigint from jsonb_array_elements_text(p_people -> i -> 'extras') as ex(v) loop
        select * into xr from public.extras where id = xid and event_id = p_event and active;
        if not found or xid = any(seen) then raise exception 'extra_invalid' using errcode = 'P0001'; end if;
        seen := seen || xid;
        per := per || jsonb_build_object('extra_id', xr.id, 'name', xr.name, 'price', xr.price_cents);
        ex_total := ex_total + xr.price_cents;
      end loop;
    end if;
    t := jsonb_set(t, array[i::text], (t -> i) || jsonb_build_object('extras', per));
  end loop;
  if ex_total > 0 then
    for xr in select * from public.extras where id in (select (ex ->> 'extra_id')::bigint from jsonb_array_elements(t) tk, jsonb_array_elements(tk -> 'extras') ex) loop
      select count(*) into cnt from jsonb_array_elements(t) tk, jsonb_array_elements(tk -> 'extras') ex where (ex ->> 'extra_id')::bigint = xr.id;
      if cnt > xr.quantity - public.extra_sold(xr.id) then raise exception 'extra_sold_out:%', xr.name using errcode = 'P0001'; end if;
    end loop;
    select coalesce(jsonb_agg(jsonb_build_object('extra_id', s.id, 'name', s.name, 'quantity', s.c, 'unit_price', s.price, 'total', s.c * s.price) order by s.id), '[]'::jsonb) into ex_lines
      from (select (ex ->> 'extra_id')::bigint as id, max(ex ->> 'name') as name, count(*)::int as c, max((ex ->> 'price')::int) as price
              from jsonb_array_elements(t) tk, jsonb_array_elements(tk -> 'extras') ex group by 1) s;
  end if;

  select coalesce(sum((x ->> 'age_discount')::int), 0) into age_disc from jsonb_array_elements(t) x;
  select coalesce(sum((x ->> 'price')::int), 0) into after_combo from jsonb_array_elements(t) x;
  combo_disc := subtotal - age_disc - after_combo;

  -- 4. Cupom sobre o total
  if coalesce(p_coupon, '') <> '' then
    select * into cp from public.coupons where code = upper(trim(p_coupon));
    if not found or not cp.active or (cp.valid_until is not null and cp.valid_until <= now())
       or (cp.event_id is not null and cp.event_id <> p_event) then
      raise exception 'coupon_invalid' using errcode = 'P0001';
    end if;
    select count(*) into uses from public.orders
     where coupon_id = cp.id and (status = 'confirmed' or public.holds_seat(status, expires_at, offered_until));
    if cp.max_uses is not null and uses >= cp.max_uses then raise exception 'coupon_exhausted' using errcode = 'P0001'; end if;
    cp_disc := case when cp.discount_type = 'percent' then round(after_combo * cp.discount_value / 100.0)::int
                    else least(cp.discount_value, after_combo) end;
  end if;

  return jsonb_build_object(
    'tickets', t, 'subtotal', subtotal, 'age_discount', age_disc, 'combo_discount', combo_disc,
    'combo_total', combo_total, 'coupon_id', cp.id, 'coupon_discount', cp_disc,
    'extras', ex_lines, 'extras_total', ex_total,
    'total', greatest(after_combo - cp_disc, 0) + ex_total);
end $$;

-- 4. Compra com itens extras; cancelamento pelo comprador não vale depois da entrega de um item.
create or replace function public.place_order(p_event bigint, p_session bigint, p_buyer jsonb, p_people jsonb, p_combos jsonb, p_coupon text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  ev public.events; n integer := jsonb_array_length(p_people); seats_left integer;
  q jsonb; o public.orders; st text; i integer; tk public.tickets; tq jsonb; qrow public.questions; ans jsonb;
  has_sessions boolean;
begin
  select * into ev from public.events where id = p_event for update;
  if not found then raise exception 'event_not_found' using errcode = 'P0001'; end if;
  if ev.status <> 'published' then raise exception 'event_closed' using errcode = 'P0001'; end if;
  if n < 1 or n > 20 then raise exception 'bad_quantity' using errcode = 'P0001'; end if;

  select exists(select 1 from public.event_sessions where event_id = p_event) into has_sessions;
  if has_sessions and p_session is null then raise exception 'session_required' using errcode = 'P0001'; end if;
  if p_session is not null and not exists(select 1 from public.event_sessions where id = p_session and event_id = p_event) then
    raise exception 'session_invalid' using errcode = 'P0001';
  end if;

  -- Respostas obrigatórias e perguntas do próprio evento
  for i in 0 .. n - 1 loop
    if coalesce(p_people -> i ->> 'gender', '') not in ('F', 'M') then raise exception 'bad_gender' using errcode = 'P0001'; end if;
    for qrow in select * from public.questions where event_id = p_event and required loop
      ans := p_people -> i -> 'answers' -> qrow.id::text;
      if ans is null or ans = 'null'::jsonb or ans = '""'::jsonb or ans = '[]'::jsonb then
        raise exception 'answer_required' using errcode = 'P0001';
      end if;
    end loop;
    if exists (select 1 from jsonb_object_keys(coalesce(p_people -> i -> 'answers', '{}'::jsonb)) k
                where not exists (select 1 from public.questions where id = k::bigint and event_id = p_event)) then
      raise exception 'answer_invalid' using errcode = 'P0001';
    end if;
  end loop;

  perform public.expire_stale();

  if exists (select 1 from public.orders where event_id = p_event and buyer_cpf = p_buyer ->> 'cpf'
              and status in ('pending', 'confirmed', 'waitlist')) then
    raise exception 'duplicate' using errcode = 'P0001';
  end if;

  -- Trava o cupom para o limite de usos não estourar em compras simultâneas
  if coalesce(p_coupon, '') <> '' then
    perform 1 from public.coupons where code = upper(trim(p_coupon)) for update;
  end if;

  seats_left := ev.capacity - public.seats_taken(p_event);
  -- Itens extras só valem em compra com vaga garantida; quem entraria na fila compra os itens depois.
  if seats_left <= 0 and exists (select 1 from jsonb_array_elements(p_people) pp
                                  where jsonb_typeof(pp -> 'extras') = 'array' and jsonb_array_length(pp -> 'extras') > 0) then
    raise exception 'extras_waitlist' using errcode = 'P0001';
  end if;
  if seats_left <= 0 then
    st := 'waitlist';                          -- evento esgotado: a compra inteira entra na fila
  elsif n > seats_left then
    raise exception 'not_enough_seats:%', seats_left using errcode = 'P0001';
  else
    q := public.price_quote(p_event, p_people, p_combos, p_coupon);
    st := case when (q ->> 'total')::int = 0 then 'confirmed' else 'pending' end;
  end if;

  insert into public.orders (event_id, session_id, buyer_name, buyer_email, buyer_phone, buyer_cpf, status, ticket_count,
                             requested_combos, requested_coupon, subtotal_cents, age_discount_cents, combo_discount_cents,
                             coupon_id, coupon_discount_cents, total_cents, extras_cents, expires_at, confirmed_at)
  values (p_event, p_session, p_buyer ->> 'name', lower(p_buyer ->> 'email'), p_buyer ->> 'phone', p_buyer ->> 'cpf', st, n,
          coalesce(p_combos, '[]'::jsonb), nullif(upper(trim(coalesce(p_coupon, ''))), ''),
          coalesce((q ->> 'subtotal')::int, 0), coalesce((q ->> 'age_discount')::int, 0), coalesce((q ->> 'combo_discount')::int, 0),
          (q ->> 'coupon_id')::bigint, coalesce((q ->> 'coupon_discount')::int, 0), coalesce((q ->> 'total')::int, 0), coalesce((q ->> 'extras_total')::int, 0),
          case when st = 'pending' then now() + interval '10 minutes' end,
          case when st = 'confirmed' then now() end)
  returning * into o;

  for i in 0 .. n - 1 loop
    tq := case when q is null then '{}'::jsonb else q -> 'tickets' -> i end;
    insert into public.tickets (order_id, event_id, position, name, gender, birth_date, lot_id, combo_id,
                                base_price_cents, age_discount_cents, price_cents)
    values (o.id, p_event, i, trim(p_people -> i ->> 'name'), p_people -> i ->> 'gender', (p_people -> i ->> 'birth_date')::date,
            (tq ->> 'lot_id')::bigint, (tq ->> 'combo_id')::bigint,
            coalesce((tq ->> 'base')::int, 0), coalesce((tq ->> 'age_discount')::int, 0), coalesce((tq ->> 'price')::int, 0))
    returning * into tk;
    insert into public.ticket_answers (ticket_id, question_id, value)
    select tk.id, k::bigint, v from jsonb_each(coalesce(p_people -> i -> 'answers', '{}'::jsonb)) as a(k, v)
     where v is not null and v <> 'null'::jsonb;
    insert into public.ticket_extras (ticket_id, extra_id, price_cents)
    select tk.id, (x ->> 'extra_id')::bigint, (x ->> 'price')::int from jsonb_array_elements(coalesce(tq -> 'extras', '[]'::jsonb)) x;
  end loop;

  insert into public.order_combos (order_id, combo_id, quantity, price_cents)
  select o.id, c.id, (r ->> 'quantity')::int, c.price_cents * (r ->> 'quantity')::int
    from jsonb_array_elements(coalesce(p_combos, '[]'::jsonb)) r join public.combos c on c.id = (r ->> 'combo_id')::bigint
   where st <> 'waitlist' and (r ->> 'quantity')::int > 0;

  return jsonb_build_object('order', to_jsonb(o),
    'tickets', (select jsonb_agg(jsonb_build_object('code', code, 'name', name) order by position) from public.tickets where order_id = o.id));
end $$;

create or replace function public.cancel_self(p_code text) returns text
language plpgsql security definer set search_path = '' as $$
declare o public.orders; ev public.events;
begin
  select * into o from public.orders where code = p_code for update;
  if not found then return 'not_found'; end if;
  select * into ev from public.events where id = o.event_id;
  if o.status <> 'confirmed' or o.confirmed_at is null or ev.starts_at <= now()
     or o.payment_method <> 'online'
     or exists (select 1 from public.ticket_extras te join public.tickets t on t.id = te.ticket_id where t.order_id = o.id and te.delivered_at is not null)
     or now() > o.confirmed_at + interval '7 days'
     or exists (select 1 from public.checkins c join public.tickets t on t.id = c.ticket_id where t.order_id = o.id) then
    return 'not_allowed';
  end if;
  update public.orders set status = 'cancelled', cancelled_at = now() where id = o.id;
  perform public.promote_waitlist(o.event_id);
  return 'ok';
end $$;
revoke all on function public.cancel_self(text) from public, anon, authenticated;


-- 5. Entrega dos itens no check-in. p_delivered = false desfaz a marcação.
-- Retorna: ok | none | forbidden | not_found | wrong_event | not_confirmed
create function public.set_extras_delivered(p_user uuid, p_event bigint, p_ticket_code text, p_delivered boolean) returns text
language plpgsql security definer set search_path = '' as $$
declare t public.tickets; o public.orders; n integer;
begin
  if not public.can_checkin(p_user, p_event) then return 'forbidden'; end if;
  select * into t from public.tickets where code = p_ticket_code;
  if not found then return 'not_found'; end if;
  if t.event_id <> p_event then return 'wrong_event'; end if;
  select * into o from public.orders where id = t.order_id;
  if o.status <> 'confirmed' then return 'not_confirmed'; end if;
  if p_delivered then
    update public.ticket_extras set delivered_at = now(), delivered_by = p_user where ticket_id = t.id and delivered_at is null;
  else
    update public.ticket_extras set delivered_at = null, delivered_by = null where ticket_id = t.id and delivered_at is not null;
  end if;
  get diagnostics n = row_count;
  return case when n > 0 then 'ok' else 'none' end;
end $$;

-- Lista do Credenciamento: só o nome do item e se já foi entregue. Sem valores.
create function public.checkin_extras(p_user uuid, p_event bigint)
returns table (ticket_code text, extra_name text, delivered boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.can_checkin(p_user, p_event) then raise exception 'forbidden' using errcode = 'P0001'; end if;
  return query
    select t.code, x.name, te.delivered_at is not null
      from public.ticket_extras te
      join public.tickets t on t.id = te.ticket_id
      join public.orders o on o.id = t.order_id and o.status = 'confirmed'
      join public.extras x on x.id = te.extra_id
     where t.event_id = p_event
     order by t.code, x.id;
end $$;

-- 6. Só o servidor chama as funções novas
revoke all on function public.extra_sold(bigint) from public, anon, authenticated;
revoke all on function public.set_extras_delivered(uuid, bigint, text, boolean) from public, anon, authenticated;
revoke all on function public.checkin_extras(uuid, bigint) from public, anon, authenticated;
grant execute on function public.extra_sold(bigint) to service_role;
grant execute on function public.set_extras_delivered(uuid, bigint, text, boolean) to service_role;
grant execute on function public.checkin_extras(uuid, bigint) to service_role;
