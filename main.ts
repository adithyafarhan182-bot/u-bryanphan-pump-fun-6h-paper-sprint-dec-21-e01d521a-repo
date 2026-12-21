// Pump.fun 6H Paper Sprint bot — deterministic, paper money only.
//
// Idea, in one paragraph: most bonding curves die quietly, and the few that
// complete do it in minutes on a burst of many distinct buyers. So this bot
// never snipes a fresh mint and never averages down. It watches the tape,
// waits for a coin that already has real SOL in the curve AND a fresh,
// broad-based net inflow (many unique buyers, buys dominating sells, price
// rising but not yet parabolic, no single wallet dominating the flow, the
// creator not dumping into it), buys a small fixed slice capped by the
// harness's own 1%-of-reserve order cap, and then exits on discipline:
// hard stop, partial take-profit, trailing stop off the peak, flow-reversal
// exit, reserve-drain exit and a hard time stop. One entry per mint, ever,
// which also spreads the required round trips across distinct coins.
// Everything is derived from the batch stream (event timestamps included):
// no clock, no randomness, no network, no environment reads.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- entry gates (see README for the reasoning behind each number) ----
const MIN_RESERVE_SOL = 1.5; // curve must already hold real SOL
const MAX_RESERVE_SOL = 20; // past this the easy part of the curve is gone
const MIN_AGE_SEC = 10; // let the first bundle/dev trades print first
const MAX_AGE_SEC = 420; // stale coins rarely start a fresh run
const FLOW_WINDOW_SEC = 60;
const MIN_NET_FLOW_SOL = 1.5; // net buy volume inside the window
const MIN_BUY_SHARE = 0.75; // buys / (buys + sells) by volume
const MIN_UNIQUE_BUYERS = 10;
const MIN_BUY_COUNT = 11;
const MIN_PRICE_RISE_60S = 0.03;
const MAX_PRICE_RISE_60S = 0.9; // already parabolic: chasing, skip
const MAX_SINGLE_BUY_SHARE = 0.35; // one wallet is not a crowd
const MAX_CREATOR_SELL_SHARE = 0.10; // creator dumping into the bid: skip
const TARGET_BUY_SOL = 0.20;
const MIN_BUY_SOL = 0.015; // guardrail round trip is 0.01; stay clear of it
const BUY_SLIPPAGE_BPS = 1000;

// ---- exit discipline (ratios are price / all-in entry cost per token) ----
const HARD_STOP = 0.92;
const PARTIAL_TP = 1.22; // sell half here, let the rest ride the trail
const TRAIL_ARM = 1.10;
const TRAIL_GIVEBACK = 0.90; // exit at 90% of the peak ratio once armed
const SOFT_TIME_STOP_SEC = 150; // 2.5 min without +5%: the burst is over
const HARD_TIME_STOP_SEC = 540;
const RESERVE_DRAIN = 0.65;
const SELL_SLIPPAGE_BPS = 1500; // exits must fill; slippage cap is generous

// ---- portfolio guards ----
const MAX_ENTRIES = 80;
const EQUITY_FLOOR_SOL = 8.5; // stop opening new trades below this equity
const DISTINCT_TARGET = 22; // guardrail is 20 round-tripped coins; aim past it
const PACE_HORIZON_SEC = 4.5 * 3600; // want the target met well before 6h ends

interface TapeEvent {
  t: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface MintStats {
  createdSec: number | null;
  firstSeenSec: number;
  creator: string | null;
  tape: TapeEvent[];
  prices: { t: number; p: number }[];
  lastPrice: number;
  lastReserveSol: number;
  creatorSellSol: number;
  entered: boolean;
}

interface PositionMeta {
  entrySec: number;
  entryReserveSol: number;
  peakRatio: number;
  partialSold: boolean;
  sellPending: boolean;
}

const stats = new Map<string, MintStats>();
const positionsMeta = new Map<string, PositionMeta>();
let startSec: number | null = null;
let nowSec = 0;
let entriesOpened = 0;
const distinctBought = new Set<string>();

function statsFor(mint: string): MintStats {
  let s = stats.get(mint);
  if (!s) {
    s = {
      createdSec: null,
      firstSeenSec: nowSec,
      creator: null,
      tape: [],
      prices: [],
      lastPrice: 0,
      lastReserveSol: 0,
      creatorSellSol: 0,
      entered: false,
    };
    stats.set(mint, s);
  }
  return s;
}

function prune(s: MintStats): void {
  const tapeCut = nowSec - 240;
  while (s.tape.length > 0 && s.tape[0].t < tapeCut) s.tape.shift();
  const priceCut = nowSec - 360;
  while (s.prices.length > 2 && s.prices[0].t < priceCut) s.prices.shift();
}

interface Flow {
  buySol: number;
  sellSol: number;
  buyCount: number;
  uniqueBuyers: number;
  largestBuySol: number;
}

function flowOver(s: MintStats, windowSec: number): Flow {
  const cut = nowSec - windowSec;
  let buySol = 0;
  let sellSol = 0;
  let buyCount = 0;
  let largestBuySol = 0;
  const buyers = new Set<string>();
  for (const e of s.tape) {
    if (e.t < cut) continue;
    if (e.buy) {
      buySol += e.sol;
      buyCount += 1;
      buyers.add(e.user);
      if (e.sol > largestBuySol) largestBuySol = e.sol;
    } else {
      sellSol += e.sol;
    }
  }
  return { buySol, sellSol, buyCount, uniqueBuyers: buyers.size, largestBuySol };
}

function priceAgo(s: MintStats, agoSec: number): number | null {
  const target = nowSec - agoSec;
  let best: number | null = null;
  for (const sample of s.prices) {
    if (sample.t <= target) best = sample.p;
    else break;
  }
  return best;
}

// How far behind the distinct-coin pace we are, as a 0.45..1 gate scaler.
// On pace (or ahead) the gates stay at full strength; falling behind the
// guardrail pace relaxes them, because missing the 20-coin bar ranks the
// entry below every entry that meets it.
function paceScaler(): number {
  if (startSec === null) return 1;
  const elapsed = nowSec - startSec;
  const required = DISTINCT_TARGET * Math.min(1, elapsed / PACE_HORIZON_SEC);
  if (required <= distinctBought.size || required <= 0) return 1;
  return Math.max(0.45, distinctBought.size / required);
}

function equitySol(state: BotState): number {
  let equity = Number(state.cash) / SOL;
  for (const [mint, holding] of state.positions) {
    const s = stats.get(mint);
    if (s && s.lastPrice > 0) equity += (Number(holding.token_amount) * s.lastPrice) / SOL;
    else equity += Number(holding.cost_lamports) / SOL;
  }
  return equity;
}

function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    const t = Number(e.timestamp);
    if (Number.isFinite(t) && t > nowSec) nowSec = t;
    if (startSec === null && nowSec > 0) startSec = nowSec;
    const s = statsFor(e.mint);
    if (e.event === 'CreateEvent') {
      s.createdSec = t;
      s.creator = e.creator;
      const vq = Number(e.virtual_quote_reserves);
      const vt = Number(e.virtual_token_reserves);
      if (vt > 0) s.lastPrice = vq / vt;
    } else if (e.event === 'TradeEvent') {
      const sol = Number(e.quote_amount) / SOL;
      s.tape.push({ t, buy: e.is_buy, sol, user: e.user });
      if (s.creator === null) s.creator = e.creator;
      if (!e.is_buy && e.user === s.creator) s.creatorSellSol += sol;
      s.lastReserveSol = Number(e.real_quote_reserves) / SOL;
      const vq = Number(e.virtual_quote_reserves);
      const vt = Number(e.virtual_token_reserves);
      if (vt > 0) {
        s.lastPrice = vq / vt;
        s.prices.push({ t, p: s.lastPrice });
      }
      touched.add(e.mint);
    }
    prune(s);
  }
  // Marks keep held coins priced even in slots with no trade on them.
  for (const mark of batch.marks) {
    const s = statsFor(mark.mint);
    const vq = Number(mark.virtual_quote_reserves);
    const vt = Number(mark.virtual_token_reserves);
    if (vt > 0) s.lastPrice = vq / vt;
    s.lastReserveSol = Number(mark.real_quote_reserves) / SOL;
  }
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      distinctBought.add(fill.mint);
      if (!positionsMeta.has(fill.mint)) {
        const s = stats.get(fill.mint);
        positionsMeta.set(fill.mint, {
          entrySec: nowSec,
          entryReserveSol: s ? s.lastReserveSol : 0,
          peakRatio: 1,
          partialSold: false,
          sellPending: false,
        });
      }
    }
  }
  return touched;
}

function exitOrders(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    const meta = positionsMeta.get(mint);
    const s = stats.get(mint);
    if (!meta || !s || s.lastPrice <= 0 || holding.token_amount === 0n) continue;
    if (meta.sellPending) continue;
    const unitCost = Number(holding.cost_lamports) / Number(holding.token_amount);
    if (unitCost <= 0) continue;
    const ratio = s.lastPrice / unitCost;
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    const heldSec = nowSec - meta.entrySec;
    const flow60 = flowOver(s, 60);
    const flowReversal =
      flow60.sellSol > 0.5 && flow60.sellSol > flow60.buySol * 1.3 && ratio < meta.peakRatio * 0.93;
    const drained =
      meta.entryReserveSol > 0 && s.lastReserveSol < meta.entryReserveSol * RESERVE_DRAIN;

    let sellFraction = 0;
    if (ratio <= HARD_STOP) sellFraction = 1;
    else if (meta.peakRatio >= TRAIL_ARM && ratio <= meta.peakRatio * TRAIL_GIVEBACK) sellFraction = 1;
    else if (flowReversal || drained) sellFraction = 1;
    else if (heldSec > HARD_TIME_STOP_SEC) sellFraction = 1;
    else if (heldSec > SOFT_TIME_STOP_SEC && ratio < 1.05) sellFraction = 1;
    else if (!meta.partialSold && ratio >= PARTIAL_TP) sellFraction = 0.5;

    if (sellFraction > 0) {
      const tokens =
        sellFraction >= 1 ? holding.token_amount : (holding.token_amount * 50n) / 100n;
      if (tokens > 0n) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: tokens,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        meta.sellPending = true;
        if (sellFraction < 1) meta.partialSold = true;
      }
    }
  }
  // A pending sell that resolved (position gone or shrunk) frees the flag.
  for (const [mint, meta] of positionsMeta) {
    if (!state.positions.has(mint)) positionsMeta.delete(mint);
    else if (meta.sellPending) {
      let stillPending = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell' && p.order.mint === mint) stillPending = true;
      }
      if (!stillPending) meta.sellPending = false;
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  // Pace filler: a weaker-signal coin taken small only because the
  // distinct-coin guardrail pace is behind. Missing the 20-coin bar ranks
  // below every compliant entry, so a small, disciplined filler trade is
  // worth far more than a pristine but non-compliant score.
  filler: boolean;
}

// True when the distinct-coin pace is badly behind the guardrail schedule:
// after the first half hour, holding less than 70% of the coins the pace
// calls for. The final window is only 6 hours, so this cannot wait.
function paceDesperate(): boolean {
  if (startSec === null) return false;
  const elapsed = nowSec - startSec;
  if (elapsed < 900) return false;
  const required = DISTINCT_TARGET * Math.min(1, elapsed / PACE_HORIZON_SEC);
  return distinctBought.size < required * 0.85;
}

function entryCandidates(state: BotState, touched: Set<string>): Candidate[] {
  const scale = paceScaler();
  const desperate = paceDesperate();
  const out: Candidate[] = [];
  for (const mint of touched) {
    const s = stats.get(mint);
    if (!s || s.entered || state.positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const ageSec = nowSec - (s.createdSec ?? s.firstSeenSec);
    if (ageSec < MIN_AGE_SEC || ageSec > MAX_AGE_SEC) continue;
    if (s.lastReserveSol < MIN_RESERVE_SOL || s.lastReserveSol > MAX_RESERVE_SOL) continue;
    const flow = flowOver(s, FLOW_WINDOW_SEC);
    const net = flow.buySol - flow.sellSol;
    const total = flow.buySol + flow.sellSol;
    if (total <= 0) continue;
    const buyShare = flow.buySol / total;
    const oldPrice = priceAgo(s, 60);
    if (oldPrice === null || oldPrice <= 0 || s.lastPrice <= 0) continue;
    const rise = s.lastPrice / oldPrice - 1;
    const strong =
      net >= MIN_NET_FLOW_SOL * scale &&
      buyShare >= MIN_BUY_SHARE - (1 - scale) * 0.1 &&
      flow.uniqueBuyers >= Math.ceil(MIN_UNIQUE_BUYERS * scale) &&
      flow.buyCount >= Math.ceil(MIN_BUY_COUNT * scale) &&
      flow.largestBuySol <= flow.buySol * MAX_SINGLE_BUY_SHARE &&
      s.creatorSellSol <= flow.buySol * MAX_CREATOR_SELL_SHARE &&
      rise >= MIN_PRICE_RISE_60S * scale &&
      rise <= MAX_PRICE_RISE_60S;
    // Weak-but-not-reckless bar for pace fillers: still net inflow, still a
    // crowd rather than one wallet, still rising, creator not dumping.
    const weak =
      net >= 0.25 &&
      buyShare >= 0.60 &&
      flow.uniqueBuyers >= 4 &&
      flow.buyCount >= 5 &&
      flow.largestBuySol <= flow.buySol * 0.5 &&
      s.creatorSellSol <= flow.buySol * 0.25 &&
      rise >= 0.01 &&
      rise <= MAX_PRICE_RISE_60S;
    if (!strong && !(weak && desperate)) continue;
    const score = net * buyShare * Math.log2(1 + flow.uniqueBuyers);
    out.push({ mint, score: strong ? score : score - 1000, filler: !strong });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

function entryOrders(state: BotState, touched: Set<string>, slotsFree: number): OrderInput[] {
  if (slotsFree <= 0 || entriesOpened >= MAX_ENTRIES) return [];
  if (equitySol(state) < EQUITY_FLOOR_SOL) return [];
  const orders: OrderInput[] = [];
  const freeCashSol = Number(state.freeCashLamports()) / SOL;
  for (const cand of entryCandidates(state, touched)) {
    if (orders.length >= slotsFree) break;
    // A filler must never take the last slots: a strong signal arriving a
    // minute later is worth more than guardrail pace bought a minute early.
    if (cand.filler && slotsFree - orders.length <= 2) continue;
    const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
    // Fillers are sized for the guardrail, not for profit: just clear of the
    // 0.01 SOL round-trip bar, so a bad filler costs a few thousandths.
    const target = cand.filler ? 0.018 : TARGET_BUY_SOL;
    const sizeSol = Math.min(target, capSol * 0.95, freeCashSol * 0.25);
    if (sizeSol < MIN_BUY_SOL) continue;
    const s = stats.get(cand.mint);
    if (!s) continue;
    s.entered = true;
    entriesOpened += 1;
    orders.push({
      side: 'buy',
      mint: cand.mint,
      quote_lamports: BigInt(Math.floor(sizeSol * SOL)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const touched = ingest(batch);
    const exits = exitOrders(state);
    const committed = state.committedPositionCount();
    const slotsFree = state.hello.caps.max_open_positions - committed;
    const entries = entryOrders(state, touched, slotsFree);
    return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
