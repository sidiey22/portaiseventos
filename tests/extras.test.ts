import test from "node:test";
import assert from "node:assert/strict";
import { friendlyError } from "../lib/errors.ts";
import { cleanExtras, validateOrder } from "../lib/validation.ts";
import { extrasValue, rowValue, tableRows, ticketValue, type Row } from "../lib/report.ts";
import { ticketsHtml } from "../lib/mail.ts";
import type { EventFull } from "../lib/events.ts";

test("itens extras: ids sanitizados (inteiros positivos, sem repetir)", () => {
  assert.deepEqual(cleanExtras([3, "3", 4, -1, 0, 1.5, "abc", null]), [3, 4]);
  assert.deepEqual(cleanExtras("x"), []);
  assert.deepEqual(cleanExtras(undefined), []);
  assert.equal(cleanExtras(Array.from({ length: 50 }, (_, i) => i + 1)).length, 20);
});

test("itens extras: a validação da compra mantém só ids limpos por participante", () => {
  const buyer = { name: "Maria Souza", email: "m@x.com", phone: "31999990000", cpf: "52998224725", adult: true };
  const r = validateOrder(buyer, [{ name: "Ana Souza", gender: "F", birth_date: "2000-01-01", answers: {}, extras: [7, 7, -2, 9] }], []);
  assert.ok(r.ok);
  if (r.ok) assert.deepEqual(r.people[0]!.extras, [7, 9]);
});

test("itens extras: mensagens de erro em português", () => {
  assert.match(friendlyError("extra_sold_out:Copo"), /"Copo" não tem unidades suficientes/);
  assert.match(friendlyError("extras_waitlist"), /desmarque os itens extras/);
  assert.match(friendlyError("extra_invalid"), /não está mais disponível/);
});

const row = (extras: Row["extras"]): Row => ({ ticketCode: "a", name: "Ana", gender: "F", birth: "2000-01-01", age: 26, bandId: null, lotId: 1, lotName: "1º lote", comboName: "", price: 5000, couponShare: 500, status: "confirmed", orderCode: "c1", createdAt: "2026-11-01T10:00:00Z", checkins: [], answers: {}, buyer: { name: "B", email: "b@x.com", phone: "1", cpf: "52998224725" }, orderTotal: 0, position: 0, method: "online", recordedBy: "", extras });

test("itens extras: valor do ingresso, dos itens e total no relatório", () => {
  const r = row([{ id: 1, name: "Copo", price: 2500, delivered: true }, { id: 2, name: "Camiseta", price: 4000, delivered: false }]);
  assert.equal(ticketValue(r), 4500);
  assert.equal(extrasValue(r), 6500);
  assert.equal(rowValue(r), 11000);
  assert.equal(rowValue(row([])), 4500);
});

test("itens extras: exportação tem uma coluna por item e a situação da entrega", () => {
  const e = { questions: [], extras: [{ id: 1, name: "Copo" }, { id: 2, name: "Camiseta" }] } as unknown as EventFull;
  const t = tableRows(e, [row([{ id: 1, name: "Copo", price: 2500, delivered: true }])], false);
  const head = t[0]!, line = t[1]!;
  assert.ok(head.includes("Copo") && head.includes("Camiseta") && head.includes("Valor dos itens extras"));
  assert.equal(line[head.indexOf("Copo")], "Sim (entregue)");
  assert.equal(line[head.indexOf("Camiseta")], "");
  assert.equal(line[head.indexOf("Valor do ingresso")], "45,00");
  assert.equal(line[head.indexOf("Valor dos itens extras")], "25,00");
  const none = tableRows({ questions: [], extras: [] } as unknown as EventFull, [row([])], false)[0]!;
  assert.ok(!none.includes("Valor dos itens extras"));
});

test("itens extras: email mostra o item de cada ingresso, escapado", () => {
  const m = { buyerName: "Ana", buyerEmail: "a@b.c", orderCode: "X1", eventId: 3, eventName: "Sede", kind: "paid" as const, startsAt: "2026-12-12T22:00:00.000Z", endsAt: null, place: "Igreja", tickets: [{ code: "A1", name: "Ana", extras: ["Copo <3"] }, { code: "B2", name: "Beto" }] };
  const h = ticketsHtml(m, "https://x.test/c");
  assert.ok(h.includes("Item extra:") && h.includes("Copo &lt;3") && h.includes("Retire no check-in"));
  assert.equal(h.split("Item extra:").length, 2);
});
