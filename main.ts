// plateau parameters, rollback tested
// Hourly Solana bot: EMA trend entry with momentum confirmation, trailing stop exit.
// Deterministic: float64 EMA on closes only, no clock/random/network.
import { BPS, runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST = 8;
const SLOW = 21;
const MOM_BARS = 24;
const TRAIL = 0.02;
const HARD_STOP = 0.06;
const TAKE_PROFIT = 0.12;
const SLOTS = 7;
const MAX_SLIPPAGE_BPS = 100;

interface Series {
  fast: number | null;
  slow: number | null;
  warmF: number[];
  warmS: number[];
  closes: number[];
  gap: number | null;
  now: number | null;
  down: boolean;
  peak: number;
}

const series = new Map<string, Series>();

function step(s: Series, c: number): void {
  if (s.fast === null) {
    s.warmF.push(c);
    if (s.warmF.length === FAST) s.fast = s.warmF.reduce((a, x) => a + x, 0) / FAST;
  } else s.fast += (2 / (FAST + 1)) * (c - s.fast);
  if (s.slow === null) {
    s.warmS.push(c);
    if (s.warmS.length === SLOW) s.slow = s.warmS.reduce((a, x) => a + x, 0) / SLOW;
  } else s.slow += (2 / (SLOW + 1)) * (c - s.slow);
}

function push(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (!s) {
    s = { fast: null, slow: null, warmF: [], warmS: [], closes: [], gap: null, now: null, down: false, peak: 0 };
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  step(s, c);
  s.closes.push(c);
  if (s.closes.length > MOM_BARS + 1) s.closes.shift();
  s.gap = s.now;
  s.now = s.fast !== null && s.slow !== null ? s.fast - s.slow : null;
  if (s.now === null || s.now >= 0) s.down = false;
  if (c > s.peak) s.peak = c;
  return s;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    const entries: string[] = [];
    for (const bar of batch.bars) {
      const s = push(bar);
      fresh.add(bar.symbol);
      if (s.gap === null || s.now === null || bar.v === '0') continue;
      if (s.now < 0 && s.gap >= 0) s.down = true;
      const c = Number(bar.c);
      const mom = s.closes.length > MOM_BARS ? c / s.closes[0] - 1 : 0;
      if (s.now > 0 && s.gap <= 0 && mom > 0 && s.slow !== null && c > s.slow) entries.push(bar.symbol);
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const held = state.positions.get(symbol);
      if (!held) continue;
      const s = series.get(symbol)!;
      const bar = batch.bars.find((b) => b.symbol === symbol)!;
      const c = Number(bar.c);
      const value = state.value(symbol, held.qty);
      const ret = Number(value) / Number(held.cost) - 1;
      const trailHit = s.peak > 0 && c <= s.peak * (1 - TRAIL) && ret > 0;
      if (s.down || ret <= -HARD_STOP || ret >= TAKE_PROFIT || trailHit) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        s.peak = 0;
      }
    }
    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const slots = Math.min(SLOTS, caps.max_open_positions, state.hello.symbols.length);
    const stake = state.equity / BigInt(slots);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let room = slots - state.positions.size + sells.length;
    let cash = state.cash;
    for (const symbol of entries) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      if (state.positions.has(symbol)) continue;
      let slice = stake < byWeight ? stake : byWeight;
      if (cash < slice) slice = cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= slice;
      room--;
      const s = series.get(symbol)!;
      s.peak = s.closes[s.closes.length - 1];
    }
    return orders;
  },
});
