/** Hyperliquid perp price: up to 5 significant figures and at most 6 - szDecimals decimals. */
export function roundPx(px: number, szDecimals: number): string {
  if (!(px > 0) || !Number.isFinite(px)) return "0";
  const maxDp = Math.max(0, 6 - szDecimals);
  const sigDp = Math.max(0, 5 - Math.floor(Math.log10(px)) - 1);
  const dp = Math.min(maxDp, sigDp);
  const f = 10 ** dp;
  const rounded = Math.round(px * f) / f;
  return rounded.toFixed(dp);
}

export function roundSz(sz: number, szDecimals: number): string {
  if (!(sz > 0) || !Number.isFinite(sz)) return "0";
  const dp = Math.max(0, szDecimals);
  const f = 10 ** dp;
  const rounded = Math.floor(sz * f) / f;
  return rounded.toFixed(dp);
}

export function formatPx(n: number): string {
  if (!Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  const digits = abs >= 1000 ? 1 : abs >= 100 ? 2 : abs >= 1 ? 3 : 5;
  return n.toLocaleString("pt-BR", { maximumFractionDigits: digits });
}

export function formatUsd(n: number): string {
  if (!Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1_000_000_000) return `${sign}${(abs / 1_000_000_000).toFixed(2)} bi`;
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)} mi`;
  return n.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatPct(n: number): string {
  if (!Number.isFinite(n)) return "—";
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(2)}%`;
}
