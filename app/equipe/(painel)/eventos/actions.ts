"use server";

import { randomUUID } from "node:crypto";
import { redirect, unstable_rethrow } from "next/navigation";
import { extraSold, getEvent, lotSold } from "@/lib/events";
import { sendStaffAddedEmail, publicUrl } from "@/lib/mail";
import { findApprovedPayment, mpEnabled, refundPayment } from "@/lib/mercadopago";
import { canManage, requireAdmin, requireManager, requireStaff, type Staff } from "@/lib/staff";
import { db, unwrap } from "@/lib/supabase";
import { localInputToIso } from "@/lib/time";
import { cleanExtras, isEmail, parseMoneyToCents, slugify } from "@/lib/validation";
import { friendlyError } from "@/lib/errors";
import { allow } from "@/lib/rate-limit";
import { parseCoordinateFields, resolveShortLink, type PairResult } from "@/lib/coords";
import { placeOrderOnsite, type ComboPick } from "@/lib/orders";
import { emailTickets } from "@/lib/notify";
import { validateOrder, type Buyer, type FieldErrors, type Person } from "@/lib/validation";
import { ONSITE_METHODS, PAYMENT_METHOD } from "@/lib/types";

const txt = (d: FormData, k: string) => String(d.get(k) ?? "").trim();
const int = (d: FormData, k: string) => Number.parseInt(txt(d, k), 10);
const back = (id: number, aba: string, r: { ok?: string; erro?: string }) => {
  const q = new URLSearchParams({ aba, ...(r.ok ? { ok: r.ok } : {}), ...(r.erro ? { erro: r.erro } : {}) });
  redirect(`/equipe/eventos/${id}?${q}`);
};
async function manager(d: FormData): Promise<{ s: Staff; id: number }> {
  const id = int(d, "eventId");
  return { s: await requireManager(id), id };
}

export async function createEventAction(d: FormData): Promise<void> {
  await requireAdmin();
  const name = txt(d, "name"), kind = txt(d, "kind"), cap = int(d, "capacity");
  const start = localInputToIso(txt(d, "startsAt")), end = txt(d, "endsAt") ? localInputToIso(txt(d, "endsAt")) : null;
  const err = (m: string) => redirect(`/equipe/eventos/novo?erro=${encodeURIComponent(m)}`);
  if (name.length < 3) err("Informe o nome do evento.");
  if (kind !== "paid" && kind !== "free") err("Escolha se o evento é pago ou gratuito.");
  if (!start) err("Informe a data e a hora de início.");
  if (new Date(start!).getTime() <= Date.now()) err("O início precisa estar no futuro.");
  if (txt(d, "endsAt") && (!end || end < start!)) err("O término precisa ser depois do início.");
  if (!(cap >= 1 && cap <= 100_000)) err("Informe a quantidade de vagas.");
  const base = slugify(name) || "evento";
  const used = new Set((unwrap(await db().from("events").select("slug").like("slug", `${base}%`)) as { slug: string }[]).map((r) => r.slug));
  let slug = base;
  for (let i = 2; used.has(slug); i++) slug = `${base}-${i}`;
  const row = unwrap(await db().from("events").insert({ slug, name, kind, capacity: cap, starts_at: start, ends_at: end, summary: txt(d, "summary").slice(0, 160), place_name: "A definir", status: "draft" }).select("id").single()) as { id: number };
  back(row.id, "editar", { ok: "Evento criado como rascunho. Complete os dados e publique." });
}

export async function updateEventAction(d: FormData): Promise<void> {
  const { s, id } = await manager(d);
  const start = localInputToIso(txt(d, "startsAt")), end = txt(d, "endsAt") ? localInputToIso(txt(d, "endsAt")) : null;
  if (!start) back(id, "editar", { erro: "Informe a data e a hora de início." });
  if (txt(d, "endsAt") && (!end || end < start!)) back(id, "editar", { erro: "O término precisa ser depois do início." });
  const placeName = txt(d, "placeName");
  if (placeName.length < 2) back(id, "editar", { erro: "Informe o nome do local." });
  const coords = parseCoordinateFields(d.get("lat"), d.get("lng")); // mesma regra do navegador; aceita vírgula, graus e "lat, lng"
  if (!coords.ok) back(id, "editar", { erro: coords.error });
  const lat = coords.ok ? coords.lat : null, lng = coords.ok ? coords.lng : null;
  let slugChange: { from: string; to: string } | null = null;
  const patch: Record<string, unknown> = {
    summary: txt(d, "summary").slice(0, 160), description: txt(d, "description").slice(0, 8000), starts_at: start, ends_at: end,
    place_name: placeName.slice(0, 200), place_address: txt(d, "placeAddress").slice(0, 300), place_lat: lat, place_lng: lng,
  };
  if (s.isAdmin) {
    const name = txt(d, "name"), cap = int(d, "capacity"), kind = txt(d, "kind");
    if (name.length < 3) back(id, "editar", { erro: "Informe o nome do evento." });
    if (!(cap >= 1 && cap <= 100_000)) back(id, "editar", { erro: "Informe a quantidade de vagas." });
    const taken = Number(unwrap(await db().rpc("seats_taken", { p_event: id })));
    if (cap < taken) back(id, "editar", { erro: `Já existem ${taken} vagas ocupadas; não dá para reduzir abaixo disso.` });
    Object.assign(patch, { name, capacity: cap, ...(kind === "paid" || kind === "free" ? { kind } : {}) });
    // Endereço (link) do evento: o link antigo continua funcionando e leva para o novo.
    const cur = await getEvent(id);
    const slug = slugify(txt(d, "slug"));
    if (!slug) back(id, "editar", { erro: "Informe o endereço do evento, com letras e números (ex.: sede-disparo-1o-lote)." });
    if (cur && slug !== cur.slug) {
      const other = unwrap(await db().from("events").select("id").eq("slug", slug).neq("id", id).maybeSingle());
      const hist = unwrap(await db().from("event_slug_history").select("event_id").eq("slug", slug).neq("event_id", id).maybeSingle());
      if (other || hist) back(id, "editar", { erro: "Já existe um evento com esse endereço. Escolha outro." });
      Object.assign(patch, { slug });
      slugChange = { from: cur.slug, to: slug };
    }
  }
  const { error } = await db().from("events").update(patch).eq("id", id);
  if (error) back(id, "editar", { erro: "Não foi possível salvar. Confira os dados." });
  if (slugChange) {
    await db().from("event_slug_history").delete().eq("slug", slugChange.to).eq("event_id", id);
    await db().from("event_slug_history").upsert({ slug: slugChange.from, event_id: id });
  }
  await db().rpc("promote_waitlist", { p_event: id });
  back(id, "editar", { ok: "Alterações salvas." });
}

/** Abre um link encurtado do Google Maps (maps.app.goo.gl) e devolve as coordenadas. Só para a equipe e com limite de uso. */
export async function resolveMapsLinkAction(link: string): Promise<PairResult> {
  const s = await requireStaff();
  if (!allow(`maps:${s.id}`, 20, 60_000)) return { ok: false, error: "Muitas tentativas seguidas. Aguarde um instante." };
  return resolveShortLink(String(link ?? "").slice(0, 300));
}

export async function uploadBannerAction(d: FormData): Promise<void> {
  const { id } = await manager(d);
  const file = d.get("banner");
  if (!(file instanceof File) || !file.size) back(id, "editar", { erro: "Escolha uma imagem." });
  const f = file as File;
  const ext = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" } as Record<string, string>)[f.type];
  if (!ext) back(id, "editar", { erro: "Envie uma imagem JPG, PNG ou WebP." });
  if (f.size > 5 * 1024 * 1024) back(id, "editar", { erro: "A imagem passa de 5 MB. Diminua e envie de novo." });
  const path = `eventos/${id}/${randomUUID()}.${ext}`;
  const up = await db().storage.from("banners").upload(path, Buffer.from(await f.arrayBuffer()), { contentType: f.type, upsert: false });
  if (up.error) back(id, "editar", { erro: "Não foi possível enviar a imagem." });
  const old = unwrap(await db().from("events").select("banner_path").eq("id", id).single()) as { banner_path: string | null };
  await db().from("events").update({ banner_path: path }).eq("id", id);
  if (old.banner_path) await db().storage.from("banners").remove([old.banner_path]);
  back(id, "editar", { ok: "Banner atualizado." });
}

export async function clearBannerAction(d: FormData): Promise<void> {
  const { id } = await manager(d);
  const old = unwrap(await db().from("events").select("banner_path").eq("id", id).single()) as { banner_path: string | null };
  await db().from("events").update({ banner_path: null }).eq("id", id);
  if (old.banner_path) await db().storage.from("banners").remove([old.banner_path]);
  back(id, "editar", { ok: "Banner automático em uso." });
}

export async function setStatusAction(d: FormData): Promise<void> {
  await requireAdmin();
  const id = int(d, "eventId"), status = txt(d, "status");
  if (!["draft", "published", "closed"].includes(status)) back(id, "editar", { erro: "Status inválido." });
  const e = await getEvent(id);
  if (!e) redirect("/equipe");
  if (status === "published" && e!.kind === "paid" && !e!.lots.length) back(id, "precos", { erro: "Crie pelo menos um lote antes de publicar um evento pago." });
  await db().from("events").update({ status }).eq("id", id);
  back(id, "editar", { ok: status === "published" ? "Inscrições abertas. O evento já aparece na vitrine." : "Inscrições encerradas." });
}

/**
 * Apaga um evento (só administrador). Regras de segurança:
 * - o nome do evento precisa ser digitado para confirmar;
 * - não apaga se houver compra confirmada (primeiro reembolse/cancele) ou aguardando pagamento (expira em até 10 minutos);
 * - o resto (fila, canceladas, expiradas, lotes, perguntas, equipe, cupons) é apagado junto, e o banner sai do armazenamento.
 */
export async function deleteEventAction(d: FormData): Promise<void> {
  await requireAdmin();
  const id = int(d, "eventId");
  const e = await getEvent(id);
  if (!e) redirect("/equipe");
  if (txt(d, "confirm").toLowerCase() !== e!.name.trim().toLowerCase()) back(id, "editar", { erro: "Para apagar, digite o nome do evento exatamente como ele aparece." });
  await db().rpc("expire_stale");
  const orders = unwrap(await db().from("orders").select("id, status").eq("event_id", id)) as { id: number; status: string }[];
  const confirmed = orders.filter((o) => o.status === "confirmed").length;
  if (confirmed) back(id, "editar", { erro: `Há ${confirmed} compra(s) confirmada(s). Reembolse ou cancele cada uma na aba "Painel e inscritos" antes de apagar. Se não quiser mais vender, use "Encerrar inscrições".` });
  const pending = orders.filter((o) => o.status === "pending").length;
  if (pending) back(id, "editar", { erro: `Há ${pending} compra(s) aguardando pagamento. Elas expiram em até 10 minutos; tente apagar depois disso.` });
  try {
    const ids = orders.map((o) => o.id);
    if (ids.length) {
      for (const t of ["refunds", "payments"] as const) { const r = await db().from(t).delete().in("order_id", ids); if (r.error) throw r.error; }
      const r = await db().from("orders").delete().in("id", ids);
      if (r.error) throw r.error;
    }
    const r = await db().from("events").delete().eq("id", id);
    if (r.error) throw r.error;
    if (e!.banner_path) await db().storage.from("banners").remove([e!.banner_path]);
    const xs = [...e!.extras.map((x) => x.image_path), ...e!.inclusions.map((x) => x.image_path)].filter((p): p is string => !!p);
    if (xs.length) await db().storage.from("banners").remove(xs);
  } catch (err) {
    console.error("Apagar evento:", err);
    back(id, "editar", { erro: "Não foi possível apagar o evento agora. Nada de importante foi perdido; tente de novo ou me avise." });
  }
  redirect(`/equipe?ok=${encodeURIComponent(`Evento "${e!.name}" apagado.`)}`);
}

export async function addLotAction(d: FormData): Promise<void> {
  const { id } = await manager(d);
  const price = parseMoneyToCents(txt(d, "price")), qty = int(d, "qty");
  const ls = txt(d, "startsAt") ? localInputToIso(txt(d, "startsAt")) : null, le = txt(d, "endsAt") ? localInputToIso(txt(d, "endsAt")) : null;
  if (txt(d, "name").length < 2) back(id, "precos", { erro: "Informe o nome do lote." });
  if (!price) back(id, "precos", { erro: "Informe um preço válido, por exemplo 90,00." });
  if (!(qty >= 1)) back(id, "precos", { erro: "Informe a quantidade do lote." });
  if ((txt(d, "startsAt") && !ls) || (txt(d, "endsAt") && !le) || (ls && le && le <= ls)) back(id, "precos", { erro: "Confira as datas do lote: o fim precisa ser depois do início." });
  const e = await getEvent(id);
  if (e!.kind !== "paid") back(id, "precos", { erro: "Lotes só existem em eventos pagos." });
  const pos = (e!.lots.at(-1)?.position ?? 0) + 1;
  await db().from("lots").insert({ event_id: id, name: txt(d, "name").slice(0, 80), price_cents: price, quantity: qty, starts_at: ls, ends_at: le, position: pos });
  await db().rpc("promote_waitlist", { p_event: id });
  back(id, "precos", { ok: "Lote adicionado." });
}

export async function editLotAction(d: FormData): Promise<void> {
  const { id } = await manager(d);
  const lotId = int(d, "lotId");
  const price = parseMoneyToCents(txt(d, "price")), qty = int(d, "qty");
  const ls = txt(d, "startsAt") ? localInputToIso(txt(d, "startsAt")) : null, le = txt(d, "endsAt") ? localInputToIso(txt(d, "endsAt")) : null;
  if (txt(d, "name").length < 2) back(id, "precos", { erro: "Informe o nome do lote." });
  if (!price) back(id, "precos", { erro: "Informe um preço válido, por exemplo 90,00." });
  if (!(qty >= 1)) back(id, "precos", { erro: "Informe a quantidade do lote." });
  if ((txt(d, "startsAt") && !ls) || (txt(d, "endsAt") && !le) || (ls && le && le <= ls)) back(id, "precos", { erro: "Confira as datas do lote: o fim precisa ser depois do início." });
  const e = await getEvent(id);
  const lot = e!.lots.find((l) => l.id === lotId);
  if (!lot) back(id, "precos", { erro: "Lote não encontrado neste evento." });
  const sold = await lotSold(lotId);
  if (qty < sold) back(id, "precos", { erro: `Este lote já tem ${sold} ingressos vendidos; a quantidade não pode ficar abaixo disso.` });
  const { error } = await db().from("lots").update({ name: txt(d, "name").slice(0, 80), price_cents: price, quantity: qty, starts_at: ls, ends_at: le }).eq("id", lotId).eq("event_id", id);
  if (error) back(id, "precos", { erro: "Não foi possível salvar o lote." });
  await db().rpc("promote_waitlist", { p_event: id });
  back(id, "precos", { ok: "Lote atualizado." });
}

export async function removeLotAction(d: FormData): Promise<void> {
  const { id } = await manager(d);
  const lotId = int(d, "lotId");
  const { count } = await db().from("tickets").select("id", { count: "exact", head: true }).eq("lot_id", lotId);
  if (count) back(id, "precos", { erro: "Este lote já tem ingressos vendidos e não pode ser removido." });
  await db().from("lots").delete().eq("id", lotId).eq("event_id", id);
  back(id, "precos", { ok: "Lote removido." });
}

/** Itens extras (copo, camiseta...) vendidos junto com o ingresso. Administrador e gerente do evento, como nos lotes. */
function extraFields(d: FormData, id: number) {
  const name = txt(d, "name").slice(0, 80), description = txt(d, "description").slice(0, 200);
  const price = parseMoneyToCents(txt(d, "price")), qty = int(d, "qty");
  if (name.length < 2) back(id, "precos", { erro: "Informe o nome do item." });
  if (!price) back(id, "precos", { erro: "Informe um preço válido, por exemplo 25,00." });
  if (!(qty >= 1)) back(id, "precos", { erro: "Informe a quantidade em estoque." });
  return { name, description, price_cents: price, quantity: qty };
}

/** Valida e envia a foto de um item. Retorna o caminho salvo, ou null se nenhuma foto foi escolhida. */
async function saveImage(id: number, d: FormData, tab: string, folder: string): Promise<string | null> {
  const file = d.get("image");
  if (!(file instanceof File) || !file.size) return null;
  const ext = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" } as Record<string, string>)[file.type];
  if (!ext) back(id, tab, { erro: "Envie uma foto JPG, PNG ou WebP." });
  if (file.size > 3 * 1024 * 1024) back(id, tab, { erro: "A foto passa de 3 MB. Diminua e envie de novo." });
  const path = `${folder}/${id}/${randomUUID()}.${ext}`;
  const up = await db().storage.from("banners").upload(path, Buffer.from(await file.arrayBuffer()), { contentType: file.type, upsert: false });
  if (up.error) back(id, tab, { erro: "Não foi possível enviar a foto." });
  return path;
}
const saveExtraImage = (id: number, d: FormData) => saveImage(id, d, "precos", "extras");

export async function addExtraAction(d: FormData): Promise<void> {
  const { id } = await manager(d);
  const f = extraFields(d, id);
  const e = await getEvent(id);
  const pos = (e!.extras.at(-1)?.position ?? 0) + 1;
  const image = await saveExtraImage(id, d);
  const { error } = await db().from("extras").insert({ event_id: id, ...f, position: pos, image_path: image });
  if (error) { if (image) await db().storage.from("banners").remove([image]); back(id, "precos", { erro: "Não foi possível salvar o item." }); }
  back(id, "precos", { ok: "Item adicionado." });
}

export async function editExtraAction(d: FormData): Promise<void> {
  const { id } = await manager(d);
  const extraId = int(d, "extraId");
  const f = extraFields(d, id);
  const e = await getEvent(id);
  if (!e!.extras.some((x) => x.id === extraId)) back(id, "precos", { erro: "Item não encontrado neste evento." });
  const sold = await extraSold(extraId);
  if (f.quantity < sold) back(id, "precos", { erro: `Este item já tem ${sold} unidades vendidas; o estoque não pode ficar abaixo disso.` });
  const old = e!.extras.find((x) => x.id === extraId)!.image_path;
  const image = await saveExtraImage(id, d);
  const image_path = image ?? (d.get("removeImage") === "on" ? null : old);
  const { error } = await db().from("extras").update({ ...f, active: d.get("active") === "on", image_path }).eq("id", extraId).eq("event_id", id);
  if (error) { if (image) await db().storage.from("banners").remove([image]); back(id, "precos", { erro: "Não foi possível salvar o item." }); }
  if (old && old !== image_path) await db().storage.from("banners").remove([old]);
  back(id, "precos", { ok: "Item atualizado." });
}

export async function removeExtraAction(d: FormData): Promise<void> {
  const { id } = await manager(d);
  const extraId = int(d, "extraId");
  const { count } = await db().from("ticket_extras").select("ticket_id", { count: "exact", head: true }).eq("extra_id", extraId);
  if (count) back(id, "precos", { erro: "Este item já foi vendido e não pode ser removido. Desative-o para parar as vendas." });
  const e = await getEvent(id);
  const img = e?.extras.find((x) => x.id === extraId)?.image_path;
  await db().from("extras").delete().eq("id", extraId).eq("event_id", id);
  if (img) await db().storage.from("banners").remove([img]);
  back(id, "precos", { ok: "Item removido." });
}

/** "Incluso no ingresso": o que já vem com o ingresso (ex.: copo e tirante). Só vitrine, sem preço. */
export async function addInclusionAction(d: FormData): Promise<void> {
  const { id } = await manager(d);
  const title = txt(d, "title").slice(0, 80), description = txt(d, "description").slice(0, 200);
  if (title.length < 2) back(id, "editar", { erro: "Informe o nome do item incluso." });
  const e = await getEvent(id);
  if (e!.inclusions.length >= 12) back(id, "editar", { erro: "O limite é de 12 itens inclusos." });
  const image = await saveImage(id, d, "editar", "incluso");
  const pos = (e!.inclusions.at(-1)?.position ?? 0) + 1;
  const { error } = await db().from("event_inclusions").insert({ event_id: id, title, description, image_path: image, position: pos });
  if (error) { if (image) await db().storage.from("banners").remove([image]); back(id, "editar", { erro: "Não foi possível salvar o item." }); }
  back(id, "editar", { ok: "Item incluso adicionado." });
}

export async function editInclusionAction(d: FormData): Promise<void> {
  const { id } = await manager(d);
  const incId = int(d, "inclusionId");
  const title = txt(d, "title").slice(0, 80), description = txt(d, "description").slice(0, 200);
  if (title.length < 2) back(id, "editar", { erro: "Informe o nome do item incluso." });
  const e = await getEvent(id);
  const cur = e!.inclusions.find((x) => x.id === incId);
  if (!cur) back(id, "editar", { erro: "Item não encontrado neste evento." });
  const old = cur!.image_path;
  const image = await saveImage(id, d, "editar", "incluso");
  const image_path = image ?? (d.get("removeImage") === "on" ? null : old);
  const { error } = await db().from("event_inclusions").update({ title, description, image_path }).eq("id", incId).eq("event_id", id);
  if (error) { if (image) await db().storage.from("banners").remove([image]); back(id, "editar", { erro: "Não foi possível salvar o item." }); }
  if (old && old !== image_path) await db().storage.from("banners").remove([old]);
  back(id, "editar", { ok: "Item incluso atualizado." });
}

export async function removeInclusionAction(d: FormData): Promise<void> {
  const { id } = await manager(d);
  const incId = int(d, "inclusionId");
  const e = await getEvent(id);
  const img = e?.inclusions.find((x) => x.id === incId)?.image_path;
  await db().from("event_inclusions").delete().eq("id", incId).eq("event_id", id);
  if (img) await db().storage.from("banners").remove([img]);
  back(id, "editar", { ok: "Item incluso removido." });
}

export async function setAgeRefAction(d: FormData): Promise<void> {
  await requireAdmin();
  const id = int(d, "eventId"), ref = txt(d, "ref");
  if (ref && !/^\d{4}-\d{2}-\d{2}$/.test(ref)) back(id, "precos", { erro: "Data inválida." });
  await db().from("events").update({ age_ref_date: ref || null }).eq("id", id);
  back(id, "precos", { ok: "Data de referência salva." });
}

export async function addBandAction(d: FormData): Promise<void> {
  await requireAdmin();
  const id = int(d, "eventId"), min = int(d, "min"), max = int(d, "max"), type = txt(d, "type");
  const value = type === "free" ? 0 : type === "percent" ? int(d, "value") : parseMoneyToCents(txt(d, "value"));
  if (!(min >= 0 && max >= min && max <= 120)) back(id, "precos", { erro: "Confira as idades da faixa." });
  if (!["free", "percent", "amount"].includes(type) || (type !== "free" && !(Number(value) > 0)) || (type === "percent" && Number(value) > 100)) back(id, "precos", { erro: "Informe um desconto válido." });
  const e = await getEvent(id);
  if (e!.age_bands.some((b) => min <= b.max_age && max >= b.min_age)) back(id, "precos", { erro: "Essa faixa se sobrepõe a outra. Ajuste as idades." });
  await db().from("age_bands").insert({ event_id: id, min_age: min, max_age: max, discount_type: type, discount_value: value });
  back(id, "precos", { ok: "Faixa de idade adicionada." });
}

export async function removeBandAction(d: FormData): Promise<void> {
  await requireAdmin();
  const id = int(d, "eventId");
  await db().from("age_bands").delete().eq("id", int(d, "bandId")).eq("event_id", id);
  back(id, "precos", { ok: "Faixa removida." });
}

/** Desconto automático de grupo/família (só administrador): a partir de N ingressos na mesma compra, cada ingresso ganha um desconto fixo. */
export async function setGroupDiscountAction(d: FormData): Promise<void> {
  await requireAdmin();
  const id = int(d, "eventId");
  if (d.get("off") !== null) {
    await db().from("events").update({ group_min: null, group_discount_cents: 0 }).eq("id", id);
    back(id, "precos", { ok: "Desconto de grupo desligado." });
  }
  const min = int(d, "min"), cents = parseMoneyToCents(txt(d, "discount"));
  if (!(min >= 2 && min <= 20)) back(id, "precos", { erro: "O mínimo de ingressos vai de 2 a 20." });
  if (!cents) back(id, "precos", { erro: "Informe o desconto por ingresso, por exemplo 10,00." });
  const { error } = await db().from("events").update({ group_min: min, group_discount_cents: cents }).eq("id", id);
  if (error) back(id, "precos", { erro: "Não foi possível salvar o desconto." });
  back(id, "precos", { ok: "Desconto de grupo salvo." });
}

export async function addComboAction(d: FormData): Promise<void> {
  await requireAdmin();
  const id = int(d, "eventId"), count = int(d, "count"), price = parseMoneyToCents(txt(d, "price"));
  if (txt(d, "name").length < 2) back(id, "precos", { erro: "Informe o nome do combo." });
  if (!(count >= 2 && count <= 20)) back(id, "precos", { erro: "O combo precisa ter de 2 a 20 ingressos." });
  if (!price) back(id, "precos", { erro: "Informe o preço do pacote." });
  await db().from("combos").insert({ event_id: id, name: txt(d, "name").slice(0, 80), ticket_count: count, price_cents: price });
  back(id, "precos", { ok: "Combo criado." });
}

export async function toggleComboAction(d: FormData): Promise<void> {
  await requireAdmin();
  const id = int(d, "eventId"), comboId = int(d, "comboId");
  const c = unwrap(await db().from("combos").select("active").eq("id", comboId).eq("event_id", id).single()) as { active: boolean };
  await db().from("combos").update({ active: !c.active }).eq("id", comboId);
  back(id, "precos", { ok: c.active ? "Combo desativado." : "Combo ativado." });
}

const QTYPES = ["short_text", "long_text", "yes_no", "single_choice", "multi_choice", "number", "date"];
export async function addQuestionAction(d: FormData): Promise<void> {
  const { id } = await manager(d);
  const label = txt(d, "label"), type = txt(d, "type");
  const options = txt(d, "options").split("\n").map((o) => o.trim()).filter(Boolean).slice(0, 30).map((o) => o.slice(0, 80));
  if (label.length < 2) back(id, "form", { erro: "Escreva a pergunta." });
  if (!QTYPES.includes(type)) back(id, "form", { erro: "Escolha o tipo de resposta." });
  const choice = type === "single_choice" || type === "multi_choice";
  if (choice && options.length < 2) back(id, "form", { erro: "Informe pelo menos duas opções, uma por linha." });
  const e = await getEvent(id);
  await db().from("questions").insert({ event_id: id, label: label.slice(0, 200), type, required: d.get("required") === "on", options: choice ? options : [], position: (e!.questions.at(-1)?.position ?? 0) + 1 });
  back(id, "form", { ok: "Pergunta adicionada ao formulário." });
}

export async function removeQuestionAction(d: FormData): Promise<void> {
  const { id } = await manager(d);
  await db().from("questions").delete().eq("id", int(d, "questionId")).eq("event_id", id);
  back(id, "form", { ok: "Pergunta removida. As respostas antigas dela também foram apagadas." });
}

export async function moveQuestionAction(d: FormData): Promise<void> {
  const { id } = await manager(d);
  const e = await getEvent(id);
  const qs = e!.questions, i = qs.findIndex((q) => q.id === int(d, "questionId"));
  if (i > 0) {
    const order = qs.map((q) => q.id); [order[i - 1], order[i]] = [order[i]!, order[i - 1]!];
    await Promise.all(order.map((qid, pos) => db().from("questions").update({ position: pos + 1 }).eq("id", qid)));
  }
  back(id, "form", {});
}

export async function inviteStaffAction(d: FormData): Promise<void> {
  const s = await requireStaff();
  const id = int(d, "eventId"), role = txt(d, "role") as "manager" | "credential", email = txt(d, "email").toLowerCase();
  if (!(await canManage(s, id))) redirect("/equipe");
  if (role === "manager" && !s.isAdmin) back(id, "equipe", { erro: "Só o administrador define gerentes." });
  if (role !== "manager" && role !== "credential") back(id, "equipe", { erro: "Papel inválido." });
  if (!isEmail(email)) back(id, "equipe", { erro: "Informe um email válido." });
  const { error } = await db().from("event_staff").insert({ event_id: id, email, role, invited_by: s.id });
  if (error) back(id, "equipe", { erro: error.code === "23505" ? "Esse email já está na equipe deste evento." : "Não foi possível adicionar." });
  const e = await getEvent(id);
  const { data: profile } = await db().from("profiles").select("id").eq("email", email).maybeSingle();
  try {
    if (!profile) {
      const r = await db().auth.admin.inviteUserByEmail(email, { redirectTo: publicUrl("/auth/confirm") });
      if (r.error) throw r.error;
    } else await sendStaffAddedEmail({ email, eventName: e!.name, role });
  } catch (err) {
    console.error("Convite:", err);
    back(id, "equipe", { erro: `${email} foi adicionado, mas o email de convite falhou. A pessoa pode usar "Esqueci a senha" na área da equipe.` });
  }
  back(id, "equipe", { ok: role === "manager" ? `${email} agora é gerente deste evento.` : `Convite de credenciamento enviado para ${email}.` });
}

export async function removeStaffAction(d: FormData): Promise<void> {
  const s = await requireStaff();
  const id = int(d, "eventId"), staffId = int(d, "staffId");
  if (!(await canManage(s, id))) redirect("/equipe");
  const row = unwrap(await db().from("event_staff").select("role, email").eq("id", staffId).eq("event_id", id).maybeSingle()) as { role: string; email: string } | null;
  if (!row) back(id, "equipe", {});
  if (row!.role === "manager" && !s.isAdmin) back(id, "equipe", { erro: "Só o administrador remove gerentes." });
  await db().from("event_staff").delete().eq("id", staffId);
  back(id, "equipe", { ok: `${row!.email} não tem mais acesso a este evento.` });
}

/** Reembolso total de uma compra (só administrador): pela API do Mercado Pago, ou em mãos quando o pagamento foi presencial. */
export async function refundAction(d: FormData): Promise<void> {
  const s = await requireAdmin();
  const id = int(d, "eventId"), code = txt(d, "orderCode");
  const o = unwrap(await db().from("orders").select("id, status, total_cents, payment_method").eq("code", code).eq("event_id", id).maybeSingle()) as { id: number; status: string; total_cents: number; payment_method: string } | null;
  if (!o || o.status !== "confirmed") back(id, "painel", { erro: "Só compras confirmadas podem ser reembolsadas." });
  if (o!.payment_method !== "online") {
    // Pagamento presencial: a devolução é feita em mãos. Fica registrado quem cancelou e o valor.
    if (o!.total_cents > 0) await db().from("refunds").insert({ order_id: o!.id, payment_id: null, mp_refund_id: null, amount_cents: o!.total_cents, requested_by: s.id });
    await db().from("orders").update({ status: "cancelled", cancelled_at: new Date().toISOString() }).eq("id", o!.id);
    await db().rpc("promote_waitlist", { p_event: id });
    back(id, "painel", { ok: o!.total_cents ? `Compra cancelada. Devolva ${(o!.total_cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })} em mãos ao comprador.` : "Compra cancelada." });
  }
  if (o!.total_cents > 0) {
    if (!mpEnabled()) back(id, "painel", { erro: "O Mercado Pago ainda não está configurado." });
    try {
      const p = await findApprovedPayment(code);
      if (!p) back(id, "painel", { erro: "Pagamento aprovado não encontrado no Mercado Pago." });
      const rf = await refundPayment(String(p!.id));
      const pay = unwrap(await db().from("payments").select("id").eq("mp_payment_id", String(p!.id)).maybeSingle()) as { id: number } | null;
      await db().from("refunds").insert({ order_id: o!.id, payment_id: pay?.id ?? null, mp_refund_id: String(rf.id), amount_cents: o!.total_cents, requested_by: s.id });
    } catch (err) {
      unstable_rethrow(err);
      console.error("Reembolso:", err);
      back(id, "painel", { erro: `O Mercado Pago recusou o reembolso. ${friendlyError(String(err))}` });
    }
  }
  await db().from("orders").update({ status: "cancelled", cancelled_at: new Date().toISOString() }).eq("id", o!.id);
  await db().rpc("promote_waitlist", { p_event: id });
  back(id, "painel", { ok: o!.total_cents ? "Reembolso total enviado ao Mercado Pago e compra cancelada." : "Compra cancelada." });
}

/* ---------- inscrição presencial ---------- */
export type OnsiteInput = { eventId: number; sessionId: number | null; people: Person[]; buyer: Buyer; combos: ComboPick[]; coupon: string; method: string };

/**
 * Inscrição presencial (dinheiro, Pix direto para a igreja ou maquininha), feita pelo administrador ou pelo gerente do evento.
 * Mesmas validações da compra online; o preço é o normal, calculado pelo banco. A compra já sai confirmada e os QR codes vão por email.
 */
export async function onsiteOrderAction(input: OnsiteInput): Promise<{ ok: false; errors?: FieldErrors; message: string }> {
  const id = Number(input?.eventId);
  const s = await requireManager(id);
  if (!allow(`onsite:${s.id}`, 30, 10 * 60_000)) return { ok: false, message: "Muitas inscrições seguidas. Aguarde alguns minutos." };
  const method = String(input?.method ?? "");
  if (!(ONSITE_METHODS as readonly string[]).includes(method)) return { ok: false, errors: { method: "Escolha a forma de pagamento recebida." }, message: "Escolha a forma de pagamento recebida." };
  const e = await getEvent(id);
  if (!e || e.kind !== "paid") return { ok: false, message: "A inscrição presencial é só para eventos pagos." };
  if (e.status !== "published") return { ok: false, message: "O evento precisa estar publicado para receber inscrições." };
  const people = (Array.isArray(input.people) ? input.people : []).slice(0, 21).map((p) => ({
    name: String(p?.name ?? ""), gender: String(p?.gender ?? ""), birth_date: String(p?.birth_date ?? ""), answers: (p?.answers && typeof p.answers === "object") ? p.answers : {}, extras: cleanExtras(p?.extras),
  }));
  const v = validateOrder({ name: String(input.buyer?.name ?? ""), email: String(input.buyer?.email ?? ""), phone: String(input.buyer?.phone ?? ""), cpf: String(input.buyer?.cpf ?? ""), adult: Boolean(input.buyer?.adult) }, people, e.questions);
  if (!v.ok) return { ok: false, errors: v.errors, message: "Confira os campos marcados." };
  if (e.sessions.length && !e.sessions.some((x) => x.id === Number(input.sessionId))) return { ok: false, errors: { session: "Escolha uma sessão." }, message: "Escolha uma sessão." };
  const combos = (Array.isArray(input.combos) ? input.combos : []).map((x) => ({ combo_id: Number(x?.combo_id), quantity: Math.max(0, Math.min(10, Math.floor(Number(x?.quantity) || 0))) }))
    .filter((x) => Number.isInteger(x.combo_id) && x.quantity > 0);
  const r = await placeOrderOnsite(s.id, e.id, e.sessions.length ? Number(input.sessionId) : null, v.buyer, v.people, combos, String(input.coupon || "").slice(0, 30), method);
  if (!r.ok) return { ok: false, errors: r.field ? { coupon: r.error } : undefined, message: r.error };
  let mailed = true;
  await emailTickets(r.order.id).catch((err) => { mailed = false; console.error("Falha ao enviar ingressos (presencial):", err); });
  const total = (r.order.total_cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  const label = PAYMENT_METHOD[method as keyof typeof PAYMENT_METHOD];
  redirect(`/equipe/eventos/${e.id}?${new URLSearchParams({
    aba: "presencial", compra: r.order.code,
    ok: `Inscrição confirmada: ${r.order.ticket_count} ${r.order.ticket_count === 1 ? "ingresso" : "ingressos"}, ${total} em ${label.toLowerCase()}.${mailed ? " Os QR codes foram enviados por email." : " O email não saiu agora; mostre os QR codes na tela."}`,
  })}`);
}
