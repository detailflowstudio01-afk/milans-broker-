import type { BotSettings, Candle } from '@/types';
import { DEFAULT_SETTINGS } from '@/config/defaults';
import { sma } from '@/engine/indicators';
import type { RiskInputs, Strategy1Input } from '@/engine/strategy1';

/** Wednesday 2026-11-18 10:00 UTC – inside the London/NY session */
export const NOW = Date.UTC(2026, 10, 18, 10, 0, 0);
/** Saturday 2026-11-21 10:00 UTC – market closed */
export const SATURDAY = Date.UTC(2026, 10, 21, 10, 0, 0);
export const DAY = 86_400_000;

// enforceMinLot is pinned off so the tests never depend on that switch in defaults.ts
export const settings = (o: Partial<BotSettings> = {}): BotSettings => ({ ...DEFAULT_SETTINGS, enforceMinLot: false, ...o });

export const calm = (o: Partial<RiskInputs> = {}): RiskInputs => ({
  dailyLossUsedPct: 0,
  drawdownUsedPct: 0,
  openPositions: 0,
  tradedToday: 0,
  tradesToday: 0,
  locked: false,
  ...o,
});

// ---------- Synthetic candle builders (deterministic) ----------
interface TrendOpts { stepPct?: number; wickPct?: number; period?: number }

/** Smooth trend: each candle opens at the previous close and moves `stepPct` of `start`. */
export function trend(n: number, start: number, dir: 1 | -1, o: TrendOpts = {}): Candle[] {
  const step = start * (o.stepPct ?? 1e-4) * dir;
  const wick = start * (o.wickPct ?? 1.5e-4);
  const period = o.period ?? 3600;
  const out: Candle[] = [];
  let prev = start;
  for (let i = 0; i < n; i++) {
    const open = prev;
    const close = open + step;
    out.push({ time: i * period, open, close, high: Math.max(open, close) + wick, low: Math.min(open, close) - wick });
    prev = close;
  }
  return out;
}

/** Pure chop: closes alternate above/below `mid`. */
export function zigzag(n: number, mid: number, ampPct = 0.002): Candle[] {
  const amp = mid * ampPct;
  const wick = mid * 1.5e-4;
  const out: Candle[] = [];
  let prev = mid;
  for (let i = 0; i < n; i++) {
    const open = prev;
    const close = mid + (i % 2 ? amp : -amp);
    out.push({ time: i * 3600, open, close, high: Math.max(open, close) + wick, low: Math.min(open, close) - wick });
    prev = close;
  }
  return out;
}

/** Replace the last candle with a textbook rejection candle that pulls back to the 50 MA. */
export function withSignalCandle(
  base: Candle[],
  dir: 1 | -1,
  o: { offsetPct?: number; bodyMult?: number } = {},
): Candle[] {
  const out = base.slice();
  const n = out.length;
  const prev = out[n - 2];
  const prevBody = Math.abs(prev.close - prev.open);
  const ma = sma(out.map((c) => c.close), 50)[n - 1];
  const open = prev.close;
  const close = open + dir * prevBody * (o.bodyMult ?? 2.5);
  const tick = prevBody * 0.5;
  const off = o.offsetPct ?? 0.001; // extreme sits 0.1% beyond the MA (inside the 0.15% zone)
  const low = dir === 1 ? ma * (1 + off) : close - tick;
  const high = dir === 1 ? close + tick : ma * (1 - off);
  out[n - 1] = { time: out[n - 1].time, open, close, high, low };
  return out;
}

/** Make an EARLIER candle (idxFromEnd back) touch the 50 MA, leaving the last candle plain. */
export function withPullbackAt(base: Candle[], idxFromEnd: number, dir: 1 | -1, offsetPct = 0.001): Candle[] {
  const out = base.slice();
  const i = out.length - 1 - idxFromEnd;
  const ma = sma(out.map((c) => c.close), 50)[i];
  out[i] = dir === 1
    ? { ...out[i], low: ma * (1 + offsetPct) }
    : { ...out[i], high: ma * (1 - offsetPct) };
  return out;
}

// ---------- Ready-made Strategy 1 inputs ----------
const base = (symbol: Strategy1Input['symbol']) => ({
  symbol,
  risk: calm(),
  settings: settings(),
  newsBlocked: false,
  now: NOW,
});

export const goldBuy = (over: Partial<Strategy1Input> = {}): Strategy1Input => ({
  ...base('frxXAUUSD'),
  h1: withSignalCandle(trend(140, 2000, 1), 1),
  h4: trend(60, 2000, 1, { period: 14400 }),
  ...over,
});

export const goldSell = (over: Partial<Strategy1Input> = {}): Strategy1Input => ({
  ...base('frxXAUUSD'),
  h1: withSignalCandle(trend(140, 2000, -1), -1),
  h4: trend(60, 2000, -1, { period: 14400 }),
  ...over,
});

export const eurBuy = (over: Partial<Strategy1Input> = {}): Strategy1Input => ({
  ...base('frxEURUSD'),
  h1: withSignalCandle(trend(140, 1.1, 1), 1),
  h4: trend(60, 1.1, 1, { period: 14400 }),
  ...over,
});
