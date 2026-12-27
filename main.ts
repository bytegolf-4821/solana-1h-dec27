// Solana 1H Bar Paper Sprint, Dec 27 edition: momentum rotation.
//
// The scored window is 72 hourly bars, net of fees and slippage, ranked
// against an equal-weight buy-and-hold basket. Guardrails to respect:
// eight or more trades, drawdown under 25%, no symbol above 25% weight.
// The hello message names the universe and caps; each batch carries one
// bar per symbol, and the reply's orders fill at the next bar's open.
//
// How the book is run:
//   1. First scored bar: spread a tenth of equity evenly over every
//      priced symbol. That seeds participation and clears the trade
//      count at once, while keeping most capital uncommitted until a
//      momentum reading exists. The seed is only a ticket to the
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
// so two graded runs produce identical orders.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const PARAMS = {
  lookbacks: [
    { span: 6, share: 0.5 },
    { span: 12, share: 0.3 },
    { span: 24, share: 0.2 },
  ],
  maxHeld: 2,
  reviewGap: 12,
  firstReview: 6,
  seedGross: 0.1,
  emaSpan: 12,
  emaCharge: 0.04,
  volCharge: 0.35,
  // Post-penalty score must clear 1%: deliberately conservative, so a
  // falling basket rotates to cash instead of chasing weak momentum.
  hurdle: 0.01,
  weightCap: 0.25,
  grossAim: 0.95,
  slipBps: 250,
  dustShare: 0.0015,
};

const closes = new Map<string, number[]>();
let seeded = false;

function remember(symbol: string, close: number): void {
  const series = closes.get(symbol);
  if (series) series.push(close);
  else closes.set(symbol, [close]);
}

function momentum(series: number[]): number {
  const latest = series[series.length - 1];
  let acc = 0;
  let shares = 0;
  for (const { span, share } of PARAMS.lookbacks) {
    const back = Math.min(span, series.length - 1);
    if (back <= 0) continue;
    const anchor = series[series.length - 1 - back];
    if (anchor <= 0) continue;
    // Rescale a short-history return to its full span so early scores
    // compare with later ones. Review note: at the bar-6 first review
    // the 24h leg is scaled 4x, which amplifies noise; the volatility
    // and EMA charges plus the 1% hurdle keep that amplified early
    // score from forcing a weak rotation.
    acc += share * (latest / anchor - 1) * (span / back);
    shares += share;
  }
  return shares > 0 ? acc / shares : 0;
}

function ema(series: number[], span: number): number {
  const alpha = 2 / (span + 1);
  let level = series[0];
  for (let i = 1; i < series.length; i++) {
    level += alpha * (series[i] - level);
  }
  return level;
}

function hourlyVol(series: number[]): number {
  const tail = series.slice(-25);
  if (tail.length < 3) return 0;
  const steps: number[] = [];
  for (let i = 1; i < tail.length; i++) {
    if (tail[i - 1] > 0) steps.push(Math.log(tail[i] / tail[i - 1]));
  }
  if (steps.length < 2) return 0;
  const mean = steps.reduce((a, b) => a + b, 0) / steps.length;
  const variance =
    steps.reduce((a, b) => a + (b - mean) * (b - mean), 0) / steps.length;
  return Math.sqrt(variance);
}

function rankScore(symbol: string): number {
  const series = closes.get(symbol) ?? [];
  if (series.length < 2) return 0;
  let score = momentum(series);
  score -= PARAMS.volCharge * hourlyVol(series) * Math.sqrt(12);
  if (series[series.length - 1] < ema(series, PARAMS.emaSpan)) {
    score -= PARAMS.emaCharge;
  }
  return score;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) remember(bar.symbol, Number(BigInt(bar.c)));
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (!(equity > 0)) return [];
    const priced = state.hello.symbols
      .map((entry) => entry.symbol)
      .filter((symbol) => state.close(symbol) !== null)
      .sort();
    if (priced.length === 0) return [];

    const targets = new Map<string, number>();
    if (!seeded) {
      seeded = true;
      const slice = Math.min(
        (equity * PARAMS.seedGross) / priced.length,
        equity * PARAMS.weightCap,
      );
      for (const symbol of priced) targets.set(symbol, slice);
    } else {
      const sinceFirst = state.seq - PARAMS.firstReview;
      if (sinceFirst < 0 || sinceFirst % PARAMS.reviewGap !== 0) return [];
      const ranked = priced
        .map((symbol) => ({ symbol, score: rankScore(symbol) }))
        .sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
      const picks = ranked
        .slice(0, PARAMS.maxHeld)
        .filter((row) => row.score > PARAMS.hurdle);
      if (picks.length > 0) {
        const each = equity * Math.min(PARAMS.weightCap, PARAMS.grossAim / picks.length);
        for (const row of picks) targets.set(row.symbol, each);
      }
    }

    // Diffs too small to cover their own fees and slippage are skipped.
    const dust = equity * PARAMS.dustShare;
    const orders: OrderInput[] = [];

    for (const symbol of [...state.positions.keys()].sort()) {
      const position = state.positions.get(symbol);
      if (!position || position.qty <= 0n) continue;
      const value = Number(state.value(symbol, position.qty));
      const goal = targets.get(symbol) ?? 0;
      if (value <= 0 || value - goal <= dust) continue;
      const fraction = Math.min(1, (value - goal) / value);
      const qty = (position.qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: PARAMS.slipBps });
      }
    }

    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
    let cashLeft = Number(state.cash);
    for (const symbol of [...targets.keys()].sort()) {
      const goal = targets.get(symbol) ?? 0;
      const held = state.positions.get(symbol);
      const value = held ? Number(state.value(symbol, held.qty)) : 0;
      const room = Number(state.weightRoom(symbol));
      const spend = Math.min(goal - value, cashLeft, room);
      if (spend <= dust || spend < minNotional) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: PARAMS.slipBps,
      });
      cashLeft -= spend;
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
