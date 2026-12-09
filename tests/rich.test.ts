// Texto formatado de "Sobre o evento": o que é marcado e o que é só texto.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRich } from "../lib/rich.ts";

const flat = (src: string) => parseRich(src).map((p) => p.map((s) => s.text).join(""));

test("texto simples vira um parágrafo", () => {
  assert.deepEqual(flat("Culto de virada"), ["Culto de virada"]);
});

test("negrito, itálico e sublinhado", () => {
  const [p] = parseRich("a **b** *c* __d__");
  const b = p!.find((s) => s.text === "b")!, c = p!.find((s) => s.text === "c")!, d = p!.find((s) => s.text === "d")!;
  assert.equal(b.b, true); assert.equal(c.i, true); assert.equal(d.u, true);
  assert.equal(p!.find((s) => s.text === "a ")!.b, false);
});

test("tamanho da fonte, com fechamento e sem fechamento", () => {
  const [p] = parseRich("[tam=gg]grande[/tam] normal [tam=p]pequeno");
  assert.equal(p!.find((s) => s.text === "grande")!.size, "gg");
  assert.equal(p!.find((s) => s.text === " normal ")!.size, null);
  assert.equal(p!.find((s) => s.text === "pequeno")!.size, "p");
});

test("linha em branco separa parágrafos; quebra simples vira \\n", () => {
  const paras = parseRich("um\ndois\n\ntrês");
  assert.equal(paras.length, 2);
  assert.deepEqual(paras[0]!.map((s) => s.text), ["um", "\n", "dois"]);
  assert.deepEqual(flat("um\n\ntrês"), ["um", "três"]);
});

test("HTML e script viram só texto, nunca marcação", () => {
  const [p] = parseRich("<script>alert(1)</script><b>x</b>");
  assert.equal(p!.map((s) => s.text).join(""), "<script>alert(1)</script><b>x</b>");
  assert.ok(p!.every((s) => !s.b && s.size === null));
});

test("texto vazio ou só com espaços não gera parágrafos", () => {
  assert.deepEqual(parseRich(""), []);
  assert.deepEqual(parseRich("  \n\n  "), []);
});
