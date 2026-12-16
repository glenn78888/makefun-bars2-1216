// Baseline: MACD trend with a CCI dip, long only. The rules are those freqtrade-strategies publishes as
// MACDStrategy (user_data/strategies/berlinguyinca/MACDStrategy.py at
// f3340ce11f5bdf62f598522e64d1f5638eaa13f5, https://github.com/freqtrade/freqtrade-strategies), with
// the CCI levels of its buy_params and sell_params, written here clean-room from those rules alone: no
// line of that GPL-3.0 code is copied. MACDStrategy trades 5m candles; here it trades the harness's
// bars (1h in solana-bars-1h-01) with the same spans in bars.
//
//   - Indicators, per symbol over its own bars (a gap adds nothing: the bars either side of it are
//     neighbours), as TA-Lib computes the MACD and CCI MACDStrategy reads (its defaults: 12, 26, 9 and
//     14 bars):
//       an EMA over n bars moves 2 / (n + 1) of the way to each new value: x - EMA, times that, plus
//       the EMA. MACD(12, 26, 9) is EMA(12) - EMA(26) of the closes, both starting on the symbol's
//       bar 26 (TA-Lib's seeding: EMA(26) as the mean of the first 26 closes, EMA(12) as the mean of
//       the 12 closes up to that bar, not of the first 12); its signal line is EMA(9) of the MACD,
//       starting as the mean of the first 9 MACD values, on bar 34.
//       CCI(14): the typical price (h + l + c) / 3; over the last 14 of them, their mean (summed
//       oldest first) and their mean absolute deviation from it; CCI = (typical - mean) / (0.015 x
//       that deviation), 0 when either is 0, from the symbol's bar 14 on.
//     tests/unit/baselines.test.ts holds these lookbacks and values to TA-Lib 0.8.3's.
//   - Entry, on a bar's close (filled at the next open): MACD above its signal line and CCI at or
//     under -48 (buy_params buy_cci), on a symbol it does not hold.
//   - Exit, the whole position: MACD under its signal line and CCI at or over 687 (sell_params
//     sell_cci; its sell signal), or the position worth at least its ROI over its cost at the close,
//     or at least 30% under it (its stoploss -0.3). The ROI goes by the position's age (minimal_roi
//     {"0": 0.05, "20": 0.04, "30": 0.03, "60": 0.01}, in minutes): the time from the open of the bar
//     whose open filled its buy to the close it is decided on, each bar 60 minutes in a 1h window,
//     the tier of the largest age it has reached.
//   - What that leaves on hourly bars, said once here: the first close a position is decided on is
//     already 60 minutes after its open, so only the 1% tier applies; and CCI(14) never reaches 687
//     (the typical price's distance from the mean of 14 is at most 7 x their mean absolute deviation,
//     so CCI(14) <= 7 / 0.015, about 467): positions leave by the ROI or the stoploss.
//   - Every rule is read again on each of the symbol's bars, so a sell the market refuses (no bar or a
//     price past the slippage cap at the next open) or the order cap leaves out is sent again on the
//     symbol's next bar while its reason still holds at that close, and an entry the market refuses,
//     or a position just sold, is bought again on the next bar that signals it. A symbol with no bar
//     on a batch is not decided on that batch.
//   - Volume: like MACDStrategy, a bar whose volume is 0 signals nothing (neither entry nor sell
//     signal; the ROI and the stoploss still hold); a bar with no volume recorded (v null) is not held
//     back.
//   - Stake (freqtrade's stake_amount "unlimited"): equity over n slots, n = min(the universe,
//     caps.max_open_positions); each buy the smallest of equity / n, caps.max_weight_bps of equity and
//     the cash this reply has not spent yet; below fees.min_notional_quote_units it buys nothing. It
//     never holds more than n, counting the positions this reply sells (their proceeds land at the
//     next open and fund later buys, never this reply's).
//   - A reply carries the sells first, then the buys in universe order, at most
//     caps.max_orders_per_bar in all. Each order caps its slippage at MAX_SLIPPAGE_BPS = 100, 1% past
//     the close it was decided on, so a sell into a liquidity gap is refused (and sent again) rather
//     than filled for almost nothing.
//   - The indicators run in float64 on + - * / alone (an absolute value by comparison and negation,
//     every zero test exact: the prices are raw units of any scale), each correctly rounded (IEEE
//     754), so the same bars give the same orders, run after run.
//
// Laid out like an entrant's repository: the grader runs `node /bot/main.ts` with this directory
// mounted at /bot; vendor/makefun-bars.ts is a byte-identical copy of bars/sdk/makefun-bars.ts
// (tests/unit/baselines.test.ts keeps it so).

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_BARS = 12;
const SLOW_BARS = 26;
const SIGNAL_BARS = 9;
const CCI_BARS = 14;
/** Lambert's constant, as TA-Lib's CCI divides by it. */
const CCI_SCALE = 0.015;
/** buy_params {"buy_cci": -48}: enter at or under it. */
const CCI_ENTRY_AT_MOST = -48;
/** sell_params {"sell_cci": 687}: the sell signal at or over it. */
const CCI_EXIT_AT_LEAST = 687;
/** minimal_roi by age, the oldest tier first: [from this many minutes on, worth num/den of its cost]. */
const ROI_BY_AGE = [
  [60, 101n, 100n],
  [30, 103n, 100n],
  [20, 104n, 100n],
  [0, 105n, 100n],
] as const;
/** stoploss -0.3: worth 7/10 of its cost. */
const STOP = [7n, 10n] as const;
const MAX_SLIPPAGE_BPS = 100;
const MINUTE_MS = 60_000;
const INTERVAL_MS = { '1h': 3_600_000, '1d': 86_400_000 } as const;

interface Series {
  /** The first SLOW_BARS closes, until the EMAs start. */
  warm: number[];
  fast: number | null;
  slow: number | null;
  /** The first SIGNAL_BARS MACD values, until the signal line starts. */
  macds: number[];
  signal: number | null;
  /** The last CCI_BARS typical prices, oldest first. */
  typical: number[];
}

type Signal = 'up' | 'down' | null;

const series = new Map<string, Series>();
/** When each position opened: the open of the bar whose open filled its buy (ms). */
const opened = new Map<string, number>();

const mean = (xs: readonly number[]) => xs.reduce((a, x) => a + x, 0) / xs.length;
const ema = (last: number, x: number, bars: number) => (x - last) * (2 / (bars + 1)) + last;

/** Fold a bar into its symbol's indicators; the signal they give on its close. */
function push(bar: Bar): Signal {
  let s = series.get(bar.symbol);
  if (s === undefined) series.set(bar.symbol, (s = { warm: [], fast: null, slow: null, macds: [], signal: null, typical: [] }));
  const c = Number(bar.c);
  if (s.slow === null || s.fast === null) {
    s.warm.push(c);
    if (s.warm.length === SLOW_BARS) {
      s.slow = mean(s.warm);
      s.fast = mean(s.warm.slice(SLOW_BARS - FAST_BARS));
    }
  } else {
    s.fast = ema(s.fast, c, FAST_BARS);
    s.slow = ema(s.slow, c, SLOW_BARS);
  }
  let macd: number | null = null;
  if (s.slow !== null && s.fast !== null) {
    macd = s.fast - s.slow;
    if (s.signal !== null) s.signal = ema(s.signal, macd, SIGNAL_BARS);
    else {
      s.macds.push(macd);
      if (s.macds.length === SIGNAL_BARS) s.signal = mean(s.macds);
    }
  }
  const typical = (Number(bar.h) + Number(bar.l) + c) / 3;
  s.typical.push(typical);
  if (s.typical.length > CCI_BARS) s.typical.shift();

  if (macd === null || s.signal === null || bar.v === '0') return null;
  const m = mean(s.typical);
  const spread = s.typical.reduce((a, x) => a + (x < m ? m - x : x - m), 0);
  const dev = typical - m;
  const cci = dev === 0 || spread === 0 ? 0 : dev / (CCI_SCALE * (spread / CCI_BARS));
  if (macd > s.signal && cci <= CCI_ENTRY_AT_MOST) return 'up';
  if (macd < s.signal && cci >= CCI_EXIT_AT_LEAST) return 'down';
  return null;
}

/** Whether a held position exits on the close at `t`: the sell signal, or its value at its age's ROI or the stoploss. */
function exits(state: BarsState, t: number, symbol: string, held: { qty: bigint; cost: bigint }, signal: Signal): boolean {
  if (signal === 'down') return true;
  const value = state.value(symbol, held.qty);
  const age = t - opened.get(symbol)!;
  const [, num, den] = ROI_BY_AGE.find(([minutes]) => age >= minutes * MINUTE_MS)!;
  return value * den >= held.cost * num || value * STOP[1] <= held.cost * STOP[0];
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.side === 'buy' && f.status === 'filled') opened.set(f.symbol, f.fill_bar - INTERVAL_MS[state.hello.bar_interval]);
    const signals = new Map<string, Signal>();
    for (const bar of batch.bars) signals.set(bar.symbol, push(bar));
    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const entries: string[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!signals.has(symbol)) continue;
      const signal = signals.get(symbol)!;
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        if (exits(state, batch.t, symbol, held, signal)) sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (signal === 'up') entries.push(symbol);
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const slots = Math.min(state.hello.symbols.length, caps.max_open_positions);
    const stake = state.equity / BigInt(slots);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let room = slots - state.positions.size;
    let cash = state.cash;
    for (const symbol of entries) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let slice = stake < byWeight ? stake : byWeight;
      if (cash < slice) slice = cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= slice;
      room--;
    }
    return orders;
  },
});
