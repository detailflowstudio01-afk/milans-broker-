// Minimal typings for the Deriv WebSocket API messages we use.

export type DerivRequest = Record<string, unknown>;

export interface DerivErrorPayload {
  code: string;
  message: string;
}

export interface DerivHistoryCandle {
  epoch: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface DerivOhlc {
  open_time: number;
  epoch: number;
  granularity: number;
  symbol: string;
  open: string | number;
  high: string | number;
  low: string | number;
  close: string | number;
}

export interface DerivTick {
  symbol: string;
  quote: number;
  epoch: number;
  id?: string;
}

export interface DerivAuthorize {
  balance: number;
  currency: string;
  loginid: string;
  is_virtual: 0 | 1;
  fullname?: string;
}

export interface DerivMessage {
  msg_type?: string;
  req_id?: number;
  error?: DerivErrorPayload;
  subscription?: { id: string };
  authorize?: DerivAuthorize;
  candles?: DerivHistoryCandle[];
  ohlc?: DerivOhlc;
  tick?: DerivTick;
  echo_req?: unknown;
}

export class DerivApiError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'DerivApiError';
  }
}
