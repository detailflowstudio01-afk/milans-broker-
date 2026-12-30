import type { AccountState, ChallengeState, SymbolId, Trade } from '@/types';
import { SYMBOL_META, SYMBOLS } from '@/config/defaults';
import { computeMetrics, luckProbability, type Metrics } from './metrics';
import { learn, type LearningStats } from './learning';

/**
 * Weekly report + readiness verdict, built for a ONE-WEEK test.
 *
 * One trade per market per day means a week yields only a handful of trades, so a fixed
 * "30 trades" bar can never be met. Instead:
 *   - During the week: IN PROGRESS (+ a live ON COURSE / OFF COURSE hint).
 *     It only turns NOT READY early if an account is stopped or the drawdown limit is breached.
 *   - When the week ends (or the challenge ends early): a real answer.
 *       READY        every check passes AND the luck check passes
 *       NOT READY    a core check fails (profit factor, drawdown, win rate, expectancy)
 *       EXTEND TEST  too few trades, or good numbers that could still be luck -> run another week
 *
 * Profit factor > 1.2 and drawdown < 30% come from the project notes.
 * minWinRate, minTrades and maxLuckProbability are ASSUMPTIONS – tune them.
 */
export const READINESS = {
  /** Closed trades needed to judge a finished week. Fewer -> EXTEND TEST. */
  minTrades: 4,
  minProfitFactor: 1.2,
  maxDrawdownPct: 30,
  minWinRate: 35,
  /** Max acceptable chance that the result is luck (0.15 = 15%) */
  maxLuckProbability: 0.15,
};

export type Verdict = 'IN PROGRESS' | 'NOT READY' | 'EXTEND TEST' | 'READY';
export type Trajectory = 'TOO EARLY' | 'ON COURSE' | 'OFF COURSE';

export interface Check { label: string; pass: boolean; detail: string }

export interface Report {
  generatedAt: number;
  challengeDay: number;
  daysLeft: number;
  weekComplete: boolean;
  combined: Metrics;
  bySymbol: Record<SymbolId, Metrics>;
  accounts: Record<SymbolId, { balance: number; equity: number; locked: AccountState['locked'] }>;
  learning: LearningStats;
  /** Chance the win count is pure luck (null until a trade is decided) */
  luckProbability: number | null;
  verdict: Verdict;
  /** Only while IN PROGRESS */
  trajectory: Trajectory | null;
  checks: Check[];
  note: string;
}

const DAY_MS = 86_400_000;
const fmtPf = (v: number) => (v === Infinity ? '∞' : v.toFixed(2));
const pct = (v: number) => `${Math.round(v * 100)}%`;

export function buildReport(
  trades: Trade[],
  accounts: Record<SymbolId, AccountState>,
  challenge: ChallengeState,
  now = Date.now(),
  th = READINESS,
): Report {
  const symbols = Object.keys(accounts) as SymbolId[];
  const startTotal = symbols.reduce((s, k) => s + accounts[k].startBalance, 0);
  const combined = computeMetrics(trades, startTotal);
  const bySymbol = Object.fromEntries(
    symbols.map((k) => [k, computeMetrics(trades.filter((t) => t.symbol === k), accounts[k].startBalance)]),
  ) as Record<SymbolId, Metrics>;

  const n = combined.trades;
  const open = trades.filter((t) => t.status !== 'CLOSED').length;
  const luck = luckProbability(trades);

  // ---------- Where are we in the week? ----------
  const started = challenge.startedAt != null;
  const elapsed = started ? now - (challenge.startedAt as number) : 0;
  const ended = challenge.status === 'PASSED' || challenge.status === 'FAILED';
  const weekComplete = started && (elapsed >= challenge.durationDays * DAY_MS || ended);
  const daysLeft = started ? Math.max(0, Math.ceil(challenge.durationDays - elapsed / DAY_MS)) : challenge.durationDays;

  const stopped = symbols.some((k) => accounts[k].locked === 'STOP_LEVEL' || accounts[k].locked === 'EQUITY_PROTECTION');
  const ddBreached = combined.maxDrawdownPct >= th.maxDrawdownPct;

  const core: Check[] = [
    { label: 'Profit factor', pass: combined.profitFactor > th.minProfitFactor, detail: `${fmtPf(combined.profitFactor)} (need > ${th.minProfitFactor})` },
    { label: 'Max drawdown', pass: combined.maxDrawdownPct < th.maxDrawdownPct, detail: `${combined.maxDrawdownPct.toFixed(1)}% (need < ${th.maxDrawdownPct}%)` },
    { label: 'Win rate', pass: combined.winRate >= th.minWinRate, detail: `${combined.winRate.toFixed(0)}% (need >= ${th.minWinRate}%)` },
    { label: 'Expectancy', pass: combined.expectancy > 0, detail: `$${combined.expectancy.toFixed(2)} per trade (need > 0)` },
  ];
  const luckCheck: Check = {
    label: 'Luck check',
    pass: luck != null && luck <= th.maxLuckProbability,
    detail: luck == null ? 'no decided trades yet' : `${pct(luck)} chance this is luck (need <= ${pct(th.maxLuckProbability)})`,
  };
  const checks = [...core, luckCheck];
  const corePass = core.every((c) => c.pass);

  // ---------- Verdict ----------
  let verdict: Verdict;
  if (stopped || ddBreached) verdict = 'NOT READY';
  else if (!weekComplete) verdict = 'IN PROGRESS';
  else if (n < th.minTrades) verdict = 'EXTEND TEST';
  else if (!corePass) verdict = 'NOT READY';
  else if (!luckCheck.pass) verdict = 'EXTEND TEST';
  else verdict = 'READY';

  const trajectory: Trajectory | null =
    verdict !== 'IN PROGRESS' ? null : n < th.minTrades ? 'TOO EARLY' : corePass && luckCheck.pass ? 'ON COURSE' : 'OFF COURSE';

  // ---------- Plain-English note ----------
  let note: string;
  if (stopped) note = 'An account hit its stop level / equity protection.';
  else if (ddBreached) note = `Drawdown limit of ${th.maxDrawdownPct}% breached.`;
  else if (verdict === 'IN PROGRESS') {
    note = !started
      ? 'Waiting for the first real market data. Day 1 has not started.'
      : `Day ${challenge.day} of ${challenge.durationDays}, ${daysLeft} day(s) left. ${n} closed trade${n === 1 ? '' : 's'} so far: ${trajectory!.toLowerCase()}.`;
  } else if (verdict === 'EXTEND TEST') {
    note = n < th.minTrades
      ? `Only ${n} closed trade${n === 1 ? '' : 's'} this week (need ${th.minTrades}+ to judge). Run another week; keep the results.`
      : `Numbers look good, but there is a ${pct(luck ?? 1)} chance they are luck. Run another week to confirm.`;
  } else if (verdict === 'NOT READY') {
    note = `Failed: ${core.filter((c) => !c.pass).map((c) => c.label.toLowerCase()).join(', ')}.`;
  } else {
    note = `Passed every check over ${n} trades (${pct(luck ?? 1)} chance of luck). One week is a small sample: start Phase B small.`;
  }
  if (open > 0) note += ` ${open} trade${open === 1 ? ' is' : 's are'} still open, so the result may change.`;

  return {
    generatedAt: now,
    challengeDay: challenge.day,
    daysLeft,
    weekComplete,
    combined,
    bySymbol,
    accounts: Object.fromEntries(
      symbols.map((k) => [k, { balance: accounts[k].balance, equity: accounts[k].equity, locked: accounts[k].locked }]),
    ) as Report['accounts'],
    learning: learn(trades),
    luckProbability: luck,
    verdict,
    trajectory,
    checks,
    note,
  };
}

/** Terminal-style lines for the JARVIS UI / console. */
export function formatReport(r: Report): string[] {
  const m = r.combined;
  return [
    '══════════ WEEKLY REPORT ══════════',
    `DAY: ${r.challengeDay} / 7${r.weekComplete ? '  (WEEK COMPLETE)' : `  (${r.daysLeft} left)`}`,
    ...SYMBOLS.filter((s) => r.accounts[s]).map(
      (s) => `${SYMBOL_META[s].short} ACCOUNT: $${r.accounts[s].balance.toFixed(2)}${r.accounts[s].locked ? ` [${r.accounts[s].locked}]` : ''}`,
    ),
    '',
    `TRADES TAKEN: ${m.trades}`,
    `WINS: ${m.wins}   LOSSES: ${m.losses}   BREAKEVEN: ${m.breakevens}`,
    `WIN RATE: ${m.winRate.toFixed(0)}%`,
    `PROFIT FACTOR: ${fmtPf(m.profitFactor)}`,
    `MAX DRAWDOWN: ${m.maxDrawdownPct.toFixed(1)}%`,
    `EXPECTANCY: $${m.expectancy.toFixed(2)} / trade (${m.expectancyR.toFixed(2)}R)`,
    `AVG BRAIN SCORE: ${m.avgBrainScore.toFixed(0)}`,
    '',
    ...r.checks.map((c) => `${c.pass ? '[PASS]' : '[FAIL]'} ${c.label}: ${c.detail}`),
    '',
    r.learning.best ? `BEST CONDITIONS: ${r.learning.best.key} (${r.learning.best.avgR.toFixed(2)}R, ${r.learning.best.trades} trades)` : 'BEST CONDITIONS: not enough data',
    r.learning.worst ? `WORST CONDITIONS: ${r.learning.worst.key} (${r.learning.worst.avgR.toFixed(2)}R, ${r.learning.worst.trades} trades)` : 'WORST CONDITIONS: not enough data',
    '',
    `STATUS: ${r.verdict}${r.trajectory ? ` (${r.trajectory})` : ''}`,
    r.note,
  ];
}
