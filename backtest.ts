import type { AccountState, BotSettings, Candle, SymbolId, Trade } from '@/types';
import { DEFAULT_SETTINGS, makeDefaultAccount, makeDefaultChallenge } from '@/config/defaults';
import { TradingEngine } from '@/engine/TradingEngine';
import { computeMetrics, luckProbability, type Metrics } from '@/analytics/metrics';
import { learn, type LearningStats } from '@/analytics/learning';

/**
 * Historical replay of Strategy 1 through the SAME engine used live (same rules, sizing, costs).
 * Gives evidence from months of candles instead of waiting a week for ~5 trades.
 *
 * Honest limits (so the result is not flattering):
 *  - Costs: fixed spread + slippage per fill (SYMBOL_META). Real spreads widen around news.
 *  - Inside a candle we only know open/high/low/close. Ticks are replayed ADVERSE-FIRST
 *    (BUY: low before high, SELL: high before low), so a candle that touched both the stop and the
 *    target counts as a loss.
 *  - News filter is off (no calendar). Past results do not predict future results.
 *  - Account limits ($6 stop / drawdown / daily loss) are OFF by default so the sample measures the
 *    STRATEGY; set enforceAccountLimits to see whether the account would have survived.
 */

export interface BacktestOptions {
  symbol: SymbolId;
  /** Closed 1H candles, oldest -> newest (Deriv `time` = candle open, epoch seconds) */
  h1: Candle[];
  /** Closed 4H candles, oldest -> newest */
  h4: Candle[];
  settings?: Partial<BotSettings>;
  startBalance?: number;
  enforceAccountLimits?: boolean;
  /** 1H candles of history needed before the first evaluation (min 130) */
  warmup?: number;
}

export interface BacktestResult {
  symbol: SymbolId;
  candlesTested: number;
  trades: Trade[];
  metrics: Metrics;
  luckProbability: number | null;
  learning: LearningStats;
  openAtEnd: number;
  lockedAtEnd: AccountState['locked'];
  notes: string[];
}

const H1 = 3600;
const H4 = 14400;

export function runBacktest(o: BacktestOptions): BacktestResult {
  const startBalance = o.startBalance ?? 15;
  const enforce = o.enforceAccountLimits ?? false;
  const cfg: BotSettings = {
    ...DEFAULT_SETTINGS,
    newsFilterEnabled: false,
    maxDataAgeSec: 0,
    enforceMinLot: false, // pass settings: { enforceMinLot: true } to see what real lot sizes would allow
    ...o.settings,
    ...(enforce ? {} : { stopLevelPct: 0, maxDrawdownPct: 1e9, dailyLossLimitPct: 1e9 }),
  };

  const accounts = { [o.symbol]: makeDefaultAccount(startBalance) } as Record<SymbolId, AccountState>;
  const trades: Trade[] = [];
  const challenge = { ...makeDefaultChallenge(), durationDays: 100_000, targetBalance: 1e15, startBalance };
  const engine = new TradingEngine(accounts, trades, challenge, () => cfg, { onEvent() {}, onLog() {}, onPersist() {} }, true);
  engine.start();

  const first = Math.max(o.warmup ?? 130, 130) - 1;
  const n = o.h1.length;
  let j = 0; // number of 4H candles closed by the current 1H close
  let tested = 0;

  for (let i = first; i < n; i++) {
    const end = o.h1[i].time + H1;
    while (j < o.h4.length && o.h4[j].time + H4 <= end) j++;

    engine.evaluate(o.symbol, o.h1.slice(Math.max(0, i - 299), i + 1), o.h4.slice(Math.max(0, j - 120), j), end * 1000);
    tested++;

    const open = engine.openTrades().find((t) => t.symbol === o.symbol);
    if (open && i + 1 < n) {
      const nx = o.h1[i + 1];
      const path = open.direction === 'BUY' ? [nx.open, nx.low, nx.high, nx.close] : [nx.open, nx.high, nx.low, nx.close];
      path.forEach((p, k) => engine.onTick(o.symbol, p, nx.time * 1000 + (k + 1) * 720_000));
    }
  }

  const snap = engine.snapshot();
  return {
    symbol: o.symbol,
    candlesTested: tested,
    trades: snap.trades,
    metrics: computeMetrics(snap.trades, startBalance),
    luckProbability: luckProbability(snap.trades),
    learning: learn(snap.trades),
    openAtEnd: engine.openTrades().length,
    lockedAtEnd: snap.accounts[o.symbol].locked,
    notes: [
      'Ticks inside each candle are replayed adverse-first (conservative).',
      cfg.costsEnabled ? 'Spread + slippage charged on every fill (fixed values).' : 'WARNING: costs are OFF; results are flattered.',
      'News filter is off. Past results do not predict future results.',
      enforce ? 'Account limits enforced.' : 'Account limits OFF: this measures the strategy, not account survival.',
    ],
  };
}

export function formatBacktest(r: BacktestResult): string[] {
  const m = r.metrics;
  const pf = m.profitFactor === Infinity ? '∞' : m.profitFactor.toFixed(2);
  return [
    `══════════ BACKTEST: ${r.symbol} ══════════`,
    `CANDLES TESTED: ${r.candlesTested}`,
    `TRADES: ${m.trades}   WINS: ${m.wins}   LOSSES: ${m.losses}   BREAKEVEN: ${m.breakevens}`,
    `WIN RATE: ${m.winRate.toFixed(0)}%   PROFIT FACTOR: ${pf}   MAX DRAWDOWN: ${m.maxDrawdownPct.toFixed(1)}%`,
    `EXPECTANCY: ${m.expectancyR.toFixed(2)}R per trade`,
    r.luckProbability == null ? 'LUCK CHECK: no decided trades' : `LUCK CHECK: ${Math.round(r.luckProbability * 100)}% chance this is luck`,
    r.openAtEnd ? `${r.openAtEnd} trade(s) still open at the end (not counted)` : '',
    ...r.notes.map((x) => `NOTE: ${x}`),
  ].filter(Boolean);
}
