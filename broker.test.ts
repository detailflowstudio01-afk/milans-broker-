import { describe, it, expect } from 'vitest';
import { BrokerManager } from '@/server/BrokerManager';
import { InMemoryRepository } from '@/server/InMemoryRepository';
import type { UserProfile } from '@/server/repository';
import type { BotSettings, EngineEvent } from '@/types';
import { NOW, goldBuy, settings } from './helpers/fixtures';

const owner: UserProfile = { id: 'o', email: 'owner@eur.test', role: 'owner', feeRate: 0 };
const member = (n: number, feeRate = 0.2): UserProfile => ({ id: `m${n}`, email: `m${n}@eur.test`, role: 'member', feeRate });

async function boot(profiles: UserProfile[], over: Partial<BotSettings> = {}) {
  const repo = new InMemoryRepository();
  repo.users = profiles;
  const cfg = settings({ costsEnabled: false, maxDataAgeSec: 0, ...over });
  const events: { userId: string; e: EngineEvent }[] = [];
  const m = new BrokerManager(repo, () => cfg, { onEvent: (userId, e) => events.push({ userId, e }) });
  await m.init();
  m.start();
  return { repo, m, cfg, events };
}

/** Everyone opens the same Gold BUY; returns the stop distance (R) so ticks can be placed relative to entry. */
function openAll(m: BrokerManager, ids: string[]) {
  const g = goldBuy();
  const results = m.evaluate('frxXAUUSD', g.h1, g.h4, NOW);
  const t = m.getEngine(ids[0])!.snapshot().trades[0];
  return { results, entry: t.entryPrice, R: Math.abs(t.entryPrice - t.initialStopLoss) };
}

const balance = (m: BrokerManager, id: string) => m.getEngine(id)!.totalBalance();
const trade = (m: BrokerManager, id: string) => m.getEngine(id)!.snapshot().trades[0];

describe('the user limit: 1 owner + 3 members', () => {
  it('needs exactly one owner', async () => {
    const repo = new InMemoryRepository();
    const mk = () => new BrokerManager(repo, () => settings());
    repo.users = [member(1)];
    await expect(mk().init()).rejects.toThrow('exactly one owner');
    repo.users = [owner, { ...owner, id: 'o2', email: 'o2@eur.test' }];
    await expect(mk().init()).rejects.toThrow('exactly one owner');
  });

  it('refuses a database that already holds more than 3 members', async () => {
    const repo = new InMemoryRepository();
    repo.users = [owner, member(1), member(2), member(3), member(4)];
    await expect(new BrokerManager(repo, () => settings()).init()).rejects.toThrow('at most 3 members');
  });

  it('accepts 3 members and rejects a 4th, a 2nd owner, and a member before the owner exists', async () => {
    const { m } = await boot([owner, member(1), member(2)]);
    await m.addUser(member(3));
    await expect(m.addUser(member(4))).rejects.toThrow('Member limit reached (3)');
    await expect(m.addUser({ ...owner, id: 'o2', email: 'o2@eur.test' })).rejects.toThrow('already an owner');
    await expect(m.addUser(member(1))).rejects.toThrow('already exists');

    const repo = new InMemoryRepository();
    const empty = new BrokerManager(repo, () => settings());
    await expect(empty.addUser(member(1))).rejects.toThrow('Create the owner first');
  });
});

describe('deposits', () => {
  it('any amount from $4 up; below that is refused; unknown users are refused', async () => {
    const { m } = await boot([owner, member(1)]);
    expect(() => m.deposit('m1', 3.99)).toThrow('Minimum deposit is $4');
    expect(() => m.deposit('m1', Number.NaN)).toThrow();
    expect(() => m.deposit('nobody', 10)).toThrow('Unknown user');
    m.deposit('m1', 4);
    expect(balance(m, 'm1')).toBe(4);
    m.deposit('m1', 5.5); // top-ups any time
    expect(balance(m, 'm1')).toBeCloseTo(9.5, 10);
  });

  it('are written to the ledger on flush', async () => {
    const { m, repo } = await boot([owner, member(1)]);
    m.deposit('m1', 5);
    await m.flush();
    expect(repo.ledger).toHaveLength(1);
    expect(repo.ledger[0]).toMatchObject({ userId: 'm1', kind: 'deposit', amount: 5 });
  });

  it('unfunded users are skipped: no trades, no log noise', async () => {
    const { m, repo } = await boot([owner, member(1)]);
    m.deposit('o', 10);
    const { results } = openAll(m, ['o']);
    expect([...results.keys()]).toEqual(['o']);
    expect(repo.logs.some((l) => l.userId === 'm1')).toBe(false);
    m.deposit('m1', 4);
    expect([...m.evaluate('frxXAUUSD', goldBuy().h1, goldBuy().h4, NOW + 7200_000).keys()]).toContain('m1');
  });

  it('position size follows each user\'s own balance ($400 risks 100x what $4 risks)', async () => {
    const { m } = await boot([owner, member(1), member(2)]);
    m.deposit('o', 10);
    m.deposit('m1', 4);
    m.deposit('m2', 400);
    openAll(m, ['o', 'm1', 'm2']);
    expect(trade(m, 'm2').riskAmount / trade(m, 'm1').riskAmount).toBeCloseTo(100, 6);
  });
});

describe('20% performance fee: member profit -> owner balance', () => {
  async function winningDay(extra: UserProfile[] = [member(1)]) {
    const ids = ['o', ...extra.map((e) => e.id)];
    const b = await boot([owner, ...extra]);
    b.m.deposit('o', 20);
    extra.forEach((e) => b.m.deposit(e.id, 20));
    const { entry, R } = openAll(b.m, ids);
    b.m.onTick('frxXAUUSD', entry + 4 * R, NOW + 60_000); // everyone's trade runs to the 1:4 target
    return { ...b, ids };
  }

  it('the member pays exactly 20% of the trade profit and the owner receives it', async () => {
    const { m } = await winningDay();
    const mt = trade(m, 'm1');
    expect(mt.realizedPnl).toBeGreaterThan(0);
    expect(mt.fee).toBeCloseTo(0.2 * mt.realizedPnl, 5);
    expect(balance(m, 'm1')).toBeCloseTo(20 + mt.realizedPnl - mt.fee, 8);
    const ot = trade(m, 'o');
    expect(ot.fee).toBe(0); // the owner pays nothing on his own trades
    expect(balance(m, 'o')).toBeCloseTo(20 + ot.realizedPnl + mt.fee, 8);
  });

  it('money is conserved: fees move between balances, they are never created or lost', async () => {
    const { m, ids } = await winningDay([member(1), member(2), member(3)]);
    const pnl = ids.reduce((s, id) => s + trade(m, id).realizedPnl, 0);
    const total = ids.reduce((s, id) => s + balance(m, id), 0);
    expect(total).toBeCloseTo(20 * ids.length + pnl, 8);
  });

  it('three winning members all pay the owner', async () => {
    const { m } = await winningDay([member(1), member(2), member(3)]);
    const fees = ['m1', 'm2', 'm3'].reduce((s, id) => s + trade(m, id).fee, 0);
    expect(fees).toBeGreaterThan(0);
    expect(balance(m, 'o')).toBeCloseTo(20 + trade(m, 'o').realizedPnl + fees, 8);
  });

  it('the ledger shows both sides and they cancel out', async () => {
    const { m, repo } = await winningDay();
    await m.flush();
    const paid = repo.ledger.filter((l) => l.kind === 'fee_paid');
    const received = repo.ledger.filter((l) => l.kind === 'fee_received');
    expect(paid).toHaveLength(1);
    expect(received).toHaveLength(1);
    expect(paid[0].userId).toBe('m1');
    expect(received[0].userId).toBe('o');
    expect(paid[0].amount + received[0].amount).toBeCloseTo(0, 10);
    expect(received[0].amount).toBeCloseTo(trade(m, 'm1').fee, 10);
    expect(received[0].tradeId).toBe(trade(m, 'm1').id);
  });

  it('a different per-member fee rate is honoured', async () => {
    const { m } = await winningDay([member(1, 0.1)]);
    expect(trade(m, 'm1').fee).toBeCloseTo(0.1 * trade(m, 'm1').realizedPnl, 5);
  });

  it('a losing member trade pays no fee and moves no money to the owner', async () => {
    const { m, repo } = await boot([owner, member(1)]);
    m.deposit('o', 20);
    m.deposit('m1', 20);
    const { entry, R } = openAll(m, ['o', 'm1']);
    m.onTick('frxXAUUSD', entry - R, NOW + 60_000);
    await m.flush();
    expect(trade(m, 'm1').realizedPnl).toBeLessThan(0);
    expect(trade(m, 'm1').fee).toBe(0);
    expect(repo.ledger.filter((l) => l.kind !== 'deposit')).toHaveLength(0);
    expect(balance(m, 'o')).toBeCloseTo(20 + trade(m, 'o').realizedPnl, 8);
  });

  it('fee income lets an owner with no deposit start trading', async () => {
    const { m } = await boot([owner, member(1)]);
    m.deposit('m1', 20);
    const { entry, R } = openAll(m, ['m1']);
    expect(balance(m, 'o')).toBe(0);
    m.onTick('frxXAUUSD', entry + 4 * R, NOW + 60_000);
    expect(balance(m, 'o')).toBeGreaterThan(0);
    const next = m.evaluate('frxXAUUSD', goldBuy().h1, goldBuy().h4, NOW + 2 * 86_400_000);
    expect(next.has('o')).toBe(true);
  });

  it('flushing twice never writes the same ledger entry twice', async () => {
    const { m, repo } = await winningDay();
    await m.flush();
    const n = repo.ledger.length;
    await m.flush();
    expect(repo.ledger).toHaveLength(n);
  });
});

describe('targets are per user and adapt', () => {
  it('each user gets targets sized from their own balance', async () => {
    const { m } = await boot([owner, member(1)]);
    m.deposit('o', 100);
    m.deposit('m1', 5);
    // the owner risks 20% per trade; members risk 5%, so a member's goals are a quarter the size
    expect(m.getEngine('o')!.snapshot().targets.daily.baseTarget).toBe(20);
    expect(m.getEngine('m1')!.snapshot().targets.daily.baseTarget).toBe(0.25);
    expect(m.getEngine('m1')!.snapshot().targets.weekly.baseTarget).toBe(0.63);
    expect(m.getEngine('m1')!.snapshot().targets.monthly.baseTarget).toBe(1.25);
  });
});

describe('persistence and restart', () => {
  it('a restart restores balances, trades and targets from the database', async () => {
    const { m, repo, cfg } = await boot([owner, member(1)]);
    m.deposit('o', 20);
    m.deposit('m1', 20);
    const { entry, R } = openAll(m, ['o', 'm1']);
    m.onTick('frxXAUUSD', entry + 4 * R, NOW + 60_000);
    await m.flush();
    const before = { o: balance(m, 'o'), m1: balance(m, 'm1') };

    const again = new BrokerManager(repo, () => cfg);
    await again.init();
    expect(balance(again, 'o')).toBeCloseTo(before.o, 8);
    expect(balance(again, 'm1')).toBeCloseTo(before.m1, 8);
    expect(again.getEngine('m1')!.snapshot().trades).toHaveLength(1);
    expect(again.getEngine('m1')!.snapshot().targets.daily.hit).toBe(m.getEngine('m1')!.snapshot().targets.daily.hit);
    expect(repo.trades.get(trade(m, 'm1').id)?.status).toBe('CLOSED');
  });

  it('nothing is written when nothing changed', async () => {
    const { m, repo } = await boot([owner]);
    await m.flush(); // first save of a brand-new user
    repo.states.clear();
    await m.flush();
    expect(repo.states.size).toBe(0);
  });
});

describe('commands from the CLI / UI', () => {
  it('a queued deposit is applied by email and marked done', async () => {
    const { m, repo } = await boot([owner, member(1)]);
    repo.addCommand('deposit', { email: 'M1@eur.test', amount: 6 });
    expect(await m.processCommands()).toBe(1);
    expect(balance(m, 'm1')).toBe(6);
    expect(repo.commands[0].status).toBe('done');
    expect(await m.processCommands()).toBe(0); // not processed twice
  });

  it('bad commands fail with a reason instead of crashing the bot', async () => {
    const { m, repo } = await boot([owner, member(1)]);
    repo.addCommand('deposit', { email: 'm1@eur.test', amount: 2 });
    repo.addCommand('deposit', { email: 'ghost@eur.test', amount: 10 });
    await m.processCommands();
    expect(repo.commands.map((c) => c.status)).toEqual(['failed', 'failed']);
    expect(repo.commands[0].result).toContain('Minimum deposit');
    expect(repo.commands[1].result).toContain('No such user');
    expect(balance(m, 'm1')).toBe(0);
  });
});

describe('day 1 and reporting', () => {
  it('the first real market data starts Day 1 for everyone', async () => {
    const { m } = await boot([owner, member(1)]);
    expect(m.getEngine('o')!.snapshot().challenge.startedAt).toBeNull();
    m.markRealData(NOW);
    expect(m.getEngine('o')!.snapshot().challenge.startedAt).toBe(NOW);
    expect(m.getEngine('m1')!.snapshot().challenge.startedAt).toBe(NOW);
  });

  it('simulation data never starts it', async () => {
    const { m } = await boot([owner]);
    m.setDataSource('simulation');
    m.markRealData(NOW);
    expect(m.getEngine('o')!.snapshot().challenge.startedAt).toBeNull();
  });

  it('status() summarises every user', async () => {
    const { m } = await boot([owner, member(1)]);
    m.deposit('m1', 5);
    const rows = m.status();
    expect(rows.map((r) => r.email)).toEqual(['owner@eur.test', 'm1@eur.test']);
    expect(rows[1]).toMatchObject({ role: 'member', balance: 5, capital: 5 });
  });
});
