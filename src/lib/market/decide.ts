import type { Directive, Fundamental, LiveIntent, MarketRow, PaperPosition, Side, Technical } from "@/lib/market/types";

const LEVERAGE = 5;
const MAX_POSITIONS = 3;

export function positionSize(input: {
  equity: number;
  cash: number;
  px: number;
  atr: number | null;
  szDecimals: number;
}): { size: number; stopDist: number; margin: number } | null {
  if (!(input.px > 0) || !(input.equity > 0)) return null;
  const riskUsd = input.equity * 0.0075;
  const stopDist = Math.max(input.atr != null && input.atr > 0 ? input.atr * 1.4 : 0, input.px * 0.008);
  let size = riskUsd / stopDist;
  const maxNotional = input.equity * 0.2;
  if (size * input.px > maxNotional) size = maxNotional / input.px;
  const f = 10 ** Math.max(0, input.szDecimals);
  size = Math.floor(size * f) / f;
  if (!(size > 0)) return null;
  const margin = (size * input.px) / LEVERAGE;
  if (margin > input.cash * 0.92) return null;
  return { size, stopDist, margin };
}

function banned(directives: Directive[], coin: string): boolean {
  return directives.some((d) => d.active && d.kind === "ban" && d.coin === coin);
}

function forcedSide(directives: Directive[], coin: string): Side | null {
  const hit = directives.find((d) => d.active && d.kind === "bias" && d.coin === coin && d.side);
  return hit?.side ?? null;
}

function hasOpen(positions: PaperPosition[], coin: string): boolean {
  return positions.some((p) => p.closedAt == null && p.coin === coin);
}

export function decide(input: {
  equity: number;
  cash: number;
  markets: MarketRow[];
  technicals: Record<string, Technical>;
  fundamentals: Record<string, Fundamental>;
  positions: PaperPosition[];
  directives: Directive[];
}): { intents: LiveIntent[]; lines: string[] } {
  const intents: LiveIntent[] = [];
  const lines: string[] = [];
  const stops = new Map<number, { stop: number; margin: number }>();
  const byCoin = new Map(input.markets.map((m) => [m.coin, m]));
  let cash = input.cash;
  let openCount = input.positions.filter((p) => p.closedAt == null).length;
  const taken = new Set<string>();

  for (const pos of input.positions) {
    if (pos.closedAt != null) continue;
    const m = byCoin.get(pos.coin);
    if (!m) continue;
    const hit = pos.side === "long" ? m.mark <= pos.stop : m.mark >= pos.stop;
    if (!hit) continue;
    intents.push({
      action: "close",
      coin: pos.coin,
      side: pos.side,
      size: pos.size,
      px: m.mark,
      assetIndex: m.assetIndex,
      szDecimals: m.szDecimals,
      reason: `stop ${pos.side === "long" ? "abaixo" : "acima"} de ${pos.stop}`,
    });
    cash += pos.margin;
    openCount -= 1;
    taken.add(pos.coin);
    lines.push(`Stop em ${pos.coin}.`);
  }

  const tryOpen = (coin: string, side: Side, reason: string, ignoreCrowd: boolean) => {
    if (taken.has(coin) || openCount >= MAX_POSITIONS) return;
    if (banned(input.directives, coin)) {
      lines.push(`${coin} está vetado.`);
      return;
    }
    if (hasOpen(input.positions, coin)) return;
    const force = forcedSide(input.directives, coin);
    if (force && force !== side) return;
    const m = byCoin.get(coin);
    const tech = input.technicals[coin];
    const fund = input.fundamentals[coin];
    if (!m) return;
    if (!ignoreCrowd && fund) {
      if (side === "long" && fund.crowding === "long_crowded") {
        lines.push(`${coin}: compra bloqueada, funding de comprados.`);
        return;
      }
      if (side === "short" && fund.crowding === "short_crowded") {
        lines.push(`${coin}: venda bloqueada, funding de vendidos.`);
        return;
      }
    }
    const sized = positionSize({
      equity: input.equity,
      cash,
      px: m.mark,
      atr: tech?.atr ?? null,
      szDecimals: m.szDecimals,
    });
    if (!sized) {
      lines.push(`${coin}: caixa ou tamanho insuficiente.`);
      return;
    }
    const stop = side === "long" ? m.mark - sized.stopDist : m.mark + sized.stopDist;
    intents.push({
      action: "open",
      coin,
      side,
      size: sized.size,
      px: m.mark,
      assetIndex: m.assetIndex,
      szDecimals: m.szDecimals,
      reason,
    });
    stops.set(intents.length - 1, { stop, margin: sized.margin });
    cash -= sized.margin;
    openCount += 1;
    taken.add(coin);
  };

  for (const d of input.directives) {
    if (!d.active || d.kind !== "level" || !d.coin || !d.side || d.price == null || !d.trigger) continue;
    const m = byCoin.get(d.coin);
    if (!m) continue;
    const hit = d.trigger === "above" ? m.mark >= d.price : m.mark <= d.price;
    if (!hit) continue;
    tryOpen(d.coin, d.side, `nível do operador: ${d.body}`, true);
  }

  const ranked = input.markets
    .map((m) => ({ m, tech: input.technicals[m.coin] }))
    .filter((x) => x.tech && x.tech.bias !== "flat" && Math.abs(x.tech.score) >= 2)
    .sort((a, b) => Math.abs((b.tech?.score ?? 0)) - Math.abs((a.tech?.score ?? 0)));

  for (const row of ranked) {
    if (!row.tech || row.tech.bias === "flat") continue;
    const force = forcedSide(input.directives, row.m.coin);
    const side = force ?? row.tech.bias;
    tryOpen(row.m.coin, side, row.tech.notes, Boolean(force));
  }

  return {
    intents: intents.map((intent, i) => {
      const extra = stops.get(i);
      return extra ? { ...intent, reason: `${intent.reason}||${extra.stop}|${extra.margin}` } : intent;
    }),
    lines,
  };
}

export function splitReason(reason: string): { text: string; stop: number | null; margin: number | null } {
  const [text, rest] = reason.split("||");
  if (!rest) return { text: reason, stop: null, margin: null };
  const [stop, margin] = rest.split("|");
  return {
    text: text ?? reason,
    stop: stop ? Number(stop) : null,
    margin: margin ? Number(margin) : null,
  };
}

export function planAccount(input: {
  equity: number;
  withdrawable: number;
  maxNotional: number;
  markets: MarketRow[];
  technicals: Record<string, Technical>;
  fundamentals: Record<string, Fundamental>;
  directives: Directive[];
  positions: { coin: string; side: Side; size: number; entry: number; stop: number | null }[];
}): { intents: LiveIntent[]; lines: string[]; rememberStops: { coin: string; side: Side; stop: number }[] } {
  const lines: string[] = [];
  const closes: LiveIntent[] = [];
  const rememberStops: { coin: string; side: Side; stop: number }[] = [];
  const kept: PaperPosition[] = [];
  const byCoin = new Map(input.markets.map((m) => [m.coin, m]));

  for (const pos of input.positions) {
    if (!(pos.size > 0)) continue;
    const market = byCoin.get(pos.coin);
    if (!market) {
      kept.push(asPaper(pos, pos.entry > 0 ? pos.entry : 1));
      continue;
    }
    const tech = input.technicals[pos.coin];
    const force = forcedSide(input.directives, pos.coin);
    const signal = force ?? (tech && tech.bias !== "flat" && Math.abs(tech.score) >= 2 ? tech.bias : null);
    const dist = Math.max(tech?.atr != null && tech.atr > 0 ? tech.atr * 1.4 : 0, market.mark * 0.008);
    let stop = pos.stop;
    if (stop == null && pos.entry > 0) {
      stop = pos.side === "long" ? pos.entry - dist : pos.entry + dist;
      rememberStops.push({ coin: pos.coin, side: pos.side, stop });
    }
    const stopHit = stop != null && (pos.side === "long" ? market.mark <= stop : market.mark >= stop);
    const flip = signal != null && signal !== pos.side;
    const ban = banned(input.directives, pos.coin);
    if (stopHit || flip || ban) {
      const why = ban ? "veto do operador" : flip ? "sinal virou" : "stop de 1,4 ATR";
      closes.push({
        action: "close",
        coin: pos.coin,
        side: pos.side,
        size: pos.size,
        px: market.mark,
        assetIndex: market.assetIndex,
        szDecimals: market.szDecimals,
        reason: why,
        leverage: Math.max(1, Math.min(LEVERAGE, market.maxLeverage || LEVERAGE)),
      });
      lines.push(`Fechar ${pos.coin}: ${why}.`);
      continue;
    }
    kept.push(asPaper(pos, stop ?? market.mark));
  }

  if (closes.length > 0) {
    return { intents: closes, lines, rememberStops };
  }

  const decision = decide({
    equity: input.equity,
    cash: Math.max(0, input.withdrawable),
    markets: input.markets,
    technicals: input.technicals,
    fundamentals: input.fundamentals,
    directives: input.directives,
    positions: kept,
  });

  const opens = decision.intents
    .filter((intent) => intent.action === "open")
    .map((intent) => {
      const parsed = splitReason(intent.reason);
      const market = byCoin.get(intent.coin);
      let size = intent.size;
      if (input.maxNotional > 0 && intent.px > 0 && size * intent.px > input.maxNotional) {
        size = input.maxNotional / intent.px;
      }
      return {
        ...intent,
        size,
        reason: parsed.text,
        stop: parsed.stop,
        leverage: Math.max(1, Math.min(LEVERAGE, market?.maxLeverage || LEVERAGE)),
      };
    })
    .filter((intent) => intent.size > 0 && intent.px > 0);

  if (opens.length === 0 && decision.lines.length) lines.push(...decision.lines.slice(0, 3));
  return { intents: opens, lines, rememberStops };
}

function asPaper(
  pos: { coin: string; side: Side; size: number; entry: number },
  stop: number,
): PaperPosition {
  return {
    id: 0,
    coin: pos.coin,
    side: pos.side,
    size: pos.size,
    entry: pos.entry,
    stop,
    margin: 0,
    openedAt: 0,
    closedAt: null,
    exit: null,
    pnl: null,
    upl: 0,
  };
}
