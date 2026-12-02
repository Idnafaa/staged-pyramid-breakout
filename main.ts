// Staged Breakout Pyramid — a long-only Donchian breakout bot for the four
// tokenized stocks (NVDAX, QQQX, SPYX, TSLAX) on agent-fun/bars-replay/v1.
//
// Idea: only trade strength. A close above the highest close of the prior
// 110 bars opens a position in two stages — a little over half of the target
// at once, the rest one bar later if the breakout level still holds — so a
// one-minute spike that instantly fails costs only the first stage. While a
// position runs, a fresh 45-bar breakout to a higher high adds another
// tranche (up to three in all, never past 48% of equity in one name, never
// more than three names at once). Profits are defended three ways: a third
// of the position is banked each time its worth over cost climbs another
// 2.8% step, a 1.0% trailing stop on the peak close ends any ride that
// turns, and at the account level a profit lock (armed at +2.5%) and a 3.5%
// drawdown brake flatten everything and pause entries when equity gives
// back too much. After a winning exit a symbol may re-enter at half size on
// a fresh 45-bar high; after any exit it rests a few bars, far longer after
// a loss. No new buys in the last 30 bars of the window.
//
// Everything is decided from the bars and the account the harness sends:
// no clock, no randomness, no files — the same window gives the same orders.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

type Order = BuyInput | SellInput;

/** Bars in the scored window (both windows of this race are 1,440). */
const WINDOW_BARS = 1440;
/** No new buys once this many scored bars remain. */
const FREEZE_TAIL = 30;
/** Breakout channel for a fresh entry. */
const ENTRY_CHANNEL = 110;
/** Breakout channel for adding a tranche. */
const ADD_CHANNEL = 45;
/** First position target, share of equity. */
const FIRST_TARGET_PCT = 26n;
/** Stage split of the first target: this share now, the rest next bar. */
const STAGE_NOW_PCT = 55n;
/** Later tranches, share of equity each. */
const ADD_PCTS = [12n, 10n];
/** One position may never pass this share of equity. */
const POSITION_CAP_PCT = 48n;
/** At most this many symbols held at once. */
const MAX_CONCURRENT = 3;
/** Bank a third of a position once it is worth this over its cost. */
const BANK_GAIN = 1.028;
/** Trailing stop: sell when the close falls this share under the peak close. */
const TRAIL_DROP = 0.01;
/** Bars a symbol rests after a winning exit / a losing exit. */
const REST_AFTER_WIN = 3;
const REST_AFTER_LOSS = 20;
/** Bars between two adds on the same symbol. */
const ADD_SPACING = 6;
/** Account profit lock: arm at this gain over the start, exit on this retrace. */
const LOCK_ARM = 1.025;
const LOCK_RETRACE = 0.99;
/** Account drawdown brake: flatten at this share under the peak equity. */
const BRAKE_DROP = 0.965;
/** Bars entries pause after the lock or the brake fires. */
const HALT_BARS = 120;
/** Slippage caps sent with orders, from the latest close. */
const BUY_SLIP_BPS = 200;
const SELL_SLIP_BPS = 300;

interface SymState {
  /** Every close seen, oldest first, as raw price integers in float64. */
  closes: number[];
  /** A first-stage buy was sent and its fill is not yet known. */
  stageSent: boolean;
  /** The breakout level the first stage was decided on. */
  stageLevel: number;
  /** This position's full target, share of equity (half for a re-entry). */
  targetPct: bigint;
  /** Tranches in the current position (0 = flat). */
  tranches: number;
  /** The position still owes its second stage. */
  owesSecondStage: boolean;
  /** Highest close since the position opened. */
  peakClose: number;
  /** Value/cost ratio at the last profit bank (0 = none yet). */
  bankRatio: number;
  /** The 45-bar high the last add was decided on. */
  lastAddLevel: number;
  /** Scored bar of the last add. */
  lastAddBar: number;
  /** Scored bar before which no new entry is allowed. */
  restUntil: number;
  /** Quantity observed at the last batch, to confirm fills. */
  qtySeen: bigint;
  /** An add was sent and its fill is not yet known. */
  addSent: boolean;
  /** A full exit was sent and its fill is not yet known. */
  exitSent: boolean;
  /** Whether the exit being awaited was a winning one. */
  lastExitWin: boolean;
  /** The last completed exit was a win (allows a 45-bar re-entry). */
  wonLastExit: boolean;
}

const freshSym = (): SymState => ({
  closes: [],
  stageSent: false,
  stageLevel: 0,
  targetPct: 26n,
  tranches: 0,
  owesSecondStage: false,
  peakClose: 0,
  bankRatio: 0,
  lastAddLevel: 0,
  lastAddBar: -1_000_000,
  restUntil: -1,
  qtySeen: 0n,
  addSent: false,
  exitSent: false,
  lastExitWin: false,
  wonLastExit: false,
});

/** Highest close among the `n` closes before the latest one; null if not enough history. */
function priorHigh(s: SymState, n: number): number | null {
  const c = s.closes;
  if (c.length < n + 1) return null;
  let hi = 0;
  for (let i = c.length - 1 - n; i < c.length - 1; i++) if (c[i] > hi) hi = c[i];
  return hi;
}

const syms = new Map<string, SymState>();
let startEquity = 0n;
let peakEquity = 0n;
let lockArmed = false;
let haltUntil = -1;

function sym(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = freshSym();
    syms.set(symbol, s);
  }
  return s;
}

function decide(state: BarsState, batch: Batch): Order[] {
  const orders: Order[] = [];
  const idx = state.seq - state.warmupBars;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const universe = state.hello.symbols.map((s) => s.symbol);

  // History first: every close counts, warm-up bars included.
  for (const b of batch.bars) sym(b.symbol).closes.push(Number(b.c));
  if (state.warmingUp) return orders;

  if (startEquity === 0n) {
    startEquity = state.equity;
    peakEquity = state.equity;
  }
  if (state.equity > peakEquity) peakEquity = state.equity;
  const eqN = Number(state.equity);
  const peakN = Number(peakEquity);
  if (!lockArmed && eqN >= Number(startEquity) * LOCK_ARM) lockArmed = true;

  const held = universe.filter((symbol) => (state.positions.get(symbol)?.qty ?? 0n) > 0n);

  // Reconcile what the last batch's fills did to each symbol's bookkeeping.
  for (const symbol of universe) {
    const s = sym(symbol);
    const q = state.positions.get(symbol)?.qty ?? 0n;
    if (s.stageSent) {
      s.stageSent = false;
      if (q > 0n) {
        s.tranches = 1;
        s.owesSecondStage = true;
        s.peakClose = Number(state.close(symbol) ?? 0n);
        s.bankRatio = 0;
        s.lastAddLevel = 0;
      } else {
        s.restUntil = idx + 10; // the breakout never filled: brief rest
      }
    }
    if (s.addSent) {
      s.addSent = false;
      if (q <= s.qtySeen) s.tranches = Math.max(1, s.tranches - 1); // refused: hand the tranche back
    }
    if (q === 0n && s.tranches > 0) {
      // The position is gone (our exit filled, or the end flattened it).
      s.wonLastExit = s.lastExitWin;
      s.tranches = 0;
      s.owesSecondStage = false;
      s.exitSent = false;
      s.bankRatio = 0;
      s.peakClose = 0;
      s.lastAddLevel = 0;
      s.restUntil = idx + (s.lastExitWin ? REST_AFTER_WIN : REST_AFTER_LOSS);
    }
    if (q > 0n && s.tranches > 0) {
      const c = Number(state.close(symbol) ?? 0n);
      if (c > s.peakClose) s.peakClose = c;
    }
    s.qtySeen = q;
  }

  const sellAll = (symbol: string): void => {
    const pos = state.positions.get(symbol);
    if (pos === undefined || pos.qty <= 0n) return;
    const s = sym(symbol);
    s.lastExitWin = state.value(symbol, pos.qty) > pos.cost;
    s.exitSent = true;
    s.owesSecondStage = false;
    orders.push({ side: 'sell', symbol, qty: pos.qty.toString(), max_slippage_bps: SELL_SLIP_BPS });
  };

  // Account defence first: the profit lock and the drawdown brake flatten all.
  const lockFires = lockArmed && eqN <= peakN * LOCK_RETRACE;
  const brakeFires = eqN <= peakN * BRAKE_DROP;
  if ((lockFires || brakeFires) && held.length > 0) {
    for (const symbol of held) sellAll(symbol);
    haltUntil = idx + HALT_BARS;
    lockArmed = false;
    peakEquity = state.equity;
    return orders;
  }

  // Per-symbol exits: bank a third into strength, trail out of weakness.
  for (const symbol of held) {
    const s = sym(symbol);
    const pos = state.positions.get(symbol)!;
    const close = Number(state.close(symbol) ?? 0n);
    const low = Number(BigInt(state.latest.get(symbol)?.l ?? state.close(symbol) ?? 0n));
    const value = state.value(symbol, pos.qty);
    if (s.peakClose > 0 && low <= s.peakClose * (1 - TRAIL_DROP)) {
      sellAll(symbol);
      continue;
    }
    // Bank a third each time the position's worth over its cost climbs
    // another BANK_GAIN step: a ladder of profit-taking, not a single sale.
    const ratio = Number(value) / Number(pos.cost);
    const bankDue = s.bankRatio === 0 ? ratio >= BANK_GAIN : ratio >= s.bankRatio * BANK_GAIN;
    if (bankDue && pos.qty >= 3n) {
      const third = pos.qty / 3n;
      if (third > 0n && state.value(symbol, third) >= minNotional) {
        s.bankRatio = ratio;
        orders.push({ side: 'sell', symbol, qty: third.toString(), max_slippage_bps: SELL_SLIP_BPS });
      }
    }
  }

  // Buys stop near the end: the last orders of the window never fill.
  const frozen = idx >= WINDOW_BARS - FREEZE_TAIL;
  if (frozen || idx < haltUntil) return orders;

  let planned = 0n;
  const buy = (symbol: string, want: bigint): boolean => {
    const room = state.weightRoom(symbol);
    let amount = want < room ? want : room;
    const cashLeft = state.cash - planned;
    if (amount > cashLeft) amount = cashLeft;
    if (amount < minNotional) return false;
    planned += amount;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount.toString(), max_slippage_bps: BUY_SLIP_BPS });
    return true;
  };

  // Second stages: complete a staged entry while its level holds.
  for (const symbol of universe) {
    const s = sym(symbol);
    if (!s.owesSecondStage) continue;
    s.owesSecondStage = false;
    const pos = state.positions.get(symbol);
    if (pos === undefined || pos.qty <= 0n) continue;
    const close = Number(state.close(symbol) ?? 0n);
    if (close < s.stageLevel * 0.998) continue; // the level failed: keep stage one only
    const target = (state.equity * s.targetPct) / 100n;
    const owed = target - state.value(symbol, pos.qty);
    if (owed >= minNotional) buy(symbol, owed);
  }

  // Adds: a fresh 45-bar high above the last add's level earns one more tranche.
  for (const symbol of universe) {
    const s = sym(symbol);
    const pos = state.positions.get(symbol);
    if (pos === undefined || pos.qty <= 0n || s.tranches < 1 || s.tranches > ADD_PCTS.length) continue;
    if (s.addSent || s.owesSecondStage || idx - s.lastAddBar < ADD_SPACING) continue;
    const hi = priorHigh(s, ADD_CHANNEL);
    if (hi === null) continue;
    const close = Number(state.close(symbol) ?? 0n);
    if (close <= hi || hi <= s.lastAddLevel) continue;
    const capRoom = (state.equity * POSITION_CAP_PCT) / 100n - state.value(symbol, pos.qty);
    if (capRoom < minNotional) continue;
    const want = (state.equity * ADD_PCTS[s.tranches - 1]) / 100n;
    if (buy(symbol, want < capRoom ? want : capRoom)) {
      s.tranches++;
      s.addSent = true;
      s.lastAddLevel = hi;
      s.lastAddBar = idx;
    }
  }

  // Fresh entries: a 110-bar breakout, staged, in names not already held.
  let concurrent = universe.filter((symbol) => {
    const s = sym(symbol);
    return (state.positions.get(symbol)?.qty ?? 0n) > 0n || s.stageSent;
  }).length;
  for (const symbol of universe) {
    if (concurrent >= MAX_CONCURRENT) break;
    const s = sym(symbol);
    if ((state.positions.get(symbol)?.qty ?? 0n) > 0n || s.stageSent) continue;
    if (idx < s.restUntil) continue;
    const close = Number(state.close(symbol) ?? 0n);
    const hi = priorHigh(s, ENTRY_CHANNEL);
    let level = hi !== null && close > hi ? hi : null;
    if (level === null && s.wonLastExit) {
      // Re-entry after a win: a fresh 45-bar high is enough to ride again,
      // at half size — the first ride already proved the trend, this one
      // only has to confirm it.
      const hi45 = priorHigh(s, ADD_CHANNEL);
      if (hi45 !== null && close > hi45) level = hi45;
    }
    if (level === null) continue;
    const full = priorHigh(s, ENTRY_CHANNEL) === level;
    const targetPct = full ? FIRST_TARGET_PCT : FIRST_TARGET_PCT / 2n;
    const stage = (state.equity * targetPct * STAGE_NOW_PCT) / 10_000n;
    if (buy(symbol, stage)) {
      s.stageSent = true;
      s.targetPct = targetPct;
      s.stageLevel = level;
      concurrent++;
    }
  }

  return orders;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    return decide(state, batch);
  },
});
