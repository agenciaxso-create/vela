import { useMemo } from "react";
import { Area, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { emaSeries } from "@/lib/market/indicators";
import { formatPx } from "@/lib/market/round";
import type { Candle } from "@/lib/market/types";

export function PriceChart({ candles }: { candles: Candle[] }) {
  const data = useMemo(() => {
    const closes = candles.map((c) => c.c);
    const ema = emaSeries(closes, 20);
    return candles.map((c, i) => ({
      t: c.t,
      c: c.c,
      ema: ema[i],
    }));
  }, [candles]);

  if (data.length < 2) {
    return (
      <div className="flex h-56 items-center justify-center text-sm text-muted">
        Sem candles de 1h ainda.
      </div>
    );
  }

  return (
    <div className="h-56 w-full min-w-0">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
          <XAxis dataKey="t" hide />
          <YAxis
            domain={["auto", "auto"]}
            orientation="right"
            tickFormatter={(v: number) => formatPx(v)}
            tick={{ fill: "var(--color-faint)", fontSize: 11 }}
            axisLine={false}
            tickLine={false}
            width={64}
          />
          <Tooltip
            contentStyle={{
              background: "var(--color-surface)",
              border: "1px solid var(--color-line)",
              borderRadius: 8,
              color: "var(--color-fg)",
              fontSize: 12,
            }}
            labelFormatter={() => "1h"}
            formatter={(value, name) => [formatPx(Number(value ?? 0)), name === "ema" ? "EMA 20" : "Fechamento"]}
          />
          <Area dataKey="c" stroke="var(--color-accent)" fill="var(--color-surface-2)" strokeWidth={1.5} />
          <Line dataKey="ema" stroke="var(--color-muted)" dot={false} strokeWidth={1.25} connectNulls />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}
