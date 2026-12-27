export type EventKind = "paid" | "free";
export type EventStatus = "draft" | "published" | "closed";

export type EventRow = {
  id: number;
  slug: string;
  name: string;
  summary: string;
  description: string;
  place_name: string;
  place_address: string;
  place_lat: number | null;
  place_lng: number | null;
  starts_at: string;
  ends_at: string | null;
  kind: EventKind;
  capacity: number;
  status: EventStatus;
  banner_path: string | null;
  age_ref_date: string | null;
  /** Desconto automático de grupo/família: a partir de group_min ingressos, cada um ganha group_discount_cents. */
  group_min: number | null;
  group_discount_cents: number;
};

export type Lot = { id: number; event_id: number; name: string; price_cents: number; quantity: number; starts_at: string | null; ends_at: string | null; position: number };
export type AgeBand = { id: number; event_id: number; min_age: number; max_age: number; discount_type: "percent" | "amount" | "free"; discount_value: number };
export type Combo = { id: number; event_id: number; name: string; ticket_count: number; price_cents: number; active: boolean };
export type QuestionType = "short_text" | "long_text" | "yes_no" | "single_choice" | "multi_choice" | "number" | "date";
export type Question = { id: number; event_id: number; label: string; type: QuestionType; required: boolean; options: string[]; position: number };
export type Coupon = { id: number; code: string; discount_type: "percent" | "amount"; discount_value: number; valid_until: string | null; max_uses: number | null; event_id: number | null; active: boolean };
export type Session = { id: number; event_id: number; name: string; starts_at: string };
/** Item extra vendido junto com o ingresso (copo, camiseta...). Um de cada item por ingresso, com estoque limitado. */
export type Extra = { id: number; event_id: number; name: string; description: string; price_cents: number; quantity: number; active: boolean; position: number; /** Foto do item (caminho no armazenamento público). */ image_path: string | null };
/** Item que já vem incluso no ingresso (só vitrine: foto e nome, sem preço). */
export type Inclusion = { id: number; event_id: number; title: string; description: string; image_path: string | null; position: number };
/** Item extra de um ingresso, com a marcação de entrega feita no check-in. */
export type TicketExtra = { extra_id: number; price_cents: number; delivered_at: string | null; extras: { name: string } | null };

export type OrderStatus = "pending" | "confirmed" | "waitlist" | "cancelled" | "expired";
export type Order = {
  id: number; code: string; event_id: number; session_id: number | null;
  buyer_name: string; buyer_email: string; buyer_phone: string; buyer_cpf: string;
  status: OrderStatus; ticket_count: number; requested_coupon: string | null;
  subtotal_cents: number; age_discount_cents: number; combo_discount_cents: number; group_discount_cents: number; coupon_discount_cents: number; total_cents: number;
  /** Parte do total que é de itens extras (já somada em total_cents). */
  extras_cents: number;
  expires_at: string | null; offered_until: string | null; offer_notified_at: string | null; tickets_emailed_at: string | null;
  created_at: string; confirmed_at: string | null; cancelled_at: string | null;
  payment_method: PaymentMethod; recorded_by: string | null;
};
/** Forma de pagamento: "online" é o site (Mercado Pago ou gratuito); as outras são registradas pela equipe na inscrição presencial. */
export type PaymentMethod = "online" | "cash" | "pix_direct" | "card_machine";
export const PAYMENT_METHOD: Record<PaymentMethod, string> = { online: "Online", cash: "Dinheiro", pix_direct: "Pix direto para a igreja", card_machine: "Maquininha de cartão" };
export const ONSITE_METHODS = ["cash", "pix_direct", "card_machine"] as const;
export type Ticket = {
  id: number; code: string; order_id: number; event_id: number; position: number; name: string; gender: "F" | "M"; birth_date: string;
  lot_id: number | null; combo_id: number | null; base_price_cents: number; age_discount_cents: number; price_cents: number;
};

export type Quote = {
  tickets: { position: number; lot_id: number | null; base: number; age: number; age_band_id: number | null; age_discount: number; price: number; combo_id: number | null; extras: { extra_id: number; name: string; price: number }[] }[];
  subtotal: number; age_discount: number; combo_discount: number; combo_total: number; group_discount: number; coupon_id: number | null; coupon_discount: number;
  extras: { extra_id: number; name: string; quantity: number; unit_price: number; total: number }[]; extras_total: number;
  /** Total a pagar: ingressos com descontos e cupom, mais os itens extras. */
  total: number;
};

export const ORDER_STATUS: Record<OrderStatus, string> = {
  confirmed: "Confirmada", pending: "Aguardando pagamento", waitlist: "Fila de espera", cancelled: "Cancelada", expired: "Expirada",
};
export const QUESTION_TYPES: Record<QuestionType, string> = {
  short_text: "Texto curto", long_text: "Texto longo", yes_no: "Sim ou não", single_choice: "Escolha única",
  multi_choice: "Múltipla escolha", number: "Número", date: "Data",
};
