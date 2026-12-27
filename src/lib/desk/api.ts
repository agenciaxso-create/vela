import { createServerFn } from "@tanstack/react-start";
import { getSql, type Sql } from "@/lib/db";
import { parseCommand } from "@/lib/market/commands";
import { decide, positionSize, splitReason } from "@/lib/market/decide";
import { fundamentalRead, technicalSnapshot, type Bar } from "@/lib/market/indicators";
import type {
  Account,
  Candle,
  Desk,
  DeskMessage,
  Directive,
  Fundamental,
  LiveEvent,
  LiveIntent,
  LiveAccount,
  MarketRow,
  NewsItem,
  PaperPosition,
  Side,
  Technical,
} from "@/lib/market/types";

const INFO = "https://api.hyperliquid.xyz/info";

type RawMeta = { universe: { name: string; szDecimals: number; maxLeverage: number }[] };
type RawCtx = {
  funding?: string;
  openInterest?: string;
  prevDayPx?: string;
  dayNtlVlm?: string;
  premium?: string;
  oraclePx?: string;
  markPx?: string;
  midPx?: string;
};

async function hl<T>(body: unknown): Promise<T> {
  const res = await fetch(INFO, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid respondeu ${res.status}`);
  return (await res.json()) as T;
}

function num(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

function ms(v: unknown): number {
  return Math.round(num(v));
}

function emptyDesk(warning: string | null): Desk {
  return {
    warning,
    markets: [],
    technicals: {},
    fundamentals: {},
    directives: [],
    messages: [],
    positions: [],
    news: [],
    live: [],
    account: { cash: 10_000, equity: 10_000, realized: 0, openUpl: 0 },
  };
}

async function refreshMarkets(sql: Sql): Promise<void> {
  const data = await hl<[RawMeta, RawCtx[]]>({ type: "metaAndAssetCtxs" });
  const meta = data[0];
  const ctxs = data[1];
  if (!meta?.universe || !ctxs) throw new Error("Resposta de mercado incompleta");
  const rows = meta.universe
    .map((asset, assetIndex) => {
      const ctx = ctxs[assetIndex];
      return {
        coin: asset.name,
        mark: num(ctx?.markPx ?? ctx?.midPx),
        prev: num(ctx?.prevDayPx),
        funding: num(ctx?.funding),
        oi: num(ctx?.openInterest),
        volume: num(ctx?.dayNtlVlm),
        premium: num(ctx?.premium),
        oracle: num(ctx?.oraclePx),
        szDecimals: asset.szDecimals,
        maxLeverage: asset.maxLeverage,
        assetIndex,
      };
    })
    .filter((r) => r.mark > 0 && r.coin && !r.coin.includes(":"))
    .sort((a, b) => b.volume - a.volume)
    .slice(0, 24);

  for (const r of rows) {
    await sql`
      insert into market_prints (
        coin, mark_px, prev_day_px, funding, open_interest, day_ntl_vlm, premium, oracle_px,
        sz_decimals, max_leverage, asset_index
      ) values (
        ${r.coin}, ${r.mark}, ${r.prev}, ${r.funding}, ${r.oi}, ${r.volume}, ${r.premium}, ${r.oracle},
        ${r.szDecimals}, ${r.maxLeverage}, ${r.assetIndex}
      )
    `;
  }
  await sql`delete from market_prints where captured_at < now() - interval '3 days'`;
}

async function fetchCandles(coin: string): Promise<Candle[]> {
  const start = Date.now() - 1000 * 60 * 60 * 200;
  const raw = await hl<
    { t: number; o: string; h: string; l: string; c: string; v: string }[]
  >({
    type: "candleSnapshot",
    req: { coin, interval: "1h", startTime: start },
  });
  if (!Array.isArray(raw)) return [];
  return raw.map((c) => ({
    t: c.t,
    o: num(c.o),
    h: num(c.h),
    l: num(c.l),
    c: num(c.c),
    v: num(c.v),
  }));
}

async function storeRead(sql: Sql, coin: string, bars: Bar[], market: MarketRow): Promise<void> {
  const tech = technicalSnapshot(bars);
  const fund = fundamentalRead({
    funding: market.funding,
    oi: market.oi,
    mark: market.mark,
    volume: market.volume,
    premium: market.premium,
  });
  await sql`
    insert into technical_reads (
      coin, interval, bias, score, rsi, ema20, ema50, macd, macd_signal, atr, last_close, support, resistance, notes
    ) values (
      ${coin}, '1h', ${tech.bias}, ${tech.score}, ${tech.rsi}, ${tech.ema20}, ${tech.ema50},
      ${tech.macd}, ${tech.macdSignal}, ${tech.atr}, ${tech.lastClose}, ${tech.support}, ${tech.resistance}, ${tech.notes}
    )
  `;
  await sql`
    insert into fundamental_reads (
      coin, funding_bps, oi_usd, volume_usd, premium_bps, crowding, score, notes
    ) values (
      ${coin}, ${fund.fundingBps}, ${fund.oiUsd}, ${market.volume}, ${fund.premiumBps},
      ${fund.crowding}, ${fund.score}, ${fund.notes}
    )
  `;
}

async function markEquity(sql: Sql, markets: MarketRow[]): Promise<void> {
  const positions = await sql<{ side: string; size: string; entry_px: string; margin: string; coin: string }>`
    select coin, side, size, entry_px, margin from paper_positions where closed_at is null
  `;
  const account = await sql<{ cash: string }>`select cash from paper_account where id = 1`;
  const cash = num(account[0]?.cash);
  const by = new Map(markets.map((m) => [m.coin, m.mark]));
  let locked = 0;
  let upl = 0;
  for (const p of positions) {
    const margin = num(p.margin);
    const mark = by.get(p.coin) ?? num(p.entry_px);
    const entry = num(p.entry_px);
    const size = num(p.size);
    const diff = p.side === "long" ? (mark - entry) * size : (entry - mark) * size;
    locked += margin;
    upl += diff;
  }
  await sql`update paper_account set equity = ${cash + locked + upl}, updated_at = now() where id = 1`;
}

async function assemble(sql: Sql): Promise<Desk> {
  const marketRows = await sql<Record<string, unknown>>`
    select distinct on (coin)
      coin, mark_px, prev_day_px, funding, open_interest, day_ntl_vlm, premium, oracle_px,
      sz_decimals, max_leverage, asset_index,
      (extract(epoch from captured_at) * 1000)::bigint as captured_at
    from market_prints
    order by coin, captured_at desc
  `;
  const markets: MarketRow[] = marketRows
    .map((r) => {
      const mark = num(r.mark_px);
      const prev = num(r.prev_day_px);
      return {
        coin: String(r.coin),
        mark,
        prev,
        changePct: prev ? ((mark - prev) / prev) * 100 : 0,
        funding: num(r.funding),
        oi: num(r.open_interest),
        volume: num(r.day_ntl_vlm),
        premium: num(r.premium),
        oracle: num(r.oracle_px),
        szDecimals: num(r.sz_decimals),
        maxLeverage: num(r.max_leverage),
        assetIndex: num(r.asset_index),
        capturedAt: ms(r.captured_at),
      };
    })
    .sort((a, b) => b.volume - a.volume);

  await markEquity(sql, markets);

  const techs = await sql<Record<string, unknown>>`
    select distinct on (coin)
      coin, bias, score, rsi, ema20, ema50, macd, macd_signal, atr, last_close, support, resistance, notes,
      (extract(epoch from captured_at) * 1000)::bigint as captured_at
    from technical_reads
    order by coin, captured_at desc
  `;
  const technicals: Record<string, Technical> = {};
  for (const r of techs) {
    const coin = String(r.coin);
    technicals[coin] = {
      coin,
      bias: r.bias === "long" || r.bias === "short" ? r.bias : "flat",
      score: num(r.score),
      rsi: r.rsi == null ? null : num(r.rsi),
      ema20: r.ema20 == null ? null : num(r.ema20),
      ema50: r.ema50 == null ? null : num(r.ema50),
      macd: r.macd == null ? null : num(r.macd),
      macdSignal: r.macd_signal == null ? null : num(r.macd_signal),
      atr: r.atr == null ? null : num(r.atr),
      lastClose: r.last_close == null ? null : num(r.last_close),
      support: r.support == null ? null : num(r.support),
      resistance: r.resistance == null ? null : num(r.resistance),
      notes: String(r.notes ?? ""),
      capturedAt: ms(r.captured_at),
    };
  }

  const funds = await sql<Record<string, unknown>>`
    select distinct on (coin)
      coin, funding_bps, oi_usd, volume_usd, premium_bps, crowding, score, notes,
      (extract(epoch from captured_at) * 1000)::bigint as captured_at
    from fundamental_reads
    order by coin, captured_at desc
  `;
  const fundamentals: Record<string, Fundamental> = {};
  for (const r of funds) {
    const coin = String(r.coin);
    const crowding = r.crowding === "long_crowded" || r.crowding === "short_crowded" ? r.crowding : "balanced";
    fundamentals[coin] = {
      coin,
      fundingBps: num(r.funding_bps),
      oiUsd: num(r.oi_usd),
      volumeUsd: num(r.volume_usd),
      premiumBps: num(r.premium_bps),
      crowding,
      score: num(r.score),
      notes: String(r.notes ?? ""),
      capturedAt: ms(r.captured_at),
    };
  }

  const dirs = await sql<Record<string, unknown>>`
    select id, kind, coin, side, price, trigger_rel, body, active,
      (extract(epoch from created_at) * 1000)::bigint as created_at
    from directives
    order by id desc
    limit 40
  `;
  const directives: Directive[] = dirs.map((r) => ({
    id: num(r.id),
    kind: (["ban", "bias", "level", "note"].includes(String(r.kind)) ? String(r.kind) : "note") as Directive["kind"],
    coin: r.coin == null ? null : String(r.coin),
    side: r.side === "long" || r.side === "short" ? r.side : null,
    price: r.price == null ? null : num(r.price),
    trigger: r.trigger_rel === "above" || r.trigger_rel === "below" ? r.trigger_rel : null,
    body: String(r.body ?? ""),
    active: r.active === true || r.active === "t" || r.active === "true" || r.active === 1,
    createdAt: ms(r.created_at),
  }));

  const msgs = await sql<Record<string, unknown>>`
    select id, role, body, (extract(epoch from created_at) * 1000)::bigint as created_at
    from desk_messages
    order by id desc
    limit 50
  `;
  const messages: DeskMessage[] = msgs
    .map((r) => ({
      id: num(r.id),
      role: (r.role === "operator" ? "operator" : "desk") as DeskMessage["role"],
      body: String(r.body ?? ""),
      createdAt: ms(r.created_at),
    }))
    .reverse();

  const posRows = await sql<Record<string, unknown>>`
    select id, coin, side, size, entry_px, stop_px, margin,
      (extract(epoch from opened_at) * 1000)::bigint as opened_at,
      case when closed_at is null then null else (extract(epoch from closed_at) * 1000)::bigint end as closed_at,
      exit_px, pnl
    from paper_positions
    order by id desc
    limit 30
  `;
  const byMark = new Map(markets.map((m) => [m.coin, m.mark]));
  const positions: PaperPosition[] = posRows.map((r) => {
    const side: Side = r.side === "short" ? "short" : "long";
    const entry = num(r.entry_px);
    const size = num(r.size);
    const mark = byMark.get(String(r.coin)) ?? entry;
    const upl = r.closed_at == null ? (side === "long" ? (mark - entry) * size : (entry - mark) * size) : 0;
    return {
      id: num(r.id),
      coin: String(r.coin),
      side,
      size,
      entry,
      stop: num(r.stop_px),
      margin: num(r.margin),
      openedAt: ms(r.opened_at),
      closedAt: r.closed_at == null ? null : ms(r.closed_at),
      exit: r.exit_px == null ? null : num(r.exit_px),
      pnl: r.pnl == null ? null : num(r.pnl),
      upl,
    };
  });

  const newsRows = await sql<Record<string, unknown>>`
    select id, headline, summary, coin, heat, source_url,
      (extract(epoch from captured_at) * 1000)::bigint as captured_at
    from news_items
    order by id desc
    limit 8
  `;
  const news: NewsItem[] = newsRows.map((r) => ({
    id: num(r.id),
    headline: String(r.headline ?? ""),
    summary: String(r.summary ?? ""),
    coin: r.coin == null ? null : String(r.coin),
    heat: num(r.heat),
    url: r.source_url == null ? null : String(r.source_url),
    capturedAt: ms(r.captured_at),
  }));

  const liveRows = await sql<Record<string, unknown>>`
    select id, address, coin, side, size, px, status, detail,
      (extract(epoch from created_at) * 1000)::bigint as created_at
    from live_events
    order by id desc
    limit 12
  `;
  const live: LiveEvent[] = liveRows.map((r) => ({
    id: num(r.id),
    address: String(r.address ?? ""),
    coin: String(r.coin ?? ""),
    side: r.side === "short" ? "short" : "long",
    size: num(r.size),
    px: num(r.px),
    status: String(r.status ?? ""),
    detail: String(r.detail ?? ""),
    createdAt: ms(r.created_at),
  }));

  const acct = await sql<{ cash: string; equity: string }>`select cash, equity from paper_account where id = 1`;
  const realizedRow = await sql<{ realized: string }>`
    select coalesce(sum(pnl), 0) as realized from paper_positions where closed_at is not null
  `;
  const openUpl = positions.filter((p) => p.closedAt == null).reduce((s, p) => s + p.upl, 0);
  const account: Account = {
    cash: num(acct[0]?.cash ?? 10_000),
    equity: num(acct[0]?.equity ?? 10_000),
    realized: num(realizedRow[0]?.realized),
    openUpl,
  };

  return {
    warning: null,
    markets,
    technicals,
    fundamentals,
    directives,
    messages,
    positions,
    news,
    live,
    account,
  };
}

async function applyIntent(sql: Sql, intent: LiveIntent, markets: MarketRow[]): Promise<string> {
  const parsed = splitReason(intent.reason);
  const market = markets.find((m) => m.coin === intent.coin);
  const px = market?.mark ?? intent.px;
  if (intent.action === "close") {
    const open = await sql<Record<string, unknown>>`
      select id, side, size, entry_px, margin from paper_positions
      where coin = ${intent.coin} and closed_at is null
      order by id desc
      limit 1
    `;
    const row = open[0];
    if (!row) return `${intent.coin} não tinha posição aberta.`;
    const side: Side = row.side === "short" ? "short" : "long";
    const entry = num(row.entry_px);
    const size = num(row.size);
    const margin = num(row.margin);
    const pnl = side === "long" ? (px - entry) * size : (entry - px) * size;
    await sql`
      update paper_positions
      set closed_at = now(), exit_px = ${px}, pnl = ${pnl}
      where id = ${num(row.id)} and closed_at is null
    `;
    await sql`update paper_account set cash = cash + ${margin + pnl}, updated_at = now() where id = 1`;
    await sql`
      insert into paper_fills (coin, side, size, px, reason)
      values (${intent.coin}, ${side}, ${size}, ${px}, ${`fecho: ${parsed.text}`})
    `;
    return `Fechei ${side === "long" ? "compra" : "venda"} ${intent.coin} @ ${px}. PnL ${pnl.toFixed(2)}. ${parsed.text}`;
  }

  const existing = await sql<{ id: number }>`
    select id from paper_positions where coin = ${intent.coin} and closed_at is null limit 1
  `;
  if (existing.length) return `${intent.coin} já tem posição. Feche antes de inverter.`;

  const tech = await sql<{ atr: string | null }>`
    select atr from technical_reads where coin = ${intent.coin} order by captured_at desc limit 1
  `;
  const acct = await sql<{ cash: string; equity: string }>`select cash, equity from paper_account where id = 1`;
  let margin = parsed.margin;
  let stop = parsed.stop;
  let size = intent.size;
  if (margin == null || stop == null || !(size > 0)) {
    const sized = positionSize({
      equity: num(acct[0]?.equity),
      cash: num(acct[0]?.cash),
      px,
      atr: tech[0]?.atr == null ? null : num(tech[0]?.atr),
      szDecimals: market?.szDecimals ?? 4,
    });
    if (!sized) return `Sem caixa para abrir ${intent.coin}.`;
    margin = sized.margin;
    stop = intent.side === "long" ? px - sized.stopDist : px + sized.stopDist;
    size = sized.size;
  }
  if (margin > num(acct[0]?.cash)) return `Caixa insuficiente para ${intent.coin}.`;
  await sql`
    insert into paper_positions (coin, side, size, entry_px, stop_px, margin)
    values (${intent.coin}, ${intent.side}, ${size}, ${px}, ${stop}, ${margin})
  `;
  await sql`update paper_account set cash = cash - ${margin}, updated_at = now() where id = 1`;
  await sql`
    insert into paper_fills (coin, side, size, px, reason)
    values (${intent.coin}, ${intent.side}, ${size}, ${px}, ${parsed.text})
  `;
  return `Abri ${intent.side === "long" ? "compra" : "venda"} ${intent.coin} tamanho ${size} @ ${px}, stop ${stop?.toFixed(4)}. ${parsed.text}`;
}

function outputText(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const output = (body as { output?: unknown }).output;
  if (!Array.isArray(output)) return "";
  const chunks: string[] = [];
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part && typeof part === "object" && (part as { type?: string }).type === "output_text") {
        const text = (part as { text?: string }).text;
        if (text) chunks.push(text);
      }
    }
  }
  return chunks.join("\n").trim();
}

async function grok(input: string, tools: boolean): Promise<string> {
  const apiKey = process.env.XAI_API_KEY;
  if (!apiKey) return "";
  const payload: Record<string, unknown> = {
    model: "grok-4.5",
    input,
    max_output_tokens: tools ? 900 : 500,
    temperature: 0.3,
    reasoning: { effort: "low" },
  };
  if (tools) payload.tools = [{ type: "x_search" }];
  const res = await fetch("https://api.x.ai/v1/responses", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(tools ? 55_000 : 25_000),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Grok ${res.status}: ${detail.slice(0, 180)}`);
  }
  return outputText(await res.json());
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
}

async function loadInternal(): Promise<Desk> {
  const sql = await getSql();
  try {
    const existing = await sql<{ n: number }>`select count(*)::int as n from market_prints`;
    if (num(existing[0]?.n) === 0) await refreshMarkets(sql);
  } catch (error) {
    const desk = await assemble(sql).catch(() => emptyDesk(null));
    desk.warning = error instanceof Error ? error.message : "Falha ao ler a Hyperliquid";
    return desk;
  }
  const desk = await assemble(sql);
  if (Object.keys(desk.technicals).length === 0) {
    const coin = desk.markets.find((m) => m.coin === "BTC") ?? desk.markets[0];
    if (coin) {
      try {
        const candles = await fetchCandles(coin.coin);
        await storeRead(sql, coin.coin, candles, coin);
        return assemble(sql);
      } catch {
        return desk;
      }
    }
  }
  return desk;
}

export const loadDesk = createServerFn({ method: "GET" }).handler(async () => loadInternal());

export const syncMarkets = createServerFn({ method: "POST" }).handler(async () => {
  const sql = await getSql();
  try {
    await refreshMarkets(sql);
    return await assemble(sql);
  } catch (error) {
    const desk = await assemble(sql).catch(() => emptyDesk(null));
    desk.warning = error instanceof Error ? error.message : "Falha ao sincronizar";
    return desk;
  }
});

export const readCoin = createServerFn({ method: "POST" })
  .validator((input: { coin?: string }) => {
    const coin = String(input?.coin ?? "").trim();
    if (!/^[A-Za-z0-9]{1,15}$/.test(coin)) throw new Error("Ativo inválido");
    return { coin };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    const markets = (await assemble(sql)).markets;
    const market = markets.find((m) => m.coin.toLowerCase() === data.coin.toLowerCase());
    if (!market) throw new Error("Ativo fora da lista. Sincronize a mesa.");
    const candles = await fetchCandles(market.coin);
    await storeRead(sql, market.coin, candles, market);
    const desk = await assemble(sql);
    return { desk, candles };
  });

export const runEngine = createServerFn({ method: "POST" })
  .validator((input: { focus?: string } | undefined) => ({
    focus: input?.focus && /^[A-Za-z0-9]{1,15}$/.test(input.focus) ? input.focus : "",
  }))
  .handler(async ({ data }) => {
    const sql = await getSql();
    const gate = await sql<{ last: string | null }>`
      select (extract(epoch from last_engine_at) * 1000)::bigint as last from desk_runs where id = 1
    `;
    const last = gate[0]?.last == null ? 0 : num(gate[0].last);
    if (last && Date.now() - last < 20_000) {
      const desk = await assemble(sql);
      return { desk, intents: [] as LiveIntent[], note: "Motor em pausa curta para não martelar a Hyperliquid." };
    }
    await refreshMarkets(sql);
    let desk = await assemble(sql);
    const focus = desk.markets.find((m) => m.coin.toLowerCase() === data.focus.toLowerCase());
    const targets = desk.markets.slice(0, 6);
    if (focus && !targets.some((m) => m.coin === focus.coin)) targets.unshift(focus);
    for (const market of targets.slice(0, 7)) {
      try {
        const candles = await fetchCandles(market.coin);
        await storeRead(sql, market.coin, candles, market);
      } catch {
        // one coin failing should not blank the desk
      }
    }
    await sql`delete from technical_reads where captured_at < now() - interval '21 days'`;
    await sql`delete from fundamental_reads where captured_at < now() - interval '21 days'`;
    desk = await assemble(sql);
    const decision = decide({
      equity: desk.account.equity,
      cash: desk.account.cash,
      markets: desk.markets,
      technicals: desk.technicals,
      fundamentals: desk.fundamentals,
      positions: desk.positions,
      directives: desk.directives,
    });
    const publicIntents: LiveIntent[] = [];
    const lines: string[] = [];
    for (const intent of decision.intents) {
      const line = await applyIntent(sql, intent, desk.markets);
      lines.push(line);
      const parsed = splitReason(intent.reason);
      publicIntents.push({ ...intent, reason: parsed.text });
    }
    if (lines.length === 0 && decision.lines.length) lines.push(decision.lines.slice(0, 4).join(" "));
    if (lines.length) {
      await sql`insert into desk_messages (role, body) values ('desk', ${clip(lines.join("\n"), 1200)})`;
    }
    await sql`update desk_runs set last_engine_at = now() where id = 1`;
    desk = await assemble(sql);
    const note = lines.length ? lines.join(" ") : `Varri ${targets.length} ativos. Nenhuma ordem nova.`;
    return { desk, intents: publicIntents, note };
  });

function contextBlock(desk: Desk): string {
  const markets = desk.markets
    .slice(0, 8)
    .map((m) => `${m.coin} ${m.mark} (${m.changePct.toFixed(2)}%) fund ${(m.funding * 10000).toFixed(2)}bps vol ${Math.round(m.volume)}`)
    .join("\n");
  const dirs = desk.directives
    .filter((d) => d.active)
    .slice(0, 8)
    .map((d) => `${d.kind} ${d.coin ?? ""} ${d.body}`)
    .join("\n");
  return `Mercados:\n${markets}\nDiretrizes:\n${dirs || "nenhuma"}\nCaixa simulado ${desk.account.cash.toFixed(0)} equity ${desk.account.equity.toFixed(0)}`;
}

export const postCommand = createServerFn({ method: "POST" })
  .validator((input: { text?: string }) => {
    const text = String(input?.text ?? "").trim();
    if (!text || text.length > 800) throw new Error("Mensagem vazia ou longa demais");
    if (/0x[a-fA-F0-9]{64}/.test(text)) throw new Error("Não envie chave privada no chat");
    return { text };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    let desk = await assemble(sql);
    if (desk.markets.length === 0) {
      await refreshMarkets(sql);
      desk = await assemble(sql);
    }
    await sql`insert into desk_messages (role, body) values ('operator', ${data.text})`;
    const universe = desk.markets.map((m) => m.coin);
    const parsed = parseCommand(data.text, universe);
    const replies: string[] = [];

    if (parsed.kind === "ban") {
      await sql`
        insert into directives (kind, coin, body) values ('ban', ${parsed.coin}, ${`Não operar ${parsed.coin}.`})
      `;
      replies.push(`Veto registrado: o motor não abre ${parsed.coin}.`);
    } else if (parsed.kind === "release") {
      await sql`
        update directives set active = false
        where active = true and kind = 'ban' and coin = ${parsed.coin}
      `;
      replies.push(`${parsed.coin} liberado para novas entradas.`);
    } else if (parsed.kind === "bias") {
      await sql`
        update directives set active = false
        where active = true and kind = 'bias' and coin = ${parsed.coin}
      `;
      await sql`
        insert into directives (kind, coin, side, body)
        values ('bias', ${parsed.coin}, ${parsed.side}, ${`Viés ${parsed.side} em ${parsed.coin}.`})
      `;
      replies.push(`Viés ${parsed.side === "long" ? "de compra" : "de venda"} em ${parsed.coin}. O motor respeita isso nas próximas varreduras.`);
    } else if (parsed.kind === "level") {
      await sql`
        insert into directives (kind, coin, side, price, trigger_rel, body)
        values ('level', ${parsed.coin}, ${parsed.side}, ${parsed.price}, ${parsed.trigger}, ${parsed.body})
      `;
      replies.push(`Nível armado. ${parsed.body}`);
    } else if (parsed.kind === "note") {
      await sql`
        insert into directives (kind, coin, body) values ('note', ${parsed.coin}, ${parsed.body})
      `;
      replies.push("Ponto cego anotado. Entra no contexto da mesa, mas não vira ordem sozinho — o motor não finge medir o que não vê.");
    } else if (parsed.kind === "close") {
      const line = await applyIntent(
        sql,
        {
          action: "close",
          coin: parsed.coin,
          side: "long",
          size: 0,
          px: 0,
          assetIndex: 0,
          szDecimals: 4,
          reason: "fecho pedido no chat",
        },
        desk.markets,
      );
      replies.push(line);
    } else if (parsed.kind === "order") {
      const banned = desk.directives.some((d) => d.active && d.kind === "ban" && d.coin === parsed.coin);
      if (banned) replies.push(`${parsed.coin} está vetado. Libere antes de operar.`);
      else {
        const line = await applyIntent(
          sql,
          {
            action: "open",
            coin: parsed.coin,
            side: parsed.side,
            size: 0,
            px: 0,
            assetIndex: 0,
            szDecimals: 4,
            reason: "ordem do operador no chat",
          },
          desk.markets,
        );
        replies.push(line);
      }
    } else if (parsed.kind === "explain") {
      const tech = desk.technicals[parsed.coin];
      const fund = desk.fundamentals[parsed.coin];
      const m = desk.markets.find((x) => x.coin === parsed.coin);
      if (!tech || !m) {
        replies.push(`Ainda não li ${parsed.coin} em 1h. Use “Ler este mercado” e pergunte de novo.`);
      } else {
        replies.push(
          [
            tech.notes,
            fund?.notes ?? "Sem leitura de funding.",
            m ? `Marca ${m.mark}, variação 24h ${m.changePct.toFixed(2)}%.` : "",
            "Fora do cálculo: livro, opções, fluxo on-chain, calendário macro e mapa de liquidações. Se algum desses importa, anote como ponto cego.",
          ]
            .filter(Boolean)
            .join(" "),
        );
      }
    } else {
      try {
        desk = await assemble(sql);
        const answer = await grok(
          `Você é o analista da mesa VELA. Português, no máximo 140 palavras, sem recomendação genérica e sem inventar preço.\nSe o dado não está no contexto, diga que não foi visto.\n${contextBlock(desk)}\nOperador: ${parsed.body}`,
          false,
        );
        replies.push(answer || "Grok não devolveu texto. A mesa segue com os números locais.");
      } catch (error) {
        replies.push(error instanceof Error ? error.message : "Falha ao consultar o analista.");
      }
    }

    await sql`insert into desk_messages (role, body) values ('desk', ${clip(replies.join("\n"), 1500)})`;
    return assemble(sql);
  });

export const refreshNews = createServerFn({ method: "POST" })
  .validator((input: { force?: boolean } | undefined) => ({ force: Boolean(input?.force) }))
  .handler(async ({ data }) => {
    const sql = await getSql();
    const gate = await sql<{ last: string | null }>`
      select (extract(epoch from last_news_at) * 1000)::bigint as last from desk_runs where id = 1
    `;
    const last = gate[0]?.last == null ? 0 : num(gate[0].last);
    const age = last ? Date.now() - last : Number.POSITIVE_INFINITY;
    if (age < (data.force ? 90_000 : 8 * 60_000)) {
      const desk = await assemble(sql);
      desk.warning = data.force
        ? "Busca no X acabou de rodar. Espere um pouco para não repetir."
        : "Leitura recente do X reaproveitada.";
      return desk;
    }
    const deskNow = await assemble(sql);
    const coins = deskNow.markets.slice(0, 6).map((m) => m.coin).join(", ");
    let text = "";
    try {
      text = await grok(
        `Busque no X os assuntos de cripto mais comentados nas últimas 24 horas. Moedas em foco na mesa: ${coins}. Devolva somente JSON válido, sem markdown, no formato {"items":[{"headline":"","summary":"","coin":null,"heat":0,"url":null}]}. No máximo 6 itens. headline e summary em português. heat inteiro 0-100. url só se for um link exato, senão null. Não invente citação.`,
        true,
      );
    } catch (error) {
      const desk = await assemble(sql);
      desk.warning = error instanceof Error ? error.message : "Falha na busca do X";
      return desk;
    }
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    type Item = { headline?: string; summary?: string; coin?: string | null; heat?: number; url?: string | null };
    let items: Item[] = [];
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(text.slice(start, end + 1)) as { items?: Item[] };
        items = Array.isArray(parsed.items) ? parsed.items : [];
      } catch {
        items = [];
      }
    }
    if (items.length === 0 && text) {
      items = [{ headline: "Leitura do X", summary: text, heat: 40, coin: null, url: null }];
    }
    for (const item of items.slice(0, 6)) {
      const headline = clip(String(item.headline ?? "Assunto no X"), 140);
      const summary = clip(String(item.summary ?? ""), 400);
      if (!summary) continue;
      const coinRaw = item.coin ? String(item.coin).toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
      const coin = deskNow.markets.find((m) => m.coin.toUpperCase() === coinRaw)?.coin ?? null;
      const heat = Math.max(0, Math.min(100, Math.round(num(item.heat))));
      const url = typeof item.url === "string" && /^https:\/\//.test(item.url) ? item.url.slice(0, 300) : null;
      await sql`
        insert into news_items (headline, summary, coin, heat, source_url)
        values (${headline}, ${summary}, ${coin}, ${heat}, ${url})
      `;
    }
    await sql`update desk_runs set last_news_at = now() where id = 1`;
    return assemble(sql);
  });

export const setDirective = createServerFn({ method: "POST" })
  .validator((input: { id?: number; active?: boolean }) => {
    const id = Number(input?.id);
    if (!Number.isInteger(id) || id <= 0) throw new Error("Diretriz inválida");
    return { id, active: Boolean(input?.active) };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    await sql`update directives set active = ${data.active} where id = ${data.id}`;
    return assemble(sql);
  });

export const recordLive = createServerFn({ method: "POST" })
  .validator((input: {
    address?: string;
    coin?: string;
    side?: string;
    size?: number;
    px?: number;
    status?: string;
    detail?: string;
  }) => {
    const address = String(input.address ?? "");
    const coin = String(input.coin ?? "");
    const side = input.side === "short" ? "short" : "long";
    const size = Number(input.size);
    const px = Number(input.px);
    const status = clip(String(input.status ?? "enviado"), 40);
    const detail = clip(String(input.detail ?? ""), 400);
    const blob = `${address} ${detail}`;
    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) throw new Error("Endereço inválido");
    if (!/^[A-Za-z0-9]{1,15}$/.test(coin)) throw new Error("Ativo inválido");
    if (!(size > 0) || !(px > 0)) throw new Error("Tamanho inválido");
    if (/0x[a-fA-F0-9]{64}/.test(blob)) throw new Error("Payload recusado");
    return { address, coin, side: side as Side, size, px, status, detail };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    await sql`
      insert into live_events (address, coin, side, size, px, status, detail)
      values (${data.address}, ${data.coin}, ${data.side}, ${data.size}, ${data.px}, ${data.status}, ${data.detail})
    `;
    return assemble(sql);
  });

export const clearinghouse = createServerFn({ method: "POST" })
  .validator((input: { address?: string; testnet?: boolean }) => {
    const address = String(input.address ?? "");
    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) throw new Error("Endereço inválido");
    return { address, testnet: Boolean(input.testnet) };
  })
  .handler(async ({ data }) => {
    const base = data.testnet ? "https://api.hyperliquid-testnet.xyz" : "https://api.hyperliquid.xyz";
    const res = await fetch(`${base}/info`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "clearinghouseState", user: data.address }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) throw new Error(`Conta Hyperliquid ${res.status}`);
    const body = (await res.json()) as {
      marginSummary?: { accountValue?: string };
      assetPositions?: { position?: { coin?: string; szi?: string; entryPx?: string; unrealizedPnl?: string } }[];
    };
    const positions = (body.assetPositions ?? [])
      .map((row) => row.position)
      .filter((p) => p && num(p.szi) !== 0)
      .slice(0, 8)
      .map((p) => ({
        coin: String(p?.coin ?? ""),
        size: num(p?.szi),
        entry: num(p?.entryPx),
        upl: num(p?.unrealizedPnl),
      }));
    return {
      accountValue: num(body.marginSummary?.accountValue),
      positions,
    };
  });

type HlRole =
  | { role?: "missing" | "user" | "vault" }
  | { role?: "agent"; data?: { user?: string } }
  | { role?: "subAccount"; data?: { master?: string } };

type HlAgent = { address?: string; name?: string; validUntil?: number | null };

async function postInfo<T>(testnet: boolean, body: unknown): Promise<T> {
  const url = testnet ? "https://api.hyperliquid-testnet.xyz/info" : INFO;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid respondeu ${res.status}`);
  return (await res.json()) as T;
}

export const linkAccount = createServerFn({ method: "POST" })
  .validator((input: { address?: string; testnet?: boolean }) => {
    const address = String(input?.address ?? "");
    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) throw new Error("Endereço inválido");
    return { address, testnet: Boolean(input?.testnet) };
  })
  .handler(async ({ data }): Promise<LiveAccount | { ok: false; message: string }> => {
    const role = await postInfo<HlRole>(data.testnet, { type: "userRole", user: data.address });
    const tag = role?.role;
    if (tag === "missing") {
      return {
        ok: false,
        message: data.testnet
          ? "Esse agente não está autorizado na testnet. Confira More → API, ou desmarque testnet se a conta for real."
          : "Esse agente não está autorizado na mainnet. Em More → API, o endereço derivado desta chave precisa aparecer como autorizado.",
      };
    }
    if (tag === "vault") {
      return { ok: false, message: "Essa chave é de um cofre. Use um agente de API da sua conta." };
    }
    let master = data.address;
    let kind: "agent" | "user" = "user";
    if (tag === "agent") {
      const user = "data" in role ? String(role.data?.user ?? "") : "";
      if (!/^0x[a-fA-F0-9]{40}$/.test(user)) {
        return { ok: false, message: "A Hyperliquid não devolveu a conta deste agente." };
      }
      master = user;
      kind = "agent";
    } else if (tag === "subAccount") {
      master = data.address;
      kind = "user";
    } else if (tag !== "user") {
      return { ok: false, message: "Não reconheci o papel dessa chave na Hyperliquid." };
    }

    let agentName: string | null = null;
    let expiresAt: number | null = null;
    if (kind === "agent") {
      try {
        const agents = await postInfo<HlAgent[]>(data.testnet, { type: "extraAgents", user: master });
        const mine = (Array.isArray(agents) ? agents : []).find(
          (row) => String(row.address ?? "").toLowerCase() === data.address.toLowerCase(),
        );
        if (mine) {
          agentName = mine.name ? String(mine.name).slice(0, 32) : null;
          const until = mine.validUntil == null ? null : Number(mine.validUntil);
          expiresAt = until == null || !Number.isFinite(until) || until <= 0 ? null : until < 1e12 ? until * 1000 : until;
          if (expiresAt != null && expiresAt < Date.now()) {
            return { ok: false, message: "Este agente expirou. Crie outro em Hyperliquid → API." };
          }
        }
      } catch {
        // a lista extra é só contexto; o papel "agent" já liga a conta
      }
    }

    const body = await postInfo<{
      marginSummary?: { accountValue?: string };
      withdrawable?: string;
      assetPositions?: { position?: { coin?: string; szi?: string; entryPx?: string; unrealizedPnl?: string } }[];
    }>(data.testnet, { type: "clearinghouseState", user: master });

    const positions = (body.assetPositions ?? [])
      .map((row) => row.position)
      .filter((p) => p && num(p.szi) !== 0)
      .slice(0, 12)
      .map((p) => {
        const size = num(p?.szi);
        return {
          coin: String(p?.coin ?? ""),
          side: size < 0 ? ("short" as const) : ("long" as const),
          size: Math.abs(size),
          entry: num(p?.entryPx),
          upl: num(p?.unrealizedPnl),
        };
      });

    const warning =
      kind === "user"
        ? "Esta é a chave da conta, não de um agente. Ela pode sacar. Prefira criar um agente em Hyperliquid → API: ele só opera."
        : null;

    return {
      ok: true,
      kind,
      agent: data.address,
      master,
      agentName,
      expiresAt,
      equity: num(body.marginSummary?.accountValue),
      withdrawable: num(body.withdrawable),
      positions,
      warning,
    };
  });
