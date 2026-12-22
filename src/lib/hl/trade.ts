import { ExchangeClient, HttpTransport } from "@nktkas/hyperliquid";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { roundPx, roundSz } from "@/lib/market/round";
import type { LiveIntent } from "@/lib/market/types";

export function isAgentKey(value: string): value is `0x${string}` {
  return /^0x[a-fA-F0-9]{64}$/.test(value);
}

export function agentAddress(privateKey: `0x${string}`): `0x${string}` {
  return privateKeyToAccount(privateKey).address;
}

type EthereumProvider = {
  request: (args: { method: string; params?: unknown[] | Record<string, unknown> }) => Promise<unknown>;
};

function injectedProvider(): EthereumProvider | null {
  if (typeof window === "undefined") return null;
  const eth = (window as Window & { ethereum?: EthereumProvider }).ethereum;
  if (!eth || typeof eth.request !== "function") return null;
  return eth;
}

export function hasInjectedWallet(): boolean {
  return injectedProvider() != null;
}

function walletMessage(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  if (/4001|reject|denied|cancel|user denied/i.test(msg)) {
    return "Você cancelou na carteira. Nenhuma ordem saiu.";
  }
  return msg || "A carteira não autorizou o agente.";
}

export async function approveFromWallet(testnet: boolean): Promise<{ privateKey: `0x${string}` }> {
  const eth = injectedProvider();
  if (!eth) {
    throw new Error("Este navegador não tem carteira. No app da Hyperliquid, crie um agente em API e cole a chave aqui.");
  }
  let accounts: unknown;
  try {
    accounts = await eth.request({ method: "eth_requestAccounts" });
  } catch (error) {
    throw new Error(walletMessage(error));
  }
  const master = Array.isArray(accounts) ? String(accounts[0] ?? "") : "";
  if (!/^0x[a-fA-F0-9]{40}$/.test(master)) {
    throw new Error("A carteira não devolveu um endereço.");
  }
  const stored = typeof sessionStorage !== "undefined" ? sessionStorage.getItem("vela-agent") : null;
  const privateKey = stored && isAgentKey(stored) ? stored : generatePrivateKey();
  const agent = privateKeyToAccount(privateKey);
  const wallet = {
    getAddresses(): Promise<`0x${string}`[]> {
      return Promise.resolve([master as `0x${string}`]);
    },
    async getChainId(): Promise<number> {
      try {
        const hex = await eth.request({ method: "eth_chainId" });
        const id = typeof hex === "string" ? Number(hex) : 0;
        return Number.isFinite(id) && id > 0 ? id : 42161;
      } catch {
        return 42161;
      }
    },
    signTypedData(params: {
      domain: Record<string, unknown>;
      types: Record<string, unknown>;
      primaryType: string;
      message: Record<string, unknown>;
    }): Promise<`0x${string}`> {
      const types = { ...params.types };
      delete types.EIP712Domain;
      return eth
        .request({
          method: "eth_signTypedData_v4",
          params: [
            master,
            JSON.stringify({
              domain: params.domain,
              types,
              primaryType: params.primaryType,
              message: params.message,
            }),
          ],
        })
        .then((sig) => {
          if (typeof sig !== "string" || !/^0x[a-fA-F0-9]+$/.test(sig)) {
            throw new Error("A carteira não assinou a autorização.");
          }
          return sig as `0x${string}`;
        });
    },
  };
  const exchange = new ExchangeClient({
    transport: new HttpTransport({ isTestnet: testnet }),
    wallet,
  });
  let result: { status?: string; response?: unknown };
  try {
    result = (await exchange.approveAgent({
      agentAddress: agent.address,
      agentName: "VELA",
    })) as { status?: string; response?: unknown };
  } catch (error) {
    throw new Error(walletMessage(error));
  }
  if (result?.status === "err") {
    const detail = typeof result.response === "string" ? result.response : "A Hyperliquid recusou o agente.";
    throw new Error(detail);
  }
  return { privateKey };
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
