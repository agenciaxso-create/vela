import type { Side } from "@/lib/market/types";

export type ParsedCommand =
  | { kind: "ban"; coin: string }
  | { kind: "release"; coin: string }
  | { kind: "bias"; coin: string; side: Side }
  | {
      kind: "level";
      coin: string;
      price: number;
      side: Side;
      trigger: "above" | "below";
      body: string;
    }
  | { kind: "order"; coin: string; side: Side }
  | { kind: "close"; coin: string }
  | { kind: "explain"; coin: string }
  | { kind: "note"; coin: string | null; body: string }
  | { kind: "ask"; body: string };

function parseNum(raw: string): number | null {
  const t = raw.trim();
  let n: number;
  if (t.includes(",") && t.includes(".")) n = Number(t.replace(/\./g, "").replace(",", "."));
  else if (t.includes(",")) n = Number(t.replace(",", "."));
  else n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function resolveCoin(token: string, universe: string[]): string | null {
  const map = new Map(universe.map((c) => [c.toLowerCase(), c]));
  return map.get(token.toLowerCase()) ?? null;
}

function sideOf(word: string): Side | null {
  const w = word.toLowerCase();
  if (["long", "compra", "comprar", "alta", "buy"].includes(w)) return "long";
  if (["short", "vende", "vender", "venda", "baixa", "sell"].includes(w)) return "short";
  return null;
}

export function parseCommand(text: string, universe: string[]): ParsedCommand {
  const clean = text.replace(/\s+/g, " ").trim();
  const lower = clean.toLowerCase();

  const coinAfter = (re: RegExp): string | null => {
    const m = re.exec(lower);
    if (!m?.[1]) return null;
    return resolveCoin(m[1], universe);
  };

  const banned = coinAfter(/\b(?:n[aã]o opere|ignore|pausa|pausar|veta|veto)\s+([a-z0-9]{1,15})\b/);
  if (banned) return { kind: "ban", coin: banned };

  const released = coinAfter(/\b(?:libera|liberar|pode operar|reativa)\s+([a-z0-9]{1,15})\b/);
  if (released) return { kind: "release", coin: released };

  const closed = coinAfter(/\b(?:fecha|fechar|zera|zerar)\s+([a-z0-9]{1,15})\b/);
  if (closed) return { kind: "close", coin: closed };

  const explained = coinAfter(/\b(?:explica|explicar|leitura)\s+([a-z0-9]{1,15})\b/);
  if (explained && lower.split(" ").length <= 4) return { kind: "explain", coin: explained };

  const bias = /\bvi[eé]s\s+(long|short|alta|baixa|compra|venda)\s+([a-z0-9]{1,15})\b/.exec(lower);
  if (bias?.[1] && bias[2]) {
    const side = sideOf(bias[1]);
    const coin = resolveCoin(bias[2], universe);
    if (side && coin) return { kind: "bias", coin, side };
  }

  const level =
    /\bn[ií]vel\s+([a-z0-9]{1,15})\s+([0-9]+(?:[.,][0-9]+)?)\s+(abaixo|perde|rompe|acima)\s+(long|short|compra|venda|alta|baixa)\b/.exec(
      lower,
    );
  if (level?.[1] && level[2] && level[3] && level[4]) {
    const coin = resolveCoin(level[1], universe);
    const price = parseNum(level[2]);
    const side = sideOf(level[4]);
    const trigger = level[3] === "rompe" || level[3] === "acima" ? "above" : "below";
    if (coin && price && price > 0 && side) {
      const trigTxt = trigger === "above" ? "rompe acima" : "perde abaixo";
      return {
        kind: "level",
        coin,
        price,
        side,
        trigger,
        body: `${coin} ${trigTxt} de ${price}: ${side === "long" ? "compra" : "venda"}.`,
      };
    }
  }

  const order = /\b(compra|comprar|vende|vender|long|short)\s+([a-z0-9]{1,15})\b/.exec(lower);
  if (order?.[1] && order[2] && lower.split(" ").length <= 4) {
    const side = sideOf(order[1]);
    const coin = resolveCoin(order[2], universe);
    if (side && coin) return { kind: "order", coin, side };
  }

  if (/^(anote|ponto cego|registrar ponto)\b/.test(lower)) {
    const mentioned = universe.find((c) => lower.includes(c.toLowerCase())) ?? null;
    return { kind: "note", coin: mentioned, body: clean.slice(0, 500) };
  }

  return { kind: "ask", body: clean.slice(0, 800) };
}
