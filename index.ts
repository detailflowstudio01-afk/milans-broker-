// ============================================================
// EUR Broker – shared domain types
// ============================================================

export type SymbolId = 'frxXAUUSD' | 'frxEURUSD';
export type Timeframe = 'M5' | 'M15' | 'H1' | 'H4';
export type StrategyId = 'S1_MA50_TREND';

// ---------- Market data ----------
export interface Candle {
  /** Candle open time, epoch seconds */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface Tick {
  symbol: SymbolId;
  quote: number;
  /** epoch seconds */
  epoch: number;
}

export type ConnectionStatus =
  | 'connecting'
  | 'online'
  | 'reconnecting'
  | 'offline'
  | 'error';

export type DataMode = 'live' | 'cached' | 'simulation';

// ---------- Trading ----------
export type Direction = 'BUY' | 'SELL';
export type TradeStatus = 'OPEN' | 'PARTIAL' | 'CLOSED';
export type CloseReason =
  | 'TP'
  | 'SL'
  | 'BREAKEVEN'
  | 'MANUAL'
  | 'EQUITY_PROTECTION'
  | 'STOP_LEVEL'
  | 'WEEKEND'; // closed before the market shuts for the weekend (gap risk)

export interface TradeLogEntry {
  time: number; // epoch ms
  text: string;
}

export interface Trade {
  id: string;
  symbol: SymbolId;
  strategyId: StrategyId;
  direction: Direction;
  status: TradeStatus;
  simulated: boolean;

  entryTime: number; // epoch ms
  entryPrice: number;
  stopLoss: number; // current (moves to entry after partial TP)
  initialStopLoss: number;
  takeProfit: number;
  partialTarget: number;
  partialTaken: boolean;
  /** Price at which +1R breakeven triggers */
  breakevenTrigger: number;
  breakevenActive: boolean;

  /** Position size in "units" so that loss at initial SL == riskAmount */
  size: number;
  remainingSize: number;
  riskAmount: number;

  /** Market classification at entry (used by the learning statistics) */
  marketType: MarketType;
  brainScore: number;
  realizedPnl: number;
  /** Spread + slippage paid on this trade (already included in realizedPnl) */
  costs: number;
  /** Performance fee (owner's cut) charged when the trade closed in profit. 0 for the owner. */
  fee: number;
  /** Per-trade log (sizing calculation, partial TP, breakeven, ...) */
  log: TradeLogEntry[];
  /** AI Coach reasoning shown for this trade */
  explanation: string;

  closeTime?: number;
  closePrice?: number;
  closeReason?: CloseReason;
}

export interface Signal {
  symbol: SymbolId;
  strategyId: StrategyId;
  direction: Direction;
  entry: number;
  stopLoss: number;
  takeProfit: number;
  partialTarget: number;
  breakevenTrigger: number;
  riskDistance: number;
  atr: number;
  /** True when the minimum stop (Gold $8 / EUR/USD 15 pips) replaced a tighter stop */
  minStopApplied: boolean;
  brainScore: number;
  /** ✅ checklist lines for the AI Coach */
  reasons: string[];
}

// ---------- Bot Brain Score ----------
export type BrainBand = 'EXCEPTIONAL' | 'STRONG' | 'ALLOWED' | 'NO_TRADE';

export interface BrainComponents {
  trendQuality: number; // each 0-100
  volatilityQuality: number;
  marketStructure: number;
  riskConditions: number;
  setupQuality: number;
  marketClarity: number;
}

export interface BrainScore {
  total: number; // 0-100
  band: BrainBand;
  label: string;
  components: BrainComponents;
}

export type MarketType = 'TRENDING UP' | 'TRENDING DOWN' | 'SIDEWAYS' | 'CHOPPY' | 'NO TRADE';

export interface Strategy1Result {
  symbol: SymbolId;
  signal: Signal | null;
  brain: BrainScore;
  marketType: MarketType;
  /** Exact rejection log line, e.g. "Rejected: No pullback". Null when a signal fired. */
  rejection: string | null;
  /** Plain-English explanation for the AI Coach panel */
  coach: string;
}

// ---------- AI Coach ----------
export interface CoachMessage {
  id: string;
  time: number;
  level: 'info' | 'ok' | 'warn' | 'danger';
  text: string;
  symbol?: SymbolId;
}

// ---------- Account / risk / challenge ----------
export type LockReason =
  | 'DAILY_LOSS'
  | 'EQUITY_PROTECTION'
  | 'STOP_LEVEL'
  | 'LOSS_STREAK' // cooling-off after too many losses in a row; lifts on Monday
  | 'CHALLENGE_ENDED';

export interface AccountState {
  /** Capital deposited into THIS account (each market has its own sleeve). Stop level is a % of this. */
  startBalance: number;
  balance: number;
  equity: number;
  peakEquity: number;
  /** UTC day key YYYY-MM-DD */
  dayKey: string;
  dayStartBalance: number;
  dayPnl: number;
  /** Trades taken today on this account (open or closed) – max 1 */
  dayTrades: number;
  locked: LockReason | null;
  /** Clear losses in a row on this account (a win resets it) */
  lossStreak?: number;
  /** Week (Monday date) in which the LOSS_STREAK lock started */
  streakLockWeek?: string;
}

export type ChallengeStatus = 'ON TRACK' | 'WARNING' | 'FAILED' | 'PASSED';

export interface ChallengeState {
  /** null until the first REAL market data arrives – Day 1 begins then */
  startedAt: number | null; // epoch ms
  /** Combined starting balance of all accounts */
  startBalance: number;
  /** Combined target (sum of account equities) */
  targetBalance: number;
  durationDays: number; // 7
  day: number; // 0 = not started, otherwise 1..durationDays
  status: ChallengeStatus;
}

// ---------- Settings ----------
export interface BotSettings {
  derivAppId: string;
  derivEndpoint: string;
  /** Deriv API token. Stored in localStorage only; ALWAYS mask in UI. */
  token: string;
  forceSimulation: boolean;
  enabledSymbols: SymbolId[];

  riskPerTradePct: number; // % of balance risked per trade (default 20)
  breakevenR: number; // move SL to entry at +1R
  partialTpR: number; // close 50% at 1:2
  finalTpR: number; // runner target 1:4
  atrWideMultiple: number; // SL > 1.5 x ATR(14) -> reduce size
  dailyLossLimitPct: number;
  maxDrawdownPct: number; // equity protection
  /** Hard stop PER ACCOUNT, as % of the capital deposited (40 = $6 on $15, $2 on $5) */
  stopLevelPct: number;
  minBrainScore: number;
  maxTradesPerDay: number;
  sessionFilter: boolean; // London/NY only
  newsFilterEnabled: boolean;
  newsWindowMin: number; // minutes either side of a high-impact event
  /** Charge spread + slippage on every fill (turn off only to test mechanics) */
  costsEnabled: boolean;
  /** After the DAILY target is hit, take no new entries that day (open trades keep running) */
  stopAfterDailyTarget: boolean;
  /** Reject trades the broker's minimum lot cannot size to the planned risk (see SYMBOL_META.minSize) */
  enforceMinLot: boolean;
  /** Skip new trades if the last tick is older than this many seconds (0 = off) */
  maxDataAgeSec: number;
  /** Close every open trade before the market shuts for the weekend, and take no entries after that */
  closeBeforeWeekend: boolean;
  /** Friday hour (UTC) from which trades are closed. Forex shuts about 21:00-22:00 UTC. */
  weekendCloseHourUtc: number;
  /** After this many clear losses in a row an account stops until Monday (0 = off) */
  maxLossStreak: number;
  /** Risk per trade for members, in % of balance. The owner uses riskPerTradePct. */
  memberRiskPct: number;

  notifications: {
    trades: boolean;
    risk: boolean;
    reminders: boolean;
  };
}

// ---------- Engine events (drive notifications + UI) ----------
export type EngineEvent =
  | { type: 'TRADE_OPENED'; trade: Trade }
  | { type: 'PARTIAL_TP'; trade: Trade }
  | { type: 'BREAKEVEN'; trade: Trade }
  | { type: 'TAKE_PROFIT'; trade: Trade }
  | { type: 'STOP_LOSS'; trade: Trade }
  | { type: 'CHALLENGE_STARTED'; startedAt: number }
  | { type: 'TARGET_HIT'; period: 'daily' | 'weekly' | 'monthly'; target: number; achieved: number }
  | { type: 'DAILY_LOSS_LOCK'; symbol: SymbolId }
  | { type: 'LOSS_STREAK_LOCK'; symbol: SymbolId; streak: number }
  | { type: 'EQUITY_PROTECTION'; symbol: SymbolId }
  | { type: 'STOP_LEVEL'; symbol: SymbolId; balance: number }
  | { type: 'CHALLENGE_DANGER' }
  | { type: 'CHALLENGE_PASSED' }
  | { type: 'CHALLENGE_FAILED' };

// ---------- Persistence schema (one localStorage key per entry) ----------
export interface AppMeta {
  version: number;
  installedAt: number;
  lastOnlineAt?: number;
  botRunning: boolean;
}

export interface StorageSchema {
  settings: BotSettings;
  /** One independent account per market */
  accounts: Record<SymbolId, AccountState>;
  challenge: ChallengeState;
  trades: Trade[];
  coach: CoachMessage[];
  /** key format: `${SymbolId}:${Timeframe}` */
  candles: Record<string, Candle[]>;
  meta: AppMeta;
}
