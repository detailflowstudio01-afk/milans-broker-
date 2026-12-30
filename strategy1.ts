import type {
  BotSettings,
  BrainBand,
  BrainComponents,
  BrainScore,
  Candle,
  MarketType,
  Signal,
  Strategy1Result,
  StrategyId,
  SymbolId,
} from '@/types';
import { SYMBOL_META } from '@/config/defaults';
import { atr, clamp, efficiencyRatio, last, median, sma } from './indicators';

/**
 * STRATEGY 1 – 50 MA TREND FOLLOWING
 * Primary 1H, confirmation 4H. Trades only TRENDING UP / TRENDING DOWN markets.
 *
 * ASSUMPTIONS where the spec is silent (all isolated below, easy to change):
 *  - "50 Moving Average" = SMA(50)
 *  - classifyMarket() thresholds (efficiency ratio, MA slope, crossings, ATR ratio)
 *  - Brain Score component formulas
 *  - Candle inputs are CLOSED candles; "current candle" = last closed 1H candle
 */

export const STRATEGY_1_ID: StrategyId = 'S1_MA50_TREND';

const MA_PERIOD = 50;
const PULLBACK_PCT = 0.0015; // 0.15%
const PULLBACK_LOOKBACK = 3;
const WICK_RATIO = 0.4;
const MIN_H1 = 130;
const MIN_H4 = MA_PERIOD + 5;

const WEIGHTS: Record<keyof BrainComponents, number> = {
  trendQuality: 0.25,
  setupQuality: 0.25,
  marketStructure: 0.15,
  volatilityQuality: 0.15,
  marketClarity: 0.1,
  riskConditions: 0.1,
};

export interface RiskInputs {
  dailyLossUsedPct: number;
  drawdownUsedPct: number;
  /** Open trades on THIS market */
  openPositions: number;
  /** Trades already taken today on THIS market (open or closed) */
  tradedToday: number;
  /** Trades taken today across all markets */
  tradesToday: number;
  /** Daily loss lock / equity protection / stop level active */
  locked: boolean;
}

export interface Strategy1Input {
  symbol: SymbolId;
  /** CLOSED 1H candles, oldest -> newest */
  h1: Candle[];
  /** CLOSED 4H candles, oldest -> newest */
  h4: Candle[];
  risk: RiskInputs;
  settings: BotSettings;
  /** From the news filter service (true = high-impact news window active) */
  newsBlocked: boolean;
  now: number; // epoch ms
}

// ---------- Brain band ----------
export function bandFor(score: number): { band: BrainBand; label: string } {
  if (score >= 95) return { band: 'EXCEPTIONAL', label: '🟢 Exceptional Conditions' };
  if (score >= 80) return { band: 'STRONG', label: '🟢 Strong Conditions' };
  if (score >= 70) return { band: 'ALLOWED', label: '🟡 Trade Allowed' };
  return { band: 'NO_TRADE', label: '🔴 No Trade' };
}

export function isSessionOpen(now: number): boolean {
  const d = new Date(now);
  const day = d.getUTCDay();
  if (day === 0 || day === 6) return false;
  const h = d.getUTCHours();
  return h >= 7 && h < 16; // London open through NY overlap (UTC)
}

// ---------- Market type ----------
export function classifyMarket(h1: Candle[], ma: number[], atrArr: number[]): MarketType {
  const n = h1.length;
  const a = last(atrArr);
  const med = median(atrArr.slice(-100));
  if (!(a > 0) || !(med > 0)) return 'NO TRADE';
  const ratio = a / med;
  if (ratio > 2 || ratio < 0.5) return 'NO TRADE'; // abnormal volatility

  const closes = h1.map((c) => c.close);
  const er = efficiencyRatio(closes, 20);
  let crosses = 0;
  for (let i = n - 20; i < n; i++) {
    if (closes[i] > ma[i] !== closes[i - 1] > ma[i - 1]) crosses++;
  }
  if (crosses >= 3 || er < 0.2) return 'CHOPPY';

  const slope = (ma[n - 1] - ma[n - 11]) / a; // MA move over 10 bars, in ATRs
  if (Math.abs(slope) < 0.25) return 'SIDEWAYS';
  return slope > 0 ? 'TRENDING UP' : 'TRENDING DOWN';
}

// ---------- Rejections ----------
type RejectCode =
  | 'DATA' | 'RISK' | 'TRADED_TODAY' | 'OPEN_TRADE' | 'DAILY_LIMIT'
  | 'NO_TRADE' | 'CHOPPY' | 'SIDEWAYS' | 'SESSION' | 'NEWS'
  | 'MA_SIDE' | 'H4' | 'PULLBACK' | 'REJECTION' | 'BODY' | 'BRAIN';

function rejectionLines(code: RejectCode, name: string, dir: 1 | -1, min: number) {
  const side = dir === 1 ? 'above' : 'below';
  const t: Record<RejectCode, [string, string]> = {
    DATA: ['Insufficient market data', `Still loading enough ${name} history to judge conditions. No trades until the data is ready.`],
    RISK: ['Below Risk Threshold', 'Risk management is protecting your account. No new trades until limits reset.'],
    TRADED_TODAY: ['Trade already taken today', `${name} already traded today. One trade per market per day keeps discipline.`],
    OPEN_TRADE: ['Trade already open', `A ${name} trade is already open. The bot is managing it, not hunting for new ones.`],
    DAILY_LIMIT: ['Daily trade limit reached', 'Daily trade limit reached. Discipline means stopping here for today.'],
    NO_TRADE: ['No Trade Market', `${name} volatility is abnormal. Marked NO TRADE; staying out is the correct decision.`],
    CHOPPY: ['Choppy Market', `${name} is currently choppy. Capital protection mode prefers no trades.`],
    SIDEWAYS: ['Sideways Market', `${name} is moving sideways with no real trend. Staying out is the correct decision.`],
    SESSION: ['Session closed', `Outside the London/New York session. ${name} is not scanned right now.`],
    NEWS: ['News Filter Active', `High-impact news is near. The bot avoids ${name} until the volatility spike passes.`],
    MA_SIDE: [`Price not holding ${side} 50 MA`, `${name} trend exists but the last two 1H closes are not both ${side} the 50 MA.`],
    H4: ['4H trend not aligned', `${name} 1H looks promising but the 4H chart disagrees. Waiting for both to agree.`],
    PULLBACK: ['No pullback', `${name} trend is strong but no pullback confirmation exists.`],
    REJECTION: ['No rejection candle', `${name} pulled back, but there is no rejection candle showing buyers/sellers stepping in.`],
    BODY: ['Candle body not larger than previous', `${name} momentum is not building yet. The signal candle is too weak.`],
    BRAIN: [`Brain Score below ${min}`, `No setup currently qualifies. Conditions score is below your minimum of ${min}. Staying out is the correct decision.`],
  };
  return { rejection: `Rejected: ${t[code][0]}`, coach: t[code][1] };
}

// ---------- Brain Score ----------
const makeBrain = (c: BrainComponents): BrainScore => {
  const total = Math.round(
    (Object.keys(WEIGHTS) as (keyof BrainComponents)[]).reduce((s, k) => s + c[k] * WEIGHTS[k], 0),
  );
  return { total, components: c, ...bandFor(total) };
};

const zeroBrain = (): BrainScore =>
  makeBrain({ trendQuality: 0, volatilityQuality: 0, marketStructure: 0, riskConditions: 0, setupQuality: 0, marketClarity: 0 });

// ---------- Main ----------
export function evaluateStrategy1(input: Strategy1Input): Strategy1Result {
  const { symbol, h1, h4, risk, settings, newsBlocked, now } = input;
  const name = SYMBOL_META[symbol].name;
  const min = settings.minBrainScore;

  const done = (
    code: RejectCode, brain: BrainScore, marketType: MarketType, dir: 1 | -1 = 1,
  ): Strategy1Result => ({ symbol, signal: null, brain, marketType, ...rejectionLines(code, name, dir, min) });

  if (h1.length < MIN_H1 || h4.length < MIN_H4) return done('DATA', zeroBrain(), 'NO TRADE');

  // ---------- Indicators ----------
  const closes = h1.map((c) => c.close);
  const ma = sma(closes, MA_PERIOD);
  const atrArr = atr(h1, 14);
  const h4Ma = sma(h4.map((c) => c.close), MA_PERIOD);
  const a = last(atrArr);

  const curr = last(h1);
  const prev = last(h1, 1);
  const maC = last(ma);
  const maP = last(ma, 1);

  const marketType = classifyMarket(h1, ma, atrArr);
  const trending = marketType === 'TRENDING UP' || marketType === 'TRENDING DOWN';
  const dir: 1 | -1 = trending ? (marketType === 'TRENDING UP' ? 1 : -1) : curr.close >= maC ? 1 : -1;

  // ---------- Strategy conditions ----------
  const maSide = dir * (curr.close - maC) > 0 && dir * (prev.close - maP) > 0;
  const h4Aligned = dir * (last(h4).close - last(h4Ma)) > 0;

  const look = h1.slice(-PULLBACK_LOOKBACK);
  const lookMa = ma.slice(-PULLBACK_LOOKBACK);
  const pullback = look.some((k, i) =>
    dir === 1 ? k.low <= lookMa[i] * (1 + PULLBACK_PCT) : k.high >= lookMa[i] * (1 - PULLBACK_PCT),
  );

  const range = curr.high - curr.low;
  const rejectionCandle =
    range > 0 &&
    (dir === 1
      ? curr.close > curr.open && Math.min(curr.open, curr.close) - curr.low >= WICK_RATIO * range
      : curr.close < curr.open && curr.high - Math.max(curr.open, curr.close) >= WICK_RATIO * range);

  const bodyExpands = Math.abs(curr.close - curr.open) > Math.abs(prev.close - prev.open);

  // ---------- Brain Score ----------
  const er = efficiencyRatio(closes, 20);
  const med = median(atrArr.slice(-100));
  const vr = med > 0 ? a / med : 0;
  const slopeAtr = Math.abs(ma[ma.length - 1] - ma[ma.length - 11]) / a;
  let crosses = 0;
  for (let i = closes.length - 20; i < closes.length; i++) {
    if (closes[i] > ma[i] !== closes[i - 1] > ma[i - 1]) crosses++;
  }

  const chunks = [0, 1, 2].map((i) => {
    const s = h1.slice(h1.length - 30 + i * 10, h1.length - 20 + i * 10);
    return { hi: Math.max(...s.map((k) => k.high)), lo: Math.min(...s.map((k) => k.low)) };
  });
  const structN = dir === 1
    ? +(chunks[1].hi > chunks[0].hi) + +(chunks[2].hi > chunks[1].hi) + +(chunks[1].lo > chunks[0].lo) + +(chunks[2].lo > chunks[1].lo)
    : +(chunks[1].hi < chunks[0].hi) + +(chunks[2].hi < chunks[1].hi) + +(chunks[1].lo < chunks[0].lo) + +(chunks[2].lo < chunks[1].lo);

  const brain = makeBrain({
    trendQuality: trending ? clamp(slopeAtr / 1.5) * 50 + clamp(er / 0.5) * 30 + (h4Aligned ? 20 : 0) : 0,
    volatilityQuality: vr >= 0.8 && vr <= 1.5 ? 100 : vr < 0.8 ? clamp(vr / 0.8) * 100 : clamp(1 - (vr - 1.5)) * 100,
    marketStructure: (structN / 4) * 100,
    marketClarity: clamp(clamp(er / 0.4) - crosses * 0.2) * 100,
    setupQuality: (+maSide + +pullback + +rejectionCandle + +bodyExpands) * 25,
    riskConditions: risk.locked
      ? 0
      : clamp(1 - (risk.dailyLossUsedPct / 100) * 0.5 - (risk.drawdownUsedPct / 100) * 0.5 - (risk.openPositions > 0 ? 0.2 : 0)) * 100,
  });

  // ---------- Gates – first failure is the logged rejection ----------
  if (risk.locked) return done('RISK', brain, marketType, dir);
  if (risk.tradedToday >= 1) return done('TRADED_TODAY', brain, marketType, dir);
  if (risk.openPositions > 0) return done('OPEN_TRADE', brain, marketType, dir);
  if (risk.tradesToday >= settings.maxTradesPerDay) return done('DAILY_LIMIT', brain, marketType, dir);
  if (marketType === 'NO TRADE') return done('NO_TRADE', brain, marketType, dir);
  if (marketType === 'CHOPPY') return done('CHOPPY', brain, marketType, dir);
  if (marketType === 'SIDEWAYS') return done('SIDEWAYS', brain, marketType, dir);
  if (settings.sessionFilter && !isSessionOpen(now)) return done('SESSION', brain, marketType, dir);
  if (settings.newsFilterEnabled && newsBlocked) return done('NEWS', brain, marketType, dir);
  if (!maSide) return done('MA_SIDE', brain, marketType, dir);
  if (!h4Aligned) return done('H4', brain, marketType, dir);
  if (!pullback) return done('PULLBACK', brain, marketType, dir);
  if (!rejectionCandle) return done('REJECTION', brain, marketType, dir);
  if (!bodyExpands) return done('BODY', brain, marketType, dir);
  if (brain.total < min) return done('BRAIN', brain, marketType, dir);

  // ---------- Signal ----------
  const meta = SYMBOL_META[symbol];
  const entry = curr.close;
  const rawDist = dir === 1 ? entry - curr.low : curr.high - entry; // SL beyond rejection candle extreme
  const minStopApplied = rawDist < meta.minStop;
  const dist = Math.max(rawDist, meta.minStop);
  const word = dir === 1 ? 'bullish' : 'bearish';

  const signal: Signal = {
    symbol,
    strategyId: STRATEGY_1_ID,
    direction: dir === 1 ? 'BUY' : 'SELL',
    entry,
    stopLoss: entry - dir * dist,
    breakevenTrigger: entry + dir * dist * settings.breakevenR,
    partialTarget: entry + dir * dist * settings.partialTpR,
    takeProfit: entry + dir * dist * settings.finalTpR,
    riskDistance: dist,
    atr: a,
    minStopApplied,
    brainScore: brain.total,
    reasons: [
      `✅ ${dir === 1 ? 'Above' : 'Below'} 50 MA`,
      '✅ Pullback confirmed',
      `✅ ${dir === 1 ? 'Bullish' : 'Bearish'} rejection candle`,
      `✅ Higher timeframe ${word}`,
      '✅ Session active',
      '✅ News filter clear',
      `✅ Brain Score ${brain.total}`,
    ],
  };

  return {
    symbol,
    signal,
    brain,
    marketType,
    rejection: null,
    coach: `${name} ${signal.direction} setup qualifies: trend, 4H agreement, pullback and rejection candle all line up. Brain Score ${brain.total}/100.`,
  };
}
