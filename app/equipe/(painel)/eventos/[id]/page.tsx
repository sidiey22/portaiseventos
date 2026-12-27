import { Fragment } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Art } from "@/components/art";
import { Icon } from "@/components/icons";
import { RichEditor } from "@/components/rich-editor";
import { availability, bandLabel, bannerUrl, extraSold, extrasForSale, getEvent, lotSold, refDate, type EventFull } from "@/lib/events";
import { applyFilters, answerText, extrasValue, loadRows, rowValue, type Filters, type Row } from "@/lib/report";
import { requireManager, type Staff } from "@/lib/staff";
import { db, unwrap } from "@/lib/supabase";
import { dayKey, dayLabel, eventDays, formatBRL, formatDate, formatDateTime, formatRange, isoToLocalInput } from "@/lib/time";
import { ONSITE_METHODS, ORDER_STATUS, PAYMENT_METHOD, QUESTION_TYPES, type OrderStatus } from "@/lib/types";
import { Checkout } from "@/app/(site)/eventos/[slug]/checkout";
import * as A from "../actions";
import { PlacePicker } from "./place-picker";

export const dynamic = "force-dynamic";
const STATUS: Record<string, string> = { draft: "Rascunho", published: "Publicado", closed: "Encerrado" };
const TABS = [["painel", "Painel e inscritos"], ["presencial", "Inscrição presencial"], ["editar", "Dados do evento"], ["precos", "Lotes e preços"], ["form", "Formulário"], ["equipe", "Equipe"]] as const;
type SP = Filters & { aba?: string; ok?: string; erro?: string; export?: string; compra?: string };

export default async function ManageEvent({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SP> }) {
  const id = Number((await params).id);
  const sp = await searchParams;
  const s = await requireManager(id);
  await db().rpc("expire_stale");
  const e = await getEvent(id);
  if (!e) notFound();
  // A inscrição presencial só existe em evento pago.
  const tabs = TABS.filter(([k]) => k !== "presencial" || e.kind === "paid");
  const tab = tabs.some(([k]) => k === sp.aba) ? sp.aba! : "painel";
  const Hidden = () => <input type="hidden" name="eventId" value={e.id} />;
  return (
    <>
      <p className="nav2"><Link href="/equipe">← {s.isAdmin ? "Visão geral" : "Meus eventos"}</Link></p>
      <div className="actions" style={{ justifyContent: "space-between", alignItems: "flex-end" }}>
        <div><p className="eyebrow">{STATUS[e.status]} · {e.kind === "paid" ? "Pago" : "Gratuito"}</p><h1 style={{ margin: 0 }}>{e.name}</h1><p className="muted" style={{ margin: "4px 0 0" }}>{formatRange(e.starts_at, e.ends_at)}</p></div>
        <div className="actions">
          {e.status === "published" && <Link className="btn sec sm" href={`/eventos/${e.slug}`} target="_blank">Ver página pública</Link>}
          <Link className="btn sec sm" href={`/equipe/eventos/${e.id}?aba=editar`}><Icon name="edit" /> Editar evento</Link>
          <Link className="btn sec sm" href={`/equipe/checkin?evento=${e.id}`}><Icon name="scan" /> Check-in</Link>
        </div>
      </div>
      {sp.ok && <div className="okbox flash" role="status" style={{ marginTop: 14 }}>{sp.ok}</div>}
      {sp.erro && <div className="alert flash" role="alert" style={{ marginTop: 14 }}>{sp.erro}</div>}
      <nav className="tabs" aria-label="Seções do evento">{tabs.map(([k, l]) => <Link key={k} href={`/equipe/eventos/${e.id}?aba=${k}`} role="tab" aria-selected={tab === k} className="tab">{l}</Link>)}</nav>
      {tab === "painel" && <Panel e={e} s={s} sp={sp} />}
      {tab === "presencial" && <Onsite e={e} compra={sp.compra} />}
      {tab === "editar" && <Edit e={e} s={s} Hidden={Hidden} />}
      {tab === "precos" && <Prices e={e} s={s} Hidden={Hidden} />}
      {tab === "form" && <FormTab e={e} Hidden={Hidden} />}
      {tab === "equipe" && <Team e={e} s={s} Hidden={Hidden} />}
    </>
  );
}

/* ---------- painel ---------- */
function Bars({ data, label }: { data: { l: string; v: number }[]; label: string }) {
  const max = Math.max(1, ...data.map((d) => d.v)), w = 560, h = 160, pad = 26, bw = (w - pad) / Math.max(1, data.length);
  const ticks = [0, Math.ceil(max / 2), max];
  return (
    <svg viewBox={`0 0 ${w} ${h + 24}`} className="chart" role="img" aria-label={label}>
      {ticks.map((t) => { const y = h - (t / max) * (h - 14); return <g key={t}><line x1={pad} x2={w} y1={y} y2={y} className="c-grid" /><text x={pad - 6} y={y + 4} className="c-lab" textAnchor="end">{t}</text></g>; })}
      {data.map((d, i) => { const bh = (d.v / max) * (h - 14), x = pad + i * bw + bw * 0.18; return (
        <g key={i}><rect x={x} y={h - bh} width={bw * 0.64} height={bh} rx={3} className="c-bar"><title>{`${d.l}: ${d.v}`}</title></rect>
          {(data.length <= 16 || i % 2 === 0) && <text x={x + bw * 0.32} y={h + 16} className="c-lab" textAnchor="middle">{d.l}</text>}</g>); })}
    </svg>
  );
}

async function Panel({ e, s, sp }: { e: EventFull; s: Staff; sp: SP }) {
  const all = await loadRows(e);
  const f: Filters = { gender: sp.gender, lot: sp.lot, status: sp.status, pay: sp.pay, band: sp.band, ck: sp.ck, q: sp.q, qv: sp.qv };
  const rows = applyFilters(all, f);
  const filtered = Object.values(f).some(Boolean);
  const conf = rows.filter((r) => r.status === "confirmed");
  const revenue = conf.reduce((a, r) => a + rowValue(r), 0);
  const extrasRevenue = conf.reduce((a, r) => a + extrasValue(r), 0);
  const extrasSoldN = conf.reduce((a, r) => a + r.extras.length, 0), extrasDelivered = conf.reduce((a, r) => a + r.extras.filter((x) => x.delivered).length, 0);
  const byMethod = (["online", ...ONSITE_METHODS] as const).map((m) => ({ m, v: conf.filter((r) => r.method === m).reduce((a, r) => a + rowValue(r), 0) })).filter((x) => x.v > 0);
  const a = await availability(e);
  const q = e.questions.find((x) => String(x.id) === sp.q);
  const first = all.length ? all.reduce((m, r) => (r.createdAt < m ? r.createdAt : m), all[0]!.createdAt) : new Date().toISOString();
  const days: string[] = [];
  for (let t = Math.max(new Date(first).getTime(), Date.now() - 30 * 86_400_000); dayKey(new Date(t)) <= dayKey(new Date()); t += 86_400_000) days.push(dayKey(new Date(t)));
  const inscr = days.map((d) => ({ l: dayLabel(d), v: rows.filter((r) => dayKey(r.createdAt) === d && r.status !== "expired").length }));
  const ckd = eventDays(e.starts_at, e.ends_at).map((d) => ({ l: dayLabel(d), v: rows.filter((r) => r.checkins.includes(d)).length }));
  const exportQs = new URLSearchParams(Object.entries(f).filter(([, v]) => v) as [string, string][]);
  const opt = (v: string, l: string) => <option key={v} value={v}>{l}</option>;
  return (
    <>
      <div className="kpis">
        <div className="kpi"><span className="muted small">Arrecadado</span><strong>{e.kind === "paid" || revenue > 0 ? formatBRL(Math.round(revenue)) : "Gratuito"}</strong><span className="muted small">{filtered ? "com os filtros" : "compras confirmadas"}</span>
          {byMethod.length > 0 && <span className="muted small">{byMethod.map((x) => `${PAYMENT_METHOD[x.m]}: ${formatBRL(Math.round(x.v))}`).join(" · ")}</span>}
          {extrasRevenue > 0 && <span className="muted small">Itens extras: {formatBRL(extrasRevenue)}</span>}</div>
        {extrasSoldN > 0 && <div className="kpi"><span className="muted small">Itens extras</span><strong>{extrasDelivered} / {extrasSoldN}</strong><span className="muted small">entregues</span></div>}
        <div className="kpi"><span className="muted small">Inscritos</span><strong>{conf.length}</strong><span className="muted small">confirmados</span></div>
        <div className="kpi"><span className="muted small">Check-ins</span><strong>{conf.filter((r) => r.checkins.length).length}</strong><span className="muted small">pessoas que entraram</span></div>
        <div className="kpi"><span className="muted small">Vagas restantes</span><strong>{a.seatsLeft} de {e.capacity}</strong></div>
        <div className="kpi"><span className="muted small">Fila de espera</span><strong>{rows.filter((r) => r.status === "waitlist").length}</strong><span className="muted small">pessoas</span></div>
      </div>
      <form className="filters" method="get" aria-label="Filtros">
        <input type="hidden" name="aba" value="painel" />
        <label htmlFor="fl-gender">Gênero<select id="fl-gender" name="gender" defaultValue={f.gender ?? ""}>{opt("", "Todos")}{opt("F", "Feminino")}{opt("M", "Masculino")}</select></label>
        {e.lots.length > 0 && <label htmlFor="fl-lot">Lote<select id="fl-lot" name="lot" defaultValue={f.lot ?? ""}>{opt("", "Todos")}{e.lots.map((l) => opt(String(l.id), l.name))}</select></label>}
        <label htmlFor="fl-status">Pagamento<select id="fl-status" name="status" defaultValue={f.status ?? ""}>{opt("", "Todos")}{(Object.keys(ORDER_STATUS) as OrderStatus[]).map((k) => opt(k, ORDER_STATUS[k]))}</select></label>
        {e.kind === "paid" && <label htmlFor="fl-pay">Forma de pagamento<select id="fl-pay" name="pay" defaultValue={f.pay ?? ""}>{opt("", "Todas")}{(["online", ...ONSITE_METHODS] as const).map((m) => opt(m, PAYMENT_METHOD[m]))}</select></label>}
        {e.age_bands.length > 0 && <label htmlFor="fl-band">Faixa de idade<select id="fl-band" name="band" defaultValue={f.band ?? ""}>{opt("", "Todas")}{e.age_bands.map((b) => opt(String(b.id), `${b.min_age} a ${b.max_age} anos`))}{opt("none", "Sem desconto")}</select></label>}
        <label htmlFor="fl-ck">Check-in<select id="fl-ck" name="ck" defaultValue={f.ck ?? ""}>{opt("", "Todos")}{opt("yes", "Com check-in")}{opt("no", "Sem check-in")}</select></label>
        {e.questions.length > 0 && <label htmlFor="fl-q">Pergunta<select id="fl-q" name="q" defaultValue={f.q ?? ""}>{opt("", "Nenhuma")}{e.questions.map((x) => opt(String(x.id), x.label))}</select></label>}
        {q && (q.type === "yes_no" || q.type === "single_choice" || q.type === "multi_choice"
          ? <label htmlFor="fl-qv">Resposta<select id="fl-qv" name="qv" defaultValue={f.qv ?? ""}>{opt("", "Qualquer")}{(q.type === "yes_no" ? ["sim", "não"] : q.options).map((o) => opt(o, o))}</select></label>
          : <label htmlFor="fl-qv">Resposta contém<input id="fl-qv" name="qv" defaultValue={f.qv ?? ""} /></label>)}
        <div className="actions" style={{ alignSelf: "end" }}><button className="btn sm" type="submit">Filtrar</button>{filtered && <Link className="btn sec sm" href={`/equipe/eventos/${e.id}?aba=painel`}>Limpar</Link>}</div>
      </form>
      <div className="charts">
        <figure className="card"><figcaption><Icon name="chart" /> Inscrições por dia</figcaption><Bars data={inscr} label="Inscrições por dia" /></figure>
        <figure className="card"><figcaption><Icon name="scan" /> Check-ins por dia do evento</figcaption><Bars data={ckd} label="Check-ins por dia do evento" /></figure>
      </div>
      <div className="sec-head" style={{ marginTop: 28 }}>
        <h2>Inscritos ({rows.length})</h2>
        <div className="actions">
          <a className="btn sec sm" href={`/equipe/eventos/${e.id}/exportar?formato=csv&${exportQs}`}>Exportar CSV</a>
          <a className="btn sec sm" href={`/equipe/eventos/${e.id}/exportar?formato=xlsx&${exportQs}`}>Exportar Excel</a>
        </div>
      </div>
      {rows.length ? <RowsTable e={e} rows={rows} admin={s.isAdmin} /> : <p className="card muted">Nenhum inscrito com esses filtros.</p>}
      {!s.isAdmin && <p className="small muted">Reembolsos são feitos só pelo administrador.</p>}
    </>
  );
}

function RowsTable({ e, rows, admin }: { e: EventFull; rows: Row[]; admin: boolean }) {
  return (
    <div className="card table-scroll"><table>
      <thead><tr><th>Participante</th><th>Gênero</th><th>Idade</th><th>Lote</th><th>Situação</th><th>Check-in</th>{e.questions.map((q) => <th key={q.id}>{q.label}</th>)}<th>Comprador</th><th>Valor</th>{admin && <th />}</tr></thead>
      <tbody>{rows.map((r) => (
        <tr key={r.ticketCode}>
          <td>{r.name}</td><td>{r.gender === "F" ? "Feminino" : "Masculino"}</td><td className="num">{r.age ?? "—"}</td><td>{r.comboName || r.lotName || "—"}</td>
          <td><span className={`badge ${r.status === "confirmed" ? "ok" : r.status === "cancelled" || r.status === "expired" ? "bad" : "warn"}`}>{ORDER_STATUS[r.status]}</span></td>
          <td>{r.checkins.map(dayLabel).join(", ") || <span className="muted">—</span>}</td>
          {e.questions.map((q) => <td key={q.id}>{answerText(r.answers[String(q.id)])}</td>)}
          <td className="small">{r.buyer.name}<br /><span className="muted">{r.buyer.email}<br />{r.buyer.phone}</span></td>
          <td className="num">{e.kind === "paid" || r.extras.length ? <>{formatBRL(Math.round(rowValue(r)))}{r.extras.length > 0 && <><br /><span className="muted small">{r.extras.map((x) => `${x.name} ${x.delivered ? "✓" : "pendente"}`).join(", ")}</span></>}{r.method !== "online" && <><br /><span className="muted small">{PAYMENT_METHOD[r.method]}{r.recordedBy ? ` · por ${r.recordedBy}` : ""}</span></>}</> : "—"}</td>
          {admin && <td>{r.position === 0 && r.status === "confirmed" && (
            <form action={A.refundAction}><input type="hidden" name="eventId" value={e.id} /><input type="hidden" name="orderCode" value={r.orderCode} />
              <button className="btn danger sm" type="submit">{r.method !== "online" ? (r.orderTotal > 0 ? "Cancelar e devolver em mãos" : "Cancelar compra") : r.orderTotal > 0 ? "Reembolsar compra" : "Cancelar compra"}</button></form>)}</td>}
        </tr>
      ))}</tbody>
    </table></div>
  );
}

/* ---------- dados do evento ---------- */
function Edit({ e, s, Hidden }: { e: EventFull; s: Staff; Hidden: () => React.ReactElement }) {
  const a = s.isAdmin;
  return (
    <>
      <form className="stack" action={A.updateEventAction}>
        <Hidden />
        <div className="card stack"><h2 style={{ margin: 0 }}>Informações</h2>
          <label htmlFor="e-name">Nome do evento<input id="e-name" name="name" defaultValue={e.name} disabled={!a} /></label>
          <label htmlFor="e-slug">Endereço (link) do evento<input id="e-slug" name="slug" defaultValue={e.slug} disabled={!a} pattern="[a-z0-9\-]+" maxLength={60} />
            <span className="muted small">portaiseventos.com/eventos/<strong>{e.slug}</strong>. O nome do evento não muda o endereço sozinho; se quiser, troque aqui. Quem abrir o link antigo é levado para o novo.</span></label>
          <label htmlFor="e-sum">Descrição curta (cartão da vitrine)<input id="e-sum" name="summary" maxLength={160} defaultValue={e.summary} /></label>
          <RichEditor id="e-desc" name="description" label="Sobre o evento" defaultValue={e.description} />
          <div className="row">
            <label htmlFor="e-kind">Tipo<select id="e-kind" name="kind" defaultValue={e.kind} disabled={!a}><option value="paid">Pago</option><option value="free">Gratuito</option></select></label>
            <label htmlFor="e-cap">Vagas<input id="e-cap" name="capacity" type="number" min={1} defaultValue={e.capacity} disabled={!a} /></label>
          </div>
          {!a && <p className="small muted" style={{ margin: 0 }}>Nome, tipo, vagas e publicação são alterados só pelo administrador.</p>}
        </div>
        <div className="card stack"><h2 style={{ margin: 0 }}>Datas</h2>
          <div className="row">
            <label htmlFor="e-start">Início<input id="e-start" name="startsAt" type="datetime-local" defaultValue={isoToLocalInput(e.starts_at)} required /></label>
            <label htmlFor="e-end">Término (opcional)<input id="e-end" name="endsAt" type="datetime-local" defaultValue={isoToLocalInput(e.ends_at)} /></label>
          </div>
          <p className="small muted" style={{ margin: 0 }}>Horário de Brasília. Com término em outro dia, o check-in passa a ser feito uma vez por dia.</p>
        </div>
        <div className="card stack"><h2 style={{ margin: 0 }}>Local</h2>
          <PlacePicker mapsKey={process.env.NEXT_PUBLIC_GOOGLE_MAPS_KEY} initial={{ name: e.place_name, address: e.place_address, lat: e.place_lat, lng: e.place_lng }} />
        </div>
        <div><button className="btn" type="submit">Salvar alterações</button></div>
      </form>
      <div className="card stack" style={{ marginTop: 16 }}><h2 style={{ margin: 0 }}>Banner</h2>
        <div className="banner-prev"><Art event={e} /></div>
        <form className="actions" action={A.uploadBannerAction} style={{ alignItems: "end" }}>
          <Hidden />
          <label htmlFor="e-banner" style={{ flex: 1, minWidth: 220 }}>Enviar banner (JPG, PNG ou WebP até 5 MB, ideal 1600 × 900 px)<input id="e-banner" name="banner" type="file" accept="image/jpeg,image/png,image/webp" required /></label>
          <button className="btn sec" type="submit">Enviar</button>
        </form>
        {e.banner_path && <form action={A.clearBannerAction}><Hidden /><button className="btn sec sm" type="submit">Usar o banner automático</button></form>}
      </div>
      <div className="card stack" style={{ marginTop: 16 }}><h2 style={{ margin: 0 }}>Incluso no ingresso</h2>
        <p className="muted small" style={{ margin: 0 }}>O que a pessoa recebe junto com o ingresso (ex.: copo e tirante). Aparece com foto na página do evento. Não é vendido à parte e não muda preço nem estoque.</p>
        {e.inclusions.length > 0 && (
          <ul className="plain">{e.inclusions.map((x) => (
            <li key={x.id} style={{ display: "block" }}>
              <div className="actions" style={{ alignItems: "center" }}>
                {x.image_path && /* eslint-disable-next-line @next/next/no-img-element */ <img src={bannerUrl(x.image_path) ?? ""} alt="" width={48} height={48} style={{ objectFit: "cover", borderRadius: 8 }} />}
                <span style={{ flex: 1 }}><strong>{x.title}</strong>{x.description && <><br /><span className="muted small">{x.description}</span></>}</span>
                <details><summary className="btn sec sm">Editar</summary>
                  <form className="stack" action={A.editInclusionAction} style={{ marginTop: 10, minWidth: 280 }}><Hidden /><input type="hidden" name="inclusionId" value={x.id} />
                    <label htmlFor={`in-t-${x.id}`}>Nome<input id={`in-t-${x.id}`} name="title" defaultValue={x.title} required maxLength={80} /></label>
                    <label htmlFor={`in-d-${x.id}`}>Descrição (opcional)<input id={`in-d-${x.id}`} name="description" defaultValue={x.description} maxLength={200} /></label>
                    <label htmlFor={`in-i-${x.id}`}>{x.image_path ? "Trocar a foto" : "Foto (opcional)"}<input id={`in-i-${x.id}`} name="image" type="file" accept="image/jpeg,image/png,image/webp" /></label>
                    {x.image_path && <label className="check"><input type="checkbox" name="removeImage" /> Remover a foto</label>}
                    <div><button className="btn" type="submit">Salvar</button></div>
                  </form></details>
                <form action={A.removeInclusionAction}><Hidden /><input type="hidden" name="inclusionId" value={x.id} /><button className="btn sec sm" type="submit">Remover</button></form>
              </div>
            </li>
          ))}</ul>
        )}
        <form className="stack" action={A.addInclusionAction}><Hidden />
          <div className="row"><label htmlFor="in-title">Nome<input id="in-title" name="title" placeholder="Copo + tirante do evento" required maxLength={80} /></label><label htmlFor="in-desc">Descrição (opcional)<input id="in-desc" name="description" maxLength={200} /></label></div>
          <label htmlFor="in-img">Foto (JPG, PNG ou WebP até 3 MB, quadrada de preferência)<input id="in-img" name="image" type="file" accept="image/jpeg,image/png,image/webp" /></label>
          <div><button className="btn" type="submit">Adicionar</button></div>
        </form>
      </div>
      {a && (
        <div className="card actions" style={{ marginTop: 16 }}>
          <span className="badge">{STATUS[e.status]}</span>
          {e.status !== "published"
            ? <form action={A.setStatusAction}><Hidden /><input type="hidden" name="status" value="published" /><button className="btn" type="submit">Publicar inscrições</button></form>
            : <form action={A.setStatusAction}><Hidden /><input type="hidden" name="status" value="closed" /><button className="btn sec" type="submit">Encerrar inscrições</button></form>}
        </div>
      )}
      {a && (
        <form className="card stack danger-zone" action={A.deleteEventAction} style={{ marginTop: 16 }}>
          <Hidden />
          <h2 style={{ margin: 0 }}>Apagar evento</h2>
          <p className="small muted" style={{ margin: 0 }}>Apaga o evento, os lotes, as perguntas, a equipe, a fila e o histórico de compras canceladas ou expiradas. Não dá para desfazer. Se existir compra confirmada, o sistema não deixa apagar: reembolse ou cancele antes. Para só parar de vender, use "Encerrar inscrições".</p>
          <label htmlFor="e-del">Para confirmar, digite o nome do evento: <strong>{e.name}</strong><input id="e-del" name="confirm" autoComplete="off" required /></label>
          <div><button className="btn danger" type="submit">Apagar evento para sempre</button></div>
        </form>
      )}
    </>
  );
}

/* ---------- lotes, idade e combos ---------- */
async function Prices({ e, s, Hidden }: { e: EventFull; s: Staff; Hidden: () => React.ReactElement }) {
  if (e.kind !== "paid") return <><p className="card muted">Evento gratuito: não tem lotes nem preços.</p><Extras e={e} Hidden={Hidden} /></>;
  const a = s.isAdmin, now = Date.now();
  const sold = await Promise.all(e.lots.map((l) => lotSold(l.id)));
  const av = await availability(e);
  const usedCombo = unwrap(await db().from("order_combos").select("combo_id, orders!inner(status)").eq("orders.status", "confirmed").in("combo_id", e.combos.map((c) => c.id).concat(0))) as { combo_id: number }[];
  return (
    <>
      <h2>Lotes</h2>
      <p className="muted small">O lote vigente muda sozinho pela data e quando esgota. Vigente agora: <strong>{av.lot ? `${av.lot.name} · ${formatBRL(av.lot.price_cents)}` : "nenhum (vendas fechadas)"}</strong>.</p>
      {e.lots.length > 0 && (
        <div className="card table-scroll"><table>
          <thead><tr><th>Lote</th><th>Preço</th><th>Vendidos</th><th>Início</th><th>Fim</th><th>Situação</th><th /></tr></thead>
          <tbody>{e.lots.map((l, i) => {
            const st = l.ends_at && new Date(l.ends_at).getTime() <= now ? ["Encerrado", ""] : l.starts_at && new Date(l.starts_at).getTime() > now ? [`Começa ${formatDate(l.starts_at)}`, ""] : sold[i]! >= l.quantity ? ["Esgotado", ""] : av.lot?.id === l.id ? ["Vigente", "ok"] : ["Aguardando", ""];
            return (<Fragment key={l.id}>
            <tr><td>{l.name}</td><td className="num">{formatBRL(l.price_cents)}</td><td className="num">{sold[i]} / {l.quantity}</td><td>{l.starts_at ? formatDateTime(l.starts_at) : "—"}</td><td>{l.ends_at ? formatDateTime(l.ends_at) : "—"}</td>
              <td><span className={`badge ${st[1]}`}>{st[0]}</span></td>
              <td><div className="actions"><details><summary className="btn sec sm">Editar</summary>
                <form className="stack" action={A.editLotAction} style={{ marginTop: 10, minWidth: 280 }}><Hidden /><input type="hidden" name="lotId" value={l.id} />
                  <label htmlFor={`le-name-${l.id}`}>Nome<input id={`le-name-${l.id}`} name="name" defaultValue={l.name} required /></label>
                  <div className="row"><label htmlFor={`le-price-${l.id}`}>Preço (R$)<input id={`le-price-${l.id}`} name="price" inputMode="decimal" defaultValue={(l.price_cents / 100).toFixed(2).replace(".", ",")} required /></label>
                    <label htmlFor={`le-qty-${l.id}`}>Quantidade<input id={`le-qty-${l.id}`} name="qty" type="number" min={Math.max(1, sold[i]!)} defaultValue={l.quantity} required /></label></div>
                  <div className="row"><label htmlFor={`le-start-${l.id}`}>Começa em<input id={`le-start-${l.id}`} name="startsAt" type="datetime-local" defaultValue={isoToLocalInput(l.starts_at)} /></label>
                    <label htmlFor={`le-end-${l.id}`}>Termina em<input id={`le-end-${l.id}`} name="endsAt" type="datetime-local" defaultValue={isoToLocalInput(l.ends_at)} /></label></div>
                  <p className="muted small" style={{ margin: 0 }}>Quem já comprou mantém o preço pago. A mudança de preço vale só para novas compras.</p>
                  <div><button className="btn" type="submit">Salvar lote</button></div>
                </form></details>
                <form action={A.removeLotAction}><Hidden /><input type="hidden" name="lotId" value={l.id} /><button className="btn sec sm" type="submit">Remover</button></form></div></td></tr>
            </Fragment>);
          })}</tbody>
        </table></div>
      )}
      <form className="card stack" action={A.addLotAction} style={{ marginTop: 12 }}>
        <Hidden />
        <div className="row"><label htmlFor="l-name">Nome<input id="l-name" name="name" placeholder="2º lote" required /></label><label htmlFor="l-price">Preço (R$)<input id="l-price" name="price" inputMode="decimal" placeholder="90,00" required /></label></div>
        <div className="row"><label htmlFor="l-qty">Quantidade<input id="l-qty" name="qty" type="number" min={1} required /></label><span /></div>
        <div className="row"><label htmlFor="l-start">Começa em<input id="l-start" name="startsAt" type="datetime-local" /></label><label htmlFor="l-end">Termina em<input id="l-end" name="endsAt" type="datetime-local" /></label></div>
        <div><button className="btn" type="submit">Adicionar lote</button></div>
      </form>

      <h2>Desconto por idade</h2>
      {!a && <p className="small muted">Só o administrador cria e altera descontos.</p>}
      <div className="card stack">
        <form className="actions" action={A.setAgeRefAction} style={{ alignItems: "end" }}><Hidden />
          <label htmlFor="a-ref">Idade calculada na data<input id="a-ref" name="ref" type="date" defaultValue={refDate(e)} disabled={!a} /></label>
          {a && <button className="btn sec" type="submit">Salvar data</button>}
        </form>
        {e.age_bands.length ? <ul className="plain">{e.age_bands.map((b) => <li key={b.id}><span>{bandLabel(b)}</span>{a && <form action={A.removeBandAction}><Hidden /><input type="hidden" name="bandId" value={b.id} /><button className="btn sec sm" type="submit">Remover</button></form>}</li>)}</ul>
          : <p className="muted small" style={{ margin: 0 }}>Nenhuma faixa: todos pagam o preço do lote.</p>}
        {a && (
          <form className="row4" action={A.addBandAction}><Hidden />
            <label htmlFor="b-min">De (anos)<input id="b-min" name="min" type="number" min={0} defaultValue={0} required /></label>
            <label htmlFor="b-max">Até (anos)<input id="b-max" name="max" type="number" min={0} required /></label>
            <label htmlFor="b-type">Desconto<select id="b-type" name="type"><option value="percent">Percentual</option><option value="amount">Valor em R$</option><option value="free">Grátis</option></select></label>
            <label htmlFor="b-val">Valor<input id="b-val" name="value" inputMode="decimal" placeholder="50" /></label>
            <button className="btn" type="submit" style={{ alignSelf: "end" }}>Adicionar faixa</button>
          </form>
        )}
      </div>

      <h2>Desconto para grupo e família</h2>
      <div className="card stack">
        <p className="muted small" style={{ margin: 0 }}>Desconto automático, sem cupom: a partir de certo número de ingressos na mesma compra, <strong>cada ingresso</strong> ganha um valor fixo de desconto. Não vale para ingressos de combo nem para itens extras, e soma com o desconto por idade e com o cupom.</p>
        {a ? (
          <form className="row4" action={A.setGroupDiscountAction}><Hidden />
            <label htmlFor="g-min">A partir de (ingressos)<input id="g-min" name="min" type="number" min={2} max={20} defaultValue={e.group_min ?? 3} required /></label>
            <label htmlFor="g-disc">Desconto por ingresso (R$)<input id="g-disc" name="discount" inputMode="decimal" defaultValue={e.group_discount_cents ? (e.group_discount_cents / 100).toFixed(2).replace(".", ",") : ""} placeholder="10,00" required /></label>
            <button className="btn" type="submit" style={{ alignSelf: "end" }}>Salvar</button>
            {e.group_min && <button className="btn sec" type="submit" name="off" value="1" formNoValidate style={{ alignSelf: "end" }}>Desligar</button>}
          </form>
        ) : <p className="small muted" style={{ margin: 0 }}>Só o administrador configura.</p>}
        <p className="small" style={{ margin: 0 }}>{e.group_min && e.group_discount_cents > 0 ? <>Ligado: a partir de <strong>{e.group_min} ingressos</strong>, <strong>{formatBRL(e.group_discount_cents)}</strong> de desconto em cada.</> : <span className="muted">Desligado.</span>}</p>
      </div>

      <h2>Combos</h2>
      {!a && <p className="small muted">Só o administrador cria combos.</p>}
      <div className="card stack">
        {e.combos.length ? <ul className="plain">{e.combos.map((c) => (
          <li key={c.id}><span><strong>{c.name}</strong> · {c.ticket_count} ingressos por {formatBRL(c.price_cents)}{!c.active && <> <span className="badge">Inativo</span></>} · usado em {usedCombo.filter((u) => u.combo_id === c.id).length} compras</span>
            {a && <form action={A.toggleComboAction}><Hidden /><input type="hidden" name="comboId" value={c.id} /><button className="btn sec sm" type="submit">{c.active ? "Desativar" : "Ativar"}</button></form>}</li>
        ))}</ul> : <p className="muted small" style={{ margin: 0 }}>Nenhum combo.</p>}
        {a && (
          <form className="row4" action={A.addComboAction}><Hidden />
            <label htmlFor="c-name">Nome<input id="c-name" name="name" placeholder="Combo família" required /></label>
            <label htmlFor="c-count">Ingressos<input id="c-count" name="count" type="number" min={2} max={20} defaultValue={4} required /></label>
            <label htmlFor="c-price">Preço do pacote (R$)<input id="c-price" name="price" inputMode="decimal" required /></label>
            <button className="btn" type="submit" style={{ alignSelf: "end" }}>Criar combo</button>
          </form>
        )}
      </div>

      <Extras e={e} Hidden={Hidden} />
    </>
  );
}

/* ---------- itens extras ---------- */
async function Extras({ e, Hidden }: { e: EventFull; Hidden: () => React.ReactElement }) {
  const sold = await Promise.all(e.extras.map((x) => extraSold(x.id)));
  return (
    <>
      <h2>Itens extras</h2>
      <p className="muted small">Produtos vendidos junto com o ingresso (um de cada item por ingresso), como um copo ou uma camiseta. O valor é somado ao total, não recebe desconto de idade, combo ou cupom, e a entrega é marcada no check-in. O estoque é limitado.</p>
      {e.extras.length > 0 && (
        <div className="card table-scroll"><table>
          <thead><tr><th>Item</th><th>Preço</th><th>Vendidos</th><th>Situação</th><th /></tr></thead>
          <tbody>{e.extras.map((x, i) => (
            <Fragment key={x.id}>
              <tr><td>{x.image_path && /* eslint-disable-next-line @next/next/no-img-element */ <img src={bannerUrl(x.image_path) ?? ""} alt="" width={44} height={44} style={{ objectFit: "cover", borderRadius: 8, marginRight: 10, verticalAlign: "middle" }} />}{x.name}{x.description && <><br /><span className="muted small">{x.description}</span></>}</td><td className="num">{formatBRL(x.price_cents)}</td><td className="num">{sold[i]} / {x.quantity}</td>
                <td><span className={`badge ${x.active && sold[i]! < x.quantity ? "ok" : ""}`}>{!x.active ? "Desativado" : sold[i]! >= x.quantity ? "Esgotado" : "À venda"}</span></td>
                <td><div className="actions"><details><summary className="btn sec sm">Editar</summary>
                  <form className="stack" action={A.editExtraAction} style={{ marginTop: 10, minWidth: 280 }}><Hidden /><input type="hidden" name="extraId" value={x.id} />
                    <label htmlFor={`xe-name-${x.id}`}>Nome<input id={`xe-name-${x.id}`} name="name" defaultValue={x.name} required /></label>
                    <label htmlFor={`xe-desc-${x.id}`}>Descrição (opcional)<input id={`xe-desc-${x.id}`} name="description" defaultValue={x.description} maxLength={200} /></label>
                    <div className="row"><label htmlFor={`xe-price-${x.id}`}>Preço (R$)<input id={`xe-price-${x.id}`} name="price" inputMode="decimal" defaultValue={(x.price_cents / 100).toFixed(2).replace(".", ",")} required /></label>
                      <label htmlFor={`xe-qty-${x.id}`}>Estoque<input id={`xe-qty-${x.id}`} name="qty" type="number" min={Math.max(1, sold[i]!)} defaultValue={x.quantity} required /></label></div>
                    <label htmlFor={`xe-img-${x.id}`}>{x.image_path ? "Trocar a foto" : "Foto do item (opcional)"}<input id={`xe-img-${x.id}`} name="image" type="file" accept="image/jpeg,image/png,image/webp" /></label>
                    {x.image_path && <label className="check"><input type="checkbox" name="removeImage" /> Remover a foto</label>}
                    <label className="check"><input type="checkbox" name="active" defaultChecked={x.active} /> À venda</label>
                    <p className="muted small" style={{ margin: 0 }}>Quem já comprou mantém o preço pago. A mudança vale só para novas compras.</p>
                    <div><button className="btn" type="submit">Salvar item</button></div>
                  </form></details>
                  <form action={A.removeExtraAction}><Hidden /><input type="hidden" name="extraId" value={x.id} /><button className="btn sec sm" type="submit">Remover</button></form></div></td></tr>
            </Fragment>
          ))}</tbody>
        </table></div>
      )}
      <form className="card stack" action={A.addExtraAction} style={{ marginTop: 12 }}>
        <Hidden />
        <div className="row"><label htmlFor="x-name">Nome do item<input id="x-name" name="name" placeholder="Copo" required /></label><label htmlFor="x-desc">Descrição (opcional)<input id="x-desc" name="description" maxLength={200} /></label></div>
        <div className="row"><label htmlFor="x-price">Preço (R$)<input id="x-price" name="price" inputMode="decimal" placeholder="25,00" required /></label><label htmlFor="x-qty">Estoque<input id="x-qty" name="qty" type="number" min={1} required /></label></div>
        <label htmlFor="x-img">Foto do item (JPG, PNG ou WebP até 3 MB, quadrada de preferência)<input id="x-img" name="image" type="file" accept="image/jpeg,image/png,image/webp" /></label>
        <div><button className="btn" type="submit">Adicionar item</button></div>
      </form>
    </>
  );
}

/* ---------- formulário ---------- */
function FormTab({ e, Hidden }: { e: EventFull; Hidden: () => React.ReactElement }) {
  return (
    <>
      <h2>Campos fixos</h2>
      <div className="card"><p style={{ margin: 0 }}>Comprador: nome, email, telefone e CPF. Cada participante: nome, gênero (Feminino ou Masculino) e data de nascimento.</p></div>
      <h2>Perguntas deste evento</h2>
      <p className="muted small">Respondidas por participante. Aparecem na lista, nos filtros e na exportação.</p>
      {e.questions.length ? (
        <div className="card"><ol className="qlist">{e.questions.map((q, i) => (
          <li key={q.id}><span><strong>{q.label}</strong><br /><span className="muted small">{QUESTION_TYPES[q.type]}{q.options.length ? `: ${q.options.join(", ")}` : ""} · {q.required ? "obrigatória" : "opcional"}</span></span>
            <span className="actions">
              {i > 0 && <form action={A.moveQuestionAction}><Hidden /><input type="hidden" name="questionId" value={q.id} /><button className="btn sec sm" type="submit" aria-label="Subir">↑</button></form>}
              <form action={A.removeQuestionAction}><Hidden /><input type="hidden" name="questionId" value={q.id} /><button className="btn sec sm" type="submit">Remover</button></form>
            </span></li>
        ))}</ol></div>
      ) : <p className="card muted">Nenhuma pergunta extra.</p>}
      <form className="card stack" action={A.addQuestionAction} style={{ marginTop: 12 }}>
        <Hidden />
        <label htmlFor="q-label">Pergunta<input id="q-label" name="label" placeholder="Ex.: É batizado(a)?" required /></label>
        <div className="row">
          <label htmlFor="q-type">Tipo de resposta<select id="q-type" name="type">{Object.entries(QUESTION_TYPES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
          <label className="check" style={{ alignSelf: "end" }}><input type="checkbox" name="required" /> Obrigatória</label>
        </div>
        <label htmlFor="q-opts">Opções (para escolha única ou múltipla, uma por linha)<textarea id="q-opts" name="options" rows={3} /></label>
        <div><button className="btn" type="submit">Adicionar pergunta</button></div>
      </form>
    </>
  );
}

/* ---------- equipe ---------- */
async function Team({ e, s, Hidden }: { e: EventFull; s: Staff; Hidden: () => React.ReactElement }) {
  const staff = unwrap(await db().from("event_staff").select("id, email, role, created_at, profiles:invited_by(name, email)").eq("event_id", e.id).order("created_at")) as unknown as
    { id: number; email: string; role: "manager" | "credential"; created_at: string; profiles: { name: string; email: string } | null }[];
  const list = (role: "manager" | "credential") => {
    const arr = staff.filter((x) => x.role === role);
    if (!arr.length) return <p className="muted small" style={{ margin: 0 }}>Ninguém ainda.</p>;
    return <ul className="plain">{arr.map((x) => (
      <li key={x.id}><span>{x.email}<br /><span className="muted small">Adicionado{x.profiles ? ` por ${x.profiles.name || x.profiles.email}` : ""} em {formatDate(x.created_at)}</span></span>
        {(role === "credential" || s.isAdmin) && <form action={A.removeStaffAction}><Hidden /><input type="hidden" name="staffId" value={x.id} /><button className="btn sec sm" type="submit">Remover</button></form>}</li>
    ))}</ul>;
  };
  return (
    <>
      <h2>Gerentes do evento</h2>
      <p className="muted small">Veem inscritos, dashboards e valores deste evento, exportam a lista, editam o evento e convidam credenciadores. Não fazem reembolso nem criam cupons ou combos.</p>
      <div className="card stack">{list("manager")}
        {s.isAdmin ? <form className="actions" action={A.inviteStaffAction} style={{ alignItems: "end" }}><Hidden /><input type="hidden" name="role" value="manager" />
          <label htmlFor="i-mgr" style={{ flex: 1, minWidth: 220 }}>Email do gerente<input id="i-mgr" name="email" type="email" required /></label><button className="btn" type="submit">Definir como gerente</button></form>
          : <p className="small muted" style={{ margin: 0 }}>Só o administrador define gerentes.</p>}
      </div>
      <h2>Credenciamento</h2>
      <p className="muted small">Acessam só o check-in deste evento: QR code pelo celular e busca por nome. Não veem contatos nem valores.</p>
      <div className="card stack">{list("credential")}
        <form className="actions" action={A.inviteStaffAction} style={{ alignItems: "end" }}><Hidden /><input type="hidden" name="role" value="credential" />
          <label htmlFor="i-cr" style={{ flex: 1, minWidth: 220 }}>Email de quem vai credenciar<input id="i-cr" name="email" type="email" required /></label><button className="btn" type="submit">Enviar convite</button></form>
      </div>
      <p className="small muted">Quem ainda não tem acesso recebe um email com um link para criar a própria senha.</p>
    </>
  );
}

/* ---------- inscrição presencial ---------- */
async function Onsite({ e, compra }: { e: EventFull; compra?: string }) {
  const a = await availability(e);
  const extrasSale = await extrasForSale(e);
  const done = compra && /^[A-Za-z0-9_-]{10,40}$/.test(compra)
    ? unwrap(await db().from("orders").select("code").eq("code", compra).eq("event_id", e.id).eq("status", "confirmed").maybeSingle()) as { code: string } | null
    : null;
  const combos = e.combos.filter((c) => c.active);
  const over = new Date(e.ends_at ?? e.starts_at).getTime() <= Date.now() - 86_400_000;
  return (
    <div className="stack">
      {done && <p className="card" style={{ margin: 0 }}><a className="btn sm" href={`/compra/${done.code}`} target="_blank" rel="noopener"><Icon name="ticket" /> Mostrar os QR codes na tela</a> <span className="muted small">para a pessoa fotografar, se precisar.</span></p>}
      <div className="card">
        <h2 style={{ marginTop: 0 }}>Inscrição com pagamento presencial</h2>
        <p className="muted small">Para quem paga em dinheiro, Pix direto para a igreja ou na maquininha. O preço é o normal do site (lote vigente, desconto por idade, combo e cupom). A compra já sai confirmada, entra no painel e os QR codes vão para o email de quem comprou. Quem paga presencialmente não cancela pelo site: o cancelamento é feito pelo administrador.</p>
        {e.status !== "published" ? <p className="notice">Publique o evento para fazer inscrições.</p>
          : over ? <p className="notice">Este evento já aconteceu.</p>
          : a.seatsLeft <= 0 ? <p className="notice">Não há vagas. A inscrição presencial não entra na fila de espera.</p>
          : !a.salesOpen ? <p className="notice">Não há lote à venda agora. Crie ou abra um lote em "Lotes e preços".</p>
          : <Checkout key={compra ?? "nova"} onsite seatsLeft={a.seatsLeft}
              event={{ id: e.id, kind: e.kind, questions: e.questions, sessions: e.sessions.map((x) => ({ id: x.id, label: `${x.name} · ${formatDateTime(x.starts_at)}` })),
                combos: combos.map((c) => ({ id: c.id, name: c.name, count: c.ticket_count, price: c.price_cents })), extras: extrasSale,
                group: e.kind === "paid" && e.group_min && e.group_discount_cents > 0 ? { min: e.group_min, discount: e.group_discount_cents } : null }}
              lotLabel={a.lot ? `${a.lot.name} · ${formatBRL(a.lot.price_cents)}` : ""} />}
      </div>
    </div>
  );
}
