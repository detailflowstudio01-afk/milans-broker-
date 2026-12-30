/**
 * ADAPTIVE TARGETS – daily, weekly and monthly profit goals that grow with the account.
 *
 *  - A target is a $ profit goal for the period, set at the start of the period as a % of the
 *    balance at that moment. A bigger balance therefore means a bigger target next time.
 *  - After EVERY closed trade the progress is recalculated. Once the goal is hit, the next goal
 *    becomes 2x what has been made ("make $10 -> next target $20").
 *  - Discipline level: after each day with trades, the level goes UP if the daily target was hit
 *    with no manual closes and no risk locks, DOWN after a losing day or a risk lock, and is
 *    unchanged otherwise (including days with no trades: staying out is not a failure).
 *    Level changes the % used for all future targets (+/-10% per level).
 *  - Deposits are never counted as profit.
 *
 * Defaults are my own choice (the owner asked me to pick them). Tune them in TARGET_RULES.
 */

export type Period = 'daily' | 'weekly' | 'monthly';

export interface PeriodTarget {
  period: Period;
  key: string;
  /** Balance at the start of the period (deposits are added in, so they never count as profit) */
  startBalance: number;
  /** $ profit that counts as "target hit" */
  baseTarget: number;
  /** Current goal: baseTarget until hit, then 2x the profit made so far */
  target: number;
  /** $ profit so far (net of fees) */
  achieved: number;
  hit: boolean;
  hitAt: number | null;
  trades: number;
}

export interface PeriodResult {
  period: Period;
  key: string;
  startBalance: number;
  target: number;
  achieved: number;
  hit: boolean;
  trades: number;
  level: number;
}

export interface TargetsState {
  /** Discipline level, TARGET_RULES.minLevel .. maxLevel */
  level: number;
  /** Goals scale with the risk this person takes: riskPct / TARGET_REFERENCE_RISK_PCT (1 at 20% risk) */
  scale?: number;
  daily: PeriodTarget;
  weekly: PeriodTarget;
  monthly: PeriodTarget;
  /** Rule breaches today: they stop the discipline level from rising */
  breaches: { key: string; manualCloses: number; riskLocks: number };
  history: PeriodResult[];
}

export const TARGET_RULES = {
  /** % of the period-start balance, at level 0 */
  basePct: { daily: 20, weekly: 50, monthly: 100 } as Record<Period, number>,
  /** Floors in $, so tiny accounts still get a meaningful goal */
  minTarget: { daily: 0.2, weekly: 0.5, monthly: 1 } as Record<Period, number>,
  stretchMultiple: 2,
  /** Each level changes the target % by this fraction (level 3 = +30%) */
  levelStep: 0.1,
  minLevel: -3,
  maxLevel: 10,
  historyLimit: 90,
};

const round2 = (v: number) => Math.round(v * 100) / 100;
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

export const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const monthKey = (ms: number) => new Date(ms).toISOString().slice(0, 7);
/** Monday (UTC) of the week, as YYYY-MM-DD */
export const weekKey = (ms: number) => {
  const d = new Date(ms);
  const sinceMonday = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - sinceMonday)).toISOString().slice(0, 10);
};

/** The target percentages in TARGET_RULES are meant for this risk per trade. */
export const TARGET_REFERENCE_RISK_PCT = 20;

export const levelFactor = (level: number) => 1 + TARGET_RULES.levelStep * level;

export function computeBaseTarget(period: Period, startBalance: number, level: number, scale = 1): number {
  const raw = (startBalance * TARGET_RULES.basePct[period]) / 100 * levelFactor(level) * scale;
  return round2(Math.max(TARGET_RULES.minTarget[period], raw));
}

function makePeriod(period: Period, key: string, startBalance: number, level: number, scale = 1): PeriodTarget {
  const baseTarget = computeBaseTarget(period, startBalance, level, scale);
  return { period, key, startBalance, baseTarget, target: baseTarget, achieved: 0, hit: false, hitAt: null, trades: 0 };
}

export function createTargets(now: number, balance: number, level = 0, scale = 1): TargetsState {
  return {
    level,
    scale,
    daily: makePeriod('daily', dayKey(now), balance, level, scale),
    weekly: makePeriod('weekly', weekKey(now), balance, level, scale),
    monthly: makePeriod('monthly', monthKey(now), balance, level, scale),
    breaches: { key: dayKey(now), manualCloses: 0, riskLocks: 0 },
    history: [],
  };
}

export class TargetTracker {
  constructor(public state: TargetsState) {}

  /** Roll over to new day / week / month when the clock has moved on. Cheap; call it often. */
  sync(now: number, balance: number): void {
    const s = this.state;
    const dk = dayKey(now);
    if (s.daily.key !== dk) {
      this.finishDay();
      s.daily = makePeriod('daily', dk, balance, s.level, s.scale ?? 1);
      s.breaches = { key: dk, manualCloses: 0, riskLocks: 0 };
    }
    const wk = weekKey(now);
    if (s.weekly.key !== wk) {
      this.archive(s.weekly);
      s.weekly = makePeriod('weekly', wk, balance, s.level, s.scale ?? 1);
    }
    const mk = monthKey(now);
    if (s.monthly.key !== mk) {
      this.archive(s.monthly);
      s.monthly = makePeriod('monthly', mk, balance, s.level, s.scale ?? 1);
    }
  }

  /** A trade just closed (fees already taken). Returns the periods whose target was hit by it. */
  onTradeClosed(now: number, balance: number): PeriodTarget[] {
    this.sync(now, balance);
    return this.record(now, balance, true);
  }

  /** Income that is not a trade (e.g. fees credited to the owner). */
  onIncome(now: number, balance: number): PeriodTarget[] {
    this.sync(now, balance);
    return this.record(now, balance, false);
  }

  /** Money deposited: raise the starting line so it is not mistaken for profit, and scale the targets. */
  onCapitalAdded(amount: number, balance: number): void {
    const s = this.state;
    for (const p of [s.daily, s.weekly, s.monthly]) {
      p.startBalance = round6(p.startBalance + amount);
      p.baseTarget = computeBaseTarget(p.period, p.startBalance, s.level, s.scale ?? 1);
      p.achieved = round6(balance - p.startBalance);
      p.target = p.hit ? Math.max(p.baseTarget, round2(p.achieved * TARGET_RULES.stretchMultiple)) : p.baseTarget;
    }
  }

  onManualClose(): void { this.state.breaches.manualCloses++; }
  onRiskLock(): void { this.state.breaches.riskLocks++; }

  private record(now: number, balance: number, countTrade: boolean): PeriodTarget[] {
    const s = this.state;
    const hits: PeriodTarget[] = [];
    for (const p of [s.daily, s.weekly, s.monthly]) {
      p.achieved = round6(balance - p.startBalance);
      if (countTrade) p.trades++;
      if (!p.hit && p.achieved >= p.baseTarget) {
        p.hit = true;
        p.hitAt = now;
        hits.push(p);
      }
      p.target = p.hit ? Math.max(p.baseTarget, round2(p.achieved * TARGET_RULES.stretchMultiple)) : p.baseTarget;
    }
    return hits;
  }

  private finishDay(): void {
    const s = this.state;
    const d = s.daily;
    const b = s.breaches;
    if (d.trades > 0) {
      if (d.hit && b.manualCloses === 0 && b.riskLocks === 0) s.level = Math.min(TARGET_RULES.maxLevel, s.level + 1);
      else if (d.achieved < 0 || b.riskLocks > 0) s.level = Math.max(TARGET_RULES.minLevel, s.level - 1);
    }
    this.archive(d);
  }

  private archive(p: PeriodTarget): void {
    const s = this.state;
    s.history.push({ period: p.period, key: p.key, startBalance: p.startBalance, target: p.baseTarget, achieved: p.achieved, hit: p.hit, trades: p.trades, level: s.level });
    if (s.history.length > TARGET_RULES.historyLimit) s.history.splice(0, s.history.length - TARGET_RULES.historyLimit);
  }
}
