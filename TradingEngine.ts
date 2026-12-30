import type {
  AccountState,
  BotSettings,
  Candle,
  ChallengeState,
  CloseReason,
  CoachMessage,
  EngineEvent,
  Signal,
  Strategy1Result,
  SymbolId,
  Trade,
} from '@/types';
import { MIN_DEPOSIT, SYMBOL_META } from '@/config/defaults';
import { TARGET_REFERENCE_RISK_PCT, TargetTracker, createTargets, weekKey, type PeriodTarget, type TargetsState } from '@/targets/targets';
import { evaluateStrategy1, STRATEGY_1_ID } from './strategy1';
import { computeRisk, evaluateChallenge, isWeekendWindow, sizePosition, type RiskSnapshot } from './riskManager';

/**
 * TradingEngine – runs Strategy 1 (50 MA Trend Following) on real Deriv prices
 * with simulated execution.
 *
 * ACCOUNTS: every market has its OWN independent account (Gold $15, EUR $15).
 * Daily loss lock, equity protection and the $6 stop level apply PER ACCOUNT:
 * Gold hitting $6 stops Gold only; EUR keeps trading.
 *
 * CHALLENGE: Day 1 begins when the first REAL market data is received
 * (see setDataSource / onTick / evaluate). Simulated fallback data never starts it.
 *
 * No DOM / network dependencies: runs in a Web Worker and is unit-testable.
 */

export interface EngineHooks {
  onEvent: (e: EngineEvent) => void;
  onPersist: (s: {
    accounts: Record<SymbolId, AccountState>;
    trades: Trade[];
    challenge: ChallengeState;
    targets: TargetsState;
  }) => void;
  /** Called when a profitable trade closes and the owner's performance fee was taken */
  onFee?: (f: FeeEvent) => void;
  /** Rejection reasons, sizing logs, trade management logs */
  onLog: (m: CoachMessage) => void;
}

export interface FeeEvent {
  userId?: string;
  tradeId: string;
  symbol: SymbolId;
  amount: number;
  feeRate: number;
  grossProfit: number;
  at: number;
}

export interface EngineOptions {
  /** Share of each profitable trade paid to the owner (0 for the owner, 0.2 for members) */
  feeRate?: number;
  /** Restore targets from a saved state */
  targets?: TargetsState;
  userId?: string;
  /** Risk per trade for THIS user, in % of balance. Omit to follow settings.riskPerTradePct (the owner). */
  riskPerTradePct?: number;
}

type Accounts = Record<SymbolId, AccountState>;
type FillKind = 'entry' | 'limit' | 'stop' | 'market';

const utcDayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export class TradingEngine {
  private running = false;
  private realData = true;
  private lastPrice: Partial<Record<SymbolId, number>> = {};
  private dangerNotified = false;
  private lastTickAt: Partial<Record<SymbolId, number>> = {};
  private targets: TargetTracker;

  constructor(
    private accounts: Accounts,
    private trades: Trade[],
    private challenge: ChallengeState,
    private getSettings: () => BotSettings,
    private hooks: EngineHooks,
    private simulated = true,
    private opts: EngineOptions = {},
  ) {
    const scale = this.riskPct() / TARGET_REFERENCE_RISK_PCT;
    this.targets = new TargetTracker(opts.targets ?? createTargets(Date.now(), this.totalBalance(), 0, scale));
    this.targets.state.scale = scale; // restored targets follow the CURRENT risk setting
  }

  private riskPct(): number {
    return this.opts.riskPerTradePct ?? this.getSettings().riskPerTradePct;
  }

  // ---------- Control ----------
  start() { this.running = true; }
  stop() { this.running = false; }
  isRunning = () => this.running;
  setSimulated(v: boolean) { this.simulated = v; }
  /** 'simulation' = fallback feed. Only 'real' data can start Day 1. */
  setDataSource(kind: 'real' | 'simulation') { this.realData = kind === 'real'; }
  snapshot() { return { accounts: this.accounts, trades: this.trades, challenge: this.challenge, targets: this.targets.state }; }
  totalBalance = () => this.symbols().reduce((s, k) => s + this.accounts[k].balance, 0);
  openTrades = () => this.trades.filter((t) => t.status !== 'CLOSED');
  private symbols = () => Object.keys(this.accounts) as SymbolId[];

  /** Call when real market data (history or ticks) first arrives. Idempotent. */
  markRealData(now = Date.now()) {
    if (!this.realData || this.challenge.startedAt != null) return;
    this.challenge = { ...this.challenge, startedAt: now, day: 1 };
    this.log('ok', 'Day 1 begins: first real market data received', undefined, now);
    this.hooks.onEvent({ type: 'CHALLENGE_STARTED', startedAt: now });
    this.persist(now);
  }

  // ---------- Logging ----------
  private log(level: CoachMessage['level'], text: string, symbol?: SymbolId, now = Date.now()) {
    this.hooks.onLog({ id: `${now}-${Math.random().toString(36).slice(2, 6)}`, time: now, level, text, symbol });
  }

  private tradeLog(t: Trade, text: string, now = Date.now()) {
    t.log.push({ time: now, text });
    this.log('info', text, t.symbol, now);
  }

  // ---------- Strategy evaluation ----------
  evaluate(symbol: SymbolId, h1: Candle[], h4: Candle[], now = Date.now(), newsBlocked = false): Strategy1Result {
    this.markRealData(now);
    this.rollDay(now);
    this.targets.sync(now, this.totalBalance());
    this.enforceWeekend(now);
    const settings = this.getSettings();
    const acct = this.accounts[symbol];
    const risk = computeRisk(acct, settings);

    let result = evaluateStrategy1({
      symbol, h1, h4, settings, now, newsBlocked,
      risk: {
        dailyLossUsedPct: risk.dailyLossUsedPct,
        drawdownUsedPct: risk.drawdownUsedPct,
        openPositions: this.openTrades().filter((t) => t.symbol === symbol).length,
        tradedToday: acct.dayTrades,
        tradesToday: this.symbols().reduce((s, k) => s + this.accounts[k].dayTrades, 0),
        locked: acct.locked !== null,
      },
    });

    // Stale-feed guard: never open a trade on an old price. Only applies once ticks have been seen.
    const seen = this.lastTickAt[symbol];
    if (result.signal && settings.maxDataAgeSec > 0 && seen != null && now - seen > settings.maxDataAgeSec * 1000) {
      result = {
        ...result,
        signal: null,
        rejection: 'Rejected: Stale market data',
        coach: `${SYMBOL_META[symbol].name} price feed looks stale (no tick for ${Math.round((now - seen) / 1000)}s). Skipping the trade.`,
      };
    }

    // Weekend window: no new entries (a trade opened now would have to be closed straight away).
    if (result.signal && settings.closeBeforeWeekend && isWeekendWindow(now, settings.weekendCloseHourUtc)) {
      result = {
        ...result,
        signal: null,
        rejection: 'Rejected: Weekend close window',
        coach: 'The market is about to close for the weekend. No new trades until Monday.',
      };
    }

    // Daily target reached: bank the day. Open trades keep running; no new entries until tomorrow.
    if (result.signal && settings.stopAfterDailyTarget && this.targets.state.daily.hit) {
      result = {
        ...result,
        signal: null,
        rejection: 'Rejected: Daily target reached (profit protected)',
        coach: `Daily target reached. The bot is done for today to protect the gains.`,
      };
    }

    if (result.rejection) this.log('info', result.rejection, symbol, now); // exact reason

    if (this.running && result.signal && !acct.locked) this.open(result.signal, result, now);
    return result;
  }

  // ---------- Execution ----------
  private open(signal: Signal, result: Strategy1Result, now: number) {
    const s = this.getSettings();
    const meta = SYMBOL_META[signal.symbol];
    const acct = this.accounts[signal.symbol];
    const sz = sizePosition(acct.balance, this.riskPct(), signal.riskDistance, signal.atr, s.atrWideMultiple, meta.decimals);
    if (sz.size <= 0) return;

    // Real-broker check: can the broker's minimum trade size even match the planned risk?
    let minLotNote: string | null = null;
    if (meta.minSize > 0 && sz.size < meta.minSize) {
      const minRisk = meta.minSize * signal.riskDistance;
      minLotNote = `Smallest real trade (${meta.minSize} units) would risk $${minRisk.toFixed(2)} vs the planned $${sz.actualRisk.toFixed(2)} (${((minRisk / acct.balance) * 100).toFixed(0)}% of this account)`;
      if (s.enforceMinLot) {
        this.log('warn', `Rejected: Account too small for the minimum trade size. ${minLotNote}`, signal.symbol, now);
        return;
      }
    }

    const potentialReward = sz.actualRisk * s.finalTpR;
    const explanation = [
      `${signal.direction} ${meta.short}`,
      '',
      'Reason:',
      ...signal.reasons.map((r) => `\n${r}`),
      '',
      `Risk:\n$${sz.actualRisk.toFixed(2)}`,
      '',
      `Potential Reward:\n$${potentialReward.toFixed(2)}`,
      '',
      `Confidence:\n${signal.brainScore}/100`,
    ].join('\n');

    const trade: Trade = {
      id: `${signal.symbol}-${now}-${Math.random().toString(36).slice(2, 7)}`,
      symbol: signal.symbol,
      strategyId: STRATEGY_1_ID,
      direction: signal.direction,
      status: 'OPEN',
      simulated: this.simulated,
      entryTime: now,
      entryPrice: signal.entry,
      stopLoss: signal.stopLoss,
      initialStopLoss: signal.stopLoss,
      takeProfit: signal.takeProfit,
      partialTarget: signal.partialTarget,
      partialTaken: false,
      breakevenTrigger: signal.breakevenTrigger,
      breakevenActive: false,
      size: sz.size,
      remainingSize: sz.size,
      riskAmount: sz.actualRisk,
      marketType: result.marketType,
      brainScore: signal.brainScore,
      realizedPnl: 0,
      costs: 0,
      fee: 0,
      log: [],
      explanation,
    };

    this.trades.push(trade);
    acct.dayTrades += 1;
    this.lastPrice[signal.symbol] = signal.entry;

    this.tradeLog(trade, `${signal.direction} ${meta.short} opened @ ${signal.entry.toFixed(meta.decimals)} | SL ${signal.stopLoss.toFixed(meta.decimals)} | TP ${signal.takeProfit.toFixed(meta.decimals)}`, now);
    this.tradeLog(trade, sz.calc, now);
    if (signal.minStopApplied) this.tradeLog(trade, `Minimum stop applied (${meta.minStop})`, now);
    if (sz.atrReduced) this.tradeLog(trade, 'SL too wide - Position size reduced.', now);
    if (minLotNote) this.tradeLog(trade, `Real-broker check (NOT tradable at this size): ${minLotNote}`, now);

    const entryCost = this.costPerUnit(signal.symbol, 'entry') * sz.size;
    if (entryCost > 0) {
      acct.balance -= entryCost;
      acct.dayPnl -= entryCost;
      trade.realizedPnl -= entryCost;
      trade.costs += entryCost;
      this.tradeLog(trade, `Costs on entry: $${entryCost.toFixed(4)} (half spread + slippage)`, now);
      this.markEquity();
    }

    this.hooks.onEvent({ type: 'TRADE_OPENED', trade });
    this.persist(now);
  }

  /** Cost per unit of size for a fill, in price terms. Limit orders pay half the spread; market/stop fills also slip. */
  private costPerUnit(symbol: SymbolId, kind: FillKind): number {
    if (!this.getSettings().costsEnabled) return 0;
    const m = SYMBOL_META[symbol];
    return kind === 'limit' ? m.spread / 2 : m.spread / 2 + m.slippage;
  }

  /** Feed live prices. Manages open trades and enforces risk. */
  onTick(symbol: SymbolId, price: number, now = Date.now()) {
    this.markRealData(now);
    this.lastTickAt[symbol] = now;
    this.lastPrice[symbol] = price;
    this.rollDay(now);
    this.targets.sync(now, this.totalBalance());
    for (const t of this.trades) {
      if (t.symbol === symbol && t.status !== 'CLOSED') this.manage(t, price, now);
    }
    this.enforceWeekend(now, symbol);
    this.markEquity();
    this.enforceRisk(now);
    this.persist(now);
  }

  private manage(t: Trade, price: number, now: number) {
    const dir = t.direction === 'BUY' ? 1 : -1;
    const s = this.getSettings();

    // 1) Stop first (conservative)
    if (dir * (price - t.stopLoss) <= 0) {
      // A stop is a market order once triggered: it fills at the tick price, which is WORSE than the
      // stop level if price gapped through it. (Tiny float differences still count as "at the stop".)
      const gapped = Math.abs(price - t.stopLoss) > 1e-9 * Math.max(1, Math.abs(t.stopLoss));
      const fill = gapped ? price : t.stopLoss;
      if (gapped) {
        const d = SYMBOL_META[t.symbol].decimals;
        this.tradeLog(t, `Gap through stop: filled at ${fill.toFixed(d)} instead of ${t.stopLoss.toFixed(d)}`, now);
      }
      this.close(t, fill, t.breakevenActive ? 'BREAKEVEN' : 'SL', now);
      this.tradeLog(t, t.breakevenActive ? 'Stopped out at breakeven' : 'Stop loss hit', now);
      this.hooks.onEvent({ type: 'STOP_LOSS', trade: t });
      return;
    }

    // 2) +1R -> breakeven
    if (!t.breakevenActive && dir * (price - t.breakevenTrigger) >= 0) {
      t.breakevenActive = true;
      t.stopLoss = t.entryPrice;
      this.tradeLog(t, 'Breakeven activated', now);
      this.hooks.onEvent({ type: 'BREAKEVEN', trade: t });
    }

    // 3) 1:2 -> close 50%, SL to entry, let the runner go to 1:4
    if (!t.partialTaken && dir * (price - t.partialTarget) >= 0) {
      this.realize(t, t.partialTarget, t.remainingSize / 2, 'limit');
      t.partialTaken = true;
      t.status = 'PARTIAL';
      t.stopLoss = t.entryPrice;
      t.breakevenActive = true;
      this.tradeLog(t, 'Partial Profit Taken', now);
      this.tradeLog(t, '50% position closed', now);
      this.tradeLog(t, 'SL moved to Breakeven', now);
      this.tradeLog(t, `Runner position targeting 1:${s.finalTpR}`, now);
      this.hooks.onEvent({ type: 'PARTIAL_TP', trade: t });
    }

    // 4) Final target 1:4
    if (dir * (price - t.takeProfit) >= 0) {
      this.close(t, t.takeProfit, 'TP', now);
      this.tradeLog(t, `Full take profit hit (1:${s.finalTpR})`, now);
      this.hooks.onEvent({ type: 'TAKE_PROFIT', trade: t });
    }
  }

  private realize(t: Trade, price: number, size: number, kind: FillKind) {
    const acct = this.accounts[t.symbol];
    const dir = t.direction === 'BUY' ? 1 : -1;
    const cost = this.costPerUnit(t.symbol, kind) * size;
    const pnl = dir * (price - t.entryPrice) * size - cost;
    acct.balance += pnl;
    acct.dayPnl += pnl;
    t.realizedPnl += pnl;
    t.costs += cost;
    t.remainingSize -= size;
  }

  private close(t: Trade, price: number, reason: CloseReason, now: number) {
    const kind: FillKind = reason === 'TP' ? 'limit' : reason === 'SL' || reason === 'BREAKEVEN' ? 'stop' : 'market';
    this.realize(t, price, t.remainingSize, kind);
    t.remainingSize = 0;
    t.status = 'CLOSED';
    t.closePrice = price;
    t.closeTime = now;
    t.closeReason = reason;
    if (t.costs > 0) this.tradeLog(t, `Trading costs paid: $${t.costs.toFixed(4)} (spread + slippage)`, now);
    this.finalizeClose(t, now);
  }

  closeManually(id: string, now = Date.now()) {
    const t = this.trades.find((x) => x.id === id && x.status !== 'CLOSED');
    const price = t && this.lastPrice[t.symbol];
    if (!t || price == null) return;
    this.targets.onManualClose();
    this.close(t, price, 'MANUAL', now);
    this.tradeLog(t, 'Closed manually', now);
    this.markEquity();
    this.persist(now);
  }

  private closeAll(symbol: SymbolId, reason: CloseReason, now: number) {
    for (const t of this.openTrades().filter((x) => x.symbol === symbol)) {
      this.close(t, this.lastPrice[t.symbol] ?? t.entryPrice, reason, now);
      this.tradeLog(t, reason === 'WEEKEND' ? 'Closed before the weekend (market closing, gap risk)' : `Closed: ${reason}`, now);
    }
  }

  // ---------- Equity & risk (per account) ----------
  private markEquity() {
    for (const sym of this.symbols()) {
      const acct = this.accounts[sym];
      const unrealized = this.openTrades()
        .filter((t) => t.symbol === sym)
        .reduce((sum, t) => {
          const p = this.lastPrice[t.symbol] ?? t.entryPrice;
          return sum + (t.direction === 'BUY' ? 1 : -1) * (p - t.entryPrice) * t.remainingSize;
        }, 0);
      acct.equity = acct.balance + unrealized;
      acct.peakEquity = Math.max(acct.peakEquity, acct.equity);
    }
  }

  private risks(): Record<SymbolId, RiskSnapshot> {
    const s = this.getSettings();
    return Object.fromEntries(this.symbols().map((k) => [k, computeRisk(this.accounts[k], s)])) as Record<SymbolId, RiskSnapshot>;
  }

  private enforceRisk(now: number) {
    const risks = this.risks();

    for (const sym of this.symbols()) {
      const acct = this.accounts[sym];
      const risk = risks[sym];

      if (risk.stopLevelReached && acct.locked !== 'STOP_LEVEL') {
        this.closeAll(sym, 'STOP_LEVEL', now);
        acct.locked = 'STOP_LEVEL';
        this.markEquity();
        this.log('danger', `${SYMBOL_META[sym].short} account reached the stop level. This account is stopped.`, sym, now);
        this.targets.onRiskLock();
        this.hooks.onEvent({ type: 'STOP_LEVEL', symbol: sym, balance: acct.balance });
      } else if (risk.equityProtection && acct.locked !== 'EQUITY_PROTECTION' && acct.locked !== 'STOP_LEVEL') {
        this.closeAll(sym, 'EQUITY_PROTECTION', now);
        acct.locked = 'EQUITY_PROTECTION';
        this.markEquity();
        this.log('danger', `Equity protection activated on ${SYMBOL_META[sym].short}.`, sym, now);
        this.targets.onRiskLock();
        this.hooks.onEvent({ type: 'EQUITY_PROTECTION', symbol: sym });
      } else if (risk.dailyLossHit && !acct.locked) {
        acct.locked = 'DAILY_LOSS'; // open trade keeps running; no NEW entries on this account
        this.log('warn', `Daily loss lock activated on ${SYMBOL_META[sym].short}.`, sym, now);
        this.targets.onRiskLock();
        this.hooks.onEvent({ type: 'DAILY_LOSS_LOCK', symbol: sym });
      }
    }

    const prev = this.challenge.status;
    this.challenge = evaluateChallenge(this.challenge, this.accounts, this.risks(), now);
    if (this.challenge.status === prev) return;

    if (this.challenge.status === 'PASSED') {
      for (const sym of this.symbols()) {
        const a = this.accounts[sym];
        if (!a.locked || a.locked === 'DAILY_LOSS') a.locked = 'CHALLENGE_ENDED';
      }
      this.hooks.onEvent({ type: 'CHALLENGE_PASSED' });
    } else if (this.challenge.status === 'FAILED') {
      this.hooks.onEvent({ type: 'CHALLENGE_FAILED' });
    } else if (this.challenge.status === 'WARNING' && !this.dangerNotified) {
      this.dangerNotified = true;
      this.hooks.onEvent({ type: 'CHALLENGE_DANGER' });
    }
  }

  /** New UTC day -> reset every account's daily counters and clear daily-loss locks. */
  private rollDay(now: number) {
    const wk = weekKey(now);
    for (const sym of this.symbols()) {
      const a = this.accounts[sym];
      if (a.locked === 'LOSS_STREAK' && a.streakLockWeek !== wk) {
        a.locked = null;
        a.lossStreak = 0;
        a.streakLockWeek = undefined;
        this.log('ok', `${SYMBOL_META[sym].short}: rest period over, trading again.`, sym, now);
      }
    }

    const key = utcDayKey(now);
    for (const sym of this.symbols()) {
      const a = this.accounts[sym];
      if (a.dayKey === key) continue;
      a.dayKey = key;
      a.dayStartBalance = a.balance;
      a.dayPnl = 0;
      a.dayTrades = 0;
      if (a.locked === 'DAILY_LOSS') a.locked = null;
    }
    if (this.symbols().some((s) => this.accounts[s].dayKey === key)) this.dangerNotified = false;
  }

  // ---------- Weekend ----------

  /**
   * From Friday (weekendCloseHourUtc) until Monday every open trade is closed at the last known price.
   * Called on each tick, on each evaluation, and by the manager's timer (in case the feed is down).
   */
  enforceWeekend(now: number, only?: SymbolId): void {
    const s = this.getSettings();
    if (!s.closeBeforeWeekend || !isWeekendWindow(now, s.weekendCloseHourUtc)) return;
    let closedAny = false;
    for (const sym of this.symbols()) {
      if (only && sym !== only) continue;
      if (this.openTrades().some((t) => t.symbol === sym)) {
        this.closeAll(sym, 'WEEKEND', now);
        closedAny = true;
      }
    }
    if (closedAny) {
      this.markEquity();
      this.persist(now);
    }
  }

  // ---------- Money in: deposits and credits ----------

  /** Owner/member puts money in. Any amount from MIN_DEPOSIT upward; split evenly across the markets. */
  deposit(amount: number, now = Date.now()): void {
    if (!Number.isFinite(amount) || amount < MIN_DEPOSIT) throw new Error(`Minimum deposit is $${MIN_DEPOSIT}.`);
    this.addFunds(amount, true, now);
  }

  /** Income that is not capital (the owner's fee income). Counts as profit for the targets. */
  credit(amount: number, now = Date.now()): void {
    if (!(amount > 0)) return;
    this.addFunds(amount, false, now);
  }

  private addFunds(amount: number, isCapital: boolean, now: number) {
    const syms = this.symbols();
    const share = amount / syms.length;
    for (const sym of syms) {
      const a = this.accounts[sym];
      a.balance += share;
      a.equity += share;
      a.peakEquity += share;
      if (isCapital) {
        a.startBalance += share; // stop level scales with the capital
        a.dayStartBalance += share; // a deposit is not a daily profit
      }
    }
    if (isCapital) {
      this.challenge = {
        ...this.challenge,
        startBalance: this.challenge.startBalance + amount,
        targetBalance: this.challenge.targetBalance + amount * 2,
      };
      this.targets.sync(now, this.totalBalance() - amount);
      this.targets.onCapitalAdded(amount, this.totalBalance());
      this.log('ok', `Deposit of $${amount.toFixed(2)} received. Position sizes and targets now follow the new balance.`, undefined, now);
    } else {
      this.targets.sync(now, this.totalBalance() - amount);
      this.emitHits(this.targets.onIncome(now, this.totalBalance()), now);
      this.log('ok', `Fee income of $${amount.toFixed(4)} credited to your balance.`, undefined, now);
    }
    this.persist(now);
  }

  /** Performance fee (members only), then update the targets. Runs after every fully closed trade. */
  private finalizeClose(t: Trade, now: number) {
    const rate = this.opts.feeRate ?? 0;
    if (rate > 0 && t.realizedPnl > 0) {
      const fee = Math.round(t.realizedPnl * rate * 1e6) / 1e6;
      if (fee > 0) {
        const acct = this.accounts[t.symbol];
        acct.balance -= fee;
        acct.dayPnl -= fee;
        t.fee = fee;
        this.tradeLog(t, `Performance fee ${Math.round(rate * 100)}% of $${t.realizedPnl.toFixed(4)} profit = $${fee.toFixed(4)} sent to the owner`, now);
        this.hooks.onFee?.({ userId: this.opts.userId, tradeId: t.id, symbol: t.symbol, amount: fee, feeRate: rate, grossProfit: t.realizedPnl, at: now });
      }
    }
    this.updateLossStreak(t, now);
    this.emitHits(this.targets.onTradeClosed(now, this.totalBalance()), now);
  }

  /** Discipline: too many clear losses in a row -> this account rests until Monday. */
  private updateLossStreak(t: Trade, now: number) {
    const acct = this.accounts[t.symbol];
    // a clear loss is worse than 25% of the planned risk; tiny negatives (costs on a breakeven exit) are noise
    if (t.realizedPnl < -0.25 * t.riskAmount) acct.lossStreak = (acct.lossStreak ?? 0) + 1;
    else if (t.realizedPnl > 0) acct.lossStreak = 0;

    const max = this.getSettings().maxLossStreak;
    if (max > 0 && (acct.lossStreak ?? 0) >= max && !acct.locked) {
      acct.locked = 'LOSS_STREAK';
      acct.streakLockWeek = weekKey(now);
      this.targets.onRiskLock();
      this.log('warn', `${SYMBOL_META[t.symbol].short}: ${acct.lossStreak} losses in a row. This account rests until Monday.`, t.symbol, now);
      this.hooks.onEvent({ type: 'LOSS_STREAK_LOCK', symbol: t.symbol, streak: acct.lossStreak ?? max });
    }
  }

  private emitHits(hits: PeriodTarget[], now: number) {
    for (const p of hits) {
      this.log('ok', `${p.period.toUpperCase()} TARGET HIT: +$${p.achieved.toFixed(2)} (goal $${p.baseTarget.toFixed(2)}). Next goal $${p.target.toFixed(2)}.`, undefined, now);
      this.hooks.onEvent({ type: 'TARGET_HIT', period: p.period, target: p.baseTarget, achieved: p.achieved });
    }
  }

  private persist(now: number) {
    const day = evaluateChallenge(this.challenge, this.accounts, this.risks(), now).day;
    this.challenge = { ...this.challenge, day };
    this.hooks.onPersist(this.snapshot());
  }
}
