import { privateKeyToAccount } from "viem/accounts";

export function normalizeAgentKey(
  raw: string,
): { ok: true; key: `0x${string}` } | { ok: false; message: string } {
  const compact = raw.replace(/[\s\u200b\u200c\u200d\ufeff"'`]/g, "");
  if (!compact) {
    return {
      ok: false,
      message: "Cole a chave privada do agente. Ela aparece uma vez ao gerar a carteira em Hyperliquid → More → API.",
    };
  }
  if (/^(?:0x)?[a-fA-F0-9]{40}$/i.test(compact)) {
    return {
      ok: false,
      message: "Isso é o endereço do agente, não a chave privada. Copie a chave secreta (64 caracteres) que a Hyperliquid mostra ao criar o agente.",
    };
  }
  const labeled = compact.match(/(?:privatekey|private_key|secret|key)[:=]?((?:0x)?[a-fA-F0-9]{64})/i);
  const bare = compact.match(/^(?:0x)?([a-fA-F0-9]{64})$/i);
  const hex = (labeled?.[1] ?? bare?.[1] ?? "").replace(/^0x/i, "");
  if (!/^[a-fA-F0-9]{64}$/.test(hex)) {
    const size = compact.replace(/^0x/i, "").length;
    return {
      ok: false,
      message: `Não reconheci a chave (${size} caracteres). A privada tem 64 hexadecimais, com ou sem 0x.`,
    };
  }
  const key = `0x${hex}` as `0x${string}`;
  try {
    privateKeyToAccount(key);
  } catch {
    return { ok: false, message: "Essa sequência não é uma chave privada válida." };
  }
  return { ok: true, key };
}
