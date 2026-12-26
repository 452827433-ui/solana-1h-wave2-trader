/**
 * Adaptive Regime & Deep-ATR Fair-Value Rebound Strategy (solana-bars-1h)
 *
 * Deterministic, causal 1h bar replay bot for Solana DEX pools (bars-replay/v1).
 * Architecture:
 *   1. Deep-ATR Fair-Value Rebound Sleeve (Neutral / Bear Regimes):
 *      Maintains USDC cash by default and allocates into acute oversold dislocations
 *      where price trades >= 3.2% AND >= 2.9 * ATR(12) below rolling SMA(24) with
 *      intra-bar buyer absorption (green close or close in upper 65% of bar range).
 *      Position sizes scale inversely to asset ATR and cap constant-product pool
 *      impact at <= 35 bps. Winning rebounds lock in gains via a 1.8-ATR trailing
 *      stop armed above +2.2% (or +3.8% take-profit), with a 7-bar time horizon and
 *      -6.5% catastrophe stop.
 *   2. Confirmed Bull-Regime Momentum Sleeve (Sustained Rallies):
 *      Engages only when >= 72% of active symbols show EMA(6) > EMA(20), close > EMA(20),
 *      and broad 16h positive drift (> +3.2%), concentrating into the top 4
 *      volatility-adjusted leaders with 3.5-ATR trailing stops and laggard rotation.
 */

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 160;
const RESERVE_CASH_BPS = 300n;
const MIN_SLICE_BPS = 500n;

const SMA_WINDOW = 24;
const FAST_EMA_ALPHA = 2 / (6 + 1);
const SLOW_EMA_ALPHA = 2 / (20 + 1);
const ATR_ALPHA = 2 / (12 + 1);

const DIP_MIN_BARS = 10;
const DIP_PCT_FLOOR = 0.032;      // >= 3.2% below SMA(24)
const DIP_ATR_MULT = 2.9;         // >= 2.9 * ATR(12) below SMA(24)
const DIP_ABSORB_POS = 0.35;      // Close >= 35% off bar low (or green bar)
const DIP_TRAIL_ARM_PCT = 0.022;  // Arm trailing stop above +2.2%
const DIP_TRAIL_ATR = 1.8;
const DIP_TP_PCT = 0.038;
const DIP_HARD_STOP_PCT = -0.065;
const DIP_MAX_HOLD_BARS = 7;
const SYMBOL_COOLDOWN_BARS = 3;

const BULL_MIN_BARS = 16;
const BULL_BREADTH_ON = 0.72;
const BULL_BREADTH_OFF = 0.42;
const BULL_RET16_ON = 0.032;
const BULL_TRAIL_ATR = 3.5;
const BULL_MAX_POSITIONS = 4;
const BULL_ROTATE_MIN_BARS = 10;
const BULL_ROTATE_SPREAD = 0.020;

interface SymbolTracker {
  bars: number;
  prevClose: number | null;
  fastEma: number;
  slowEma: number;
  atr: number;
  closes: number[];
  entryBar: number;
  entryPrice: number;
  peakClose: number;
  cooldownUntil: number;
  mode: 'dip' | 'bull' | null;
}

const trackers = new Map<string, SymbolTracker>();
let bullRegime = false;

function updateTracker(bar: Bar): SymbolTracker {
  const c = Number(bar.c);
  const h = Number(bar.h);
  const l = Number(bar.l);
  let tr = trackers.get(bar.symbol);
  if (tr === undefined) {
    tr = {
      bars: 0,
      prevClose: null,
      fastEma: c,
      slowEma: c,
      atr: Math.max(h - l, c * 0.005),
      closes: [],
      entryBar: -1,
      entryPrice: 0,
      peakClose: 0,
      cooldownUntil: -1,
      mode: null,
    };
    trackers.set(bar.symbol, tr);
  }

  tr.bars++;
  if (tr.prevClose !== null) {
    const trueRange = Math.max(h - l, Math.abs(h - tr.prevClose), Math.abs(l - tr.prevClose));
    tr.atr = tr.atr * (1 - ATR_ALPHA) + trueRange * ATR_ALPHA;
    tr.fastEma = tr.fastEma * (1 - FAST_EMA_ALPHA) + c * FAST_EMA_ALPHA;
    tr.slowEma = tr.slowEma * (1 - SLOW_EMA_ALPHA) + c * SLOW_EMA_ALPHA;
  }
  tr.prevClose = c;
  tr.closes.push(c);
  if (tr.closes.length > SMA_WINDOW) tr.closes.shift();
  return tr;
}

function sma(tr: SymbolTracker): number {
  if (tr.closes.length === 0) return 0;
  let sum = 0;
  for (const x of tr.closes) sum += x;
  return sum / tr.closes.length;
}

function retN(tr: SymbolTracker, n: number): number {
  const idx = tr.closes.length - 1 - n;
  if (idx < 0) return 0;
  const cur = tr.closes[tr.closes.length - 1]!;
  const prev = tr.closes[idx]!;
  return prev > 0 ? (cur - prev) / prev : 0;
}

function computeBullRegime(symbols: string[]): boolean {
  let ready = 0;
  let trendUp = 0;
  let sumRet16 = 0;
  for (const sym of symbols) {
    const tr = trackers.get(sym);
    if (!tr || tr.bars < BULL_MIN_BARS || tr.prevClose === null) continue;
    ready++;
    if (tr.fastEma > tr.slowEma && tr.prevClose > tr.slowEma) trendUp++;
    sumRet16 += retN(tr, Math.min(16, tr.closes.length - 1));
  }
  if (ready < 5) return false;
  const breadth = trendUp / ready;
  const avgRet16 = sumRet16 / ready;
  if (!bullRegime) {
    if (breadth >= BULL_BREADTH_ON && avgRet16 >= BULL_RET16_ON) bullRegime = true;
  } else {
    if (breadth <= BULL_BREADTH_OFF || avgRet16 < -0.008) bullRegime = false;
  }
  return bullRegime;
}

function safeBuyNotional(
  state: BarsState,
  symbol: string,
  desired: bigint,
  cashLeft: bigint,
  heldValue: bigint,
): bigint {
  const maxByWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
  const minSlice = (MIN_SLICE_BPS * state.equity) / BPS;
  const protocolMin = BigInt(state.hello.fees.min_notional_quote_units);
  const floor = minSlice > protocolMin ? minSlice : protocolMin;
  const roomWeight = maxByWeight > heldValue ? maxByWeight - heldValue : 0n;
  let n = desired < cashLeft ? desired : cashLeft;
  if (n > roomWeight) n = roomWeight;
  while (n >= floor && state.impactBps(symbol, n) > 35) {
    n = (n * 3n) / 4n;
  }
  if (n < floor) return 0n;
  return n;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      updateTracker(bar);
    }

    for (const fill of batch.fills) {
      const tr = trackers.get(fill.symbol);
      if (!tr) continue;
      if (fill.status === 'filled' && fill.side === 'buy') {
        tr.entryPrice = Number(fill.price);
        tr.entryBar = state.seq;
        tr.peakClose = Math.max(tr.entryPrice, tr.prevClose ?? tr.entryPrice);
      } else if (fill.status === 'filled' && fill.side === 'sell') {
        tr.cooldownUntil = state.seq + SYMBOL_COOLDOWN_BARS;
      }
    }

    for (const [sym, tr] of trackers) {
      const pos = state.positions.get(sym);
      if (!pos || pos.qty === 0n) {
        tr.mode = null;
        tr.entryBar = -1;
        tr.entryPrice = 0;
        tr.peakClose = 0;
      } else if (tr.prevClose !== null && tr.prevClose > tr.peakClose) {
        tr.peakClose = tr.prevClose;
      }
    }

    if (state.warmingUp) return [];

    const universe = state.hello.symbols.map((s) => s.symbol);
    const isBull = computeBullRegime(universe);

    let bestUnheldRet8 = -Infinity;
    if (isBull) {
      for (const sym of universe) {
        if (state.positions.has(sym)) continue;
        const tr = trackers.get(sym);
        if (!tr || tr.bars < BULL_MIN_BARS || tr.prevClose === null) continue;
        if (tr.prevClose > tr.slowEma && tr.prevClose > tr.fastEma) {
          bestUnheldRet8 = Math.max(bestUnheldRet8, retN(tr, 8));
        }
      }
    }

    const sells: SellInput[] = [];
    const sellingSymbols = new Set<string>();

    // 1. Evaluate exits
    for (const sym of universe) {
      const pos = state.positions.get(sym);
      const tr = trackers.get(sym);
      const bar = state.latest.get(sym);
      if (!pos || pos.qty === 0n || !tr || !bar || bar.t !== state.t) continue;

      const c = Number(bar.c);
      const heldBars = tr.entryBar >= 0 ? state.seq - tr.entryBar : 0;
      const gainPct = tr.entryPrice > 0 ? (c - tr.entryPrice) / tr.entryPrice : 0;
      const peakGainPct = tr.entryPrice > 0 ? (tr.peakClose - tr.entryPrice) / tr.entryPrice : 0;

      let shouldExit = false;
      if (tr.mode === 'dip') {
        const hitHardStop = gainPct <= DIP_HARD_STOP_PCT;
        const hitTrailStop =
          peakGainPct >= DIP_TRAIL_ARM_PCT && c <= tr.peakClose - DIP_TRAIL_ATR * tr.atr;
        const hitTakeProfit = gainPct >= DIP_TP_PCT;
        const hitTimeStop = heldBars >= DIP_MAX_HOLD_BARS;
        if (hitHardStop || hitTrailStop || hitTakeProfit || hitTimeStop) shouldExit = true;
      } else {
        const trailStop = tr.peakClose > 0 && c <= tr.peakClose - BULL_TRAIL_ATR * tr.atr;
        const regimeLost = !isBull && c < tr.slowEma * 0.985;
        const laggardRotate =
          isBull &&
          heldBars >= BULL_ROTATE_MIN_BARS &&
          bestUnheldRet8 > retN(tr, 8) + BULL_ROTATE_SPREAD;
        if (trailStop || regimeLost || laggardRotate) shouldExit = true;
      }

      if (shouldExit) {
        sells.push({
          side: 'sell',
          symbol: sym,
          qty: pos.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        sellingSymbols.add(sym);
      }
    }

    // 2. Evaluate entries
    const buys: BuyInput[] = [];
    const maxPositions = state.hello.caps.max_open_positions;
    let openSlots = state.positions.size;
    const reserve = (state.equity * RESERVE_CASH_BPS) / BPS;
    let cashLeft = state.cash > reserve ? state.cash - reserve : 0n;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    if (cashLeft >= minNotional && openSlots < maxPositions) {
      if (isBull) {
        const ranked: { sym: string; score: number }[] = [];
        for (const sym of universe) {
          if (state.positions.has(sym) || sellingSymbols.has(sym)) continue;
          const bar = state.latest.get(sym);
          const tr = trackers.get(sym);
          if (!bar || bar.t !== state.t || !tr || tr.bars < BULL_MIN_BARS) continue;
          const c = Number(bar.c);
          const atrPct = c > 0 ? tr.atr / c : 0.02;
          const r8 = retN(tr, 8);
          if (c > tr.slowEma && r8 > 0.005) {
            ranked.push({ sym, score: r8 / Math.max(atrPct, 0.004) });
          }
        }
        ranked.sort((a, b) => b.score - a.score);

        const targetSlice = (state.equity * 2420n) / BPS;
        let bullHeld = 0;
        for (const [, tr] of trackers) if (tr.mode === 'bull') bullHeld++;

        for (const item of ranked) {
          if (openSlots >= maxPositions || bullHeld >= BULL_MAX_POSITIONS) break;
          if (sells.length + buys.length >= state.hello.caps.max_orders_per_bar) break;
          const notional = safeBuyNotional(state, item.sym, targetSlice, cashLeft, 0n);
          if (notional === 0n) continue;
          const tr = trackers.get(item.sym)!;
          tr.mode = 'bull';
          tr.entryBar = state.seq;
          tr.entryPrice = Number(state.latest.get(item.sym)!.c);
          tr.peakClose = tr.entryPrice;
          buys.push({
            side: 'buy',
            symbol: item.sym,
            notional_quote_units: notional,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          cashLeft -= notional;
          openSlots++;
          bullHeld++;
        }
      } else {
        const candidates: { sym: string; score: number; atrPct: number }[] = [];
        for (const sym of universe) {
          if (state.positions.has(sym) || sellingSymbols.has(sym)) continue;
          const bar = state.latest.get(sym);
          const tr = trackers.get(sym);
          if (!bar || bar.t !== state.t || !tr || tr.bars < DIP_MIN_BARS) continue;
          if (state.seq < tr.cooldownUntil) continue;
          const o = Number(bar.o);
          const h = Number(bar.h);
          const l = Number(bar.l);
          const c = Number(bar.c);
          const fair = sma(tr);
          const dropPct = fair > 0 ? (fair - c) / fair : 0;
          const atrDrop = tr.atr > 0 ? (fair - c) / tr.atr : 0;
          const atrPct = c > 0 ? tr.atr / c : 0.02;
          const range = h - l;
          const closePos = range > 0 ? (c - l) / range : 0.5;
          const absorbed = c >= o || closePos >= DIP_ABSORB_POS;
          if (dropPct >= DIP_PCT_FLOOR && atrDrop >= DIP_ATR_MULT && absorbed) {
            candidates.push({ sym, score: atrDrop + dropPct * 15, atrPct });
          }
        }
        candidates.sort((a, b) => b.score - a.score);

        for (const cand of candidates) {
          if (openSlots >= maxPositions) break;
          if (sells.length + buys.length >= state.hello.caps.max_orders_per_bar) break;
          const volScale = Math.min(1, 0.011 / Math.max(cand.atrPct, 0.008));
          const bpsAlloc = BigInt(Math.round(1450 + 950 * volScale));
          const slice = (state.equity * bpsAlloc) / BPS;
          const notional = safeBuyNotional(state, cand.sym, slice, cashLeft, 0n);
          if (notional === 0n) continue;
          const tr = trackers.get(cand.sym)!;
          tr.mode = 'dip';
          tr.entryBar = state.seq;
          tr.entryPrice = Number(state.latest.get(cand.sym)!.c);
          tr.peakClose = tr.entryPrice;
          buys.push({
            side: 'buy',
            symbol: cand.sym,
            notional_quote_units: notional,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          cashLeft -= notional;
          openSlots++;
        }
      }
    }

    return ([...sells, ...buys] as OrderInput[]).slice(0, state.hello.caps.max_orders_per_bar);
  },
});
