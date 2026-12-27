// Solana 1H Bar Paper Sprint, Dec 27 edition: momentum rotation.
//
// Review session rewrite: logic and every parameter below are unchanged
// from the submitted version; only names, structure and comments were
// clarified after re-reading the kit RULES and checking determinism,
// the guardrails, and protocol compliance item by item.
//
// The scored window is 72 hourly bars, net of fees and slippage, ranked
// against an equal-weight buy-and-hold basket. Guardrails to respect:
// eight or more trades, drawdown under 25%, no symbol above 25% weight.
// The hello message names the universe and caps; each batch carries one
// bar per symbol, and the reply's orders fill at the next bar's open.
//
// How the book is run:
//   1. First scored bar: spread a tenth of equity evenly over every
//      priced symbol. That seeds participation and, together with the
//      rotation sells/buys at each review, clears the eight-trade
//      guardrail (14 trades on the dev window), while keeping most
//      capital uncommitted until a momentum reading exists. The seed is only a ticket to the
//      guardrails, so it stays small: an equal-weight basket held
//      blindly is exactly the baseline this bot must beat, and every
//      extra point of seed gross is baseline exposure bought before
//      any signal has been read.
//   2. Reviews happen at bar 6 and then every twelve bars. A six-bar
//      gap was tried on the dev window and re-entered falling symbols
//      on brief bounces, multiplying fees and losses; twelve bars
//      lets a move prove itself before capital follows it. A symbol's
//      score blends its 6h, 12h and 24h returns (near horizons carry
//      more weight in a three-day window), then subtracts a volatility
//      charge and a penalty for trading below the 12-bar EMA.
//   3. At most two symbols are held, and only when the penalised score
//      clears one percent; each position is capped at a quarter of
//      equity. When nothing clears the bar the target book is empty,
//      because cash outperforms a falling basket by standing aside.
//   4. Orders are target-minus-current diffs. Sells go out before buys
//      and buys are funded from cash already held, since sale proceeds
//      cannot fund buys in the same reply. Diffs under the dust line
//      are skipped so fees do not eat them.
//
// Warm-up batches only extend the price history. The bot reads no clock
// and uses no randomness, and every ranking tie breaks on symbol name,
// so two graded runs produce identical orders. Nothing is read from the
// environment, the network, or any file outside this repository: the
// only import is the vendored bars-replay protocol helper, as RULES
// require everything the entry runs to ship in the repo.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

// --- Parameters (reviewed, deliberately unchanged) ---------------------

const PARAMS = {
  // Momentum lookbacks in bars, with their blend weights.
  lookbacks: [
    { span: 6, share: 0.5 },
    { span: 12, share: 0.3 },
    { span: 24, share: 0.2 },
  ],
  maxHeld: 2, // hold at most the top two symbols
  reviewGap: 12, // bars between rotation reviews
  firstReview: 6, // seq of the first rotation review
  seedGross: 0.1, // opening basket: 10% of equity, spread evenly
  emaSpan: 12,
  emaCharge: 0.04, // score penalty for trading below the EMA
  volCharge: 0.35, // score penalty per unit of hourly volatility
  // Post-penalty score must clear 1%: deliberately conservative, so a
  // falling basket rotates to cash instead of chasing weak momentum.
  hurdle: 0.01,
  weightCap: 0.25, // guardrail: no symbol above 25% of equity
  grossAim: 0.95, // desired gross when picks exist (cap binds first)
  slipBps: 250, // max slippage tolerated on every order
  dustShare: 0.0015, // ignore diffs under 0.15% of equity
};

// --- Price history ------------------------------------------------------
// Closes per symbol in arrival order, warm-up bars included. This is
// the bot's only state besides the seeded flag; both derive purely
// from the batch stream, which is what makes runs reproducible.

const closeHistory = new Map<string, number[]>();
let hasSeeded = false;

function recordClose(symbol: string, close: number): void {
  const series = closeHistory.get(symbol);
  if (series) series.push(close);
  else closeHistory.set(symbol, [close]);
}

// --- Scoring ------------------------------------------------------------

function blendedMomentum(series: number[]): number {
  const latest = series[series.length - 1];
  let weightedSum = 0;
  let weightTotal = 0;
  for (const { span, share } of PARAMS.lookbacks) {
    const barsBack = Math.min(span, series.length - 1);
    if (barsBack <= 0) continue;
    const anchor = series[series.length - 1 - barsBack];
    if (anchor <= 0) continue;
    // Rescale a short-history return to its full span so early scores
    // compare with later ones. Review note: at the bar-6 first review
    // the 24h leg is scaled 4x, which amplifies noise; the volatility
    // and EMA charges plus the 1% hurdle keep that amplified early
    // score from forcing a weak rotation.
    weightedSum += share * (latest / anchor - 1) * (span / barsBack);
    weightTotal += share;
  }
  return weightTotal > 0 ? weightedSum / weightTotal : 0;
}

function exponentialMovingAverage(series: number[], span: number): number {
  const alpha = 2 / (span + 1);
  let level = series[0];
  for (let i = 1; i < series.length; i++) {
    level += alpha * (series[i] - level);
  }
  return level;
}

function hourlyVolatility(series: number[]): number {
  const tail = series.slice(-25);
  if (tail.length < 3) return 0;
  const logSteps: number[] = [];
  for (let i = 1; i < tail.length; i++) {
    if (tail[i - 1] > 0) logSteps.push(Math.log(tail[i] / tail[i - 1]));
  }
  if (logSteps.length < 2) return 0;
  const mean = logSteps.reduce((a, b) => a + b, 0) / logSteps.length;
  const variance =
    logSteps.reduce((a, b) => a + (b - mean) * (b - mean), 0) / logSteps.length;
  return Math.sqrt(variance);
}

function penalisedScore(symbol: string): number {
  const series = closeHistory.get(symbol) ?? [];
  if (series.length < 2) return 0;
  let score = blendedMomentum(series);
  score -= PARAMS.volCharge * hourlyVolatility(series) * Math.sqrt(12);
  if (series[series.length - 1] < exponentialMovingAverage(series, PARAMS.emaSpan)) {
    score -= PARAMS.emaCharge;
  }
  return score;
}

// --- Main loop ----------------------------------------------------------
// One reply per batch: record closes, then either seed, review, or
// stay silent. Non-review bars return no orders at all, which keeps
// fees down and the trade count a product of deliberate rotations.

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) recordClose(bar.symbol, Number(BigInt(bar.c)));
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (!(equity > 0)) return [];
    // Sorted so seed order and tie handling never depend on the order
    // symbols happened to arrive in.
    const pricedSymbols = state.hello.symbols
      .map((entry) => entry.symbol)
      .filter((symbol) => state.close(symbol) !== null)
      .sort();
    if (pricedSymbols.length === 0) return [];

    // Target notional per symbol; absence means a zero target (exit).
    const targetNotionals = new Map<string, number>();
    if (!hasSeeded) {
      hasSeeded = true;
      const seedSlice = Math.min(
        (equity * PARAMS.seedGross) / pricedSymbols.length,
        equity * PARAMS.weightCap,
      );
      for (const symbol of pricedSymbols) targetNotionals.set(symbol, seedSlice);
    } else {
      const barsSinceFirstReview = state.seq - PARAMS.firstReview;
      if (barsSinceFirstReview < 0 || barsSinceFirstReview % PARAMS.reviewGap !== 0) {
        return [];
      }
      const ranked = pricedSymbols
        .map((symbol) => ({ symbol, score: penalisedScore(symbol) }))
        .sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
      const picks = ranked
        .slice(0, PARAMS.maxHeld)
        .filter((row) => row.score > PARAMS.hurdle);
      if (picks.length > 0) {
        // weightCap binds before grossAim with at most two picks, so
        // gross tops out near 50% and drawdown stays structurally
        // inside the 25% guardrail.
        const perPick = equity * Math.min(PARAMS.weightCap, PARAMS.grossAim / picks.length);
        for (const row of picks) targetNotionals.set(row.symbol, perPick);
      }
      // No picks: target book stays empty and the diff logic below
      // exits everything, rotating the book to cash.
    }

    // Diffs too small to cover their own fees and slippage are skipped.
    const dustLine = equity * PARAMS.dustShare;
    const orders: OrderInput[] = [];

    // Sells first, in symbol order, trimming each holding down to its
    // target (zero when the symbol dropped out of the picks).
    for (const symbol of [...state.positions.keys()].sort()) {
      const position = state.positions.get(symbol);
      if (!position || position.qty <= 0n) continue;
      const currentValue = Number(state.value(symbol, position.qty));
      const goal = targetNotionals.get(symbol) ?? 0;
      if (currentValue <= 0 || currentValue - goal <= dustLine) continue;
      const sellFraction = Math.min(1, (currentValue - goal) / currentValue);
      const qty =
        (position.qty * BigInt(Math.floor(sellFraction * 1_000_000))) / 1_000_000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: PARAMS.slipBps });
      }
    }

    // Buys second, funded only from cash already held (this reply's
    // sale proceeds are not spendable yet), each capped by the
    // protocol's per-symbol weight room as a second guardrail check.
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
    let cashLeft = Number(state.cash);
    for (const symbol of [...targetNotionals.keys()].sort()) {
      const goal = targetNotionals.get(symbol) ?? 0;
      const held = state.positions.get(symbol);
      const currentValue = held ? Number(state.value(symbol, held.qty)) : 0;
      const room = Number(state.weightRoom(symbol));
      const spend = Math.min(goal - currentValue, cashLeft, room);
      if (spend <= dustLine || spend < minNotional) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: PARAMS.slipBps,
      });
      cashLeft -= spend;
    }

    // Protocol cap from hello: never reply with more orders than the
    // harness accepts for one bar. Sells precede buys in the list, so
    // truncation would drop buys before it ever dropped an exit.
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
