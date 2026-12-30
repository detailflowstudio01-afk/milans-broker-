import type { Trade } from '@/types';
import { bandFor } from '@/engine/strategy1';
import { closedTrades, outcomeOf, rMultiple } from './metrics';

/**
 * LEARNING ENGINE – statistics only.
 * Pure functions: they read closed trades and describe which conditions worked.
 * They NEVER change settings or strategy rules, and never mutate their input.
 */

export interface Bucket {
  key: string;
  trades: number;
  wins: number;
  winRate: number; // % of decided trades
  avgR: number;
  profitFactor: number;
}

export interface Insight {
  dimension: 'marketType' | 'session' | 'brainBand';
  key: string;
  avgR: number;
  trades: number;
}

export interface LearningStats {
  byMarketType: Bucket[];
  bySymbol: Bucket[];
  byDirection: Bucket[];
  bySession: Bucket[];
  byBrainBand: Bucket[];
  byExitReason: Bucket[];
  /** Best / worst conditions among buckets with enough trades. Null when there isn't enough data. */
  best: Insight | null;
  worst: Insight | null;
  minSample: number;
}

export const sessionOf = (entryTime: number): string => {
  const h = new Date(entryTime).getUTCHours();
  if (h >= 7 && h < 12) return 'LONDON (07-12 UTC)';
  if (h >= 12 && h < 16) return 'NEW YORK (12-16 UTC)';
  return 'OFF-SESSION';
};

function group(trades: Trade[], keyOf: (t: Trade) => string): Bucket[] {
  const map = new Map<string, Trade[]>();
  for (const t of trades) {
    const k = keyOf(t);
    map.set(k, [...(map.get(k) ?? []), t]);
  }
  return [...map.entries()]
    .map(([key, list]) => {
      const wins = list.filter((t) => outcomeOf(t) === 'WIN').length;
      const losses = list.filter((t) => outcomeOf(t) === 'LOSS').length;
      const gp = list.reduce((s, t) => s + Math.max(0, t.realizedPnl), 0);
      const gl = list.reduce((s, t) => s + Math.max(0, -t.realizedPnl), 0);
      return {
        key,
        trades: list.length,
        wins,
        winRate: wins + losses ? (wins / (wins + losses)) * 100 : 0,
        avgR: list.reduce((s, t) => s + rMultiple(t), 0) / list.length,
        profitFactor: gl === 0 ? (gp > 0 ? Infinity : 0) : gp / gl,
      };
    })
    .sort((a, b) => b.avgR - a.avgR);
}

export function learn(allTrades: Trade[], minSample = 3): LearningStats {
  const trades = closedTrades(allTrades);

  const byMarketType = group(trades, (t) => t.marketType);
  const bySession = group(trades, (t) => sessionOf(t.entryTime));
  const byBrainBand = group(trades, (t) => bandFor(t.brainScore).band);

  // Compare buckets WITHIN one dimension (a single bucket has nothing to be compared with), and
  // report the dimension with the widest gap between its best and worst bucket.
  const dims: [Insight['dimension'], Bucket[]][] = [
    ['marketType', byMarketType],
    ['session', bySession],
    ['brainBand', byBrainBand],
  ];
  let best: Insight | null = null;
  let worst: Insight | null = null;
  let widest = -Infinity;
  for (const [dimension, buckets] of dims) {
    const ok = buckets.filter((b) => b.trades >= minSample); // already sorted best -> worst
    if (ok.length < 2) continue;
    const hi = ok[0];
    const lo = ok[ok.length - 1];
    if (hi.avgR - lo.avgR > widest) {
      widest = hi.avgR - lo.avgR;
      best = { dimension, key: hi.key, avgR: hi.avgR, trades: hi.trades };
      worst = { dimension, key: lo.key, avgR: lo.avgR, trades: lo.trades };
    }
  }

  return {
    byMarketType,
    bySymbol: group(trades, (t) => t.symbol),
    byDirection: group(trades, (t) => t.direction),
    bySession,
    byBrainBand,
    byExitReason: group(trades, (t) => t.closeReason ?? 'UNKNOWN'),
    best,
    worst,
    minSample,
  };
}
