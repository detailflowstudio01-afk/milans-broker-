import type { SymbolId } from '@/types';

/**
 * News filter. The spec requires one but defines no data source, so this is a
 * pluggable stub: feed it high-impact events (from an economic-calendar API, or
 * a hand-maintained list) and it blocks trading within ±windowMin minutes.
 * With no events loaded it ALWAYS PASSES – load a calendar before trusting it.
 */
export interface NewsEvent {
  time: number; // epoch ms
  currency: 'USD' | 'EUR' | 'GBP' | string;
  title: string;
}

const AFFECTED: Record<SymbolId, string[]> = {
  frxXAUUSD: ['USD'],
  frxEURUSD: ['USD', 'EUR'],
};

let events: NewsEvent[] = [];
export const setNewsEvents = (e: NewsEvent[]) => { events = e; };

export function isNewsActive(symbol: SymbolId, now: number, windowMin = 30): boolean {
  const w = windowMin * 60_000;
  return events.some((e) => AFFECTED[symbol].includes(e.currency) && Math.abs(e.time - now) <= w);
}
