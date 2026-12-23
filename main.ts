// Trend + volatility-scaled momentum bot for the agent-fun/bars-replay/v1 protocol.
//
// This is a de-risked revision of the v1 entry. The wire handling is the vendored
// SDK in ./vendor/makefun-bars.ts; every decision below is deterministic and uses
// only the batch data and in-process state. It never reads the clock, the
// environment, the filesystem, the network or a random source.
//
// The revision keeps the same core idea (cross-sectional trend and momentum,
// ranked by a volatility-normalized score, sized inversely to realized
// volatility) and changes the risk envelope around it:
//   - a smaller per-position cap and a lower target exposure, with a real cash
//     buffer, so a bad tape produces a smaller loss;
//   - a portfolio drawdown circuit breaker that flattens and stops new buys for
//     a cooldown, then requires a fresh, clear signal before buying again;
//   - tighter trailing and hard stops than v1, with cooldowns and a fresh
//     clear-signal requirement before re-entering a stopped-out symbol;
//   - a higher top-up churn floor, so rebalancing trades only happen when the
//     gap is large enough to earn their fee and impact;
//   - a small trade-count pacer, so every rolling 72-hour window still records
//     at least the venue's minimum number of trades.

import { runBars, BPS, type OrderInput, type BarsState } from './vendor/makefun-bars.ts';

// --------------------------------------------------------------- indicators

const FAST_EMA = 8;
const SLOW_EMA = 24;
const MOM_SHORT = 6;
const MOM_LONG = 24;
const MIN_HISTORY = 10;
const VOL_WINDOW = 12;
const TOP_K = 3;
const MAX_HIST = 80;

// ------------------------------------------------------------ risk envelope

// Per-position cap. The venue allows 25%; 12% leaves room for next-open drift
// and keeps any single symbol from dominating the book.
const MAX_WEIGHT_PCT = 0.12;

// Most of equity that may be held in main positions at once. The rest stays in
// cash, which is what makes a bad forward tape cost roughly half of v1.
const TARGET_EXPOSURE = 0.45;

// Never spend below this fraction of equity. This is a hard floor: the pacer
// respects it too.
const CASH_BUFFER = 0.10;

// --------------------------------------------------------------- exit rules

// Both stops are tighter than v1's (8% trailing / 7% hard), never looser.
const TRAIL_STOP = 0.07;
const HARD_STOP = 0.06;

// Trend exit: fast EMA below slow EMA, or 6h momentum through this level.
const TREND_EXIT_MOM = -0.025;

// Score exit threshold. Kept at 0.0, which is v1's semantics: a negative score
// is a trend break. Expressed as a named knob so it can be tuned or tested.
const EXIT_SCORE = 0.0;

const STOP_COOLDOWN = 8;
const TREND_COOLDOWN = 3;

// ------------------------------------------------------- circuit breaker

// Portfolio drawdown from the equity high-water mark that flattens the book.
const DD_LIMIT = 0.05;

// Scored bars the breaker stays risk-off. It flattens on the bar it trips and
// refuses every new buy until the cooldown expires.
const DD_COOLDOWN = 24;

// ---------------------------------------------------------- entry quality

// A new position must have a volatility-scaled score strictly above this.
// 0.0 is v1's semantics (score > 0); named so the threshold is explicit.
const ENTRY_SCORE = 0.0;

// Re-entry after a stop-out, or after the circuit breaker, needs a fresh and
// clearly positive signal, not merely the ordinary score > 0 filter.
const FRESH_SCORE = 0.15;
const FRESH_MOM = 0.01;

// --------------------------------------------------------- turnover control

// Only top up an existing position when the gap to its target is at least this
// percentage of its current value (v1 used 20%). Smaller gaps cost more in fee
// and impact than the weight error they fix.
const CHURN_PCT = 35;

// ------------------------------------------------------------ execution

const MAX_IMPACT_BPS = 250;
const MIN_SLIP_BPS = 400;
const MAX_SLIP_BPS = 1500;

// ------------------------------------------------- trade-count pacing

// The venue's guardrail is at least 8 trades in the scored window; the pacer
// keeps every trailing 72 scored bars at 8 or more filled orders.
const PACE_MIN_TRADES = 8;
const PACE_WINDOW = 72;
const PACE_LIQUID = ['SOL', 'WETH', 'JITOSOL'];
const PACE_NOTIONAL_FRAC = 0.004;

// ------------------------------------------------------------ local state

interface Hist {
  closes: number[];
  fast: number;
  slow: number;
  vol: number;
  m6: number;
  m24: number;
  ready: boolean;
}

interface Metrics {
  symbol: string;
  close: number;
  fast: number;
  slow: number;
  vol: number;
  m6: number;
  m24: number;
  emaGap: number;
  score: number;
  trendOk: boolean;
}

const hist = new Map<string, Hist>();
// High-water close per symbol, used by the trailing stop. Only main positions
// (not the pacer's tiny position) contribute to this map.
const peaks = new Map<string, number>();
// Scored-bar index before which a symbol may not be re-entered after an exit.
const stoppedAt = new Map<string, number>();
// Symbols whose next entry must be a fresh, clearly positive signal.
const needsFresh = new Set<string>();
let tradeBars: number[] = [];
let peakEquity = 0;
let riskOff = false;
let riskOffUntil = -1;
let freshPending = false;
let paceSym: string | null = null;
let paceQty = 0n;

// Rebuild the EMA/momentum/volatility snapshot for one symbol from its retained
// closes. The EMAs are seeded at the oldest retained close; with an 80-close
// retention the seed weight is negligible by the time the bot trades.
function updateHist(symbol: string, close: number): void {
  let h = hist.get(symbol);
  if (h === undefined) {
    h = { closes: [], fast: close, slow: close, vol: 0.03, m6: 0, m24: 0, ready: false };
    hist.set(symbol, h);
  }
  h.closes.push(close);
  if (h.closes.length > MAX_HIST) h.closes.shift();
  const cs = h.closes;
  const n = cs.length;
  const fastAlpha = 2 / (FAST_EMA + 1);
  const slowAlpha = 2 / (SLOW_EMA + 1);
  let fast = cs[0]!;
  let slow = cs[0]!;
  for (let i = 1; i < n; i += 1) {
    fast = fast + fastAlpha * (cs[i]! - fast);
    slow = slow + slowAlpha * (cs[i]! - slow);
  }
  h.fast = fast;
  h.slow = slow;
  const last = cs[n - 1]!;
  const shortIdx = Math.max(0, n - 1 - MOM_SHORT);
  const longIdx = Math.max(0, n - 1 - MOM_LONG);
  h.m6 = cs[shortIdx]! > 0 ? last / cs[shortIdx]! - 1 : 0;
  h.m24 = cs[longIdx]! > 0 ? last / cs[longIdx]! - 1 : h.m6;
  // Realized per-bar log-return volatility, with a floor so the score and the
  // inverse-volatility sizing stay finite in a very quiet tape.
  const w = Math.min(VOL_WINDOW, n - 1);
  if (w >= 3) {
    let sum = 0;
    let sum2 = 0;
    for (let i = n - w; i < n; i += 1) {
      const r = Math.log(cs[i]! / cs[i - 1]!);
      sum += r;
      sum2 += r * r;
    }
    const mean = sum / w;
    const variance = Math.max(0, sum2 / w - mean * mean);
    h.vol = Math.max(0.008, Math.sqrt(variance));
  } else {
    h.vol = 0.03;
  }
  h.ready = n >= MIN_HISTORY;
}

// Trend and momentum metrics, normalized by realized volatility. The score is
// deliberately simple and cross-sectional: EMA gap, 6h momentum and 24h trend.
function metrics(symbol: string): Metrics | null {
  const h = hist.get(symbol);
  if (h === undefined || h.closes.length === 0) return null;
  const close = h.closes[h.closes.length - 1]!;
  const emaGap = h.slow > 0 ? h.fast / h.slow - 1 : 0;
  const raw = 0.40 * emaGap + 0.35 * h.m6 + 0.25 * h.m24;
  const score = raw / Math.max(h.vol, 0.012);
  const trendOk = h.ready && h.fast > h.slow && h.m6 > 0 && h.m24 > -0.06;
  return {
    symbol,
    close,
    fast: h.fast,
    slow: h.slow,
    vol: h.vol,
    m6: h.m6,
    m24: h.m24,
    emaGap,
    score,
    trendOk,
  };
}

// ------------------------------------------------------- account helpers

// The main position's quantity: the account position minus the pacer's slice.
// The pacer's position is a separate, tiny trade-count device and must never be
// treated as a strategy position.
function mainQtyOf(state: BarsState, symbol: string): bigint {
  const position = state.positions.get(symbol);
  if (position === undefined || position.qty === 0n) return 0n;
  if (paceSym === symbol && paceQty > 0n) {
    return position.qty > paceQty ? position.qty - paceQty : 0n;
  }
  return position.qty;
}

// A conservative slippage bound: the venue's baseline plus measured impact,
// capped. The venue rejects a fill whose move is worse than this.
function maxSlipFor(impact: number): number {
  const bound = MIN_SLIP_BPS + Math.max(0, Math.ceil(impact));
  return Math.min(MAX_SLIP_BPS, Math.max(MIN_SLIP_BPS, bound));
}

// Measured buy impact after the venue fee (the fee is taken from the spend).
function buyImpact(state: BarsState, symbol: string, notional: bigint): number {
  const feeBps = BigInt(state.hello.fees.fee_bps);
  const afterFee = (notional * (BPS - feeBps)) / BPS;
  const impact = state.impactBps(symbol, afterFee);
  return impact === null ? -1 : Number(impact);
}

// Measured sell impact at the latest close.
function sellImpact(state: BarsState, symbol: string, qty: bigint): number {
  const value = state.value(symbol, qty);
  const impact = state.impactBps(symbol, value);
  return impact === null ? -1 : Number(impact);
}

// client_id-safe symbol fragment.
function slug(symbol: string): string {
  return symbol.replace(/[^A-Za-z0-9]/g, '');
}

// ------------------------------------------------------------- the bot

await runBars({
  onBatch(state, batch) {
    const seq = state.seq;

    // 1. Keep our own close history from the bars this batch carries.
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const close = Number(bar.c) / 10 ** scale;
      if (Number.isFinite(close) && close > 0) updateHist(bar.symbol, close);
    }

    // 2. Reconcile actual fills. Never assume an order filled; only a filled
    //    order counts toward the pacer's trade history, and a filled main buy
    //    is what clears the fresh-signal requirement.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const scoredBar = seq - state.warmupBars;
      if (scoredBar >= 0) {
        tradeBars.push(scoredBar);
        if (tradeBars.length > 400) tradeBars = tradeBars.slice(-300);
      }
      if (fill.client_id.startsWith('pb') && fill.side === 'buy') {
        paceSym = fill.symbol;
        paceQty = BigInt(fill.qty);
      } else if (fill.client_id.startsWith('ps') && fill.side === 'sell') {
        if (paceSym === fill.symbol) {
          paceSym = null;
          paceQty = 0n;
        }
      } else if (fill.client_id.startsWith('mb') && fill.side === 'buy') {
        // A real main entry: the stop-out / breaker fresh requirement is met.
        needsFresh.delete(fill.symbol);
        freshPending = false;
      }
    }

    // 3. Reconcile the pacer's bookkeeping against the authoritative positions.
    if (paceSym !== null) {
      const held = state.positions.get(paceSym)?.qty ?? 0n;
      if (held === 0n) {
        paceSym = null;
        paceQty = 0n;
      } else if (paceQty > held) {
        paceQty = held;
      }
    }

    if (state.warmingUp) return [];

    const scoredBar = seq - state.warmupBars;
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const eqRaw = state.equity;
    const eq = Number(eqRaw);

    // 4. Portfolio drawdown circuit breaker. The high-water mark is marked at
    //    each bar's close. On a trip the book is flattened by the exit pass
    //    below, every new buy is refused while risk-off, and the cooldown is a
    //    full DD_COOLDOWN scored bars. When it expires the high-water mark is
    //    reset to current equity and a fresh, clear signal is required before
    //    the bot takes risk again.
    if (peakEquity <= 0) peakEquity = eq;
    peakEquity = Math.max(peakEquity, eq);
    if (riskOff && scoredBar >= riskOffUntil) {
      riskOff = false;
      freshPending = true;
      peakEquity = eq;
    }
    if (!riskOff && peakEquity > 0 && (peakEquity - eq) / peakEquity > DD_LIMIT) {
      riskOff = true;
      riskOffUntil = scoredBar + DD_COOLDOWN;
      freshPending = false;
    }

    // 5. Refresh trailing-stop peaks from retained closes for main positions.
    const heldSymbols = new Set<string>();
    for (const [symbol, position] of state.positions) {
      if (position.qty === 0n) continue;
      heldSymbols.add(symbol);
      if (mainQtyOf(state, symbol) === 0n) continue;
      const h = hist.get(symbol);
      const close = h?.closes[h.closes.length - 1];
      if (close === undefined) continue;
      const oldPeak = peaks.get(symbol);
      peaks.set(symbol, oldPeak === undefined ? close : Math.max(oldPeak, close));
    }
    for (const symbol of [...peaks.keys()]) {
      if (!heldSymbols.has(symbol) || mainQtyOf(state, symbol) === 0n) peaks.delete(symbol);
    }

    // 6. Rank the universe on trend + momentum, scaled by volatility.
    const candidates: Metrics[] = [];
    for (const symbolInfo of state.hello.symbols) {
      const symbol = symbolInfo.symbol;
      if (symbol === paceSym) continue;
      if (state.close(symbol) === null) continue;
      const m = metrics(symbol);
      if (m !== null) candidates.push(m);
    }
    candidates.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.symbol < b.symbol ? -1 : 1));

    let top = candidates.filter((candidate) => {
      if (!candidate.trendOk || candidate.score <= ENTRY_SCORE) return false;
      const blockedUntil = stoppedAt.get(candidate.symbol);
      if (blockedUntil !== undefined && scoredBar < blockedUntil) return false;
      // A "fresh" signal is clearly positive, not merely above zero.
      const freshOk =
        candidate.score >= FRESH_SCORE &&
        candidate.m6 >= FRESH_MOM &&
        candidate.fast > candidate.slow;
      if (freshPending && !freshOk) return false;
      if (needsFresh.has(candidate.symbol) && !freshOk) return false;
      return true;
    });
    if (riskOff) top = [];
    top = top.slice(0, TOP_K);

    // Inverse-volatility weights, capped by MAX_WEIGHT_PCT and by the total
    // target exposure. Cash is the residual.
    const targetNotional = new Map<string, bigint>();
    if (top.length > 0) {
      let sumInverse = 0;
      const inverses = top.map((candidate) => {
        const inverse = 1 / Math.max(candidate.vol, 0.01);
        sumInverse += inverse;
        return inverse;
      });
      for (let i = 0; i < top.length; i += 1) {
        const candidate = top[i]!;
        const weight = Math.min(
          MAX_WEIGHT_PCT,
          (TARGET_EXPOSURE * inverses[i]!) / sumInverse,
        );
        targetNotional.set(
          candidate.symbol,
          BigInt(Math.max(0, Math.floor(weight * eq))),
        );
      }
    }

    // 7. Exits. While the circuit breaker is tripped every position, including
    //    the pacer's, is flattened; otherwise the main positions are checked
    //    against the trailing stop, the hard stop and the trend/score rules.
    const allSells: { symbol: string; qty: bigint; bps: number }[] = [];
    const exitSymbols = new Set<string>();

    for (const [symbol, position] of state.positions) {
      if (position.qty === 0n) continue;

      if (riskOff) {
        const impact = sellImpact(state, symbol, position.qty);
        if (impact < 0 || impact > MAX_IMPACT_BPS * 2) continue;
        allSells.push({ symbol, qty: position.qty, bps: maxSlipFor(impact) });
        exitSymbols.add(symbol);
        continue;
      }

      const mainQty = mainQtyOf(state, symbol);
      if (mainQty === 0n) continue;
      const m = metrics(symbol);
      const h = hist.get(symbol);
      const close = m?.close ?? h?.closes[h.closes.length - 1];
      if (close === undefined) continue;

      let exit = false;
      let cooldown = 0;
      if (m !== null) {
        const peak = peaks.get(symbol) ?? close;
        let entryPrice = close;
        const qtyScale = state.symbols.get(symbol)?.qty_scale ?? 6;
        if (position.qty > 0n) {
          entryPrice = (Number(position.cost) / 1e6) / (Number(position.qty) / 10 ** qtyScale);
        }
        if (close <= peak * (1 - TRAIL_STOP)) {
          exit = true;
          cooldown = STOP_COOLDOWN;
        } else if (entryPrice > 0 && close <= entryPrice * (1 - HARD_STOP)) {
          exit = true;
          cooldown = STOP_COOLDOWN;
        } else if (m.fast < m.slow || m.m6 < TREND_EXIT_MOM || m.score < EXIT_SCORE) {
          exit = true;
          cooldown = TREND_COOLDOWN;
        }
      }

      if (!exit) continue;
      const impact = sellImpact(state, symbol, mainQty);
      if (impact < 0 || impact > MAX_IMPACT_BPS + 20) continue;
      allSells.push({ symbol, qty: mainQty, bps: maxSlipFor(impact) });
      exitSymbols.add(symbol);
      if (cooldown > 0) {
        stoppedAt.set(symbol, scoredBar + cooldown);
        // A stop-out must be followed by a fresh, clearly positive signal; a
        // trend-break exit already has the cooldown and the normal trend filter.
        if (cooldown === STOP_COOLDOWN) needsFresh.add(symbol);
      }
    }

    // 8. Entries and top-ups toward the target weights, under the cash buffer,
    //    the per-position cap and the venue's weight room.
    let bufferRaw = BigInt(Math.floor(eq * CASH_BUFFER));
    if (bufferRaw > state.cash) bufferRaw = state.cash;
    let spendable = state.cash - bufferRaw;
    const buys: { symbol: string; notional: bigint; bps: number; client_id: string }[] = [];
    // The raw order cap can also count the pacer; keep one slot for it.
    const maxMainBuys = Math.max(0, caps.max_orders_per_bar - 2);
    let mainOpen = 0;
    for (const [symbol] of state.positions) {
      if (mainQtyOf(state, symbol) > 0n) mainOpen += 1;
    }

    if (!riskOff) {
      for (const candidate of top) {
        if (buys.length >= maxMainBuys) break;
        const symbol = candidate.symbol;
        if (exitSymbols.has(symbol)) continue;
        const mainQty = mainQtyOf(state, symbol);
        const currentValue = state.value(symbol, mainQty) ?? 0n;
        const target = targetNotional.get(symbol) ?? 0n;
        const gap = target - currentValue;
        if (gap <= 0n) continue;
        if (mainQty > 0n) {
          // Churn floor: only resize when the weight error is material.
          const churnFloorByValue = (currentValue * BigInt(CHURN_PCT)) / 100n;
          const churnFloor = churnFloorByValue > minNotional ? churnFloorByValue : minNotional;
          if (gap < churnFloor) continue;
        } else if (mainOpen >= caps.max_open_positions) {
          continue;
        }
        const room = state.weightRoom(symbol);
        let amount = gap;
        if (room < amount) amount = room;
        if (spendable < amount) amount = spendable;
        // Leave a hair of weight-cap room for next-open drift.
        amount = (amount * 9990n) / 10000n;
        if (amount < minNotional) continue;
        const impact = buyImpact(state, symbol, amount);
        if (impact < 0 || impact > MAX_IMPACT_BPS) continue;
        buys.push({
          symbol,
          notional: amount,
          bps: maxSlipFor(impact),
          client_id: `mb${seq}_${slug(symbol)}`,
        });
        spendable -= amount;
        if (mainQty === 0n) mainOpen += 1;
      }
      // A planned buy is not a fill; freshPending stays set until a main buy
      // actually fills (see the fill reconciliation above).
    }

    // 9. Trade-count pacer. If fewer than PACE_MIN_TRADES filled orders are in
    //    pace, rotate a tiny high-liquidity position. It never runs while the
    //    circuit breaker is tripped (no new buys during risk-off); the breaker's
    //    flatten already closes any pacer position it held.
    const windowStart = scoredBar - PACE_WINDOW + 1;
    const recentTrades = tradeBars.filter((bar) => bar >= windowStart && bar <= scoredBar).length;
    const progressiveTarget = Math.min(PACE_MIN_TRADES, Math.floor((scoredBar + 1) / 8));
    const paceShort =
      scoredBar >= 0 &&
      !riskOff &&
      (scoredBar < PACE_WINDOW - 1
        ? tradeBars.length < progressiveTarget
        : recentTrades < PACE_MIN_TRADES);

    let paceOrder: OrderInput | null = null;
    if (paceShort) {
      if (paceSym !== null && paceQty > 0n) {
        const held = state.positions.get(paceSym)?.qty ?? 0n;
        const sellQty = held < paceQty ? held : paceQty;
        if (sellQty > 0n) {
          const impact = sellImpact(state, paceSym, sellQty);
          if (impact >= 0 && impact <= MAX_IMPACT_BPS * 2) {
            paceOrder = {
              side: 'sell',
              client_id: `ps${seq}_${slug(paceSym)}`,
              symbol: paceSym,
              qty: sellQty,
              max_slippage_bps: maxSlipFor(impact),
            };
          }
        }
      }
      if (paceOrder === null) {
        const paceNotional = BigInt(
          Math.max(Number(minNotional), Math.floor(eq * PACE_NOTIONAL_FRAC)),
        );
        const busy = new Set<string>(exitSymbols);
        for (const buy of buys) busy.add(buy.symbol);
        let pick: string | null = null;
        for (const symbol of PACE_LIQUID) {
          if (state.close(symbol) === null) continue;
          if (busy.has(symbol)) continue;
          if ((state.positions.get(symbol)?.qty ?? 0n) > 0n) continue;
          pick = symbol;
          break;
        }
        if (pick === null) {
          for (const symbolInfo of state.hello.symbols) {
            const symbol = symbolInfo.symbol;
            if (symbol === paceSym) continue;
            if (state.close(symbol) === null) continue;
            if (busy.has(symbol)) continue;
            if ((state.positions.get(symbol)?.qty ?? 0n) > 0n) continue;
            pick = symbol;
            break;
          }
        }
        if (pick !== null && mainOpen < caps.max_open_positions) {
          let cashAfterBuys = state.cash;
          for (const buy of buys) cashAfterBuys -= buy.notional;
          const paceCash = cashAfterBuys - bufferRaw;
          if (paceCash >= paceNotional && state.weightRoom(pick) >= paceNotional) {
            const impact = buyImpact(state, pick, paceNotional);
            if (impact >= 0 && impact <= MAX_IMPACT_BPS) {
              paceOrder = {
                side: 'buy',
                client_id: `pb${seq}_${slug(pick)}`,
                symbol: pick,
                notional_quote_units: paceNotional,
                max_slippage_bps: maxSlipFor(impact),
              };
            }
          }
        }
      }
    }

    // 10. Assemble the reply under the per-bar order cap. Sells first (they
    //     free cash only after they fill), then main buys, then the pacer.
    const orders: OrderInput[] = [];
    for (const sell of allSells) {
      orders.push({
        side: 'sell',
        symbol: sell.symbol,
        qty: sell.qty,
        max_slippage_bps: sell.bps,
      });
    }
    for (const buy of buys) {
      orders.push({
        side: 'buy',
        client_id: buy.client_id,
        symbol: buy.symbol,
        notional_quote_units: buy.notional,
        max_slippage_bps: buy.bps,
      });
    }
    if (paceOrder !== null) orders.push(paceOrder);
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
