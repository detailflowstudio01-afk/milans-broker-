import type { BotSettings, Candle, CoachMessage, EngineEvent, Strategy1Result, SymbolId, Trade } from '@/types';
import { MAX_MEMBERS, MEMBER_FEE_RATE, MIN_DEPOSIT, makeEmptyAccounts, makeEmptyChallenge } from '@/config/defaults';
import { TradingEngine, type FeeEvent } from '@/engine/TradingEngine';
import type { Command, LedgerEntry, Repository, UserProfile } from './repository';

/**
 * EUR BROKER – runs one TradingEngine per user off ONE shared market feed.
 *
 *  - 1 owner + up to MAX_MEMBERS (3) members.
 *  - Members pay the owner a performance fee (default 20%) on every PROFITABLE trade. The fee is
 *    taken from the member's balance and credited to the owner's balance in the same step, and
 *    both sides are written to the ledger. The owner pays no fee. Losing trades pay nothing.
 *  - Deposits: any amount from MIN_DEPOSIT ($4) upward, at any time. Position sizes follow the
 *    balance at the moment of each trade.
 *  - Nothing is written to the database on every tick: state is marked dirty and saved by flush().
 *
 * Everything here is SIMULATED money (Phase A). Nothing moves at a real broker.
 */

export interface ManagerHooks {
  onEvent?: (userId: string, e: EngineEvent) => void;
  onLog?: (userId: string, m: CoachMessage) => void;
}

interface Entry {
  profile: UserProfile;
  engine: TradingEngine;
  dirty: boolean;
  /** Closed trades already written to the database */
  syncedClosed: Set<string>;
}

export class BrokerManager {
  private users = new Map<string, Entry>();
  private pendingLedger: LedgerEntry[] = [];
  private running = false;
  private realData = true;

  constructor(
    private repo: Repository,
    private getSettings: () => BotSettings,
    private hooks: ManagerHooks = {},
  ) {}

  // ---------- Setup ----------
  async init(): Promise<void> {
    const profiles = await this.repo.loadUsers();
    const owners = profiles.filter((p) => p.role === 'owner');
    if (owners.length !== 1) throw new Error(`EUR Broker needs exactly one owner (found ${owners.length}).`);
    if (profiles.filter((p) => p.role === 'member').length > MAX_MEMBERS) {
      throw new Error(`EUR Broker allows at most ${MAX_MEMBERS} members.`);
    }
    for (const p of profiles) await this.attach(p);
  }

  /** Add a user at runtime. Enforces: one owner, at most MAX_MEMBERS members. */
  async addUser(profile: UserProfile): Promise<void> {
    if (this.users.has(profile.id)) throw new Error('User already exists.');
    if (profile.role === 'owner' && this.owner()) throw new Error('There is already an owner.');
    if (profile.role === 'member') {
      if (!this.owner()) throw new Error('Create the owner first.');
      if (this.members().length >= MAX_MEMBERS) throw new Error(`Member limit reached (${MAX_MEMBERS}).`);
    }
    await this.attach(profile);
  }

  private async attach(profile: UserProfile): Promise<void> {
    const snap = await this.repo.loadState(profile.id);
    const feeRate = profile.role === 'owner' ? 0 : profile.feeRate ?? MEMBER_FEE_RATE;
    // Members risk less than the owner by default; either can be overridden per person (profiles.risk_pct).
    const riskPct = profile.riskPct ?? (profile.role === 'owner' ? undefined : this.getSettings().memberRiskPct);

    const engine = new TradingEngine(
      snap?.accounts ?? makeEmptyAccounts(),
      snap?.trades ?? [],
      snap?.challenge ?? makeEmptyChallenge(),
      this.getSettings,
      {
        onEvent: (e) => this.hooks.onEvent?.(profile.id, e),
        onLog: (m) => {
          this.hooks.onLog?.(profile.id, m);
          this.repo.appendLog(profile.id, m).catch(() => undefined);
        },
        onPersist: () => { entry.dirty = true; },
        onFee: (f) => this.handleFee(entry, f),
      },
      true,
      { feeRate, targets: snap?.targets, userId: profile.id, riskPerTradePct: riskPct },
    );
    engine.setDataSource(this.realData ? 'real' : 'simulation');
    if (this.running) engine.start();

    const entry: Entry = {
      profile,
      engine,
      dirty: !snap, // brand-new users get saved on the first flush
      syncedClosed: new Set((snap?.trades ?? []).filter((t) => t.status === 'CLOSED').map((t) => t.id)),
    };
    this.users.set(profile.id, entry);
  }

  // ---------- Lookups ----------
  private owner(): Entry | undefined { return [...this.users.values()].find((e) => e.profile.role === 'owner'); }
  private members(): Entry[] { return [...this.users.values()].filter((e) => e.profile.role === 'member'); }
  getEngine(userId: string): TradingEngine | undefined { return this.users.get(userId)?.engine; }
  private find(idOrEmail: { userId?: string; email?: string }): Entry | undefined {
    return [...this.users.values()].find(
      (e) => (idOrEmail.userId && e.profile.id === idOrEmail.userId) ||
        (idOrEmail.email && e.profile.email.toLowerCase() === idOrEmail.email.toLowerCase()),
    );
  }

  // ---------- Control ----------
  start() { this.running = true; this.users.forEach((e) => e.engine.start()); }
  stop() { this.running = false; this.users.forEach((e) => e.engine.stop()); }
  setDataSource(kind: 'real' | 'simulation') {
    this.realData = kind === 'real';
    this.users.forEach((e) => e.engine.setDataSource(kind));
  }
  /** First real market data received -> Day 1 begins for every user. */
  markRealData(now = Date.now()) { this.users.forEach((e) => e.engine.markRealData(now)); }

  /** Time-based rules that must still fire if the price feed is down (weekend close). Call every few seconds. */
  enforceSchedule(now = Date.now()) {
    for (const e of this.users.values()) e.engine.enforceWeekend(now);
  }

  // ---------- Market data (shared feed -> every user's engine) ----------
  /** Unfunded users are skipped: no balance, nothing to trade or log. Returns each user's result. */
  evaluate(symbol: SymbolId, h1: Candle[], h4: Candle[], now = Date.now(), newsBlocked = false): Map<string, Strategy1Result> {
    const out = new Map<string, Strategy1Result>();
    for (const [id, e] of this.users) {
      if (e.engine.totalBalance() <= 0) continue;
      out.set(id, e.engine.evaluate(symbol, h1, h4, now, newsBlocked));
    }
    return out;
  }

  onTick(symbol: SymbolId, price: number, now = Date.now()) {
    for (const e of this.users.values()) {
      if (e.engine.totalBalance() <= 0 && e.engine.openTrades().length === 0) continue;
      e.engine.onTick(symbol, price, now);
    }
  }

  // ---------- Money ----------
  /** Record a deposit (any amount >= MIN_DEPOSIT). Throws below the minimum. */
  deposit(userId: string, amount: number, now = Date.now(), memo = 'Deposit'): void {
    const e = this.users.get(userId);
    if (!e) throw new Error('Unknown user.');
    if (!Number.isFinite(amount) || amount < MIN_DEPOSIT) throw new Error(`Minimum deposit is $${MIN_DEPOSIT}.`);
    e.engine.deposit(amount, now);
    e.dirty = true;
    this.pendingLedger.push({ userId, kind: 'deposit', amount, memo, at: now });
  }

  /** Member profit -> owner. Both sides move together, and both are written to the ledger. */
  private handleFee(member: Entry, f: FeeEvent) {
    const owner = this.owner();
    if (!owner) throw new Error('No owner to receive the fee.');
    owner.engine.credit(f.amount, f.at);
    owner.dirty = true;
    member.dirty = true;
    const pct = Math.round(f.feeRate * 100);
    this.pendingLedger.push(
      { userId: member.profile.id, kind: 'fee_paid', amount: -f.amount, tradeId: f.tradeId, memo: `${pct}% of $${f.grossProfit.toFixed(4)} profit`, at: f.at },
      { userId: owner.profile.id, kind: 'fee_received', amount: f.amount, tradeId: f.tradeId, memo: `${pct}% fee from ${member.profile.email}`, at: f.at },
    );
  }

  // ---------- Commands queued by the CLI / UI ----------
  async processCommands(now = Date.now()): Promise<number> {
    const cmds = await this.repo.claimCommands();
    for (const c of cmds) {
      try {
        this.apply(c, now);
        await this.repo.completeCommand(c.id, true, 'ok');
      } catch (err) {
        await this.repo.completeCommand(c.id, false, err instanceof Error ? err.message : String(err));
      }
    }
    return cmds.length;
  }

  private apply(c: Command, now: number) {
    if (c.kind === 'deposit') {
      const e = this.find(c.payload);
      if (!e) throw new Error('No such user.');
      this.deposit(e.profile.id, Number(c.payload.amount), now);
    } else {
      throw new Error(`Unknown command: ${String((c as { kind: string }).kind)}`);
    }
  }

  // ---------- Persistence ----------
  /** Write everything that changed. Safe to call often; on failure the unsaved data is kept for the next try. */
  async flush(): Promise<void> {
    for (const e of this.users.values()) {
      if (!e.dirty) continue;
      const snap = e.engine.snapshot();
      await this.repo.saveState(e.profile.id, {
        accounts: snap.accounts, trades: snap.trades, challenge: snap.challenge, targets: snap.targets,
      });
      const toWrite: Trade[] = snap.trades.filter((t) => t.status !== 'CLOSED' || !e.syncedClosed.has(t.id));
      if (toWrite.length) await this.repo.upsertTrades(e.profile.id, toWrite);
      toWrite.filter((t) => t.status === 'CLOSED').forEach((t) => e.syncedClosed.add(t.id));
      e.dirty = false;
    }
    if (this.pendingLedger.length) {
      const batch = this.pendingLedger;
      await this.repo.appendLedger(batch);
      this.pendingLedger = this.pendingLedger.slice(batch.length);
    }
  }

  // ---------- Reporting ----------
  status() {
    return [...this.users.values()].map((e) => {
      const s = e.engine.snapshot();
      return {
        email: e.profile.email,
        role: e.profile.role,
        balance: e.engine.totalBalance(),
        capital: Object.values(s.accounts).reduce((sum, a) => sum + a.startBalance, 0),
        openTrades: e.engine.openTrades().length,
        closedTrades: s.trades.filter((t) => t.status === 'CLOSED').length,
        feesPaid: s.trades.reduce((sum, t) => sum + t.fee, 0),
        targets: {
          daily: s.targets.daily, weekly: s.targets.weekly, monthly: s.targets.monthly, level: s.targets.level,
        },
        locked: Object.fromEntries(Object.entries(s.accounts).map(([k, a]) => [k, a.locked])),
      };
    });
  }
}
