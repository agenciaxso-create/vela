import { ExchangeClient, HttpTransport } from "@nktkas/hyperliquid";
import { privateKeyToAccount } from "viem/accounts";
import { roundPx, roundSz } from "@/lib/market/round";
import type { LiveIntent } from "@/lib/market/types";

export function isAgentKey(value: string): value is `0x${string}` {
  return /^0x[a-fA-F0-9]{64}$/.test(value);
}

export function agentAddress(privateKey: `0x${string}`): `0x${string}` {
  return privateKeyToAccount(privateKey).address;
}

function orderSummary(result: unknown): { ok: boolean; summary: string } {
  const data = result as {
    status?: string;
    response?: string | { data?: { statuses?: unknown[] } };
  };
  if (data?.status === "err") {
    return { ok: false, summary: typeof data.response === "string" ? data.response : "recusada" };
  }
  const statuses = typeof data?.response === "object" && data.response ? data.response.data?.statuses : undefined;
  const first = statuses?.[0];
  if (first && typeof first === "object" && "error" in first) {
    return { ok: false, summary: String((first as { error: unknown }).error) };
  }
  if (first && typeof first === "object" && "filled" in first) {
    const filled = (first as { filled: { totalSz?: string; avgPx?: string } }).filled;
    return { ok: true, summary: `executada ${filled.totalSz ?? "?"} @ ${filled.avgPx ?? "?"}` };
  }
  if (first && typeof first === "object" && "resting" in first) {
    return { ok: false, summary: "não executou no mercado (IOC)" };
  }
  return { ok: false, summary: "resposta sem execução" };
}

export async function sendIntent(input: {
  privateKey: `0x${string}`;
  testnet: boolean;
  intent: LiveIntent;
  maxNotional: number;
}): Promise<{ address: `0x${string}`; size: string; price: string; summary: string; ok: boolean }> {
  const { intent } = input;
  const wallet = privateKeyToAccount(input.privateKey);
  const closing = intent.action === "close";
  let sizeNum = intent.size;
  if (!closing) {
    const notional = sizeNum * intent.px;
    if (input.maxNotional > 0 && notional > input.maxNotional) sizeNum = input.maxNotional / intent.px;
  }
  const size = roundSz(sizeNum, intent.szDecimals);
  if (size === "0" || Number(size) <= 0) {
    return { address: wallet.address, size, price: "0", summary: "Tamanho arredondou a zero.", ok: false };
  }
  const isBuy = closing ? intent.side === "short" : intent.side === "long";
  const slipped = isBuy ? intent.px * 1.005 : intent.px * 0.995;
  const price = roundPx(slipped, intent.szDecimals);
  if (price === "0") {
    return { address: wallet.address, size, price, summary: "Preço inválido.", ok: false };
  }
  const exchange = new ExchangeClient({
    transport: new HttpTransport({ isTestnet: input.testnet }),
    wallet,
  });
  if (!closing) {
    const leverage = Math.max(1, Math.min(5, Math.round(intent.leverage ?? 5)));
    try {
      await exchange.updateLeverage({ asset: intent.assetIndex, isCross: true, leverage });
    } catch {
      // a alavancagem atual da conta ainda serve para a ordem
    }
  }
  const result = await exchange.order({
    orders: [
      {
        a: intent.assetIndex,
        b: isBuy,
        p: price,
        s: size,
        r: closing,
        t: { limit: { tif: "Ioc" } },
      },
    ],
    grouping: "na",
  });
  const parsed = orderSummary(result);
  return { address: wallet.address, size, price, summary: parsed.summary, ok: parsed.ok };
}