import { parseRich } from "@/lib/rich";

/** Mostra o texto formatado de "Sobre o evento". Não usa HTML do texto: só React, então é seguro. */
export function Rich({ text }: { text: string }) {
  return (
    <>
      {parseRich(text).map((segs, p) => (
        <p key={p} className="rich-par">
          {segs.map((s, k) => {
            if (s.text === "\n") return <br key={k} />;
            let node: React.ReactNode = s.text;
            if (s.u) node = <u>{node}</u>;
            if (s.i) node = <em>{node}</em>;
            if (s.b) node = <strong>{node}</strong>;
            return s.size ? <span key={k} className={`rich-${s.size}`}>{node}</span> : <span key={k}>{node}</span>;
          })}
        </p>
      ))}
    </>
  );
}
