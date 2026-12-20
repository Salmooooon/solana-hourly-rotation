// Hourly Solana rotation bot: cross-sectional momentum with a trend filter,
// volatility-penalised scores, breadth-adaptive concentration and a trailing stop.
// Long only, no leverage; orders fill at the next bar's open under the harness.
import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const FIRST_REBALANCE = 12;     // first decision bar (12 hourly closes of history)
const REBALANCE_EVERY = 12;     // then every 12 bars
const TRAILING_STOP = 0.07;     // sell if close falls 7% below its peak since entry
const MAX_SLIPPAGE_BPS = 300;

const history = new Map<string, number[]>();   // raw closes per symbol, by seq
const peaks = new Map<string, number>();       // peak close since the position appeared
let entering: string[] | null = null;          // buys queued for the bar after sells fill
let ordersSent = 0;
let forcedRotation = false;

function score(sym: string, seq: number): number {
  const cs = history.get(sym)!;
  const now = cs[seq];
  if (!now) return -Infinity;
  const legs: [number, number][] = [[12, 1]];
  let s = 0, w = 0;
  for (const [lb, weight] of legs) {
    if (seq >= lb && cs[seq - lb] > 0) { s += weight * Math.log(now / cs[seq - lb]); w += weight; }
  }
  if (w === 0) return -Infinity;
  s /= w;
  // volatility penalty from hourly log returns
  const from = Math.max(1, seq - 23);
  let m = 0, n = 0;
  const rets: number[] = [];
  for (let j = from; j <= seq; j++) { const r = Math.log(cs[j] / cs[j - 1]); rets.push(r); m += r; n++; }
  m /= n;
  const vol = Math.sqrt(rets.reduce((a, r) => a + (r - m) * (r - m), 0) / n);
  s /= 1 + 25 * vol;
  // trend filter: below the 12-bar EMA the symbol is not a buy
  const span = Math.min(12, seq + 1);
  const k = 2 / (span + 1);
  let ema = cs[seq - span + 1];
  for (let j = seq - span + 2; j <= seq; j++) ema = cs[j] * k + ema * (1 - k);
  if (now < ema) s -= 1;
  return s;
}

function buys(state: BarsState, symbols: readonly string[], topN: number): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = topN - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null)
    .slice(0, Math.max(0, room));
  if (coming.length === 0) return [];
  const even = state.cash / BigInt(Math.max(1, room));
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  return coming.map((symbol) => ({
    side: 'buy' as const, symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS,
  }));
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    for (const { symbol } of state.hello.symbols) {
      const cs = history.get(symbol) ?? [];
      const c = state.close(symbol);
      cs[seq] = c === null ? (cs[seq - 1] ?? 0) : Number(c);
      history.set(symbol, cs);
    }
    // track peaks for held positions; forget symbols no longer held
    for (const symbol of [...peaks.keys()]) if (!state.positions.has(symbol)) peaks.delete(symbol);
    for (const symbol of state.positions.keys()) {
      const c = history.get(symbol)![seq];
      peaks.set(symbol, Math.max(peaks.get(symbol) ?? c, c));
    }
    if (state.warmingUp) return [];

    if (entering !== null) {
      const orders = buys(state, entering, Math.max(3, entering.length));
      entering = null;
      ordersSent += orders.length;
      return orders;
    }

    const stopped = [...state.positions.keys()].filter(
      (s) => history.get(s)![seq] < (peaks.get(s) ?? Infinity) * (1 - TRAILING_STOP));
    const isRebalance = seq >= FIRST_REBALANCE && (seq - FIRST_REBALANCE) % REBALANCE_EVERY === 0;
    // guardrail: at least 8 trades — force one rotation late if trading was too quiet
    const force = !forcedRotation && seq >= 60 && ordersSent < 8;
    if (!isRebalance && stopped.length === 0 && !force) return [];
    if (force) forcedRotation = true;

    const scored = state.hello.symbols.map(({ symbol }) => ({ symbol, s: score(symbol, seq) }))
      .sort((a, b) => b.s - a.s);
    const breadth = scored.filter((x) => x.s > 0).length / scored.length;
    const topN = breadth >= 0.57 ? 4 : 3;
    const want = (force && scored.every((x) => x.s <= 0)
      ? scored.slice(0, 3).map((x) => x.symbol)
      : scored.filter((x) => x.s > 0).slice(0, topN).map((x) => x.symbol));

    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => stopped.includes(symbol) || (isRebalance && !want.includes(symbol)) || force)
      .map(([symbol, p]) => ({
        side: 'sell' as const, symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    if (sells.length === 0) {
      const orders = isRebalance || force ? buys(state, want, topN) : [];
      ordersSent += orders.length;
      return orders;
    }
    entering = want;
    ordersSent += sells.length;
    return sells;
  },
});
