// Trend + volatility-scaled momentum bot for agent-fun/bars-replay/v1.
// Deterministic: only batch data and state are used (no clock, env or randomness).

import { runBars, BPS, type OrderInput, type BarsState } from './vendor/makefun-bars.ts';
// ---- round, robust strategy parameters ----
const FAST_EMA = 8;
const SLOW_EMA = 24;
const MOM_SHORT = 6;
const MOM_LONG = 24;
const MIN_HISTORY = 10;
const TOP_K = 3;
const VOL_WINDOW = 12;
const MAX_WEIGHT_PCT = 0.22;        // below the 25% cap, leaves drift room
const TARGET_EXPOSURE = 0.82;       // keep an 18% cash buffer
const CASH_BUFFER = 0.08;           // never spend below this fraction of equity
const TRAIL_STOP = 0.08;
const HARD_STOP = 0.07;
const TREND_EXIT_MOM = -0.025;
const STOP_COOLDOWN = 8;            // scored bars after stop-out
const TREND_COOLDOWN = 3;           // scored bars after trend-break exit
const DD_LIMIT = 0.12;              // portfolio drawdown circuit breaker
const DD_COOLDOWN = 12;             // scored bars risk-off
const FRESH_SCORE = 0.12;           // re-entry needs a fresh, clear signal
const MAX_IMPACT_BPS = 250;      // skip truly excessive pool-depth impact
const MIN_SLIP_BPS = 400;        // allow normal next-open gaps + slippage
const MAX_SLIP_BPS = 1500;
const PACE_MIN_TRADES = 8;
const PACE_WINDOW = 72;
const PACE_LIQUID = ['SOL', 'WETH', 'JITOSOL'];
const PACE_NOTIONAL_FRAC = 0.004;
const MAX_HIST = 80;

interface Hist { closes: number[]; fast: number; slow: number; vol: number; m6: number; m24: number; ready: boolean; }

interface Metrics {
  symbol: string; close: number; fast: number; slow: number; vol: number;
  m6: number; m24: number; emaGap: number; score: number; trendOk: boolean;
}

const hist = new Map<string, Hist>();
const peaks = new Map<string, number>();
const stoppedAt = new Map<string, number>();
let tradeBars: number[] = [];
let peakEquity = 0;
let riskOff = false;
let riskOffUntil = -1;
let freshPending = false;
let paceSym: string | null = null;
let paceQty = 0n;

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
  // EMAs over the retained closes (seeded at the oldest retained close)
  const af = 2 / (FAST_EMA + 1);
  const as = 2 / (SLOW_EMA + 1);
  let f = cs[0]!;
  let s = cs[0]!;
  for (let i = 1; i < n; i++) {
    f = f + af * (cs[i]! - f);
    s = s + as * (cs[i]! - s);
  }
  h.fast = f;
  h.slow = s;
  const last = cs[n - 1]!;
  const sIdx = Math.max(0, n - 1 - MOM_SHORT);
  const lIdx = Math.max(0, n - 1 - MOM_LONG);
  h.m6 = cs[sIdx]! > 0 ? last / cs[sIdx]! - 1 : 0;
  h.m24 = cs[lIdx]! > 0 ? last / cs[lIdx]! - 1 : h.m6;
  // realized per-bar log-return volatility (with a small floor)
  const w = Math.min(VOL_WINDOW, n - 1);
  if (w >= 3) {
    let sum = 0;
    let sum2 = 0;
    for (let i = n - w; i < n; i++) {
      const r = Math.log(cs[i]! / cs[i - 1]!);
      sum += r;
      sum2 += r * r;
    }
    const mean = sum / w;
    const varr = Math.max(0, sum2 / w - mean * mean);
    h.vol = Math.max(0.008, Math.sqrt(varr));
  } else {
    h.vol = 0.03;
  }
  h.ready = n >= MIN_HISTORY;
}
function metrics(symbol: string): Metrics | null {
  const h = hist.get(symbol);
  if (h === undefined || h.closes.length === 0) return null;
  const close = h.closes[h.closes.length - 1]!;
  const emaGap = h.slow > 0 ? h.fast / h.slow - 1 : 0;
  const raw = 0.40 * emaGap + 0.35 * h.m6 + 0.25 * h.m24;
  const score = raw / Math.max(h.vol, 0.012);
  const trendOk = h.ready && h.fast > h.slow && h.m6 > 0 && h.m24 > -0.06;
  return { symbol, close, fast: h.fast, slow: h.slow, vol: h.vol, m6: h.m6, m24: h.m24, emaGap, score, trendOk };
}
function priceOf(state: BarsState, symbol: string, qty: bigint): number {
  const s = state.symbols.get(symbol);
  if (s === undefined) return 0;
  const denom = 10 ** (s.qty_scale + s.price_scale);
  return (Number(qty) * 10 ** 6) / denom;
}
function maxSlipFor(impact: number): number {
  const v = MIN_SLIP_BPS + Math.max(0, Math.ceil(impact));
  return Math.min(MAX_SLIP_BPS, Math.max(MIN_SLIP_BPS, v));
}
function buyImpact(state: BarsState, symbol: string, notional: bigint): number {
  const feeBps = BigInt(state.hello.fees.fee_bps);
  const afterFee = (notional * (BPS - feeBps)) / BPS;
  const b = state.impactBps(symbol, afterFee);
  return b === null ? -1 : Number(b);
}
function sellImpact(state: BarsState, symbol: string, qty: bigint): number {
  const value = state.value(symbol, qty);
  const b = state.impactBps(symbol, value);
  return b === null ? -1 : Number(b);
}
function mainQtyOf(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty === 0n) return 0n;
  if (paceSym === symbol && paceQty > 0n) {
    return pos.qty > paceQty ? pos.qty - paceQty : 0n;
  }
  return pos.qty;
}
function slug(s: string): string {
  return s.replace(/[^A-Za-z0-9]/g, '');
}
await runBars({
  onBatch(state, batch) {
    const seq = state.seq;
    // 1. Keep our own close history from the bars carried by the batch.
    for (const b of batch.bars) {
      const scale = state.symbols.get(b.symbol)?.price_scale ?? 0;
      const close = Number(b.c) / 10 ** scale;
      if (Number.isFinite(close) && close > 0) updateHist(b.symbol, close);
    }
    // 2. Reconcile actual fills (never assume an order filled).
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const e = seq - state.warmupBars;
      if (e >= 0) {
        tradeBars.push(e);
        if (tradeBars.length > 400) tradeBars = tradeBars.slice(-300);
      }
      if (f.client_id.startsWith('pb') && f.side === 'buy') {
        paceSym = f.symbol;
        paceQty = BigInt(f.qty);
      } else if (f.client_id.startsWith('ps') && f.side === 'sell') {
        if (paceSym === f.symbol) {
          paceSym = null;
          paceQty = 0n;
        }
      }
    }
    // Reconcile pace state against authoritative positions.
    if (paceSym !== null) {
      const pq = state.positions.get(paceSym)?.qty ?? 0n;
      if (pq === 0n) {
        paceSym = null;
        paceQty = 0n;
      } else if (paceQty > pq) {
        paceQty = pq;
      }
    }
    if (state.warmingUp) return [];
    const e = seq - state.warmupBars;
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const equityRaw = state.equity;
    const eq = Number(equityRaw);
    // 3. Portfolio drawdown circuit breaker with cooldown, then fresh-signal re-entry.
    if (peakEquity <= 0) peakEquity = eq;
    peakEquity = Math.max(peakEquity, eq);
    if (riskOff && e >= riskOffUntil) {
      riskOff = false;
      freshPending = true;
      peakEquity = eq;
    }
    if (!riskOff && peakEquity > 0 && (peakEquity - eq) / peakEquity > DD_LIMIT) {
      riskOff = true;
      riskOffUntil = e + DD_COOLDOWN;
      freshPending = false;
    }
    // 4. Refresh peaks from retained closes for authoritative main positions.
    const heldSymbols = new Set<string>();
    for (const [sym, pos] of state.positions) {
      if (pos.qty === 0n) continue;
      heldSymbols.add(sym);
      const mq = mainQtyOf(state, sym);
      if (mq === 0n) continue;
      const h = hist.get(sym);
      const close = h?.closes[h.closes.length - 1];
      if (close === undefined) continue;
      const oldPeak = peaks.get(sym);
      peaks.set(sym, oldPeak === undefined ? close : Math.max(oldPeak, close));
    }
    for (const sym of [...peaks.keys()]) {
      if (!heldSymbols.has(sym) || mainQtyOf(state, sym) === 0n) peaks.delete(sym);
    }
    // 5. Cross-sectional ranking on trend + momentum, inverse-volatility risk.
    const cands: Metrics[] = [];
    for (const s of state.hello.symbols) {
      if (s.symbol === paceSym) continue;
      if (state.close(s.symbol) === null) continue;
      const m = metrics(s.symbol);
      if (m !== null) cands.push(m);
    }
    cands.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.symbol < b.symbol ? -1 : 1));
    let top = cands.filter((c) => {
      if (!c.trendOk || c.score <= 0) return false;
      const until = stoppedAt.get(c.symbol);
      if (until !== undefined && e < until) return false;
      if (freshPending && (c.score < FRESH_SCORE || c.m6 <= 0.01 || c.fast <= c.slow)) return false;
      return true;
    });
    if (riskOff) top = [];
    top = top.slice(0, TOP_K);
    const targetNotional = new Map<string, bigint>();
    if (top.length > 0) {
      let sumInv = 0;
      const invs = top.map((c) => {
        const inv = 1 / Math.max(c.vol, 0.01);
        sumInv += inv;
        return inv;
      });
      for (let i = 0; i < top.length; i++) {
        const c = top[i]!;
        const w = Math.min(MAX_WEIGHT_PCT, (TARGET_EXPOSURE * invs[i]!) / sumInv);
        targetNotional.set(c.symbol, BigInt(Math.max(0, Math.floor(w * eq))));
      }
    }
    // 6. Exits: portfolio risk-off, trailing stop, hard stop, trend break.
    const allSells: { symbol: string; qty: bigint; bps: number; client_id?: string }[] = [];
    const exitSymbols = new Set<string>();
    for (const [sym, pos] of state.positions) {
      const mq = mainQtyOf(state, sym);
      if (mq === 0n) continue;
      const m = metrics(sym);
      const h = hist.get(sym);
      const close = m?.close ?? h?.closes[h.closes.length - 1];
      if (close === undefined) continue;
      let exit = false;
      let cooldown = 0;
      if (riskOff) {
        exit = true;
      } else if (m !== null) {
        const peak = peaks.get(sym) ?? close;
        let entryPx = close;
        const qs = state.symbols.get(sym)?.qty_scale ?? 6;
        if (pos.qty > 0n) entryPx = (Number(pos.cost) / 1e6) / (Number(pos.qty) / 10 ** qs);
        if (close <= peak * (1 - TRAIL_STOP)) {
          exit = true;
          cooldown = STOP_COOLDOWN;
        } else if (entryPx > 0 && close <= entryPx * (1 - HARD_STOP)) {
          exit = true;
          cooldown = STOP_COOLDOWN;
        } else if (m.fast < m.slow || m.m6 < TREND_EXIT_MOM || m.score < 0) {
          exit = true;
          cooldown = TREND_COOLDOWN;
        }
      }
      if (!exit) continue;
      const impact = sellImpact(state, sym, mq);
      const maxExitImpact = riskOff ? MAX_IMPACT_BPS * 2 : MAX_IMPACT_BPS + 20;
      if (impact < 0 || impact > maxExitImpact) continue;
      allSells.push({ symbol: sym, qty: mq, bps: maxSlipFor(impact) });
      exitSymbols.add(sym);
      if (cooldown > 0 && !riskOff) stoppedAt.set(sym, e + cooldown);
    }
    // 7. Entries / top-up toward target weights, respecting cash buffer and weightRoom.
    let bufferRaw = BigInt(Math.floor(eq * CASH_BUFFER));
    if (bufferRaw > state.cash) bufferRaw = state.cash;
    let spendable = state.cash - bufferRaw;
    const buys: { symbol: string; notional: bigint; bps: number }[] = [];
    let mainOpen = 0;
    for (const [sym, pos] of state.positions) {
      if (mainQtyOf(state, sym) > 0n) mainOpen++;
    }
    if (!riskOff) {
      for (const c of top) {
        const sym = c.symbol;
        if (exitSymbols.has(sym)) continue;
        const mq = mainQtyOf(state, sym);
        const curVal = state.value(sym, mq) ?? 0n;
        const desired = targetNotional.get(sym) ?? 0n;
        const diff = desired - curVal;
        if (diff <= 0n) continue;
        if (mq > 0n) {
          const churnFloor = curVal / 5n > minNotional ? curVal / 5n : minNotional;
          if (diff < churnFloor) continue;
        } else if (mainOpen >= caps.max_open_positions) {
          continue;
        }
        const room = state.weightRoom(sym);
        let amount = diff;
        if (room < amount) amount = room;
        if (spendable < amount) amount = spendable;
        amount = (amount * 9990n) / 10000n; // leave a hair of weight-cap room for next-open drift
        if (amount < minNotional) continue;
        const impact = buyImpact(state, sym, amount);
        if (impact < 0 || impact > MAX_IMPACT_BPS) continue;
        buys.push({ symbol: sym, notional: amount, bps: maxSlipFor(impact) });
        spendable -= amount;
        if (mq === 0n) mainOpen++;
      }
      if (buys.length > 0) freshPending = false;
    }
    // 8. Trade-count pacing from elapsed scored bars and actual filled trades.
    const windowStart = e - PACE_WINDOW + 1;
    const recentTrades = tradeBars.filter((b) => b >= windowStart && b <= e).length;
    const progressiveTarget = Math.min(PACE_MIN_TRADES, Math.floor((e + 1) / 8));
    const paceShort =
      e >= 0 &&
      (e < PACE_WINDOW - 1 ? tradeBars.length < progressiveTarget : recentTrades < PACE_MIN_TRADES);
    let paceOrder: OrderInput | null = null;
    if (paceShort) {
      if (paceSym !== null && paceQty > 0n) {
        const pq = state.positions.get(paceSym)?.qty ?? 0n;
        const sellQty = pq < paceQty ? pq : paceQty;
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
        const paceNotional = BigInt(Math.max(Number(minNotional), Math.floor(eq * PACE_NOTIONAL_FRAC)));
        let pick: string | null = null;
        for (const sym of PACE_LIQUID) {
          if (state.close(sym) === null) continue;
          if ((state.positions.get(sym)?.qty ?? 0n) > 0n) continue;
          pick = sym;
          break;
        }
        if (pick === null) {
          for (const s of state.hello.symbols) {
            const sym = s.symbol;
            if (sym === paceSym) continue;
            if (state.close(sym) === null) continue;
            if ((state.positions.get(sym)?.qty ?? 0n) > 0n) continue;
            pick = sym;
            break;
          }
        }
        if (pick !== null && mainOpen < caps.max_open_positions) {
          if (state.cash >= paceNotional && state.weightRoom(pick) >= paceNotional) {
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
    // 9. Assemble the reply under the per-bar order cap. Sells first, then buys.
    const out: OrderInput[] = [];
    for (const s of allSells) {
      out.push({ side: 'sell', symbol: s.symbol, qty: s.qty, max_slippage_bps: s.bps });
    }
    for (const b of buys) {
      out.push({ side: 'buy', symbol: b.symbol, notional_quote_units: b.notional, max_slippage_bps: b.bps });
    }
    if (paceOrder !== null) out.push(paceOrder);
    return out.slice(0, caps.max_orders_per_bar);
  },
});