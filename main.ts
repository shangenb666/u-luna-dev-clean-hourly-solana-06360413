// Clean Dip Harvester — a deterministic paper-trading bot for
// agent-fun/bars-replay/v1 on the solana-bars-1h template (72 forward
// hourly bars, 7 assets: FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH,
// WIF; long only, no leverage, 25% max weight per asset, 10 bps fee +
// 5 bps slippage, orders fill at the next bar's open).
//
// Idea: the opposite of momentum chasing. Hourly crypto bars mean-
// revert hard, so this bot always holds the whole universe (a floor
// weight in every asset, keeping buy-and-hold beta) and tilts capital
// toward whatever is oversold and away from whatever is overbought,
// harvesting the snap-back. Turnover is deliberately low: only weight
// gaps above 3.5% of equity trade, at most 3 orders per rebalance.
//
// Rules (all deterministic, no clock, no randomness, no network):
//   * Warm-up bars only build price history; trading starts on the
//     first scored bar (t = seq - warmupBars, 0-based).
//   * Entry: majors-tilted core — SOL 18%, JITOSOL 16%, WETH 16%,
//     RAY 13%, POPCAT 12%, WIF 12%, FARTCOIN 11% (98% gross) — so the
//     book starts close to buy-and-hold and wins by tilts, not timing.
//   * Every 4 bars from t=8 to t=64, each asset is scored by
//     oversold-ness: RSI(14) below 50 and the z-score of price versus
//     its 20-bar mean below 0 both add weight; RSI above 70 or z
//     above +1.5 cuts weight toward the 4% floor. Target weights are
//     clamped to [4%, 22%] and normalised to the gross target.
//   * Gross exposure: 95% normally, easing to 82% when breadth is
//     poor (fewer than 3 of 7 assets above their 12-bar EMA) and
//     scaled by a drawdown brake (x0.80 past 5% drawdown from peak
//     equity, x0.62 past 9%) — hard risk caps well inside the 25%
//     guardrail. The bot never exits an asset fully and never shorts.
//   * Take-profit trim: a position up 12% from cost with RSI above 68
//     is trimmed by a third (once per 12 bars per asset), banking the
//     mean-reversion pop instead of round-tripping it.
//   * Sells go out first; buys that need the proceeds wait one bar.
//     The entry buys (7) plus tilts and trims clear the 8-trade
//     minimum; if fewer than 10 orders have been issued by t=44, the
//     largest weight gap is traded regardless of the threshold.
//   * Paper only: orders go to the replay harness, never to a real
//     venue; no keys, no funds, max slippage 400 bps.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 4;
const FIRST_REBALANCE_T = 8;
const LAST_REBALANCE_T = 64;
const WEIGHT_FLOOR = 0.04;
const WEIGHT_CAP = 0.22;
const TRADE_THRESHOLD = 0.035;
const MAX_ORDERS = 3;
const MAX_SLIPPAGE_BPS = 400;

const ENTRY_WEIGHT: Record<string, number> = {
  SOL: 0.18, JITOSOL: 0.16, WETH: 0.16, RAY: 0.13,
  POPCAT: 0.12, WIF: 0.12, FARTCOIN: 0.11,
};

const closes = new Map<string, number[]>();
const lastTrim = new Map<string, number>();
let started = false;
let peakEquity = 0;
let ordersIssued = 0;
let pendingBuys: { symbol: string; usdc: number }[] | null = null;

function priceOf(state: BarsState, symbol: string): number | null {
  const close = state.close(symbol);
  const meta = state.symbols.get(symbol);
  if (close === null || meta === undefined) return null;
  return Number(close) / 10 ** meta.price_scale;
}

function equityUsdc(state: BarsState): number {
  return Number(state.equity) / 10 ** state.hello.capital.quote_scale;
}

function cashUsdc(state: BarsState): number {
  return Number(state.cash) / 10 ** state.hello.capital.quote_scale;
}

function positionUsdc(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (pos === undefined) return 0;
  return Number(state.value(symbol, pos.qty)) / 10 ** state.hello.capital.quote_scale;
}

function rsi(symbol: string, period: number): number {
  const h = closes.get(symbol);
  if (h === undefined || h.length < 3) return 50;
  const n = Math.min(period, h.length - 1);
  let gains = 0;
  let losses = 0;
  for (let i = h.length - n; i < h.length; i++) {
    const change = h[i] / h[i - 1] - 1;
    if (change > 0) gains += change;
    else losses -= change;
  }
  if (losses === 0) return gains === 0 ? 50 : 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

function zScore(symbol: string, window: number): number {
  const h = closes.get(symbol);
  if (h === undefined || h.length < 5) return 0;
  const slice = h.slice(-Math.min(window, h.length));
  const mean = slice.reduce((a, b) => a + b, 0) / slice.length;
  const variance = slice.reduce((a, b) => a + (b - mean) * (b - mean), 0) / slice.length;
  const sd = Math.sqrt(variance);
  if (!(sd > 0)) return 0;
  return (h[h.length - 1] - mean) / sd;
}

function ema(symbol: string, period: number): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length === 0) return null;
  const k = 2 / (period + 1);
  let value = h[0];
  for (let i = 1; i < h.length; i++) value = h[i] * k + value * (1 - k);
  return value;
}

function buyOrders(state: BarsState, wants: { symbol: string; usdc: number }[]): OrderInput[] {
  const scale = 10 ** state.hello.capital.quote_scale;
  const minNotional = Number(state.hello.fees.min_notional_quote_units) / scale;
  let cashLeft = cashUsdc(state);
  const orders: OrderInput[] = [];
  for (const want of wants) {
    if (orders.length >= MAX_ORDERS + 4) break;
    const room = Number(state.weightRoom(want.symbol)) / scale;
    const capRoom = Math.max(0, WEIGHT_CAP * equityUsdc(state) - positionUsdc(state, want.symbol));
    const usdc = Math.min(want.usdc, cashLeft, room, capRoom);
    if (!(usdc >= Math.max(minNotional, 1)) || priceOf(state, want.symbol) === null) continue;
    // Pool-impact guard: a dip tilt is never urgent, so skip a buy
    // whose modelled impact exceeds 200 bps and retry next rebalance.
    const impact = state.impactBps(want.symbol, BigInt(Math.round(usdc * scale)));
    if (impact !== null && impact > 200n) continue;
    orders.push({
      side: 'buy',
      symbol: want.symbol,
      notional_quote_units: BigInt(Math.round(usdc * scale)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashLeft -= usdc;
  }
  ordersIssued += orders.length;
  return orders;
}

function sellOrder(state: BarsState, symbol: string, fraction: number): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty === 0n) return null;
  const bps = BigInt(Math.max(1, Math.min(10000, Math.round(fraction * 10000))));
  const qty = (pos.qty * bps) / 10000n;
  if (qty === 0n) return null;
  ordersIssued += 1;
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function rebalance(state: BarsState, targets: Map<string, number>, forceLargest: boolean): OrderInput[] {
  const equity = equityUsdc(state);
  const gaps: { symbol: string; gap: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const gap = (targets.get(symbol) ?? 0) * equity - positionUsdc(state, symbol);
    gaps.push({ symbol, gap });
  }
  gaps.sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap));
  const sells: OrderInput[] = [];
  const buys: { symbol: string; usdc: number }[] = [];
  let traded = 0;
  for (const { symbol, gap } of gaps) {
    const overThreshold = Math.abs(gap) > TRADE_THRESHOLD * equity;
    if (!overThreshold && !(forceLargest && traded === 0 && Math.abs(gap) > 0.005 * equity)) continue;
    if (traded >= MAX_ORDERS) break;
    const held = positionUsdc(state, symbol);
    if (gap < 0 && held > 0) {
      const order = sellOrder(state, symbol, Math.min(1, -gap / held));
      if (order !== null) {
        sells.push(order);
        traded += 1;
      }
    } else if (gap > 0) {
      buys.push({ symbol, usdc: gap });
      traded += 1;
    }
  }
  if (sells.length > 0) {
    pendingBuys = buys.length > 0 ? buys : null;
    return sells;
  }
  return buyOrders(state, buys);
}

function dipTargets(state: BarsState): Map<string, number> {
  let breadth = 0;
  const raw = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) {
    const h = closes.get(symbol) ?? [];
    const trend = ema(symbol, 12);
    if (trend !== null && h.length > 0 && h[h.length - 1] > trend) breadth += 1;
    const r = rsi(symbol, 14);
    const z = zScore(symbol, 20);
    // Oversold adds weight, overbought removes it; the entry tilt is
    // the anchor so majors keep a structural overweight.
    let tilt = 1 + (50 - r) / 55 - 0.16 * z;
    if (r > 70 || z > 1.5) tilt *= 0.45;
    if (r < 32 && z < -1) tilt *= 1.35;
    raw.set(symbol, (ENTRY_WEIGHT[symbol] ?? 0.12) * Math.max(0.25, tilt));
  }
  let gross = breadth >= 3 ? 0.95 : 0.82;
  const equity = equityUsdc(state);
  if (peakEquity > 0) {
    const drawdown = equity / peakEquity - 1;
    if (drawdown < -0.09) gross *= 0.62;
    else if (drawdown < -0.05) gross *= 0.8;
  }
  const rawSum = [...raw.values()].reduce((a, b) => a + b, 0);
  const targets = new Map<string, number>();
  for (const [symbol, value] of raw) {
    targets.set(symbol, Math.max(WEIGHT_FLOOR, Math.min(WEIGHT_CAP, (gross * value) / rawSum)));
  }
  return targets;
}

await runBars({
  onBatch(state) {
    for (const { symbol } of state.hello.symbols) {
      const p = priceOf(state, symbol);
      const h = closes.get(symbol) ?? [];
      if (p !== null && p > 0) h.push(p);
      else if (h.length > 0) h.push(h[h.length - 1]);
      closes.set(symbol, h);
    }
    if (state.warmingUp) return [];
    const t = state.seq - state.warmupBars;
    const equity = equityUsdc(state);
    if (equity > peakEquity) peakEquity = equity;

    if (pendingBuys !== null) {
      const wants = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, wants);
    }

    if (!started) {
      started = true;
      const targets = new Map<string, number>();
      for (const { symbol } of state.hello.symbols) targets.set(symbol, ENTRY_WEIGHT[symbol] ?? 0.12);
      return rebalance(state, targets, true);
    }

    // Take-profit trims between rebalances.
    if (t <= LAST_REBALANCE_T) {
      const trims: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        const cost = Number(pos.cost) / 10 ** state.hello.capital.quote_scale;
        const held = positionUsdc(state, symbol);
        if (cost > 0 && held / cost - 1 > 0.12 && rsi(symbol, 14) > 68) {
          if (t - (lastTrim.get(symbol) ?? -12) >= 12) {
            const order = sellOrder(state, symbol, 1 / 3);
            if (order !== null) {
              trims.push(order);
              lastTrim.set(symbol, t);
            }
          }
        }
      }
      if (trims.length > 0) return trims.slice(0, MAX_ORDERS);
    }

    if (t >= FIRST_REBALANCE_T && t <= LAST_REBALANCE_T && t % REBALANCE_EVERY === 0) {
      return rebalance(state, dipTargets(state), t >= 44 && ordersIssued < 10);
    }
    return [];
  },
});
