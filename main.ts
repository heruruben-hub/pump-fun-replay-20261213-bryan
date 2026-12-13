// Selective survivor-momentum bot for the pump.fun 6h paper replay.
//
// Wire protocol (agent-fun/replay/v2): the harness sends one hello line, then
// one batch per slot; for every batch we answer with a list of orders. The
// vendored shim owns that framing, so this file only decides orders.
//
// Idea, in one paragraph: most fresh pump.fun coins die within minutes, and
// the ones that go parabolic usually retrace before a 2-slot-latency fill can
// be sold. So we only buy coins that have already survived several minutes,
// carry a real SOL reserve deep enough for our size cap, are drifting up
// moderately over the last few minutes (not vertical), and show broad recent
// buy flow from many distinct wallets. Exits are mechanical: take-profit,
// stop-loss, a trailing stop once a trade has worked, and a time stop.
// A separate small "filler" sleeve keeps the pace of distinct round trips
// ahead of the 20-coin guardrail, and a risk brake stops new main trades
// once estimated PnL is comfortably positive or clearly negative.
//
// Determinism: no clock, no randomness, no environment. Time comes from the
// timestamps inside batch events; every tie is broken by mint address.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const WINDOW_SEC = 6 * 3600; // final window length; dev may run longer
const NO_NEW_MAIN_AFTER = WINDOW_SEC - 1800;
const FLATTEN_AFTER = WINDOW_SEC - 600;
const ROUND_TRIP_TARGET = 24; // guardrail is 20; keep a buffer for rejects
const PACE_HORIZON_SEC = 3 * 3600; // aim to finish round trips by here

interface Sample {
  t: number;
  price: number; // lamports per token unit (virtual quote / virtual token)
}

interface Coin {
  mint: string;
  firstT: number;
  lastT: number;
  trades: number;
  samples: Sample[];
  buyFlow: number; // decayed SOL bought, ~3 minute half-life-ish
  sellFlow: number; // decayed SOL sold
  flowT: number; // timestamp the flows were last decayed to
  buyers: Map<string, number>; // wallet -> last buy timestamp (recent only)
  lastExitT: number; // last time we sold this mint (-inf if never)
}

interface Held {
  kind: 'main' | 'filler';
  entryT: number;
  peakRatio: number; // best value/cost seen since entry
}

const coins = new Map<string, Coin>();
const heldInfo = new Map<string, Held>();
const boughtEnough = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const roundTripped = new Set<string>(); // boughtEnough mints we have since sold
let t0: number | null = null; // timestamp of the first event seen
let nowT = 0; // seconds since t0, from event timestamps
let lastBuyT = -1e9;
let lastScanT = -1e9;
let buysThisRun = 0;

function decay(coin: Coin, t: number): void {
  const dt = t - coin.flowT;
  if (dt <= 0) return;
  const k = Math.exp(-dt / 170);
  coin.buyFlow *= k;
  coin.sellFlow *= k;
  coin.flowT = t;
}

function coinFor(mint: string, t: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      firstT: t,
      lastT: t,
      trades: 0,
      samples: [],
      buyFlow: 0,
      sellFlow: 0,
      flowT: t,
      buyers: new Map(),
      lastExitT: -1e9,
    };
    coins.set(mint, c);
  }
  return c;
}

// Fold one batch's events into our per-coin statistics. The shim has already
// updated reserves/positions in state; here we only learn flow and history.
function ingest(batch: Batch): void {
  for (const e of batch.events) {
    const rawT = Number((e as { timestamp?: string }).timestamp ?? NaN);
    if (!Number.isFinite(rawT)) continue;
    if (t0 === null) t0 = rawT;
    const t = rawT - t0;
    if (t > nowT) nowT = t;
    if (e.event === 'CreateEvent') {
      coinFor(e.mint, t);
    } else if (e.event === 'TradeEvent') {
      const c = coinFor(e.mint, t);
      decay(c, t);
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy) {
        c.buyFlow += sol;
        c.buyers.set(e.user, t);
      } else {
        c.sellFlow += sol;
      }
      c.trades += 1;
      c.lastT = t;
      const vt = Number(BigInt(e.virtual_token_reserves));
      const vq = Number(BigInt(e.virtual_quote_reserves));
      if (vt > 0 && vq > 0) {
        const last = c.samples[c.samples.length - 1];
        if (!last || t - last.t >= 8) {
          c.samples.push({ t, price: vq / vt });
          if (c.samples.length > 90) c.samples.splice(0, c.samples.length - 90);
        }
      }
      // Prune stale buyers occasionally so the map stays small.
      if (c.buyers.size > 220) {
        for (const [u, ut] of c.buyers) if (t - ut > 420) c.buyers.delete(u);
      }
    }
  }
  // Fills tell us which round trips are real (filled, not merely ordered).
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
      boughtEnough.add(f.mint);
    }
    if (f.side === 'sell' && boughtEnough.has(f.mint)) {
      roundTripped.add(f.mint);
      const c = coins.get(f.mint);
      if (c) c.lastExitT = nowT;
      heldInfo.delete(f.mint);
    }
  }
}

function priceNow(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  if (!curve) return null;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (vt <= 0 || vq <= 0) return null;
  return vq / vt;
}

// Return over roughly `lookback` seconds from sampled prices; null if the
// coin has not been observed long enough to judge.
function retOver(c: Coin, lookback: number): number | null {
  const s = c.samples;
  if (s.length < 2) return null;
  const latest = s[s.length - 1];
  let base: Sample | null = null;
  for (let i = s.length - 1; i >= 0; i--) {
    if (latest.t - s[i].t >= lookback) {
      base = s[i];
      break;
    }
  }
  if (!base || base.price <= 0) return null;
  return latest.price / base.price - 1;
}

function recentBuyers(c: Coin): number {
  let n = 0;
  for (const ut of c.buyers.values()) if (nowT - ut <= 360) n++;
  return n;
}

// Estimated mark-to-market PnL in SOL: cash plus positions at curve price,
// minus the 10 SOL starting capital (read from hello, not assumed).
function estimatedPnlSol(state: BotState): number {
  let equity = Number(state.cash) / SOL;
  for (const [mint, pos] of state.positions) {
    const p = priceNow(state, mint);
    if (p !== null) equity += (Number(pos.token_amount) * p) / SOL;
    else equity += Number(pos.cost_lamports) / SOL;
  }
  return equity - Number(BigInt(state.hello.capital.lamports)) / SOL;
}

function pendingMints(state: BotState, side: 'buy' | 'sell'): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === side) out.add(p.order.mint);
  return out;
}

// Decide exits first: freeing a slot matters more than opening a new trade.
function exitOrders(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  const selling = pendingMints(state, 'sell');
  const flatten = nowT >= FLATTEN_AFTER;
  for (const [mint, pos] of state.positions) {
    if (selling.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve?.complete) continue; // harness closes these itself
    const info = heldInfo.get(mint) ?? { kind: 'main' as const, entryT: nowT, peakRatio: 1 };
    heldInfo.set(mint, info);
    const p = priceNow(state, mint);
    const cost = Number(pos.cost_lamports) / SOL;
    const value = p !== null ? (Number(pos.token_amount) * p) / SOL : cost;
    const ratio = cost > 0 ? value / cost : 1;
    if (ratio > info.peakRatio) info.peakRatio = ratio;
    const age = nowT - info.entryT;
    const coin = coins.get(mint);
    const stale = coin ? nowT - coin.lastT > 240 : false;

    let sell = false;
    if (flatten) sell = true;
    else if (info.kind === 'filler') {
      // Filler exists to bank a round trip, not to ride: leave quickly.
      if (ratio >= 1.05 || ratio <= 0.94 || age >= 240 || stale) sell = true;
    } else {
      if (ratio >= 1.2) sell = true; // take profit
      else if (ratio <= 0.88) sell = true; // stop loss
      else if (info.peakRatio >= 1.1 && ratio <= info.peakRatio * 0.93) sell = true; // trailing
      else if (age >= 1200 && ratio < 1.04) sell = true; // time stop, not working
      else if (age >= 2400) sell = true; // hard time stop
      else if (stale && age >= 180) sell = true; // flow died
    }
    if (sell) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: flatten ? 3000 : 1200,
      });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  reserveSol: number;
}

function mainCandidates(state: BotState): Candidate[] {
  const out: Candidate[] = [];
  const buying = pendingMints(state, 'buy');
  for (const c of coins.values()) {
    if (state.positions.has(c.mint) || buying.has(c.mint)) continue;
    const curve = state.curves.get(c.mint);
    if (!curve || curve.complete) continue;
    const reserveSol = Number(curve.real_quote_reserves) / SOL;
    if (reserveSol < 10) continue; // need depth for a ~0.1 SOL order under the 1% cap
    if (nowT - c.firstT < 300) continue; // must have survived a few minutes
    if (nowT - c.lastT > 25) continue; // still actively traded
    if (c.trades < 35) continue;
    if (nowT - c.lastExitT < 2700) continue; // cooldown after our own exit
    decay(c, nowT);
    const flow = c.buyFlow + c.sellFlow;
    if (flow < 0.9) continue;
    const buyShare = c.buyFlow / flow;
    if (buyShare < 0.6) continue;
    const buyers = recentBuyers(c);
    if (buyers < 6) continue;
    const r180 = retOver(c, 180);
    const r60 = retOver(c, 60);
    if (r180 === null || r60 === null) continue;
    if (r180 < 0.02 || r180 > 0.42) continue; // moderate drift, not parabolic
    if (r60 < -0.02 || r60 > 0.2) continue; // not rolling over, not vertical
    // Prefer fresh mints until the round-trip guardrail is safely banked.
    const freshBonus = roundTripped.has(c.mint) ? 0 : 0.15;
    const score =
      Math.min(r180, 0.3) * 2 +
      (buyShare - 0.6) * 1.2 +
      Math.min(buyers, 30) / 100 +
      Math.min(reserveSol, 60) / 400 +
      freshBonus;
    out.push({ mint: c.mint, score, reserveSol });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

function fillerCandidates(state: BotState, loose: boolean): Candidate[] {
  const out: Candidate[] = [];
  const buying = pendingMints(state, 'buy');
  for (const c of coins.values()) {
    if (state.positions.has(c.mint) || buying.has(c.mint)) continue;
    if (roundTripped.has(c.mint) || boughtEnough.has(c.mint)) continue;
    const curve = state.curves.get(c.mint);
    if (!curve || curve.complete) continue;
    const reserveSol = Number(curve.real_quote_reserves) / SOL;
    if (reserveSol < (loose ? 3 : 6)) continue;
    if (nowT - c.firstT < (loose ? 90 : 240)) continue;
    if (nowT - c.lastT > 30) continue;
    if (c.trades < (loose ? 12 : 25)) continue;
    decay(c, nowT);
    const flow = c.buyFlow + c.sellFlow;
    if (flow < (loose ? 0.25 : 0.6)) continue;
    const buyShare = c.buyFlow / flow;
    if (buyShare < (loose ? 0.42 : 0.55)) continue;
    const r180 = retOver(c, 180);
    if (r180 !== null && (r180 < (loose ? -0.15 : -0.05) || r180 > (loose ? 0.5 : 0.35))) continue;
    const score = buyShare + Math.min(reserveSol, 50) / 100 + (r180 ?? 0);
    out.push({ mint: c.mint, score, reserveSol });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

// Distinct round trips banked or in hand (held mints that already bought
// enough will count once sold, which our exits guarantee before flatten).
function roundTripProgress(state: BotState): number {
  let n = roundTripped.size;
  for (const mint of state.positions.keys()) {
    if (boughtEnough.has(mint) && !roundTripped.has(mint)) n++;
  }
  return n;
}

function buyOrder(state: BotState, mint: string, wantSol: number): OrderInput | null {
  const cap = state.maxBuyLamports(mint);
  if (cap <= 0n) return null;
  let lamports = BigInt(Math.floor(wantSol * SOL));
  const capSafe = (cap * 92n) / 100n;
  if (lamports > capSafe) lamports = capSafe;
  if (lamports < 12_000_000n) return null; // stay above the 0.01 SOL round-trip floor
  const free = state.freeCashLamports();
  if (lamports + state.txFeeLamports() > free) return null;
  return { side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: 700 };
}

function decide(state: BotState, batch: Batch): OrderInput[] {
  ingest(batch);
  const orders = exitOrders(state);
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const slotsFree =
    state.hello.caps.max_open_positions - state.committedPositionCount();
  if (slotsFree <= 0 || orders.length >= maxOrders) return orders.slice(0, maxOrders);
  if (nowT >= FLATTEN_AFTER) return orders.slice(0, maxOrders);
  // One new buy per ~20 seconds at most: latency is 2 slots and flow signals
  // need a moment to prove they are not a single wallet's burst.
  if (nowT - lastBuyT < 20 && buysThisRun > 0) return orders.slice(0, maxOrders);
  // Entry scans walk every known coin; a few seconds between scans loses
  // nothing (signals are minutes-scale) and keeps long replays fast.
  if (nowT - lastScanT < 5) return orders.slice(0, maxOrders);
  lastScanT = nowT;

  const pnl = estimatedPnlSol(state);
  const progress = roundTripProgress(state);
  const paceWanted = Math.min(
    ROUND_TRIP_TARGET,
    (ROUND_TRIP_TARGET * nowT) / PACE_HORIZON_SEC,
  );
  const behindPace = progress < paceWanted - 0.5;
  const fillerUrgent = progress < 20 && nowT > WINDOW_SEC - 5400;

  // Filler first when behind pace, otherwise main momentum trades.
  if ((behindPace || fillerUrgent) && progress < ROUND_TRIP_TARGET) {
    const loose =
      fillerUrgent || progress < paceWanted - 1.5 || (nowT > 4 * 3600 && progress < ROUND_TRIP_TARGET);
    for (const cand of fillerCandidates(state, loose)) {
      const order = buyOrder(state, cand.mint, 0.02);
      if (!order) continue;
      orders.push(order);
      heldInfo.set(cand.mint, { kind: 'filler', entryT: nowT, peakRatio: 1 });
      lastBuyT = nowT;
      buysThisRun++;
      return orders.slice(0, maxOrders);
    }
    // No filler candidate this batch: fall through to a main trade, which
    // also counts toward the guardrail.
  }

  const brakeOn = pnl > 0.4 || pnl < -0.5;
  if (!brakeOn && nowT < NO_NEW_MAIN_AFTER) {
    for (const cand of mainCandidates(state)) {
      const size = Math.min(0.12, 0.07 + cand.score * 0.05);
      const order = buyOrder(state, cand.mint, size);
      if (!order) continue;
      orders.push(order);
      heldInfo.set(cand.mint, { kind: 'main', entryT: nowT, peakRatio: 1 });
      lastBuyT = nowT;
      buysThisRun++;
      return orders.slice(0, maxOrders);
    }
  }
  return orders.slice(0, maxOrders);
}

await runBot({
  onHello(state) {
    // hello carries caps/fees/capital; nothing to precompute beyond noting
    // that orders are decided per batch from here on.
    void state;
  },
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
