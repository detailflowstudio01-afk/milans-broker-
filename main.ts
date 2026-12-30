import { createClient } from '@supabase/supabase-js';
import type { Candle, EngineEvent, SymbolId } from '@/types';
import { DEFAULT_SETTINGS, SYMBOLS } from '@/config/defaults';
import { DerivSocket } from '@/services/deriv/DerivSocket';
import { isNewsActive } from '@/services/news/newsFilter';
import { BrokerManager } from './BrokerManager';
import { SupabaseRepository, type SupabaseLike } from './SupabaseRepository';

/**
 * EUR BROKER – the always-on bot. Run it on the Cloud PC:   npm run bot
 *
 * One Deriv connection feeds every user's engine. Users' balances, trades, fees and targets are
 * saved to Supabase every few seconds, so a restart (or a crash) resumes exactly where it stopped.
 */

const need = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`Missing ${k}. Copy .env.example to .env and fill it in.`);
  return v;
};
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const log = (...a: unknown[]) => console.log(`[${stamp()}]`, ...a);

async function main() {
  const db = createClient(need('SUPABASE_URL'), need('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { persistSession: false },
  }) as unknown as SupabaseLike;

  const settings = {
    ...DEFAULT_SETTINGS,
    derivAppId: process.env.DERIV_APP_ID ?? DEFAULT_SETTINGS.derivAppId,
    derivEndpoint: process.env.DERIV_ENDPOINT ?? DEFAULT_SETTINGS.derivEndpoint,
  };

  const manager = new BrokerManager(new SupabaseRepository(db), () => settings, {
    onEvent: (userId: string, e: EngineEvent) => {
      if (e.type !== 'CHALLENGE_STARTED') log(`user ${userId.slice(0, 8)}: ${e.type}`);
    },
  });
  await manager.init();
  manager.start();
  log(`EUR Broker started with ${manager.status().length} user(s).`);

  // ---------- One shared market feed ----------
  const socket = new DerivSocket({ endpoint: settings.derivEndpoint, appId: settings.derivAppId });
  const h4: Partial<Record<SymbolId, Candle[]>> = {};

  for (const sym of SYMBOLS) {
    socket.subscribeCandles(sym, 'H4', 120, (u) => { h4[sym] = u.candles; });

    socket.subscribeCandles(sym, 'H1', 300, (u) => {
      if (u.history) { // first snapshot (and after every reconnect): real data has arrived, but never trade on it
        manager.markRealData(Date.now());
        return;
      }
      if (!u.closed) return;
      const now = Date.now();
      manager.evaluate(sym, u.candles, h4[sym] ?? [], now, isNewsActive(sym, now, settings.newsWindowMin));
    });

    socket.subscribeTicks(sym, (t) => manager.onTick(sym, t.quote, t.epoch * 1000));
  }

  socket.onStatus((s) => log(`Deriv connection: ${s}`));
  socket.onError((e) => log(`Deriv error: ${e.message}`));
  socket.connect().catch((e) => log(`First connection failed (will keep retrying): ${e.message}`));

  // ---------- Housekeeping ----------
  const every = (ms: number, fn: () => Promise<void> | void, label: string) =>
    setInterval(() => {
      Promise.resolve(fn()).catch((e) => log(`${label} failed: ${e instanceof Error ? e.message : e}`));
    }, ms);

  const timers = [
    every(5_000, () => manager.flush(), 'save'),
    every(5_000, () => manager.enforceSchedule(Date.now()), 'schedule'),
    every(5_000, async () => { const n = await manager.processCommands(); if (n) log(`Processed ${n} command(s).`); }, 'commands'),
    every(600_000, () => {
      for (const u of manager.status()) {
        log(`${u.email} (${u.role}): $${u.balance.toFixed(2)}  open ${u.openTrades}  closed ${u.closedTrades}  fees paid $${u.feesPaid.toFixed(2)}  daily ${u.targets.daily.achieved.toFixed(2)}/${u.targets.daily.target.toFixed(2)}`);
      }
    }, 'status'),
  ];

  let stopping = false;
  const shutdown = async (why: string) => {
    if (stopping) return;
    stopping = true;
    log(`Stopping (${why})...`);
    timers.forEach(clearInterval);
    manager.stop();
    try { await manager.flush(); log('Saved.'); } catch (e) { log(`Final save failed: ${e instanceof Error ? e.message : e}`); }
    socket.destroy();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('Ctrl+C'));
  process.on('SIGTERM', () => void shutdown('terminated'));
}

// Keep running through odd errors; a truly fatal one exits so a process manager (pm2) restarts it.
process.on('unhandledRejection', (e) => log('Unhandled rejection:', e));
process.on('uncaughtException', (e) => { console.error(e); process.exit(1); });

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
