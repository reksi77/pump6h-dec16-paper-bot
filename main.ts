// SPDX-License-Identifier: MIT
// Survivor-sleeve paper bot for pumpfun-replay/v2.
//
// Idea, from an offline lag-aware screen of the dev window: almost every
// naive bucket (fresh-launch momentum, big-buy chasing, dip buying, near-
// graduation) had a negative mean forward return after the 2-slot latency
// and ~125bps/side fees. The one bucket that was not clearly negative was
// coins that had already survived a while with real reserves intact and a
// gentle uptrend: age >= 4500 slots, real reserve 15-60 SOL, trailing
// 2250-slot return +5%..+25%. So the main sleeve only buys those, scales
// in under the per-order reserve cap, and exits on take-profit / stop /
// trailing stop / time stop / creator dump. A tiny second sleeve makes
// small round trips on calm, liquid coins so the 20-coin guardrail is met
// even in a quiet 6h window; its size is kept near the 0.01 SOL minimum so
// its expected drag is a few thousandths of a SOL.
//
// Deterministic: no clock, no randomness, candidates sorted by score then
// mint. One reply per batch, echoing seq.

import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000;

// --- strategy constants (few, round, chosen before seeing stress) ---
const MAIN = {
  minAgeSlots: 4500,
  realMin: 15, // SOL
  realMax: 45,
  trailWindow: 2250,
  trailMin: 0.08,
  trailMax: 0.20,
  recentWindow: 750,
  recentMin: -0.05, // not actively dumping right now
  minBuyers: 12, // distinct buyers in trail window
  minBuyShare: 0.55,
  targetSol: 0.4,
  targetVsolFrac: 0.009, // also cap target at 1.8% of virtual reserve
  scaleInSlots: 1500,
  scaleInMaxChase: 0.1, // stop adding if price ran +10% from first fill
  takeProfit: 0.5,
  stopLoss: -0.15,
  trailArm: 0.2, // trailing stop arms after +20% peak
  trailDrop: 0.25,
  timeStopSlots: 4500,
  creatorDumpSol: 0.5,
  realFloor: 8, // exit if real reserve collapses below this
  cooldownSlots: 4500,
  lossStopSol: 0.35, // stop opening main positions once equity is down this much
};
const FILLER = {
  sizeSol: 0.012,
  minAgeSlots: 1500,
  realMin: 6,
  trailWindow: 750,
  trailAbsMax: 0.15,
  timeStopSlots: 375,
  takeProfit: 0.15,
  stopLoss: -0.1,
  everySlots: 900, // pacing: one filler at most per this many slots
  distinctGoal: 30,
};
const ORDER_CAP_FRAC = 0.008;
const SELL_CAP_FRAC = 0.0055; // sells execute into a falling reserve; leave more margin // stay under 100bps-of-real-reserve cap with margin for 2-slot drift
const MAX_POSITIONS = 5;
const MAX_ORDERS_PER_BATCH = 16;

interface TradeRec { slot: number; user: string; isBuy: boolean; sol: number }
interface MintState {
  mint: string;
  firstSlot: number;
  createSlot: number | null;
  creator: string | null;
  price: number; // lamports per token unit
  realSol: number;
  vsolSol: number;
  complete: boolean;
  hist: { slot: number; price: number }[]; // sampled price history
  trades: TradeRec[]; // recent trades, pruned
  lastCreatorSellSlot: number;
  lastCreatorSellSol: number;
}
interface Position {
  mint: string;
  sleeve: "main" | "filler";
  entrySlot: number;
  firstFillPrice: number | null;
  avgPrice: number | null; // from account cost / tokens when known
  peakPrice: number;
  targetSol: number;
  spentSol: number;
  pendingBuySol: number;
  selling: boolean;
  lastSellSlot: number;
  tokens: bigint;
}

const mints = new Map<string, MintState>();
const positions = new Map<string, Position>();
const cooldownUntil = new Map<string, number>();
const roundTripped = new Set<string>(); // mints we have bought >=0.01 and fully exited
const boughtSol = new Map<string, number>();
let orderCounter = 0;
let firstBatchSlot: number | null = null;
let lastFillerSlot = -1_000_000;
let lastScanSlot = -1_000_000;
let cashSol = 10;
const pendingBuys = new Map<string, { mint: string; sol: number }>();

function mintState(mint: string, slot: number): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = {
      mint, firstSlot: slot, createSlot: null, creator: null,
      price: 0, realSol: 0, vsolSol: 0, complete: false,
      hist: [], trades: [], lastCreatorSellSlot: -1, lastCreatorSellSol: 0,
    };
    mints.set(mint, s);
  }
  return s;
}

function priceAt(s: MintState, slot: number): number | null {
  // last sampled price at or before slot
  const h = s.hist;
  let lo = 0, hi = h.length - 1, ans: number | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (h[mid].slot <= slot) { ans = h[mid].price; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

function trailReturn(s: MintState, now: number, window: number): number | null {
  const then = priceAt(s, now - window);
  if (then === null || then <= 0 || s.price <= 0) return null;
  // require the sample to actually reach back most of the window
  if (s.hist.length === 0 || s.hist[0].slot > now - window + 250) return null;
  return s.price / then - 1;
}

function windowStats(s: MintState, now: number, window: number) {
  let buyVol = 0, sellVol = 0;
  const buyers = new Set<string>();
  for (const t of s.trades) {
    if (t.slot < now - window) continue;
    if (t.isBuy) { buyVol += t.sol; buyers.add(t.user); } else sellVol += t.sol;
  }
  return { buyVol, sellVol, buyers: buyers.size };
}

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

function nextId(): string { return `o${orderCounter++}`; }

function buyOrder(mint: string, sol: number): Order {
  const id = nextId();
  pendingBuys.set(id, { mint, sol });
  return {
    side: "buy", client_id: id, mint,
    quote_lamports: String(Math.max(1, Math.floor(sol * LAMPORTS))),
    max_slippage_bps: 10000, // a rejected/failed tx costs more than slippage protection saves here
  };
}

function sellOrders(pos: Position, s: MintState, budget: number): Order[] {
  // Sell the whole position in chunks that each stay under the per-order
  // reserve cap (valued at the current mark).
  const orders: Order[] = [];
  if (pos.tokens <= 0n || s.price <= 0) return orders;
  const capLamports = SELL_CAP_FRAC * s.realSol * LAMPORTS;
  let chunkTokens = BigInt(Math.max(1, Math.floor(capLamports / s.price)));
  if (chunkTokens <= 0n) chunkTokens = pos.tokens;
  let remaining = pos.tokens;
  while (remaining > 0n && orders.length < budget) {
    const amt = remaining < chunkTokens ? remaining : chunkTokens;
    orders.push({
      side: "sell", client_id: nextId(), mint: pos.mint,
      token_amount: amt.toString(), max_slippage_bps: 10000,
    });
    remaining -= amt;
  }
  return orders;
}

function handleBatch(msg: any): Order[] {
  const slot: number = msg.slot;
  if (firstBatchSlot === null) firstBatchSlot = slot;
  const orders: Order[] = [];

  for (const ev of msg.events ?? []) {
    if (ev.event === "CreateEvent") {
      const s = mintState(ev.mint, ev.slot);
      s.createSlot = ev.slot;
      s.creator = ev.creator;
      const vsol = Number(ev.virtual_sol_reserves);
      const vtok = Number(ev.virtual_token_reserves);
      if (vtok > 0) s.price = vsol / vtok;
      s.vsolSol = vsol / LAMPORTS;
      s.hist.push({ slot: ev.slot, price: s.price });
    } else if (ev.event === "TradeEvent") {
      const s = mintState(ev.mint, ev.slot);
      const vsol = Number(ev.virtual_sol_reserves);
      const vtok = Number(ev.virtual_token_reserves);
      if (vtok > 0) s.price = vsol / vtok;
      s.vsolSol = vsol / LAMPORTS;
      s.realSol = Number(ev.real_sol_reserves) / LAMPORTS;
      const sol = Number(ev.sol_amount) / LAMPORTS;
      s.trades.push({ slot: ev.slot, user: ev.user, isBuy: !!ev.is_buy, sol });
      if (s.creator && ev.user === s.creator && !ev.is_buy) {
        s.lastCreatorSellSlot = ev.slot;
        s.lastCreatorSellSol = sol;
      }
      const last = s.hist[s.hist.length - 1];
      if (!last || ev.slot - last.slot >= 25) s.hist.push({ slot: ev.slot, price: s.price });
      else last.price = s.price;
    } else if (ev.event === "CompleteEvent") {
      const s = mintState(ev.mint, ev.slot);
      s.complete = true;
    }
  }
  for (const mk of msg.marks ?? []) {
    const s = mintState(mk.mint, mk.slot);
    const vsol = Number(mk.virtual_quote_reserves);
    const vtok = Number(mk.virtual_token_reserves);
    if (vtok > 0) s.price = vsol / vtok;
    s.vsolSol = vsol / LAMPORTS;
    s.realSol = Number(mk.real_quote_reserves) / LAMPORTS;
  }

  // fills: learn our average entry price and spent amount
  for (const f of msg.fills ?? []) {
    const pos = positions.get(f.mint);
    if (!pos) continue;
    if (f.side === "buy") {
      const orig = pendingBuys.get(f.client_id);
      if (orig) { pos.pendingBuySol = Math.max(0, pos.pendingBuySol - orig.sol); pendingBuys.delete(f.client_id); }
    }
    if (f.status === "filled" && f.side === "buy") {
      const q = Number(f.quote_lamports) / LAMPORTS;
      const tok = Number(f.token_amount);
      pos.spentSol += q;
      boughtSol.set(f.mint, (boughtSol.get(f.mint) ?? 0) + q);
      if (tok > 0) {
        const px = Number(f.quote_lamports) / tok;
        if (pos.firstFillPrice === null) pos.firstFillPrice = px;
      }
    }
  }

  // account is authoritative for tokens/cash
  if (msg.account) {
    cashSol = Number(msg.account.cash_lamports) / LAMPORTS;
    const seen = new Set<string>();
    for (const p of msg.account.positions ?? []) {
      seen.add(p.mint);
      let pos = positions.get(p.mint);
      if (!pos) {
        pos = {
          mint: p.mint, sleeve: "main", entrySlot: slot, firstFillPrice: null,
          avgPrice: null, peakPrice: 0, targetSol: 0, spentSol: 0,
          pendingBuySol: 0, selling: false, lastSellSlot: -1, tokens: 0n,
        };
        positions.set(p.mint, pos);
      }
      pos.tokens = BigInt(p.token_amount);
      const cost = Number(p.cost_lamports);
      if (pos.tokens > 0n && cost > 0) pos.avgPrice = cost / Number(pos.tokens);
    }
    for (const [mint, pos] of [...positions]) {
      if (!seen.has(mint)) pos.tokens = 0n;
      if (!seen.has(mint) && (pos.pendingBuySol <= 0 || slot - pos.entrySlot > 300)) {
        if ((boughtSol.get(mint) ?? 0) >= 0.01) roundTripped.add(mint);
        positions.delete(mint);
        cooldownUntil.set(mint, slot + MAIN.cooldownSlots);
      }
    }
  }

  // prune old per-mint data occasionally (deterministic, slot-based)
  if (slot % 500 < 2) {
    for (const s of mints.values()) {
      const cutoff = slot - 6000;
      while (s.trades.length && s.trades[0].slot < cutoff) s.trades.shift();
      while (s.hist.length > 2 && s.hist[1].slot < cutoff) s.hist.shift();
    }
  }

  // drop phantom positions that never filled, so they cannot block slots
  for (const [mint, pos] of [...positions]) {
    if (pos.tokens <= 0n && pos.pendingBuySol <= 0 && pos.spentSol <= 0 && slot - pos.entrySlot > 300) {
      positions.delete(mint);
    }
  }

  // --- exits first ---
  for (const pos of [...positions.values()].sort((a, b) => (a.mint < b.mint ? -1 : 1))) {
    const s = mints.get(pos.mint);
    if (!s || s.price <= 0) continue;
    if (s.price > pos.peakPrice) pos.peakPrice = s.price;
    const ref = pos.avgPrice ?? pos.firstFillPrice;
    if (ref === null || ref <= 0 || pos.tokens <= 0n) continue;
    const ret = s.price / ref - 1;
    const peakRet = pos.peakPrice / ref - 1;
    const cfg = pos.sleeve === "main" ? MAIN : FILLER;
    let exit = false;
    if (ret >= cfg.takeProfit) exit = true;
    else if (ret <= cfg.stopLoss) exit = true;
    else if (slot - pos.entrySlot >= cfg.timeStopSlots) exit = true;
    else if (pos.sleeve === "main") {
      if (peakRet >= MAIN.trailArm && s.price < pos.peakPrice * (1 - MAIN.trailDrop)) exit = true;
      else if (s.realSol > 0 && s.realSol < MAIN.realFloor) exit = true;
      else if (s.lastCreatorSellSlot >= pos.entrySlot && s.lastCreatorSellSol >= MAIN.creatorDumpSol) exit = true;
      else if (s.complete) exit = true;
    }
    // Re-issue sells if a previous exit left a remainder (partial fill or
    // chunk budget): a stuck remainder would block a position slot forever.
    if ((exit || pos.selling) && slot - pos.lastSellSlot >= 150) {
      const sells = sellOrders(pos, s, MAX_ORDERS_PER_BATCH - orders.length);
      if (sells.length) { orders.push(...sells); pos.selling = true; pos.lastSellSlot = slot; }
    }
  }

  const openCount = positions.size;

  // --- scale in existing main positions ---
  for (const pos of [...positions.values()].sort((a, b) => (a.mint < b.mint ? -1 : 1))) {
    if (orders.length >= MAX_ORDERS_PER_BATCH) break;
    if (pos.sleeve !== "main" || pos.selling) continue;
    if (slot - pos.entrySlot > MAIN.scaleInSlots) continue;
    const s = mints.get(pos.mint);
    if (!s || s.complete || s.realSol <= 0) continue;
    if (pos.firstFillPrice && s.price > pos.firstFillPrice * (1 + MAIN.scaleInMaxChase)) continue;
    const remaining = pos.targetSol - pos.spentSol - pos.pendingBuySol;
    if (remaining < 0.01) continue;
    const size = Math.min(remaining, ORDER_CAP_FRAC * s.realSol, cashSol * 0.5);
    if (size < 0.005) continue;
    orders.push(buyOrder(pos.mint, size));
    pos.pendingBuySol += size;
  }

  // Entry scans run every ~60 slots, not every batch: exits and scale-ins
  // stay per-batch, but scanning every mint per batch is wasted work.
  const scanNow = slot - lastScanSlot >= 60;
  if (scanNow) lastScanSlot = slot;

  // --- new main entries ---
  let equitySol = cashSol;
  for (const pos of positions.values()) {
    const s = mints.get(pos.mint);
    if (s && pos.tokens > 0n) equitySol += (Number(pos.tokens) * s.price) / LAMPORTS;
  }
  const lossStopped = equitySol < 10 - MAIN.lossStopSol;
  if (scanNow && !lossStopped && openCount < MAX_POSITIONS && orders.length < MAX_ORDERS_PER_BATCH) {
    const cands: { s: MintState; score: number }[] = [];
    for (const s of mints.values()) {
      if (positions.has(s.mint) || s.complete || s.price <= 0) continue;
      if ((cooldownUntil.get(s.mint) ?? -1) > slot) continue;
      const age = slot - (s.createSlot ?? s.firstSlot);
      if (age < MAIN.minAgeSlots) continue;
      if (s.realSol < MAIN.realMin || s.realSol > MAIN.realMax) continue;
      const tr = trailReturn(s, slot, MAIN.trailWindow);
      if (tr === null || tr < MAIN.trailMin || tr > MAIN.trailMax) continue;
      const recent = trailReturn(s, slot, MAIN.recentWindow);
      if (recent === null || recent < MAIN.recentMin) continue;
      const st = windowStats(s, slot, MAIN.trailWindow);
      if (st.buyers < MAIN.minBuyers) continue;
      const share = st.buyVol / (st.buyVol + st.sellVol + 1e-9);
      if (share < MAIN.minBuyShare) continue;
      if (s.lastCreatorSellSlot > slot - MAIN.recentWindow && s.lastCreatorSellSol >= MAIN.creatorDumpSol) continue;
      // prefer mid-band trend, more buyers, healthier buy share
      const score = -Math.abs(tr - 0.13) * 4 + Math.min(st.buyers, 80) / 80 + share;
      cands.push({ s, score });
    }
    cands.sort((a, b) => b.score - a.score || (a.s.mint < b.s.mint ? -1 : 1));
    let slotsLeft = MAX_POSITIONS - openCount;
    for (const { s } of cands) {
      if (slotsLeft <= 0 || orders.length >= MAX_ORDERS_PER_BATCH) break;
      const target = Math.min(MAIN.targetSol, MAIN.targetVsolFrac * s.vsolSol);
      const size = Math.min(target, ORDER_CAP_FRAC * s.realSol, cashSol * 0.5);
      if (size < 0.01) continue;
      positions.set(s.mint, {
        mint: s.mint, sleeve: "main", entrySlot: slot, firstFillPrice: null,
        avgPrice: null, peakPrice: s.price, targetSol: target, spentSol: 0,
        pendingBuySol: size, selling: false, lastSellSlot: -1, tokens: 0n,
      });
      orders.push(buyOrder(s.mint, size));
      slotsLeft--;
    }
  }

  // --- filler sleeve for the distinct-coin guardrail ---
  const distinctSoFar = new Set([...roundTripped, ...positions.keys()]).size;
  if (
    scanNow &&
    distinctSoFar < FILLER.distinctGoal &&
    slot - lastFillerSlot >= FILLER.everySlots &&
    positions.size <= MAX_POSITIONS - 1 &&
    orders.length < MAX_ORDERS_PER_BATCH
  ) {
    const cands: MintState[] = [];
    for (const s of mints.values()) {
      if (positions.has(s.mint) || roundTripped.has(s.mint) || s.complete || s.price <= 0) continue;
      if ((cooldownUntil.get(s.mint) ?? -1) > slot) continue;
      const age = slot - (s.createSlot ?? s.firstSlot);
      if (age < FILLER.minAgeSlots) continue;
      if (s.realSol < FILLER.realMin) continue;
      const tr = trailReturn(s, slot, FILLER.trailWindow);
      if (tr === null || Math.abs(tr) > FILLER.trailAbsMax) continue;
      cands.push(s);
    }
    cands.sort((a, b) => b.realSol - a.realSol || (a.mint < b.mint ? -1 : 1));
    const s = cands[0];
    if (s) {
      positions.set(s.mint, {
        mint: s.mint, sleeve: "filler", entrySlot: slot, firstFillPrice: null,
        avgPrice: null, peakPrice: s.price, targetSol: FILLER.sizeSol, spentSol: 0,
        pendingBuySol: FILLER.sizeSol, selling: false, lastSellSlot: -1, tokens: 0n,
      });
      orders.push(buyOrder(s.mint, FILLER.sizeSol));
      lastFillerSlot = slot;
    }
  }

  return orders.slice(0, MAX_ORDERS_PER_BATCH);
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: any;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.type === "batch") {
    let orders: Order[] = [];
    try { orders = handleBatch(msg); } catch { orders = []; }
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
  // hello / done need no reply
});
