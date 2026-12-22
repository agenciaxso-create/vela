import type { Bias, Crowding } from "@/lib/market/types";

export type Bar = { h: number; l: number; c: number };

export function emaSeries(values: number[], period: number): Array<number | null> {
  const out: Array<number | null> = [];
  if (period < 1 || values.length < period) {
    return values.map(() => null);
  }
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i += 1) sum += values[i] ?? 0;
  let prev = sum / period;
  for (let i = 0; i < values.length; i += 1) {
    if (i < period - 1) {
      out.push(null);
      continue;
    }
    if (i === period - 1) {
      out.push(prev);
      continue;
    }
    const v = values[i] ?? prev;
    prev = v * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

function lastNum(series: Array<number | null>): number | null {
  for (let i = series.length - 1; i >= 0; i -= 1) {
    const v = series[i];
    if (v != null && Number.isFinite(v)) return v;
  }
  return null;
}

export function rsiLast(closes: number[], period = 14): number | null {
  if (closes.length <= period) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i += 1) {
    const d = (closes[i] ?? 0) - (closes[i - 1] ?? 0);
    if (d >= 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  for (let i = period + 1; i < closes.length; i += 1) {
    const d = (closes[i] ?? 0) - (closes[i - 1] ?? 0);
    avgGain = (avgGain * (period - 1) + Math.max(d, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-d, 0)) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

export function atrLast(bars: Bar[], period = 14): number | null {
  if (bars.length <= period) return null;
  const trs: number[] = [];
  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i];
    if (!bar) continue;
    if (i === 0) {
      trs.push(bar.h - bar.l);
      continue;
    }
    const prev = bars[i - 1]?.c ?? bar.c;
    trs.push(Math.max(bar.h - bar.l, Math.abs(bar.h - prev), Math.abs(bar.l - prev)));
  }
  let atr = 0;
  for (let i = 0; i < period; i += 1) atr += trs[i] ?? 0;
  atr /= period;
  for (let i = period; i < trs.length; i += 1) {
    atr = (atr * (period - 1) + (trs[i] ?? 0)) / period;
  }
  return atr;
}

export type Snapshot = {
  bias: Bias;
  score: number;
  rsi: number | null;
  ema20: number | null;
  ema50: number | null;
  macd: number | null;
  macdSignal: number | null;
  atr: number | null;
  lastClose: number | null;
  support: number | null;
  resistance: number | null;
  notes: string;
};

export function technicalSnapshot(bars: Bar[]): Snapshot {
  const closes = bars.map((b) => b.c);
  const lastClose = closes.length ? (closes[closes.length - 1] ?? null) : null;
  if (bars.length < 40 || lastClose == null) {
    return {
      bias: "flat",
      score: 0,
      rsi: null,
      ema20: null,
      ema50: null,
      macd: null,
      macdSignal: null,
      atr: null,
      lastClose,
      support: null,
      resistance: null,
      notes: "Histórico de 1h curto demais para uma leitura estável.",
    };
  }

  const ema20s = emaSeries(closes, 20);
  const ema50s = emaSeries(closes, 50);
  const ema20 = lastNum(ema20s);
  const ema50 = lastNum(ema50s);
  const ema12 = emaSeries(closes, 12);
  const ema26 = emaSeries(closes, 26);
  const macdSeries: number[] = [];
  for (let i = 0; i < closes.length; i += 1) {
    const a = ema12[i];
    const b = ema26[i];
    if (a == null || b == null) continue;
    macdSeries.push(a - b);
  }
  const macdSigSeries = emaSeries(macdSeries, 9);
  const macd = macdSeries.length ? (macdSeries[macdSeries.length - 1] ?? null) : null;
  const macdSignal = lastNum(macdSigSeries);
  const rsi = rsiLast(closes, 14);
  const atr = atrLast(bars, 14);

  const window = bars.slice(-24, -2);
  const support = window.length ? Math.min(...window.map((b) => b.l)) : null;
  const resistance = window.length ? Math.max(...window.map((b) => b.h)) : null;

  let score = 0;
  if (ema20 != null && ema50 != null) score += ema20 > ema50 ? 1 : -1;
  if (macd != null && macdSignal != null) score += macd > macdSignal ? 1 : -1;
  if (rsi != null && rsi >= 55 && rsi <= 72) score += 1;
  if (rsi != null && rsi <= 45 && rsi >= 28) score -= 1;
  if (ema20 != null && ema50 != null && lastClose > ema20 && ema20 > ema50) score += 1;
  if (ema20 != null && ema50 != null && lastClose < ema20 && ema20 < ema50) score -= 1;

  const bias: Bias = score >= 2 ? "long" : score <= -2 ? "short" : "flat";
  const dir =
    bias === "long" ? "compra" : bias === "short" ? "venda" : "neutro";
  const rsiTxt = rsi == null ? "RSI indisponível" : `RSI ${rsi.toFixed(0)}`;
  const notes = `Viés ${dir} (${score > 0 ? "+" : ""}${score}). ${rsiTxt}. EMA20 ${ema20 == null ? "—" : ema20.toFixed(4)} / EMA50 ${ema50 == null ? "—" : ema50.toFixed(4)}.`;

  return {
    bias,
    score,
    rsi,
    ema20,
    ema50,
    macd,
    macdSignal,
    atr,
    lastClose,
    support,
    resistance,
    notes,
  };
}

export function fundamentalRead(input: {
  funding: number;
  oi: number;
  mark: number;
  volume: number;
  premium: number;
}): { crowding: Crowding; score: number; fundingBps: number; premiumBps: number; oiUsd: number; notes: string } {
  const fundingBps = input.funding * 10_000;
  const premiumBps = input.premium * 10_000;
  const oiUsd = input.oi * input.mark;
  let crowding: Crowding = "balanced";
  if (fundingBps > 1.5 || (fundingBps > 0.4 && premiumBps > 8)) crowding = "long_crowded";
  else if (fundingBps < -1.5 || (fundingBps < -0.4 && premiumBps < -8)) crowding = "short_crowded";

  let score = 55;
  if (crowding === "balanced") score += 10;
  if (Math.abs(fundingBps) > 8) score -= 20;
  else if (Math.abs(fundingBps) > 3) score -= 8;
  if (input.volume > 50_000_000) score += 8;
  score = Math.max(0, Math.min(100, score));

  const crowdTxt =
    crowding === "long_crowded"
      ? "comprados pagando funding — risco de desmonte"
      : crowding === "short_crowded"
        ? "vendidos pagando funding — risco de squeeze"
        : "funding sem aglomeração clara";
  const notes = `${crowdTxt}. Funding ${fundingBps.toFixed(2)} bps/h, prêmio ${premiumBps.toFixed(1)} bps, OI ~${Math.round(oiUsd).toLocaleString("en-US")} USD.`;
  return { crowding, score, fundingBps, premiumBps, oiUsd, notes };
}
