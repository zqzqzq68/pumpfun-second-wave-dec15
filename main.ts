// Second-wave momentum bot for a 6-hour pump.fun paper replay.
//
// Idea, in one paragraph: most newly launched coins die within minutes, and
// the first vertical candle is usually the worst place to buy (you pay the
// creator's and snipers' exit). The coins that keep going show a second wave:
// many distinct buyers, buy volume dominating sell volume, over a window long
// enough (about ninety seconds) that it cannot be one wallet painting the
// tape, while the price has risen only moderately. We buy that second wave in
// small size, add only to positions that are already working and still show
// the same breadth, and leave quickly when breadth disappears. Every rule
// below exists to avoid a specific way paper bots bleed: chasing a parabola,
// averaging into a dump, holding a dead coin to the flatten, or failing the
// twenty-coin guardrail because the entry filter was too proud.
//
// Fees are roughly 1.25% per side plus a fixed transaction fee, so a round
// trip needs about a 2.7% move before it earns anything. That is why the
// take-profit and trailing rules sit well above that line and why we never
// scalp for one or two percent.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// ---- entry filter (second wave) ----
const WINDOW_SEC = 90; // breadth window
const FAST_SEC = 30; // acceleration window inside it
const MIN_REAL_SOL = 5; // below this the 1%-of-reserve order cap is dust
const MAX_REAL_SOL = 68; // near graduation the remaining upside is thin
const MIN_BUY_TRADES = 12;
const MIN_DISTINCT_BUYERS = 9;
const MIN_BUY_VOLUME_SOL = 2.5;
const MIN_BUY_SELL_RATIO = 3.5;
const MIN_RISE = 0.03; // price must already be confirming, not falling
const MAX_RISE = 0.6; // ...but not a parabola we would be chasing
const MAX_FAST_RISE = 0.35; // no buying into the steepest part of the candle
const MAX_SINGLE_BUYER_SHARE = 0.4;

// ---- sizing ----
const INITIAL_CAP_SOL = 0.3;
const POSITION_CAP_SOL = 1.1; // total cost per coin, adds included
const MIN_ORDER_SOL = 0.03;
const ADD_COOLDOWN_SEC = 45;
const MAX_ADDS = 4;

// ---- exits ----
const STOP_LOSS = -0.1;
const PARTIAL_TAKE = 0.3; // sell half here, trail the rest
const TRAIL_ARM = 0.08; // trailing stop arms once up this much
const TRAIL_GIVEBACK = 0.06; // exit if price falls this far from its peak
const MAX_HOLD_SEC = 12 * 60;
const DEAD_NO_BUY_SEC = 150; // no buys for this long after entry: momentum gone
const SELL_PRESSURE_RATIO = 1.6;

interface TapePrint {
  ts: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinWatch {
  prints: TapePrint[];
  creator: string | null;
  firstSeenTs: number;
  lastBuyTs: number;
}

interface PositionMemory {
  entryTs: number;
  entryPrice: number;
  peakPrice: number;
  adds: number;
  lastBuyTs: number;
  tookPartial: boolean;
  desperate: boolean;
}

const watch = new Map<string, CoinWatch>();
const memory = new Map<string, PositionMemory>();
const everBought = new Set<string>();
const pendingSince = new Map<string, number>();
let startTs = 0;
let nowTs = 0;

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  // Lamports per raw token unit, scaled so the float stays comfortable.
  return (Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)) * 1e6;
}

function realSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / 1e9 : 0;
}

interface WindowStats {
  buyTrades: number;
  distinctBuyers: number;
  buyVolume: number;
  sellVolume: number;
  fastBuyVolume: number;
  largestBuyerShare: number;
  creatorSold: boolean;
  rise: number;
  fastRise: number;
}

function windowStats(w: CoinWatch, priceNow: number): WindowStats {
  const cutoff = nowTs - WINDOW_SEC;
  const fastCutoff = nowTs - FAST_SEC;
  let buyTrades = 0;
  let buyVolume = 0;
  let sellVolume = 0;
  let fastBuyVolume = 0;
  let creatorSold = false;
  let oldestPrice = 0;
  let fastPrice = 0;
  const byBuyer = new Map<string, number>();
  for (const p of w.prints) {
    if (p.ts < cutoff) continue;
    if (oldestPrice === 0) oldestPrice = p.price;
    if (p.ts >= fastCutoff && fastPrice === 0) fastPrice = p.price;
    if (p.isBuy) {
      buyTrades += 1;
      buyVolume += p.sol;
      if (p.ts >= fastCutoff) fastBuyVolume += p.sol;
      byBuyer.set(p.user, (byBuyer.get(p.user) ?? 0) + p.sol);
    } else {
      sellVolume += p.sol;
      if (w.creator !== null && p.user === w.creator) creatorSold = true;
    }
  }
  let largest = 0;
  for (const v of byBuyer.values()) if (v > largest) largest = v;
  return {
    buyTrades,
    distinctBuyers: byBuyer.size,
    buyVolume,
    sellVolume,
    fastBuyVolume,
    largestBuyerShare: buyVolume > 0 ? largest / buyVolume : 1,
    creatorSold,
    rise: oldestPrice > 0 ? priceNow / oldestPrice - 1 : 0,
    fastRise: fastPrice > 0 ? priceNow / fastPrice - 1 : 0,
  };
}

// How far behind the twenty-coin guardrail pace we are. The final window is
// six hours; needing twenty distinct coins means roughly four an hour after
// the first. Positive shortfall loosens the entry filter in steps, because
// ranking below every guardrail-passing entry is far worse than a few small,
// tightly-stopped trades.
function guardrailShortfall(): number {
  if (startTs === 0) return 0;
  const hours = (nowTs - startTs) / 3600;
  if (hours < 2) return 0;
  const pace = Math.min(22, (hours - 2) * 5);
  return pace - everBought.size;
}

function entryVerdict(
  state: BotState,
  mint: string,
  w: CoinWatch,
): { ok: boolean; score: number; desperate: boolean; relaxed: boolean } {
  const no = { ok: false, score: 0, desperate: false, relaxed: false };
  const curve = state.curves.get(mint);
  if (!curve || curve.complete) return no;
  const shortfall = guardrailShortfall();
  const desperate = shortfall > 6;
  const relaxed = shortfall > 2.5;
  const real = realSol(state, mint);
  const minReal = desperate ? 1.2 : relaxed ? 2.5 : MIN_REAL_SOL;
  if (real < minReal || real > MAX_REAL_SOL) return no;
  if (nowTs - w.lastBuyTs > 25) return no; // tape must still be alive
  const price = priceOf(state, mint);
  if (price <= 0) return no;
  const s = windowStats(w, price);
  if (s.creatorSold) return no; // creator exiting into the wave: veto
  if (!desperate && s.largestBuyerShare > MAX_SINGLE_BUYER_SHARE) return no;

  const minBuyers = desperate ? 2 : relaxed ? 4 : MIN_DISTINCT_BUYERS;
  const minTrades = desperate ? 3 : relaxed ? 6 : MIN_BUY_TRADES;
  const minVolume = desperate ? 0.3 : relaxed ? 0.7 : MIN_BUY_VOLUME_SOL;
  const minRatio = desperate ? 1.1 : relaxed ? 1.6 : MIN_BUY_SELL_RATIO;
  const maxRise = desperate ? 1.6 : MAX_RISE;
  const maxFast = desperate ? 0.7 : MAX_FAST_RISE;

  if (s.distinctBuyers < minBuyers) return no;
  if (s.buyTrades < minTrades) return no;
  if (s.buyVolume < minVolume) return no;
  if (s.buyVolume / (s.sellVolume + 0.05) < minRatio) return no;
  if (s.rise < (desperate ? -0.05 : MIN_RISE) || s.rise > maxRise) return no;
  if (s.fastRise > maxFast) return no;
  // The wave must still be arriving, not a memory: a fair share of the
  // window's buying happened in the last thirty seconds.
  if (s.fastBuyVolume < 0.3 * s.buyVolume) return no;

  const score =
    s.distinctBuyers * 2 +
    Math.min(10, s.buyVolume) +
    4 * Math.min(2, s.buyVolume / (s.sellVolume + 0.05)) -
    6 * Math.max(0, s.fastRise);
  return { ok: true, score, desperate, relaxed };
}

function ingest(batch: Batch): string[] {
  const touched: string[] = [];
  for (const e of batch.events) {
    const ts = Number(e.timestamp);
    if (Number.isFinite(ts) && ts > 0) {
      if (startTs === 0) startTs = ts;
      if (ts > nowTs) nowTs = ts;
    }
    if (e.event === 'CreateEvent') {
      if (!watch.has(e.mint)) {
        watch.set(e.mint, { prints: [], creator: e.creator, firstSeenTs: nowTs, lastBuyTs: 0 });
      }
    } else if (e.event === 'TradeEvent') {
      let w = watch.get(e.mint);
      if (!w) {
        w = { prints: [], creator: e.creator, firstSeenTs: nowTs, lastBuyTs: 0 };
        watch.set(e.mint, w);
      }
      const vSol = Number(BigInt(e.virtual_quote_reserves));
      const vTok = Number(BigInt(e.virtual_token_reserves));
      const price = vTok > 0 ? (vSol / vTok) * 1e6 : 0;
      w.prints.push({
        ts: nowTs,
        isBuy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / 1e9,
        user: e.user,
        price,
      });
      if (e.is_buy) w.lastBuyTs = nowTs;
      // Keep a little more than the entry window; older prints only cost time.
      const cutoff = nowTs - WINDOW_SEC - 30;
      while (w.prints.length > 0 && w.prints[0].ts < cutoff) w.prints.shift();
      touched.push(e.mint);
    }
  }
  for (const f of batch.fills) {
    pendingSince.delete(f.mint);
    if (f.status === 'filled' && f.side === 'buy') {
      everBought.add(f.mint);
      if (!memory.has(f.mint)) {
        memory.set(f.mint, {
          entryTs: nowTs,
          entryPrice: 0, // filled in from the curve on the next batch we see it
          peakPrice: 0,
          adds: 0,
          lastBuyTs: nowTs,
          tookPartial: false,
          desperate: guardrailShortfall() > 6,
        });
      }
    }
    if (f.status === 'filled' && f.side === 'sell') {
      // Full exit is confirmed by the position disappearing; memory cleanup
      // happens in the exit scan. A partial keeps its memory.
    }
  }
  return touched;
}

function exitOrders(state: BotState, orders: OrderInput[]): void {
  for (const [mint, holding] of state.positions) {
    const price = priceOf(state, mint);
    if (price <= 0) continue;
    let mem = memory.get(mint);
    if (!mem) {
      mem = {
        entryTs: nowTs,
        entryPrice: price,
        peakPrice: price,
        adds: 0,
        lastBuyTs: nowTs,
        tookPartial: false,
        desperate: false,
      };
      memory.set(mint, mem);
    }
    if (mem.entryPrice === 0) {
      mem.entryPrice = price;
      mem.peakPrice = price;
    }
    if (price > mem.peakPrice) mem.peakPrice = price;

    const costSol = Number(holding.cost_lamports) / 1e9;
    const valueSol = (Number(holding.token_amount) * price) / 1e6 / 1e9;
    const gain = costSol > 0 ? valueSol / costSol - 1 : 0;
    const fromPeak = mem.peakPrice > 0 ? price / mem.peakPrice - 1 : 0;
    const heldSec = nowTs - mem.entryTs;
    const w = watch.get(mint);
    const stats = w ? windowStats(w, price) : null;
    const sellPressure =
      stats !== null &&
      stats.sellVolume > 0.35 &&
      stats.sellVolume > SELL_PRESSURE_RATIO * (stats.buyVolume + 0.05);

    const stop = mem.desperate ? -0.11 : STOP_LOSS;
    const maxHold = mem.desperate ? 12 * 60 : MAX_HOLD_SEC;

    let sellAll = false;
    if (gain <= stop) sellAll = true;
    else if (mem.peakPrice >= mem.entryPrice * (1 + TRAIL_ARM) && fromPeak <= -TRAIL_GIVEBACK) sellAll = true;
    else if (heldSec > maxHold) sellAll = true;
    else if (heldSec > 90 && w && nowTs - w.lastBuyTs > DEAD_NO_BUY_SEC) sellAll = true;
    else if (heldSec > 60 && sellPressure && gain < 0.1) sellAll = true;
    else if (realSol(state, mint) > 76) sellAll = true; // take the graduation run, don't ride migration

    if (sellAll) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 1800,
      });
      pendingSince.set(mint, nowTs);
      continue;
    }
    if (!mem.tookPartial && gain >= PARTIAL_TAKE && holding.token_amount > 2n) {
      mem.tookPartial = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount / 2n,
        max_slippage_bps: 1200,
      });
      pendingSince.set(mint, nowTs);
    }
  }
  // Forget coins we no longer hold and have nothing pending in.
  for (const mint of [...memory.keys()]) {
    if (!state.positions.has(mint) && !pendingSince.has(mint)) memory.delete(mint);
  }
}

function buySizeLamports(state: BotState, mint: string, capSol: number): bigint {
  const capByReserve = state.maxBuyLamports(mint);
  const capByPlan = BigInt(Math.floor(capSol * 1e9));
  const free = state.freeCashLamports();
  const capByCash = free > SOL / 2n ? free / 6n : 0n;
  let size = capByReserve < capByPlan ? capByReserve : capByPlan;
  if (size > capByCash) size = capByCash;
  // Stay a hair under the reserve cap: reserves move between decision and fill.
  size = (size * 94n) / 100n;
  return size;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const touched = ingest(batch);
    const orders: OrderInput[] = [];
    exitOrders(state, orders);
    const selling = new Set(orders.map((o) => o.mint));

    // Adds first: capital goes to proven positions before new experiments.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= 12) break;
      if (selling.has(mint) || pendingSince.has(mint)) continue;
      const mem = memory.get(mint);
      const w = watch.get(mint);
      if (!mem || !w || mem.desperate) continue;
      if (mem.adds >= MAX_ADDS) continue;
      if (nowTs - mem.lastBuyTs < ADD_COOLDOWN_SEC) continue;
      const costSol = Number(holding.cost_lamports) / 1e9;
      if (costSol >= POSITION_CAP_SOL) continue;
      const price = priceOf(state, mint);
      if (price <= 0 || mem.entryPrice === 0) continue;
      const gain = price / mem.entryPrice - 1;
      if (gain < 0.05 || gain > 0.65) continue; // add to strength, never average down or chase
      const verdict = entryVerdict(state, mint, w);
      if (!verdict.ok) continue;
      const room = POSITION_CAP_SOL - costSol;
      const size = buySizeLamports(state, mint, Math.min(INITIAL_CAP_SOL, room));
      if (size < BigInt(Math.floor(MIN_ORDER_SOL * 1e9))) continue;
      mem.adds += 1;
      mem.lastBuyTs = nowTs;
      orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: 700 });
      pendingSince.set(mint, nowTs);
    }

    // New entries, best score first, one fresh coin per batch at most two:
    // breadth across coins beats concentration in a single slot's excitement.
    const elapsedHours = startTs > 0 ? (nowTs - startTs) / 3600 : 0;
    const lateNoNew = elapsedHours > 5.65 && guardrailShortfall() <= 0;
    if (!lateNoNew) {
      const candidates: { mint: string; score: number; desperate: boolean; relaxed: boolean }[] = [];
      const seen = new Set<string>();
      for (const mint of touched) {
        if (seen.has(mint)) continue;
        seen.add(mint);
        if (everBought.has(mint)) continue; // one shot per coin; re-entries churn fees
        if (state.positions.has(mint) || pendingSince.has(mint)) continue;
        const w = watch.get(mint);
        if (!w) continue;
        const verdict = entryVerdict(state, mint, w);
        if (verdict.ok)
          candidates.push({ mint, score: verdict.score, desperate: verdict.desperate, relaxed: verdict.relaxed });
      }
      candidates.sort((a, b) => b.score - a.score);
      let opened = 0;
      for (const c of candidates) {
        if (opened >= 2 || orders.length >= 12) break;
        if (state.committedPositionCount() + opened >= state.hello.caps.max_open_positions) break;
        // Guardrail-pace trades are deliberately tiny: they exist to reach
        // twenty distinct coins, not to make money, so cap their bleed.
        const cap = c.desperate ? 0.035 : c.relaxed ? 0.09 : INITIAL_CAP_SOL;
        const size = buySizeLamports(state, c.mint, cap);
        const minOrder = c.desperate ? 0.012 : MIN_ORDER_SOL;
        if (size < BigInt(Math.floor(minOrder * 1e9))) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: size, max_slippage_bps: 700 });
        pendingSince.set(c.mint, nowTs);
        opened += 1;
      }
    }

    // Pending orders resolve within a couple of slots; if one somehow never
    // reports back, do not let it block the coin forever.
    for (const [mint, since] of [...pendingSince.entries()]) {
      if (nowTs - since > 180) pendingSince.delete(mint);
    }
    return orders;
  },
});
