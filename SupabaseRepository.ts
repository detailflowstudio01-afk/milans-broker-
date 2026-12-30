import type { CoachMessage, Trade } from '@/types';
import type { Command, LedgerEntry, Repository, UserProfile, UserSnapshot } from './repository';

/**
 * Supabase adapter. Uses the SERVICE-ROLE key (it bypasses row-level security), so it must only
 * ever run on your own machine (the Cloud PC). Never put that key in a browser or commit it.
 *
 * NOT yet tested against a live Supabase project: the logic around it is tested with
 * InMemoryRepository. Run `npm run cli -- status` first to confirm the connection.
 */
export interface SupabaseLike {
  from(table: string): any;
}

function ok<T>(res: { data: T; error: { message: string } | null }, what: string): T {
  if (res.error) throw new Error(`Supabase (${what}): ${res.error.message}`);
  return res.data;
}

const iso = (ms: number) => new Date(ms).toISOString();

export class SupabaseRepository implements Repository {
  constructor(private db: SupabaseLike) {}

  async loadUsers(): Promise<UserProfile[]> {
    const rows = ok(await this.db.from('profiles').select('id,email,display_name,role,fee_rate,risk_pct').order('created_at'), 'load profiles') as any[];
    return rows.map((r) => ({ id: r.id, email: r.email, displayName: r.display_name, role: r.role, feeRate: Number(r.fee_rate), riskPct: r.risk_pct == null ? null : Number(r.risk_pct) }));
  }

  async loadState(userId: string): Promise<UserSnapshot | null> {
    const row = ok(await this.db.from('engine_state').select('state').eq('user_id', userId).maybeSingle(), 'load state') as { state: UserSnapshot } | null;
    return row ? row.state : null;
  }

  async saveState(userId: string, snap: UserSnapshot): Promise<void> {
    ok(await this.db.from('engine_state').upsert({ user_id: userId, state: snap, updated_at: new Date().toISOString() }), 'save state');
  }

  async upsertTrades(userId: string, trades: Trade[]): Promise<void> {
    if (!trades.length) return;
    const rows = trades.map((t) => ({
      id: t.id,
      user_id: userId,
      symbol: t.symbol,
      direction: t.direction,
      status: t.status,
      opened_at: iso(t.entryTime),
      closed_at: t.closeTime ? iso(t.closeTime) : null,
      pnl: t.realizedPnl,
      fee: t.fee,
      data: t,
    }));
    ok(await this.db.from('trades').upsert(rows, { onConflict: 'id' }), 'save trades');
  }

  async appendLedger(entries: LedgerEntry[]): Promise<void> {
    if (!entries.length) return;
    const rows = entries.map((e) => ({
      user_id: e.userId,
      kind: e.kind,
      amount: e.amount,
      trade_id: e.tradeId ?? null,
      memo: e.memo ?? null,
      created_at: iso(e.at),
    }));
    ok(await this.db.from('ledger').insert(rows), 'write ledger');
  }

  async appendLog(userId: string | null, m: CoachMessage): Promise<void> {
    ok(await this.db.from('bot_log').insert({ user_id: userId, symbol: m.symbol ?? null, level: m.level, text: m.text, created_at: iso(m.time) }), 'write log');
  }

  async claimCommands(): Promise<Command[]> {
    const rows = ok(await this.db.from('commands').select('id,kind,payload').eq('status', 'pending').order('id').limit(20), 'read commands') as any[];
    return rows.map((r) => ({ id: Number(r.id), kind: r.kind, payload: r.payload }));
  }

  async completeCommand(id: number, success: boolean, result: string): Promise<void> {
    ok(await this.db.from('commands').update({ status: success ? 'done' : 'failed', result, processed_at: new Date().toISOString() }).eq('id', id), 'finish command');
  }
}
