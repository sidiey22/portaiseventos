// Texto formatado da descrição do evento ("Sobre o evento").
// Formato simples, sem HTML: o texto nunca vira código. Marcações:
//   **negrito**   *itálico*   __sublinhado__
//   [tam=p]pequeno[/tam]   [tam=g]grande[/tam]   [tam=gg]muito grande[/tam]
// Linha em branco separa parágrafos; quebra de linha simples vira <br>.
// Marcações sem fechamento valem até o fim do texto.

export type Size = "p" | "g" | "gg";
export type Seg = { text: string; b: boolean; i: boolean; u: boolean; size: Size | null };

const TOKEN = /\r?\n\s*\r?\n|\r?\n|\*\*|__|\*|\[tam=(p|g|gg)\]|\[\/tam\]/g;

/** Separa o texto em parágrafos de segmentos. "\n" dentro de um segmento indica quebra de linha. */
export function parseRich(src: string): Seg[][] {
  const paras: Seg[][] = [[]];
  let b = false, i = false, u = false;
  const sizes: Size[] = [];
  let last = 0;
  const push = (text: string) => {
    if (!text) return;
    paras.at(-1)!.push({ text, b, i, u, size: sizes.at(-1) ?? null });
  };
  for (const m of src.matchAll(TOKEN)) {
    push(src.slice(last, m.index));
    last = m.index + m[0].length;
    const t = m[0];
    if (t === "**") b = !b;
    else if (t === "__") u = !u;
    else if (t === "*") i = !i;
    else if (m[1]) sizes.push(m[1] as Size);
    else if (t === "[/tam]") sizes.pop();
    else if (/^\r?\n\s*\r?\n$/.test(t)) paras.push([]);
    else push("\n");
  }
  push(src.slice(last));
  return paras
    .map((segs) => segs.filter((s) => s.text !== ""))
    .filter((segs) => segs.some((s) => s.text.trim() !== "" || s.text === "\n"))
    .map((segs) => { // remove quebras no início e no fim do parágrafo
      while (segs.length && segs[0]!.text === "\n") segs.shift();
      while (segs.length && segs.at(-1)!.text === "\n") segs.pop();
      return segs;
    })
    .filter((segs) => segs.length > 0);
}
