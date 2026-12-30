import type { AccountState, ChallengeState, CoachMessage, SymbolId, Trade } from '@/types';
import type { TargetsState } from '@/targets/targets';

/** Storage port. SupabaseRepository is the real one; InMemoryRepository is for tests / dry runs. */

export interface UserProfile {
  id: string;
  email: string;
  displayName?: string | null;
  role: 'owner' | 'member';
  /** Share of each profitable trade paid to the owner. Ignored for the owner (always 0). */
  feeRate: number;
  /** Risk per trade for this person in % of balance. null/undefined = the default (owner 20%, members 5%). */
  riskPct?: number | null;
}

export interface UserSnapshot {
  accounts: Record<SymbolId, AccountState>;
  trades: Trade[];
  challenge: ChallengeState;
  targets: TargetsState;
}

export interface LedgerEntry {
  userId: string;
  kind: 'deposit' | 'fee_paid' | 'fee_received' | 'adjustment';
  /** Positive = money into this user's balance, negative = out */
  amount: number;
  tradeId?: string;
  memo?: string;
  at: number;
}

export interface Command {
  id: number;
  kind: 'deposit';
  payload: { userId?: string; email?: string; amount: number };
}

export interface Repository {
  loadUsers(): Promise<UserProfile[]>;
  loadState(userId: string): Promise<UserSnapshot | null>;
  saveState(userId: string, snap: UserSnapshot): Promise<void>;
  upsertTrades(userId: string, trades: Trade[]): Promise<void>;
  appendLedger(entries: LedgerEntry[]): Promise<void>;
  appendLog(userId: string | null, msg: CoachMessage): Promise<void>;
  /** Pending commands queued by the CLI / a future web UI (owner-only) */
  claimCommands(): Promise<Command[]>;
  completeCommand(id: number, ok: boolean, result: string): Promise<void>;
}
