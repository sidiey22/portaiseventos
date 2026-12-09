"use client";

import { useRef } from "react";

/** Campo de texto com botões de formatação. Insere as marcações de lib/rich.ts em volta do texto selecionado. */
export function RichEditor({ name, id, label, defaultValue, max = 8000 }: { name: string; id: string; label: string; defaultValue: string; max?: number }) {
  const ref = useRef<HTMLTextAreaElement>(null);

  function wrap(open: string, close: string) {
    const ta = ref.current;
    if (!ta) return;
    const { selectionStart: s, selectionEnd: e, value } = ta;
    const sel = value.slice(s, e) || "texto";
    ta.value = value.slice(0, s) + open + sel + close + value.slice(e);
    ta.focus();
    ta.setSelectionRange(s + open.length, s + open.length + sel.length);
  }

  return (
    <div className="stack" style={{ gap: 6 }}>
      <span>{label}</span>
      <div className="rich-bar" role="toolbar" aria-label="Formatação do texto">
        <button type="button" className="btn sec sm" onClick={() => wrap("**", "**")} aria-label="Negrito"><strong>B</strong></button>
        <button type="button" className="btn sec sm" onClick={() => wrap("*", "*")} aria-label="Itálico"><em>I</em></button>
        <button type="button" className="btn sec sm" onClick={() => wrap("__", "__")} aria-label="Sublinhado"><u>S</u></button>
        <select aria-label="Tamanho da fonte" defaultValue="" onChange={(ev) => {
          const v = ev.currentTarget.value;
          if (v) wrap(`[tam=${v}]`, "[/tam]");
          ev.currentTarget.value = "";
        }}>
          <option value="">Tamanho</option>
          <option value="p">Pequeno</option>
          <option value="g">Grande</option>
          <option value="gg">Muito grande</option>
        </select>
      </div>
      <textarea ref={ref} id={id} name={name} rows={8} maxLength={max} defaultValue={defaultValue} />
      <p className="muted small" style={{ margin: 0 }}>Selecione o texto e clique em B, I, S ou escolha o tamanho. Linha em branco separa parágrafos.</p>
    </div>
  );
}
