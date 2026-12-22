export type Side = "long" | "short";
export type Bias = Side | "flat";
export type Crowding = "long_crowded" | "short_crowded" | "balanced";

export type MarketRow = {
  coin: string;
  mark: number;
  prev: number;
  changePct: number;
  funding: number;
  oi: number;
  volume: number;
  premium: number;
  oracle: number;
  szDecimals: number;
  maxLeverage: number;
  assetIndex: number;
  capturedAt: number;
};

export type Technical = {
  coin: string;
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
  capturedAt: number;
};

export type Fundamental = {
  coin: string;
  fundingBps: number;
  oiUsd: number;
  volumeUsd: number;
  premiumBps: number;
  crowding: Crowding;
  score: number;
  notes: string;
  capturedAt: number;
};

export type Directive = {
  id: number;
  kind: "ban" | "bias" | "level" | "note";
  coin: string | null;
  side: Side | null;
  price: number | null;
  trigger: "above" | "below" | null;
  body: string;
  active: boolean;
  createdAt: number;
};

export type DeskMessage = {
  id: number;
  role: "operator" | "desk";
  body: string;
  createdAt: number;
};

export type PaperPosition = {
  id: number;
  coin: string;
  side: Side;
  size: number;
  entry: number;
  stop: number;
  margin: number;
  openedAt: number;
  closedAt: number | null;
  exit: number | null;
  pnl: number | null;
  upl: number;
};

export type NewsItem = {
  id: number;
  headline: string;
  summary: string;
  coin: string | null;
  heat: number;
  url: string | null;
  capturedAt: number;
};

export type LiveEvent = {
  id: number;
  address: string;
  coin: string;
  side: Side;
  size: number;
  px: number;
  status: string;
  detail: string;
  createdAt: number;
};

export type Account = {
  cash: number;
  equity: number;
  realized: number;
  openUpl: number;
};

export type Desk = {
  warning: string | null;
  markets: MarketRow[];
  technicals: Record<string, Technical>;
  fundamentals: Record<string, Fundamental>;
  directives: Directive[];
  messages: DeskMessage[];
  positions: PaperPosition[];
  news: NewsItem[];
  live: LiveEvent[];
  account: Account;
};

export type Candle = {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
};

export type LiveIntent = {
  action: "open" | "close";
  coin: string;
  side: Side;
  size: number;
  px: number;
  assetIndex: number;
  szDecimals: number;
  reason: string;
  stop?: number | null;
  leverage?: number;
};

export type LiveBookPosition = {
  coin: string;
  side: Side;
  size: number;
  entry: number;
  upl: number;
};

export type LiveAccount = {
  ok: true;
  kind: "agent" | "user";
  agent: string;
  master: string;
  agentName: string | null;
  expiresAt: number | null;
  equity: number;
  withdrawable: number;
  positions: LiveBookPosition[];
  warning: string | null;
};
