// Core + dip-scalp bot for the stocks race (agent-fun/bars-replay/v1).
//
// What the dev window taught us (kit dataset, 1,440 one-minute bars):
// - A full round trip costs ~42 bps in fees, slippage and impact, while the
//   typical 1-minute move is only a few bps. Frequent EMA-cross scalping and
//   rotation both lose money to fees on this tape.
// - The window itself drifts up a little (all four assets ended higher), so a
//   mostly-invested core captures the drift: equal-weight buy-and-hold made
//   about +$2.24 on the dev window.
// - After a sharp 10-bar dip (40 bps or more) prices bounce back more often
//   than they keep falling, so small dip-scalps on top of the core pay for
//   themselves and clear the 20-trade guardrail.
//
// Strategy:
// - Core: on the first tradable batch, buy 20% of equity in each of the four
//   assets and hold it to the end (never sold by the bot; the harness flattens
//   it at the last close).
// - Scalp: per symbol, at most one open scalp at a time. When the 10-bar
//   return is -0.40% or worse, buy 10% of equity. Sell the whole scalp when
//   it is up +1.20% vs its fill cost, down -1.00%, or after 60 bars.
// - No new scalps in the last 60 bars; every order carries max_slippage 200.
//
// Pure Node standard library (via the vendored kit shim). No network, no wall
// clock, no files, no Math.random: every decision is a deterministic function
// of the bars and fills seen so far, so two runs produce byte-identical logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- strategy parameters (basis points unless noted) ----
const CORE_WEIGHT_BPS = 2000; // 20% of equity per asset for the core
const SCALP_WEIGHT_BPS = 1000; // 10% of equity per scalp buy
const DIP_LOOKBACK = 10; // bars for the dip that triggers a scalp
const DIP_BPS = 40; // buy the scalp when the 10-bar return is -0.40% or worse
const SCALP_TAKE_PROFIT_BPS = 120; // sell the scalp at +1.20% vs its fill cost
const SCALP_STOP_LOSS_BPS = 100; // sell the scalp at -1.00% vs its fill cost
const SCALP_MAX_HOLD_BARS = 60; // sell the scalp after 60 bars at the latest
const SCALP_MIN_HISTORY = 60; // bars before the first scalp (let history build)
const STOP_OPENING_BAR = 1380; // stop opening scalps near the end
const MAX_SLIPPAGE_BPS = 200;

interface SymState {
  closes: number[];
  coreQty: bigint;
  scalpQty: bigint;
  scalpCost: bigint; // quote units spent on the open scalp (fees included)
  scalpEntryBar: number;
}

const syms = new Map<string, SymState>();
let coreBought = false;

function symState(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = { closes: [], coreQty: 0n, scalpQty: 0n, scalpCost: 0n, scalpEntryBar: -1 };
    syms.set(symbol, s);
  }
  return s;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const cashLeft = { v: state.cash };

    // Fold this batch's fills into the per-symbol books: core fills and scalp
    // fills are told apart by their client ids ("core-<SYM>" / "scalp-<SYM>").
    for (const fill of batch.fills ?? []) {
      if (fill.status !== 'filled') continue;
      const s = symState(fill.symbol);
      if (fill.client_id.startsWith('core-')) {
        s.coreQty += BigInt(fill.qty);
      } else if (fill.client_id.startsWith('scalp-')) {
        if (fill.side === 'buy') {
          s.scalpQty += BigInt(fill.qty);
          s.scalpCost += BigInt(fill.notional_quote_units);
        } else {
          // A scalp sell empties the whole scalp; reset its book.
          s.scalpQty = 0n;
          s.scalpCost = 0n;
        }
      }
    }

    for (const bar of batch.bars) {
      const s = symState(bar.symbol);
      const close = Number(bar.c);
      if (!Number.isFinite(close) || close <= 0) continue;
      s.closes.push(close);
      if (s.closes.length > 240) s.closes.shift();
    }

    if (state.warmingUp) return orders;

    // Core: buy 20% of equity in each asset once, on the first tradable batch.
    if (!coreBought) {
      coreBought = true;
      for (const symbol of state.symbols.keys()) {
        const notional = (state.equity * BigInt(CORE_WEIGHT_BPS)) / 10000n;
        if (notional < 1_000_000n || notional > cashLeft.v) continue;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: notional,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `core-${symbol}`,
        });
        cashLeft.v -= notional;
      }
      return orders;
    }

    if (state.seq < SCALP_MIN_HISTORY) return orders;

    for (const symbol of state.symbols.keys()) {
      const s = symState(symbol);
      const close = state.close(symbol);
      if (close === null) continue;
      const price = Number(close);
      if (!Number.isFinite(price) || price <= 0) continue;
      if (s.closes.length <= DIP_LOOKBACK) continue;

      const heldScalp = s.scalpQty > 0n;
      if (heldScalp) {
        // Mark the scalp at the latest close (state.value handles the scales).
        const valueNow = state.value(symbol, s.scalpQty);
        const pnlBps = s.scalpCost > 0n ? Number(((valueNow - s.scalpCost) * 10000n) / s.scalpCost) : 0;
        if (
          pnlBps >= SCALP_TAKE_PROFIT_BPS ||
          pnlBps <= -SCALP_STOP_LOSS_BPS ||
          state.seq - s.scalpEntryBar >= SCALP_MAX_HOLD_BARS
        ) {
          // Unique client id per order: reusing the buy's id would be rejected
          // as duplicate_client_id and the scalp would never close.
          orders.push({ side: 'sell', symbol, qty: s.scalpQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `scalp-s-${symbol}-${state.seq}` });
        }
        continue;
      }

      // Flat scalp: buy the dip, if there is cash left in this reply.
      if (state.seq >= STOP_OPENING_BAR) continue;
      const ref = s.closes[s.closes.length - 1 - DIP_LOOKBACK]!;
      const dipBps = ((price - ref) / ref) * 10000;
      if (dipBps > -DIP_BPS) continue;
      // Size the scalp to the cash actually left: after the 80% core only
      // ~20% cash remains, so a second concurrent scalp must be smaller.
      const step = (state.equity * BigInt(SCALP_WEIGHT_BPS)) / 10000n;
      const notional = step < cashLeft.v ? step : cashLeft.v;
      if (notional < 1_000_000n) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: `scalp-b-${symbol}-${state.seq}`,
      });
      cashLeft.v -= notional;
      s.scalpEntryBar = state.seq;
    }

    return orders;
  },
});
