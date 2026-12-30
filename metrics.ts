import type { Trade } from '@/types';

const EPS = 1e-9;

export type Outcome = 'WIN' | 'LOSS' | 'BREAKEVEN';

export const outcomeOf = (t: Trade): Outcome =>
  t.realizedPnl > EPS ? 'WIN' : t.realizedPnl < -EPS ? 'LOSS' : 'BREAKEVEN';

/** P&L expressed in multiples of the risk actually taken on the trade. */
export const rMultiple = (t: Trade): number => (t.riskAmount > 0 ? t.realizedPnl / t.riskAmount : 0);

/** Closed trades only, oldest close first. Returns a NEW array (input is never mutated). */
export const closedTrades = (trades: Trade[]): Trade[] =>
  trades.filter((t) => t.status === 'CLOSED').sort((a, b) => (a.closeTime ?? 0) - (b.closeTime ?? 0));

export interface Metrics {
  trades: number;
  wins: number;
  losses: number;
  breakevens: number;
  /** wins / (wins + losses), in %. Breakevens are reported separately. */
  winRate: number;
  grossProfit: number;
  /** Magnitude (positive number) */
  grossLoss: number;
  netPnl: number;
  /** grossProfit / grossLoss. Infinity when there are profits and no losses; 0 when no profits. */
  profitFactor: number;
  /** Average $ per trade */
  expectancy: number;
  /** Average R per trade */
  expectancyR: number;
  avgWin: number;
  avgLoss: number;
  avgBrainScore: number;
  /** Max peak-to-trough drop of the REALIZED balance curve, in % */
  maxDrawdownPct: number;
  endBalance: number;
}

export function computeMetrics(allTrades: Trade[], startBalance: number): Metrics {
  const trades = closedTrades(allTrades);
  const n = trades.length;

  let wins = 0, losses = 0, breakevens = 0;
  let gp = 0, gl = 0, rSum = 0, brain = 0;
  let balance = startBalance, peak = startBalance, maxDd = 0;

  for (const t of trades) {
    const o = outcomeOf(t);
    if (o === 'WIN') { wins++; gp += t.realizedPnl; }
    else if (o === 'LOSS') { losses++; gl += -t.realizedPnl; }
    else breakevens++;
    rSum += rMultiple(t);
    brain += t.brainScore;

    balance += t.realizedPnl;
    peak = Math.max(peak, balance);
    if (peak > 0) maxDd = Math.max(maxDd, ((peak - balance) / peak) * 100);
  }

  return {
    trades: n,
    wins, losses, breakevens,
    winRate: wins + losses > 0 ? (wins / (wins + losses)) * 100 : 0,
    grossProfit: gp,
    grossLoss: gl,
    netPnl: gp - gl,
    profitFactor: gl === 0 ? (gp > 0 ? Infinity : 0) : gp / gl,
    expectancy: n ? (gp - gl) / n : 0,
    expectancyR: n ? rSum / n : 0,
    avgWin: wins ? gp / wins : 0,
    avgLoss: losses ? gl / losses : 0,
    avgBrainScore: n ? brain / n : 0,
    maxDrawdownPct: maxDd,
    endBalance: balance,
  };
}

// ---------- Luck check (small-sample honesty) ----------

/** P(X >= k) for X ~ Binomial(n, p). */
export function binomialTail(n: number, k: number, p: number): number {
  if (k <= 0) return 1;
  if (k > n) return 0;
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  let pmf = Math.pow(1 - p, n); // P(X = 0)
  let sum = 0;
  for (let i = 0; i <= n; i++) {
    if (i >= k) sum += pmf;
    pmf = (pmf * (n - i) * p) / ((i + 1) * (1 - p));
  }
  return Math.min(1, sum);
}

/**
 * Chance of winning at least this many trades by pure luck, if the bot had NO edge.
 * "No edge" = it wins at the break-even rate implied by the bot's own average win / loss size:
 *   p0 = avgLossR / (avgWinR + avgLossR)      (falls back to 0.5 when there is no loss or R data)
 * Breakevens are ignored. null when no trade was decided. Lower = less likely to be luck.
 */
export function luckProbability(allTrades: Trade[]): number | null {
  const trades = closedTrades(allTrades);
  const winners = trades.filter((t) => outcomeOf(t) === 'WIN');
  const losers = trades.filter((t) => outcomeOf(t) === 'LOSS');
  const decided = winners.length + losers.length;
  if (decided === 0) return null;
  if (winners.length === 0) return 1;

  let p0 = 0.5;
  if (losers.length > 0) {
    const avgW = winners.reduce((s, t) => s + rMultiple(t), 0) / winners.length;
    const avgL = losers.reduce((s, t) => s - rMultiple(t), 0) / losers.length;
    if (avgW + avgL > 0) p0 = Math.min(0.99, Math.max(0.01, avgL / (avgW + avgL)));
  }
  return binomialTail(decided, winners.length, p0);
}
