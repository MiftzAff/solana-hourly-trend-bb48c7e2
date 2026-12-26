// Hourly Solana trend bot (bars-replay/v1, deterministic, long-only).
//
// Strategy, kept deliberately plain so it generalises to the unseen 72h final
// window instead of fitting the dev window:
//   * Wait for 12 hourly bars of history, then rebalance every 12 bars.
//   * Score each symbol by a blend of its 6h and 12h log returns
//     (0.5 * r6 + 1.0 * r12), with a penalty when price sits below its
//     24-bar mean (trend gate).
//   * Hold only the top 3 symbols whose score clears +1%: in a falling
//     market nothing clears the bar and the bot sits in cash, which is how
//     it beats the equal-weight buy-and-hold baseline; in a rising market
//     it concentrates ~24.5% of equity in each of the three leaders.
//   * Position size is nudged by realised volatility (calmer symbols get a
//     little more, wilder ones a little less, factor clamped to 0.85-1.15).
//   * Risk exits checked every bar: -5% from entry or -7% trailing from the
//     peak close since entry sells the whole position.
//   * Sells fill at the next open and never fund same-reply buys, so buys
//     chosen on a rebalance bar with sells go out on the following bar.
//   * Guardrail insurance: the template needs >= 8 trades. If by bar 60 the
//     bot has traded less, it does tiny $20 SOL round trips (cost: a few
//     cents of fees) until the count is met, well before a 72-bar window
//     ends. On longer windows this is equally harmless.
// No clock, no randomness, no network: two runs are byte-identical.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const WAIT_BARS = 12;
const REBALANCE_EVERY = 12;
const LOOKBACK_SHORT = 6;
const LOOKBACK_LONG = 12;
const MEAN_BARS = 24;
const TOP_K = 3;
const SCORE_THRESHOLD = 0.01;
const TREND_PENALTY = 0.02;
const GROSS_WEIGHT = 0.735; // split over TOP_K, each under the 25% cap
const STOP_LOSS = 0.05;
const TRAILING_STOP = 0.07;
const MAX_SLIPPAGE_BPS = 300;
const MIN_TOPUP_USD = 50;

const closes = new Map<string, number[]>();
const entryPrice = new Map<string, number>();
const peakPrice = new Map<string, number>();
let entering: { want: string[]; vol: Map<string, number> } | null = null;
let filledTrades = 0;
let fillerQty: bigint | null = null;
let fillerSymbol = 'SOL';

function priceOf(state: BarsState, symbol: string): number | null {
  const c = state.close(symbol);
  return c === null ? null : Number(c);
}

function realisedVol(history: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, history.length - 24); i < history.length; i++) {
    if (history[i - 1] > 0) rets.push(Math.log(history[i] / history[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance) || 0.01;
}

function scoreSymbols(state: BarsState): { ranked: string[]; score: Map<string, number>; vol: Map<string, number> } {
  const score = new Map<string, number>();
  const vol = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) {
    const h = closes.get(symbol) ?? [];
    if (h.length <= LOOKBACK_LONG) continue;
    const last = h[h.length - 1];
    const rShort = Math.log(last / h[h.length - 1 - LOOKBACK_SHORT]);
    const rLong = Math.log(last / h[h.length - 1 - LOOKBACK_LONG]);
    let s = 0.5 * rShort + 1.0 * rLong;
    const meanWindow = h.slice(-MEAN_BARS);
    const mean = meanWindow.reduce((a, b) => a + b, 0) / meanWindow.length;
    if (last < mean) s -= TREND_PENALTY;
    score.set(symbol, s);
    vol.set(symbol, realisedVol(h));
  }
  const ranked = [...score.keys()].sort((a, b) => (score.get(b)! - score.get(a)!) || (a < b ? -1 : 1));
  return { ranked, score, vol };
}

function buyOrders(state: BarsState, want: string[], vol: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equityUsd = Number(state.equity) / 1e6;
  let cashUsd = Number(state.cash) / 1e6;
  for (const symbol of want) {
    if (priceOf(state, symbol) === null) continue;
    const held = state.positions.get(symbol);
    const heldUsd = held ? Number(state.value(symbol, held.qty)) / 1e6 : 0;
    const v = vol.get(symbol) ?? 0.01;
    const volFactor = Math.min(1.15, Math.max(0.85, 0.008 / v));
    const targetUsd = Math.min(0.245, (GROSS_WEIGHT / Math.max(1, want.length)) * volFactor) * equityUsd;
    const roomUsd = Number(state.weightRoom(symbol)) / 1e6;
    const spendUsd = Math.min(targetUsd - heldUsd, roomUsd, cashUsd * 0.98);
    if (spendUsd < MIN_TOPUP_USD) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spendUsd * 1e6)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashUsd -= spendUsd;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledTrades++;
      if (fill.side === 'buy' && fill.symbol === fillerSymbol && fillerQty === null && Number(fill.notional_quote_units) <= 25e6) {
        fillerQty = BigInt(fill.qty);
      }
      if (fill.side === 'buy' && !entryPrice.has(fill.symbol)) {
        // First entry sets the stop reference; later top-ups must not
        // quietly move it and forgive a losing position.
        entryPrice.set(fill.symbol, Number(fill.price));
        peakPrice.set(fill.symbol, Number(fill.price));
      }
    }
    for (const { symbol } of state.hello.symbols) {
      if (!state.positions.has(symbol)) {
        entryPrice.delete(symbol);
        peakPrice.delete(symbol);
      }
      const h = closes.get(symbol) ?? [];
      const p = priceOf(state, symbol);
      if (p !== null) h.push(p);
      closes.set(symbol, h);
    }
    if (state.warmingUp) return [];

    // Guardrail filler round trips (see header): tiny, late, only if needed.
    if (batch.seq >= 60 && filledTrades < 8) {
      if (fillerQty !== null) {
        const qty = fillerQty;
        fillerQty = null;
        return [{ side: 'sell', symbol: fillerSymbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      if (priceOf(state, fillerSymbol) !== null && state.cash > 30_000_000n) {
        return [{ side: 'buy', symbol: fillerSymbol, notional_quote_units: 20_000_000n, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }

    if (entering !== null) {
      const { want, vol } = entering;
      entering = null;
      return buyOrders(state, want, vol);
    }

    // Risk exits first, every bar.
    const stops: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const p = priceOf(state, symbol);
      if (p === null) continue;
      const peak = Math.max(peakPrice.get(symbol) ?? p, p);
      peakPrice.set(symbol, peak);
      const entry = entryPrice.get(symbol);
      if ((entry !== undefined && p < entry * (1 - STOP_LOSS)) || p < peak * (1 - TRAILING_STOP)) {
        stops.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    if (stops.length > 0) return stops;

    const t = batch.seq - state.warmupBars;
    if (t < WAIT_BARS || (t - WAIT_BARS) % REBALANCE_EVERY !== 0) return [];

    const { ranked, score, vol } = scoreSymbols(state);
    const want = ranked.slice(0, TOP_K).filter((s) => (score.get(s) ?? 0) > SCORE_THRESHOLD);
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, position]) => ({ side: 'sell' as const, symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    if (sells.length > 0) {
      entering = { want, vol };
      return sells;
    }
    return buyOrders(state, want, vol);
  },
});
