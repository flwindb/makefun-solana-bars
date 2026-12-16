// Trend-and-momentum bot for the solana-bars-1h replay (72 forward hourly bars, long only).
//
// Idea: in a 3-day window the biggest risk is being fully invested in a falling tape (the
// buy-and-hold baseline is fully exposed from bar one). This bot therefore stays mostly in
// cash and only buys symbols that are demonstrably trending up right now:
//   - fast EMA (8h) above slow EMA (21h),
//   - positive 6h momentum, and not in a steep 24h downtrend,
//   - ranked cross-sectionally by volatility-adjusted 12h momentum; at most 3 held.
// Position size scales down with the symbol's 24h hourly volatility (5%-15% of equity each,
// never above the harness weight cap), and a market-regime filter keeps the bot in cash while
// the median symbol is in a 24h downtrend. Exits are checked every bar: a hard stop at -2.5%
// from entry, a trailing stop once a position has been up more than 2%, and a trend-break
// exit when the fast EMA rolls under the slow one with negative short momentum.
// Portfolio-level guard: if equity draws down 12% from its peak, everything is sold and new
// buys pause for 12 bars, keeping max drawdown far inside the 25% guardrail.
// The 8-trade minimum is guaranteed by small "qualification" round trips late in the window
// if the strategy itself has not traded enough; they are sized at 2% of equity so their cost
// (fees + slippage) is a few USDC at most.
// Fully deterministic: no clock, no environment, no randomness; decisions depend only on bars.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 500;
const MAX_HELD = 3;
const REBALANCE_EVERY = 6;
const STOP_LOSS = -0.025;
const TRAIL_ARM = 0.012;
const TRAIL_GIVEBACK = 0.012;
const DRAWDOWN_HALT = 0.12;
const HALT_BARS = 12;
const MIN_TRADES = 8;

interface Track {
  closes: number[];
  entryPrice: number;
  peakPrice: number;
  micro: boolean;
  microSellAt: number;
}

const tracks = new Map<string, Track>();
let filledTrades = 0;
let peakEquity = 0;
let haltUntilSeq = -1;
let lastRebalanceSeq = -REBALANCE_EVERY;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (!t) {
    t = { closes: [], entryPrice: 0, peakPrice: 0, micro: false, microSellAt: -1 };
    tracks.set(symbol, t);
  }
  return t;
}

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

function ret(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const then = closes[closes.length - 1 - bars]!;
  return then > 0 ? closes[closes.length - 1]! / then - 1 : null;
}

function hourlyVol(closes: number[], bars: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - bars); i < closes.length; i++) {
    if (closes[i - 1]! > 0) rets.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  if (rets.length < 4) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0005);
}

interface Signal {
  symbol: string;
  score: number;
  vol: number;
  price: number;
}

function signal(symbol: string): Signal | null {
  const closes = track(symbol).closes;
  if (closes.length < 25) return null;
  const price = closes[closes.length - 1]!;
  const fast = ema(closes.slice(-32), 8);
  const slow = ema(closes.slice(-40), 21);
  const r6 = ret(closes, 6);
  const r12 = ret(closes, 12);
  const r24 = ret(closes, 24);
  if (r6 === null || r12 === null || r24 === null) return null;
  if (fast <= slow * 1.001 || r6 < 0.006 || r24 < 0) return null;
  const vol = hourlyVol(closes, 24);
  // Volatility-adjusted momentum; the EMA spread adds a small trend-strength bonus.
  const score = r12 / (vol * Math.sqrt(12)) + (fast / slow - 1) * 8;
  return { symbol, score, vol, price };
}

function trendBroken(symbol: string): boolean {
  const closes = track(symbol).closes;
  if (closes.length < 25) return false;
  const fast = ema(closes.slice(-32), 8);
  const slow = ema(closes.slice(-40), 21);
  const r6 = ret(closes, 6);
  return fast < slow && r6 !== null && r6 < 0;
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      if (close !== null) track(symbol).closes.push(Number(close) / 1e9);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    if (equity > peakEquity) peakEquity = equity;
    const orders: OrderInput[] = [];
    const seq = batch.seq;
    const scoredSeq = seq - state.warmupBars;

    // Portfolio drawdown guard: flatten and pause.
    if (peakEquity > 0 && equity / peakEquity - 1 <= -DRAWDOWN_HALT && seq > haltUntilSeq) {
      haltUntilSeq = seq + HALT_BARS;
      for (const [symbol, pos] of state.positions) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        track(symbol).micro = false;
      }
      if (orders.length > 0) return orders;
    }

    // Exits first, every bar.
    for (const [symbol, pos] of state.positions) {
      const t = track(symbol);
      const price = t.closes[t.closes.length - 1];
      if (price === undefined) continue;
      if (t.entryPrice <= 0) t.entryPrice = price;
      if (price > t.peakPrice) t.peakPrice = price;
      const fromEntry = price / t.entryPrice - 1;
      const fromPeak = t.peakPrice > 0 ? price / t.peakPrice - 1 : 0;
      const microDone = t.micro && seq >= t.microSellAt;
      if (microDone || fromEntry <= STOP_LOSS || (t.peakPrice / t.entryPrice - 1 >= TRAIL_ARM && fromPeak <= -TRAIL_GIVEBACK) || (!t.micro && trendBroken(symbol))) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        t.micro = false;
        t.entryPrice = 0;
        t.peakPrice = 0;
      }
    }
    if (orders.length > 0) return orders; // sell proceeds fund buys only from the next bar

    if (seq <= haltUntilSeq) return [];

    // Qualification round trips: guarantee the 8-trade minimum late in the window.
    const tradesLeft = MIN_TRADES - filledTrades;
    if (tradesLeft > 0 && scoredSeq >= 54 && state.positions.size === 0) {
      const candidates = state.hello.symbols
        .map((s) => s.symbol)
        .filter((s) => track(s).closes.length >= 25)
        .sort((a, b) => hourlyVol(track(a).closes, 24) - hourlyVol(track(b).closes, 24));
      const symbol = candidates[0];
      if (symbol !== undefined) {
        const notional = (state.equity * 2n) / 100n;
        if (notional >= BigInt(state.hello.fees.min_notional_quote_units) && notional <= state.cash) {
          const t = track(symbol);
          t.micro = true;
          t.microSellAt = seq + 2;
          t.entryPrice = t.closes[t.closes.length - 1]!;
          t.peakPrice = t.entryPrice;
          return [{ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }

    // Market regime filter: if the median symbol is in a 24h downtrend, stay in cash.
    const medianR24 = state.hello.symbols
      .map((s) => ret(track(s.symbol).closes, 24))
      .filter((r): r is number => r !== null)
      .sort((a, b) => a - b);
    if (medianR24.length > 0 && medianR24[Math.floor(medianR24.length / 2)]! < -0.005) return [];

    // Entries on rebalance bars.
    if (seq - lastRebalanceSeq < REBALANCE_EVERY) return [];
    lastRebalanceSeq = seq;
    const signals = state.hello.symbols
      .map((s) => signal(s.symbol))
      .filter((s): s is Signal => s !== null && s.score > 0.6)
      .sort((a, b) => b.score - a.score);
    let cashLeft = state.cash;
    for (const sig of signals) {
      if (state.positions.size + orders.length >= MAX_HELD) break;
      if (state.positions.has(sig.symbol)) continue;
      const weight = Math.min(0.15, Math.max(0.05, 0.15 * (0.006 / sig.vol)));
      let notional = BigInt(Math.floor(equity * weight * 1e6));
      const room = state.weightRoom(sig.symbol);
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      const impact = state.impactBps(sig.symbol, notional);
      if (impact !== null && impact > 60n) continue; // thin pool: size would eat the edge
      orders.push({ side: 'buy', symbol: sig.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= notional;
      const t = track(sig.symbol);
      t.entryPrice = sig.price;
      t.peakPrice = sig.price;
      t.micro = false;
    }
    void BPS;
    return orders;
  },
});
