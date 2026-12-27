import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { clsx } from "clsx";
import {
  linkAccount,
  postCommand,
  readCoin,
  recordLive,
  refreshNews,
  runEngine,
  setDirective,
  syncMarkets,
} from "@/lib/desk/api";
import { planAccount } from "@/lib/market/decide";
import { normalizeAgentKey } from "@/lib/hl/key";
import { formatPct, formatPx, formatUsd } from "@/lib/market/round";
import type { Candle, Desk, LiveAccount, LiveBookPosition, LiveIntent, Side } from "@/lib/market/types";

const BLIND = [
  "anote ponto cego: imbalance do livro",
  "anote ponto cego: skew de opções",
  "anote ponto cego: fluxo on-chain",
  "anote ponto cego: calendário macro",
  "anote ponto cego: mapa de liquidações",
];

type Tab = "mercado" | "leitura" | "chat";
type ChartCmp = (props: { candles: Candle[] }) => ReactNode;

function preferNewer(prev: Desk, next: Desk): Desk {
  const prevLast = prev.messages[prev.messages.length - 1]?.id ?? 0;
  const nextLast = next.messages[next.messages.length - 1]?.id ?? 0;
  return nextLast >= prevLast ? next : { ...next, messages: prev.messages };
}

function tone(n: number): string {
  if (n > 0.02) return "text-up";
  if (n < -0.02) return "text-down";
  return "text-muted";
}

function biasLabel(bias: string | undefined): string {
  if (bias === "long") return "Compra";
  if (bias === "short") return "Venda";
  return "Neutro";
}

const STOPS_KEY = "vela-stops";

function readStops(): Record<string, { side: Side; stop: number }> {
  try {
    const raw = sessionStorage.getItem(STOPS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, { side?: string; stop?: number }>;
    const out: Record<string, { side: Side; stop: number }> = {};
    for (const [coin, row] of Object.entries(parsed)) {
      if ((row?.side === "long" || row?.side === "short") && typeof row.stop === "number") {
        out[coin] = { side: row.side, stop: row.stop };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeStop(coin: string, side: Side, stop: number) {
  const all = readStops();
  all[coin] = { side, stop };
  sessionStorage.setItem(STOPS_KEY, JSON.stringify(all));
}

function clearStop(coin: string) {
  const all = readStops();
  delete all[coin];
  sessionStorage.setItem(STOPS_KEY, JSON.stringify(all));
}

function shortAddr(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export function Terminal({ initial }: { initial: Desk }) {
  const [desk, setDesk] = useState(initial);
  const [coin, setCoin] = useState(initial.markets.find((m) => m.coin === "BTC")?.coin ?? initial.markets[0]?.coin ?? "BTC");
  const [tab, setTab] = useState<Tab>("mercado");
  const [candles, setCandles] = useState<Candle[]>([]);
  const [chart, setChart] = useState<ChartCmp | null>(null);
  const [draft, setDraft] = useState("");
  const [status, setStatus] = useState<string | null>(initial.warning);
  const [busy, setBusy] = useState<string | null>(null);
  const [motor, setMotor] = useState(false);
  const [liveOn, setLiveOn] = useState(false);
  const [testnet, setTestnet] = useState(false);
  const [mainnetAck, setMainnetAck] = useState(false);
  const [maxNotional, setMaxNotional] = useState(100);
  const [agentKey, setAgentKey] = useState("");
  const [remember, setRemember] = useState(true);
  const [walletOpen, setWalletOpen] = useState(true);
  const [canWallet, setCanWallet] = useState(false);
  const [linked, setLinked] = useState<LiveAccount | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const ticking = useRef(false);
  const keyRef = useRef<HTMLInputElement>(null);
  const selected = desk.markets.find((m) => m.coin === coin) ?? desk.markets[0];
  const tech = selected ? desk.technicals[selected.coin] : undefined;
  const fund = selected ? desk.fundamentals[selected.coin] : undefined;

  useEffect(() => {
    void import("@/components/desk/chart").then((mod) => setChart(() => mod.PriceChart));
  }, []);

  useEffect(() => {
    void import("@/lib/hl/trade").then((mod) => setCanWallet(mod.hasInjectedWallet()));
    const net = sessionStorage.getItem("vela-testnet") === "1";
    if (net) setTestnet(true);
    if (sessionStorage.getItem("vela-ack") === "1") setMainnetAck(true);
    const cap = Number(sessionStorage.getItem("vela-cap"));
    if (cap >= 10 && cap <= 5000) setMaxNotional(cap);
    const saved = sessionStorage.getItem("vela-agent");
    const parsed = saved ? normalizeAgentKey(saved) : null;
    if (!parsed?.ok) return;
    setAgentKey(parsed.key);
    setRemember(true);
    let cancel = false;
    setBusy("conta");
    void (async () => {
      try {
        const { agentAddress } = await import("@/lib/hl/trade");
        const account = await linkAccount({
          data: { address: agentAddress(parsed.key), testnet: net },
        });
        if (cancel) return;
        if (!account.ok) {
          setStatus(account.message);
          return;
        }
        setLinked(account);
        setWalletOpen(false);
        setStatus(
          account.warning ??
            (net
              ? `Agente salvo ligado à ${shortAddr(account.master)} na testnet.`
              : `Conta real ${shortAddr(account.master)} · ${formatUsd(account.equity)}. Ligue buscar lucro para operar.`),
        );
      } catch (error) {
        if (!cancel) setStatus(error instanceof Error ? error.message : "Não li a conta");
      } finally {
        if (!cancel) setBusy(null);
      }
    })();
    return () => {
      cancel = true;
    };
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "nearest" });
  }, [desk.messages.length, tab]);

  useEffect(() => {
    if (!selected) return;
    let cancel = false;
    void readCoin({ data: { coin: selected.coin } })
      .then((res) => {
        if (cancel) return;
        setDesk((prev) => preferNewer(prev, res.desk));
        setCandles(res.candles);
      })
      .catch((error: unknown) => {
        if (!cancel) setStatus(error instanceof Error ? error.message : "Falha ao ler o ativo");
      });
    return () => {
      cancel = true;
    };
  }, [selected?.coin]);

  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState !== "visible" || busy) return;
      void syncMarkets()
        .then((next) => {
          setDesk((prev) => preferNewer(prev, next));
          if (next.warning) setStatus(next.warning);
        })
        .catch(() => undefined);
    }, 30_000);
    return () => window.clearInterval(id);
  }, [busy]);

  const relayLive = async (intents: LiveIntent[], armed: boolean) => {
    const parsed = normalizeAgentKey(agentKey);
    if (!armed || !parsed.ok || intents.length === 0) return;
    if (!testnet && !mainnetAck) {
      setStatus("Mainnet bloqueada até você confirmar que o saldo é real.");
      return;
    }
    const { sendIntent } = await import("@/lib/hl/trade");
    for (const intent of intents.slice(0, 4)) {
      if (intent.action === "open" && intent.stop != null) writeStop(intent.coin, intent.side, intent.stop);
      try {
        const sent = await sendIntent({
          privateKey: parsed.key,
          testnet,
          intent,
          maxNotional,
        });
        if (!(Number(sent.size) > 0) || !(Number(sent.price) > 0)) {
          if (intent.action === "open") clearStop(intent.coin);
          setStatus(`${intent.coin}: ${sent.summary}`);
          break;
        }
        const next = await recordLive({
          data: {
            address: sent.address,
            coin: intent.coin,
            side: intent.side,
            size: Number(sent.size),
            px: Number(sent.price) || intent.px,
            status: sent.ok ? "executada" : "recusada",
            detail: `${intent.action === "close" ? "fecha" : "abre"} · ${intent.reason} · ${sent.summary}`.slice(0, 380),
          },
        });
        setDesk((prev) => preferNewer(prev, next));
        if (!sent.ok) {
          if (intent.action === "open") clearStop(intent.coin);
          setStatus(`Hyperliquid recusou ${intent.coin}: ${sent.summary}`);
          break;
        }
        if (intent.action === "close") clearStop(intent.coin);
        setStatus(
          intent.action === "close"
            ? `Conta: fechou ${intent.coin}.`
            : `Conta: ${intent.side === "long" ? "compra" : "venda"} em ${intent.coin}.`,
        );
      } catch (error) {
        if (intent.action === "open") clearStop(intent.coin);
        setStatus(error instanceof Error ? error.message : "Falha na ordem ao vivo");
        break;
      }
    }
  };

  const tick = async (forceLive?: boolean) => {
    if (ticking.current) return;
    ticking.current = true;
    const armed = forceLive ?? liveOn;
    setBusy("motor");
    try {
      const res = await runEngine({ data: { focus: selected?.coin ?? "" } });
      setDesk((prev) => preferNewer(prev, res.desk));
      setStatus(res.note);
      if (!armed) return;
      const parsed = normalizeAgentKey(agentKey);
      if (!parsed.ok) {
        setStatus(parsed.message);
        return;
      }
      if (!testnet && !mainnetAck) {
        setStatus("Mainnet bloqueada até você confirmar que o saldo é real.");
        return;
      }
      const { agentAddress } = await import("@/lib/hl/trade");
      const account = await linkAccount({
        data: { address: agentAddress(parsed.key), testnet },
      });
      if (!account.ok) {
        setLinked(null);
        setLiveOn(false);
        setStatus(account.message);
        return;
      }
      setLinked(account);
      if (!testnet && account.kind !== "agent") {
        setLiveOn(false);
        setStatus(account.warning ?? "Use um agente de API. A chave da conta também pode sacar.");
        return;
      }
      const stops = readStops();
      const planned = planAccount({
        equity: account.equity,
        withdrawable: account.withdrawable,
        maxNotional,
        markets: res.desk.markets,
        technicals: res.desk.technicals,
        fundamentals: res.desk.fundamentals,
        directives: res.desk.directives,
        positions: account.positions.map((p: LiveBookPosition) => ({
          coin: p.coin,
          side: p.side,
          size: p.size,
          entry: p.entry,
          stop: stops[p.coin]?.side === p.side ? stops[p.coin].stop : null,
        })),
      });
      for (const row of planned.rememberStops) writeStop(row.coin, row.side, row.stop);
      if (planned.intents.length === 0) {
        setStatus(planned.lines[0] ?? `${res.note} Conta sem ordem nova.`);
        return;
      }
      await relayLive(planned.intents, true);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Motor falhou");
    } finally {
      ticking.current = false;
      setBusy(null);
    }
  };

  useEffect(() => {
    if (!motor) return;
    const id = window.setInterval(() => {
      if (liveOn || document.visibilityState === "visible") void tick();
    }, 45_000);
    return () => window.clearInterval(id);
  }, [motor, liveOn, agentKey, testnet, mainnetAck, maxNotional, selected?.coin]);

  const send = async (text: string) => {
    const clean = text.trim();
    if (!clean) return;
    setDraft("");
    setBusy("chat");
    setTab("chat");
    try {
      const next = await postCommand({ data: { text: clean } });
      setDesk((prev) => preferNewer(prev, next));
      setStatus(null);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Mensagem recusada");
    } finally {
      setBusy(null);
    }
  };

  const loadAccount = async () => {
    const parsed = normalizeAgentKey(keyRef.current?.value ?? agentKey);
    if (!parsed.ok) {
      setStatus(parsed.message);
      return;
    }
    setAgentKey(parsed.key);
    setBusy("conta");
    try {
      const { agentAddress } = await import("@/lib/hl/trade");
      const address = agentAddress(parsed.key);
      if (remember) sessionStorage.setItem("vela-agent", parsed.key);
      else sessionStorage.removeItem("vela-agent");
      sessionStorage.setItem("vela-cap", String(maxNotional));
      let net = testnet;
      let account = await linkAccount({ data: { address, testnet: net } });
      if (!account.ok && /não está autorizado/i.test(account.message)) {
        const alt = await linkAccount({ data: { address, testnet: !net } });
        if (alt.ok) {
          net = !net;
          setTestnet(net);
          account = alt;
        }
      }
      sessionStorage.setItem("vela-testnet", net ? "1" : "0");
      if (!account.ok) {
        setLinked(null);
        setLiveOn(false);
        setStatus(`${account.message} Endereço desta chave: ${shortAddr(address)}.`);
        return;
      }
      setLinked(account);
      setWalletOpen(false);
      setStatus(
        account.warning ??
          (net
            ? `Agente ligado à conta ${shortAddr(account.master)} na testnet.`
            : `Agente ${shortAddr(address)} ligado à conta ${shortAddr(account.master)}.`),
      );
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Não li a conta");
    } finally {
      setBusy(null);
    }
  };

  const connectWallet = async () => {
    setBusy("conta");
    setTestnet(false);
    setLiveOn(false);
    try {
      const { approveFromWallet, agentAddress } = await import("@/lib/hl/trade");
      const approved = await approveFromWallet(false);
      setAgentKey(approved.privateKey);
      setRemember(true);
      setMainnetAck(true);
      sessionStorage.setItem("vela-agent", approved.privateKey);
      sessionStorage.setItem("vela-testnet", "0");
      sessionStorage.setItem("vela-ack", "1");
      sessionStorage.setItem("vela-cap", String(maxNotional));
      const account = await linkAccount({
        data: { address: agentAddress(approved.privateKey), testnet: false },
      });
      if (!account.ok) {
        setLinked(null);
        setStatus(account.message);
        return;
      }
      setLinked(account);
      setWalletOpen(false);
      setStatus(
        account.equity <= 0
          ? `Agente VELA ligado a ${shortAddr(account.master)}, mas o saldo de perpétuos está zerado. Deposite USDC na Hyperliquid para ele operar.`
          : `Conta real ${shortAddr(account.master)} ligada · ${formatUsd(account.equity)}. Marque a confirmação e ligue buscar lucro. Teto de ${formatUsd(maxNotional)} por ordem.`,
      );
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Não conectei a carteira");
    } finally {
      setBusy(null);
    }
  };

  const openPositions = useMemo(() => desk.positions.filter((p) => p.closedAt == null), [desk.positions]);

  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-7xl flex-col px-3 py-3 sm:px-5">
      <header className="flex flex-wrap items-end justify-between gap-3 border-b border-line pb-3">
        <div>
          <p className="text-xs tracking-widest text-faint">HYPERLIQUID</p>
          <h1 className="text-2xl font-medium tracking-tight">VELA</h1>
          <p className="text-sm text-muted">A conta real opera pelos sinais. A chave do agente não sai deste aparelho e não saca.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Stat label="Equity papel" value={formatUsd(desk.account.equity)} />
          {linked ? (
            <Stat label={testnet ? "Conta teste" : "Sua conta"} value={formatUsd(linked.equity)} />
          ) : null}
          <Stat label="Aberto" value={formatUsd(desk.account.openUpl)} tone={tone(desk.account.openUpl)} />
          <Stat label="Realizado" value={formatUsd(desk.account.realized)} tone={tone(desk.account.realized)} />
          <button
            type="button"
            className={clsx(
              "min-h-11 rounded-md px-4 text-sm font-medium transition-opacity duration-150",
              motor ? "bg-accent text-accent-fg" : "border border-line bg-surface text-fg",
            )}
            onClick={() => {
              const next = !motor;
              setMotor(next);
              if (next) void tick();
            }}
            disabled={busy === "motor"}
          >
            {motor ? (liveOn ? "Operando a conta" : "Motor no papel") : "Armar motor"}
          </button>
        </div>
      </header>

      {status ? <p className="py-2 text-sm text-muted">{status}</p> : <div className="h-2" />}

      {linked ? (
        <div className="mb-3 flex items-center justify-between gap-3 rounded-md border border-line bg-surface px-3 py-2">
          <p className="min-w-0 text-sm">
            <span className="font-mono">{shortAddr(linked.master)}</span>
            <span className="text-muted"> · {formatUsd(linked.equity)} USDC</span>
            <span className="text-faint"> {liveOn && motor ? "· operando os sinais" : "· conta lida"}</span>
          </p>
          <button type="button" className="min-h-11 shrink-0 text-sm text-fg underline-offset-2 hover:underline" onClick={() => setTab("leitura")}>
            Ajustar
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="mb-3 min-h-11 w-full rounded-md border border-line bg-surface text-sm"
          onClick={() => {
            setTab("leitura");
            setWalletOpen(true);
          }}
        >
          Conectar conta Hyperliquid
        </button>
      )}

      <div className="mb-3 flex gap-2 lg:hidden">
        {(
          [
            ["mercado", "Mercado"],
            ["leitura", "Leitura"],
            ["chat", "Chat"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={clsx(
              "min-h-11 flex-1 rounded-md text-sm",
              tab === id ? "bg-accent text-accent-fg" : "border border-line bg-surface text-muted",
            )}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="grid min-h-0 flex-1 items-start gap-3 lg:grid-cols-12">
        <section className={clsx("min-w-0 flex-col gap-2 lg:col-span-3", tab === "mercado" ? "flex" : "hidden", "lg:flex")}>
          <Panel title="Perpétuos" hint="24h por volume">
            <ul className="flex flex-col">
              {desk.markets.length === 0 ? (
                <li className="px-3 py-6 text-sm text-muted">Sem mercado. A Hyperliquid não respondeu.</li>
              ) : (
                desk.markets.map((m) => (
                  <li key={m.coin}>
                    <button
                      type="button"
                      onClick={() => {
                        setCoin(m.coin);
                        setTab("leitura");
                      }}
                      className={clsx(
                        "flex min-h-11 w-full items-center justify-between gap-3 px-3 py-2 text-left",
                        m.coin === selected?.coin ? "bg-surface-2" : "hover:bg-surface-2",
                      )}
                    >
                      <span>
                        <span className="block text-sm font-medium">{m.coin}</span>
                        <span className="block font-mono text-xs text-faint tabular-nums">
                          {(m.funding * 10_000).toFixed(2)} bps
                        </span>
                      </span>
                      <span className="text-right">
                        <span className="block font-mono text-sm tabular-nums">{formatPx(m.mark)}</span>
                        <span className={clsx("block font-mono text-xs tabular-nums", tone(m.changePct))}>
                          {formatPct(m.changePct)}
                        </span>
                      </span>
                    </button>
                  </li>
                ))
              )}
            </ul>
          </Panel>
          <button
            type="button"
            className="min-h-11 rounded-md border border-line bg-surface text-sm"
            disabled={busy === "sync"}
            onClick={() => {
              setBusy("sync");
              void syncMarkets()
                .then((next) => {
                  setDesk((prev) => preferNewer(prev, next));
                  setStatus(next.warning);
                })
                .catch((error: unknown) => setStatus(error instanceof Error ? error.message : "Falha ao sincronizar"))
                .finally(() => setBusy(null));
            }}
          >
            Sincronizar preços
          </button>
        </section>

        <section className={clsx("min-w-0 flex-col gap-3 lg:col-span-5", tab === "leitura" ? "flex" : "hidden", "lg:flex")}>
          <Panel title={selected ? selected.coin : "Ativo"} hint={selected ? `vol ${formatUsd(selected.volume)}` : ""}>
            <div className="px-3 pt-2">
              {chart && candles.length > 0 ? (
                <ChartPane ChartImpl={chart} candles={candles} />
              ) : (
                <div className="flex h-56 items-center justify-center text-sm text-muted">Lendo candles de 1h…</div>
              )}
              <p className="pb-2 text-xs text-faint">Fechamento e EMA 20. No papel e na conta, stop de 1,4 ATR e no máximo 5x.</p>
            </div>
          </Panel>

          <div className="grid gap-3 sm:grid-cols-2">
            <Panel title="Técnico 1h" hint={tech ? biasLabel(tech.bias) : "sem leitura"}>
              <div className="space-y-2 px-3 py-3 text-sm">
                {tech ? (
                  <>
                    <p>{tech.notes}</p>
                    <p className="font-mono text-xs text-muted tabular-nums">
                      RSI {tech.rsi?.toFixed(0) ?? "—"} · ATR {tech.atr ? formatPx(tech.atr) : "—"}
                      <br />
                      Suporte {tech.support ? formatPx(tech.support) : "—"} · Resist.{" "}
                      {tech.resistance ? formatPx(tech.resistance) : "—"}
                    </p>
                  </>
                ) : (
                  <p className="text-muted">Ainda não há leitura deste ativo.</p>
                )}
              </div>
            </Panel>
            <Panel title="Funding e OI" hint={fund ? `${fund.score}/100` : ""}>
              <div className="space-y-2 px-3 py-3 text-sm">
                {fund ? (
                  <>
                    <p>{fund.notes}</p>
                    <p className="text-xs text-faint">
                      {fund.crowding === "long_crowded"
                        ? "Aglomeração comprada"
                        : fund.crowding === "short_crowded"
                          ? "Aglomeração vendida"
                          : "Sem aglomeração"}
                    </p>
                  </>
                ) : (
                  <p className="text-muted">Funding entra junto com a leitura técnica.</p>
                )}
              </div>
            </Panel>
          </div>

          <Panel title="Livro simulado" hint={`${openPositions.length} abertas`}>
            {desk.positions.length === 0 ? (
              <p className="px-3 py-4 text-sm text-muted">Nenhuma posição. Arme o motor ou mande “compra BTC” no chat.</p>
            ) : (
              <ul className="divide-y divide-line">
                {desk.positions.slice(0, 8).map((p) => (
                  <li key={p.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                    <span>
                      <span className="font-medium">{p.coin}</span>{" "}
                      <span className="text-muted">{p.side === "long" ? "compra" : "venda"}</span>
                      <span className="mt-0.5 block font-mono text-xs text-faint tabular-nums">
                        {p.size} @ {formatPx(p.entry)}
                        {p.closedAt == null ? ` · stop ${formatPx(p.stop)}` : ""}
                      </span>
                    </span>
                    <span className={clsx("font-mono text-sm tabular-nums", tone(p.closedAt == null ? p.upl : (p.pnl ?? 0)))}>
                      {formatUsd(p.closedAt == null ? p.upl : (p.pnl ?? 0))}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex gap-2 p-3">
              <button type="button" className="min-h-11 flex-1 rounded-md border border-line text-sm" onClick={() => void send(`compra ${selected?.coin ?? "BTC"}`)}>
                Simular compra
              </button>
              <button type="button" className="min-h-11 flex-1 rounded-md border border-line text-sm" onClick={() => void send(`vende ${selected?.coin ?? "BTC"}`)}>
                Simular venda
              </button>
            </div>
          </Panel>

          <Panel title="Sua conta" hint={linked ? (liveOn && motor ? "operando" : testnet ? "testnet" : "mainnet") : "desligada"}>
            <div className="space-y-3 px-3 py-3">
              <p className="text-sm text-muted">
                Conecte a carteira da Hyperliquid. Ela assina um agente chamado VELA, que só envia ordem — não saca. Com “buscar lucro” ligado, o motor entra e sai pelo sinal (viés, funding, veto e stop), no saldo real, até o teto de cada ordem.
              </p>
              {linked ? (
                <div className="space-y-2">
                  <p className="font-mono text-xs text-muted">
                    {linked.kind === "agent" ? linked.agentName || "Agente" : "Chave da conta"} · {shortAddr(linked.master)}
                    {testnet ? " · testnet" : " · mainnet"}
                  </p>
                  <div className="flex gap-4">
                    <Stat label="Equity" value={formatUsd(linked.equity)} />
                    <Stat label="Livre" value={formatUsd(linked.withdrawable)} />
                  </div>
                  {linked.warning ? <p className="text-sm text-warn">{linked.warning}</p> : null}
                  {linked.positions.length === 0 ? (
                    <p className="text-sm text-muted">Nenhuma posição aberta nessa conta.</p>
                  ) : (
                    <ul className="divide-y divide-line border-t border-line">
                      {linked.positions.map((p) => (
                        <li key={`${p.coin}-${p.side}`} className="flex items-center justify-between gap-3 py-2 text-sm">
                          <span>
                            <span className="font-medium">{p.coin}</span>{" "}
                            <span className="text-muted">{p.side === "long" ? "compra" : "venda"}</span>
                            <span className="mt-0.5 block font-mono text-xs text-faint tabular-nums">
                              {p.size} @ {formatPx(p.entry)}
                            </span>
                          </span>
                          <span className={clsx("font-mono text-sm tabular-nums", tone(p.upl))}>{formatUsd(p.upl)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {!testnet ? (
                    <label className="flex min-h-11 items-start gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={mainnetAck}
                        onChange={(e) => {
                          setMainnetAck(e.target.checked);
                          sessionStorage.setItem("vela-ack", e.target.checked ? "1" : "0");
                          if (!e.target.checked) setLiveOn(false);
                        }}
                      />
                      Confirmo mainnet. Cada ordem usa saldo real, limitada ao teto.
                    </label>
                  ) : null}
                  <label className="flex min-h-11 items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={liveOn}
                      disabled={!testnet && !mainnetAck}
                      onChange={(e) => {
                        const next = e.target.checked;
                        if (next && !testnet && linked?.kind !== "agent") {
                          setStatus("Use um agente de API. A chave da conta também pode sacar.");
                          return;
                        }
                        setLiveOn(next);
                        if (!next) return;
                        setMotor(true);
                        void tick(true);
                      }}
                    />
                    {testnet ? "Operar a conta de teste com os sinais" : "Buscar lucro com os sinais, no saldo real"}
                  </label>
                  <p className="text-xs text-faint">
                    O chat segue só no papel. Deixe esta tela aberta: em segundo plano o celular pausa a mesa. O histórico de ordens deste app é compartilhado e mostra o endereço do agente, nunca a chave.
                  </p>
                </div>
              ) : null}
              <button type="button" className="min-h-11 text-sm text-fg underline-offset-2 hover:underline" onClick={() => setWalletOpen((v) => !v)}>
                {walletOpen ? "Ocultar chave" : linked ? "Trocar chave" : "Conectar agente"}
              </button>
              {walletOpen ? (
                <div className="space-y-2">
                  <button
                    type="button"
                    className="min-h-11 w-full rounded-md bg-accent px-4 text-sm font-medium text-accent-fg disabled:opacity-50"
                    onClick={() => void connectWallet()}
                    disabled={busy === "conta" || !canWallet}
                  >
                    {busy === "conta" ? "Conectando…" : "Conectar carteira · saldo real"}
                  </button>
                  <p className="text-xs text-faint">
                    {canWallet
                      ? "A carteira deste navegador assina o agente VELA. Ela não entrega a chave mestra e o agente não saca."
                      : "Neste celular não há carteira no navegador. Em Hyperliquid, abra More → API, gere o agente e cole aqui a chave secreta — não o endereço. Serve com ou sem 0x."}
                  </p>
                  <input
                    ref={keyRef}
                    type="password"
                    autoComplete="off"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    value={agentKey}
                    onChange={(e) => {
                      const parsed = normalizeAgentKey(e.target.value);
                      setAgentKey(parsed.ok ? parsed.key : e.target.value);
                    }}
                    placeholder="chave privada do agente, com ou sem 0x"
                    className="h-11 w-full rounded-sm border border-line bg-bg px-3 font-mono text-sm"
                  />
                  <label className="flex min-h-11 items-center gap-2 text-sm text-muted">
                    <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                    Lembrar só nesta aba
                  </label>
                  <label className="flex min-h-11 items-center gap-2 text-sm text-muted">
                    <input
                      type="checkbox"
                      checked={testnet}
                      onChange={(e) => {
                        setTestnet(e.target.checked);
                        setLinked(null);
                        setLiveOn(false);
                        if (e.target.checked) setMainnetAck(false);
                      }}
                    />
                    Usar testnet (desmarque para a conta real)
                  </label>
                  <label className="block text-xs text-faint">
                    Teto por ordem, em USDC
                    <input
                      type="number"
                      min={10}
                      max={5000}
                      value={maxNotional}
                      onChange={(e) => setMaxNotional(Math.max(0, Number(e.target.value) || 0))}
                      className="mt-1 h-11 w-full rounded-sm border border-line bg-bg px-3 font-mono text-sm text-fg"
                    />
                  </label>
                  <button
                    type="button"
                    className="min-h-11 rounded-md bg-accent px-4 text-sm font-medium text-accent-fg"
                    onClick={() => void loadAccount()}
                    disabled={busy === "conta"}
                  >
                    {busy === "conta" ? "Lendo conta…" : testnet ? "Ler conta de teste" : "Ler conta real"}
                  </button>
                </div>
              ) : null}
              {desk.live.length > 0 ? (
                <ul className="space-y-2 border-t border-line pt-3">
                  {desk.live.slice(0, 4).map((ev) => (
                    <li key={ev.id} className="text-xs text-muted">
                      <span className="text-fg">{ev.status}</span> {ev.coin} {ev.side === "long" ? "compra" : "venda"} · {ev.detail}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          </Panel>
        </section>

        <section className={clsx("min-w-0 flex-col gap-3 lg:col-span-4", tab === "chat" ? "flex" : "hidden", "lg:flex")}>
          <Panel title="No X" hint="sob demanda">
            {desk.news.length === 0 ? (
              <p className="px-3 py-3 text-sm text-muted">Nenhuma leitura viral ainda.</p>
            ) : (
              <ul className="divide-y divide-line">
                {desk.news.map((n) => (
                  <li key={n.id} className="px-3 py-3">
                    <p className="text-sm font-medium">
                      {n.coin ? `${n.coin} · ` : ""}
                      {n.headline}
                    </p>
                    <p className="mt-1 text-sm text-muted">{n.summary}</p>
                    {n.url ? (
                      <a href={n.url} className="mt-1 inline-block text-xs text-faint underline-offset-2 hover:underline" target="_blank" rel="noreferrer">
                        fonte
                      </a>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            <div className="p-3">
              <button
                type="button"
                className="min-h-11 w-full rounded-md border border-line text-sm"
                disabled={busy === "news"}
                onClick={() => {
                  setBusy("news");
                  void refreshNews({ data: { force: false } })
                    .then((next) => {
                      setDesk((prev) => preferNewer(prev, next));
                      setStatus(next.warning ?? "Leitura do X atualizada.");
                    })
                    .catch((error: unknown) => setStatus(error instanceof Error ? error.message : "Falha no X"))
                    .finally(() => setBusy(null));
                }}
              >
                Buscar o que está viral no X
              </button>
            </div>
          </Panel>

          <Panel title="Diretrizes" hint="o que o motor obedece">
            {desk.directives.filter((d) => d.active).length === 0 ? (
              <p className="px-3 py-3 text-sm text-muted">Nenhum veto, viés ou nível ativo.</p>
            ) : (
              <ul className="flex flex-col">
                {desk.directives
                  .filter((d) => d.active)
                  .slice(0, 8)
                  .map((d) => (
                    <li key={d.id} className="flex items-start justify-between gap-2 px-3 py-2 text-sm">
                      <span>
                        <span className="text-faint">{d.kind}</span> {d.body}
                      </span>
                      <button
                        type="button"
                        className="min-h-11 shrink-0 px-2 text-xs text-muted"
                        onClick={() => {
                          void setDirective({ data: { id: d.id, active: false } }).then(setDesk);
                        }}
                      >
                        Tirar
                      </button>
                    </li>
                  ))}
              </ul>
            )}
          </Panel>

          <Panel title="Chat da mesa" hint="comando ou pergunta">
            <div className="flex max-h-80 flex-col gap-2 overflow-y-auto px-3 py-3">
              {desk.messages.map((m) => (
                <p key={m.id} className={clsx("text-sm", m.role === "operator" ? "text-fg" : "text-muted")}>
                  <span className="mr-2 text-xs tracking-wide text-faint">{m.role === "operator" ? "Você" : "Mesa"}</span>
                  {m.body}
                </p>
              ))}
              <div ref={endRef} />
            </div>
            <div className="flex flex-wrap gap-2 px-3 pb-2">
              {BLIND.map((hint) => (
                <button
                  key={hint}
                  type="button"
                  className="min-h-11 rounded-full border border-line px-3 text-xs text-muted"
                  onClick={() => void send(hint)}
                >
                  {hint.replace("anote ponto cego: ", "")}
                </button>
              ))}
            </div>
            <form
              className="flex gap-2 p-3"
              onSubmit={(e) => {
                e.preventDefault();
                void send(draft);
              }}
            >
              <input
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="não opere HYPE · nível SOL 56 perde short"
                className="h-11 min-w-0 flex-1 rounded-sm border border-line bg-bg px-3 text-sm"
              />
              <button type="submit" className="h-11 rounded-md bg-accent px-4 text-sm font-medium text-accent-fg" disabled={busy === "chat"}>
                Enviar
              </button>
            </form>
          </Panel>
        </section>
      </div>
      <p className="pt-3 text-xs text-faint">
        Papel com 10.000 USDC. Na conta real o motor usa o saldo lido, no máximo 5x e o teto por ordem. Pode perder capital. Não é recomendação.
      </p>
    </div>
  );
}

function Stat({ label, value, tone: toneClass }: { label: string; value: string; tone?: string }) {
  return (
    <div className="min-w-24">
      <p className="text-xs text-faint">{label}</p>
      <p className={clsx("font-mono text-sm tabular-nums", toneClass ?? "text-fg")}>{value}</p>
    </div>
  );
}

function Panel({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="overflow-hidden rounded-lg border border-line bg-surface">
      <header className="flex items-baseline justify-between gap-3 border-b border-line px-3 py-2">
        <h2 className="text-sm font-medium">{title}</h2>
        {hint ? <p className="text-xs text-faint">{hint}</p> : null}
      </header>
      {children}
    </section>
  );
}

function ChartPane({ ChartImpl, candles }: { ChartImpl: ChartCmp; candles: Candle[] }) {
  return <ChartImpl candles={candles} />;
}
