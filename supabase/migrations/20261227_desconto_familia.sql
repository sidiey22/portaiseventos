-- Desconto automático para grupo/família: a partir de N ingressos na mesma compra, cada ingresso ganha um
-- desconto fixo (configurado por evento, só administrador). Não precisa de cupom.
alter table public.events
  add column group_min integer check (group_min is null or group_min between 2 and 20),
  add column group_discount_cents integer not null default 0 check (group_discount_cents >= 0 and group_discount_cents <= 10000000);
alter table public.orders
  add column group_discount_cents integer not null default 0 check (group_discount_cents >= 0);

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
  grp_disc integer := 0; gd integer; pr integer;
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

  -- 3a. Desconto automático para grupo/família: a partir de N ingressos na mesma compra, cada ingresso
  --     (que não esteja num combo) ganha o desconto fixo do evento. Vem antes do cupom e dos itens extras.
  if ev.kind = 'paid' and ev.group_min is not null and ev.group_discount_cents > 0 and n >= ev.group_min then
    for i in 0 .. n - 1 loop
      if (t -> i ->> 'combo_id') is null then
        pr := (t -> i ->> 'price')::int;
        gd := least(ev.group_discount_cents, pr);
        t := jsonb_set(t, array[i::text], (t -> i) || jsonb_build_object('price', pr - gd, 'group_discount', gd));
        grp_disc := grp_disc + gd;
      end if;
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
  combo_disc := subtotal - age_disc - grp_disc - after_combo;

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
    'combo_total', combo_total, 'group_discount', grp_disc, 'coupon_id', cp.id, 'coupon_discount', cp_disc,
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
                             requested_combos, requested_coupon, subtotal_cents, age_discount_cents, combo_discount_cents, group_discount_cents,
                             coupon_id, coupon_discount_cents, total_cents, extras_cents, expires_at, confirmed_at)
  values (p_event, p_session, p_buyer ->> 'name', lower(p_buyer ->> 'email'), p_buyer ->> 'phone', p_buyer ->> 'cpf', st, n,
          coalesce(p_combos, '[]'::jsonb), nullif(upper(trim(coalesce(p_coupon, ''))), ''),
          coalesce((q ->> 'subtotal')::int, 0), coalesce((q ->> 'age_discount')::int, 0), coalesce((q ->> 'combo_discount')::int, 0), coalesce((q ->> 'group_discount')::int, 0),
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
