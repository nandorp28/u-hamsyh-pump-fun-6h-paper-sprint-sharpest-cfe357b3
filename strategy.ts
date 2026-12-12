// ClipRider: confirmation entries on fresh pump.fun curves, clipped exits,
// pace-aware relaxation so a 6-hour window still clears the 20-coin guardrail.
// Pure function of the batches: no clock, no environment, no randomness.
// Words the harness speaks: hello, batch, orders, slot.
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

export const CFG = {
  stakeSol: 0.065,
  probeSol: 0.0115,
  maxPositions: 5,
  maxExposureSol: 0.36,
  minAge: 3,
  maxAge: 12,
  minBuyers: 15,
  minTrades: 6,
  minUpPct: 40,
  maxUpPct: 400,
  minRealSol: 6,
  creatorMinSol: 0.3,
  creatorMaxSol: 6,
  maxSellShare: 0.35,
  stopPct: -7,
  trailArmPct: 18,
  trailPct: 10,
  takeProfitPct: 55,
  maxHoldSlots: 260,
  staleSlots: 28,
  bigSellSol: 0.8,
  targetCoins: 36,
  windowSec: 6 * 3600,
  noNewAfterSec: 5.45 * 3600,
  flattenAfterSec: 5.85 * 3600,
  buySlippageBps: 900,
  sellSlippageBps: 1500,
};

const LAMPORTS = 1_000_000_000;

interface Coin {
  mint: string;
  createdSlot: number;
  creator: string;
  createPrice: number;
  price: number;
  peakPrice: number;
  realSol: number;
  buyers: Set<string>;
  trades: number;
  buySol: number;
  sellSol: number;
  creatorBuySol: number;
  creatorSold: boolean;
  lastTradeSlot: number;
  lastBigSellSlot: number;
  complete: boolean;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  stakeSol: number;
  selling: boolean;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export class ClipRider {
  private coins = new Map<string, Coin>();
  private held = new Map<string, Held>();
  private attempted = new Set<string>();
  private roundTripped = new Set<string>();
  private firstTs: number | null = null;
  private lastTs = 0;
  private realizedSol = 0;
  private peakEquitySol = 10;

  private elapsedSec(): number {
    if (this.firstTs === null) return 0;
    return Math.max(0, this.lastTs - this.firstTs);
  }

  private noteTime(ts: string): void {
    const t = Number(ts);
    if (!Number.isFinite(t) || t <= 0) return;
    if (this.firstTs === null) this.firstTs = t;
    if (t > this.lastTs) this.lastTs = t;
  }

  private ingest(batch: Batch): void {
    for (const ev of batch.events) {
      this.noteTime(ev.timestamp);
      if (ev.event === 'CreateEvent') {
        const p = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
        this.coins.set(ev.mint, {
          mint: ev.mint,
          createdSlot: ev.slot,
          creator: ev.creator,
          createPrice: p,
          price: p,
          peakPrice: p,
          realSol: 0,
          buyers: new Set<string>(),
          trades: 0,
          buySol: 0,
          sellSol: 0,
          creatorBuySol: 0,
          creatorSold: false,
          lastTradeSlot: ev.slot,
          lastBigSellSlot: -1,
          complete: false,
        });
      } else if (ev.event === 'TradeEvent') {
        let coin = this.coins.get(ev.mint);
        if (!coin) {
          const p = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
          coin = {
            mint: ev.mint,
            createdSlot: ev.slot,
            creator: ev.creator,
            createPrice: p,
            price: p,
            peakPrice: p,
            realSol: 0,
            buyers: new Set<string>(),
            trades: 0,
            buySol: 0,
            sellSol: 0,
            creatorBuySol: 0,
            creatorSold: false,
            lastTradeSlot: ev.slot,
            lastBigSellSlot: -1,
            complete: false,
          };
          this.coins.set(ev.mint, coin);
        }
        const sol = Number(BigInt(ev.sol_amount)) / LAMPORTS;
        coin.trades += 1;
        coin.lastTradeSlot = ev.slot;
        coin.realSol = Number(BigInt(ev.real_quote_reserves)) / LAMPORTS;
        coin.price = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
        if (coin.price > coin.peakPrice) coin.peakPrice = coin.price;
        if (ev.is_buy) {
          coin.buySol += sol;
          coin.buyers.add(ev.user);
          if (ev.user === coin.creator) coin.creatorBuySol += sol;
        } else {
          coin.sellSol += sol;
          if (ev.user === coin.creator) coin.creatorSold = true;
          if (sol >= CFG.bigSellSol) coin.lastBigSellSlot = ev.slot;
        }
      } else if (ev.event === 'CompleteEvent') {
        const coin = this.coins.get(ev.mint);
        if (coin) coin.complete = true;
      }
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (fill.side === 'sell') {
          const h = this.held.get(fill.mint);
          if (h) h.selling = false;
        }
        continue;
      }
      const quoteSol = Number(BigInt(fill.quote_lamports)) / LAMPORTS;
      if (fill.side === 'buy') {
        const coin = this.coins.get(fill.mint);
        this.held.set(fill.mint, {
          entrySlot: batch.slot,
          entryPrice: coin ? coin.price : 0,
          peakPrice: coin ? coin.price : 0,
          stakeSol: quoteSol,
          selling: false,
        });
      } else {
        const h = this.held.get(fill.mint);
        if (h) this.realizedSol += quoteSol - h.stakeSol;
        this.held.delete(fill.mint);
        this.roundTripped.add(fill.mint);
      }
    }
  }

  private exitOrders(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const flatten = this.elapsedSec() >= CFG.flattenAfterSec;
    for (const [mint, holding] of state.positions) {
      const h = this.held.get(mint);
      if (!h || h.selling) continue;
      const coin = this.coins.get(mint);
      const price = coin ? coin.price : h.entryPrice;
      if (price > h.peakPrice) h.peakPrice = price;
      const entry = h.entryPrice > 0 ? h.entryPrice : price;
      const retPct = entry > 0 ? (price / entry - 1) * 100 : 0;
      const peakRetPct = entry > 0 ? (h.peakPrice / entry - 1) * 100 : 0;
      const heldSlots = batch.slot - h.entrySlot;
      let sell = flatten;
      if (retPct <= CFG.stopPct) sell = true;
      if (retPct >= CFG.takeProfitPct) sell = true;
      if (peakRetPct >= CFG.trailArmPct && price <= h.peakPrice * (1 - CFG.trailPct / 100)) sell = true;
      if (heldSlots >= CFG.maxHoldSlots) sell = true;
      if (coin && batch.slot - coin.lastTradeSlot >= CFG.staleSlots && heldSlots >= 12) sell = true;
      if (coin && coin.creatorSold && heldSlots >= 4) sell = true;
      if (coin && coin.lastBigSellSlot >= h.entrySlot && heldSlots >= 4) sell = true;
      if (coin && coin.complete) sell = true;
      if (!sell) continue;
      h.selling = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: CFG.sellSlippageBps,
      });
    }
    return orders;
  }

  private score(coin: Coin, slot: number): number {
    const age = slot - coin.createdSlot;
    const upPct = coin.createPrice > 0 ? (coin.price / coin.createPrice - 1) * 100 : 0;
    let s = 0;
    s += Math.min(coin.buyers.size, 30) * 2;
    s += Math.min(upPct, 200) * 0.25;
    s += Math.min(coin.realSol, 30) * 1.5;
    s += Math.min(coin.buySol, 30);
    s -= coin.sellSol * 3;
    s -= Math.max(0, age - CFG.minAge) * 1.2;
    return s;
  }

  private entryOrders(state: BotState, batch: Batch, alreadySelling: number): OrderInput[] {
    const elapsed = this.elapsedSec();
    if (elapsed >= CFG.noNewAfterSec) return [];
    const openCount = state.committedPositionCount() - alreadySelling;
    if (openCount >= CFG.maxPositions) return [];
    let exposure = 0;
    for (const h of this.held.values()) exposure += h.stakeSol;
    if (exposure >= CFG.maxExposureSol) return [];
    // Capital preservation: if realised losses mount, shrink stakes hard.
    const equitySol = Number(state.cash) / LAMPORTS + exposure;
    if (equitySol > this.peakEquitySol) this.peakEquitySol = equitySol;
    const drawdown = this.peakEquitySol > 0 ? 1 - equitySol / this.peakEquitySol : 0;
    if (drawdown > 0.08) return [];
    const riskScale = this.realizedSol < -0.06 ? 0.5 : 1;

    const done = this.roundTripped.size + this.held.size;
    const paceTarget = CFG.targetCoins * Math.min(1, elapsed / (5 * 3600));
    const behind = paceTarget - done;
    const relax = behind > 4 ? 2 : behind > 1.5 ? 1 : 0;

    const minBuyers = CFG.minBuyers - relax * 3;
    const minUp = CFG.minUpPct - relax * 15;
    const minReal = CFG.minRealSol - relax * 1.5;
    const maxAge = CFG.maxAge + relax * 140;

    const candidates: Coin[] = [];
    for (const coin of this.coins.values()) {
      if (coin.complete || this.attempted.has(coin.mint) || this.held.has(coin.mint)) continue;
      const age = batch.slot - coin.createdSlot;
      if (age < CFG.minAge || age > maxAge) continue;
      if (coin.buyers.size < minBuyers) continue;
      if (coin.trades < CFG.minTrades) continue;
      if (coin.realSol < minReal) continue;
      if (coin.creatorSold) continue;
      if (coin.creatorBuySol < CFG.creatorMinSol || coin.creatorBuySol > CFG.creatorMaxSol) continue;
      if (coin.buySol <= 0 || coin.sellSol > coin.buySol * CFG.maxSellShare) continue;
      const upPct = coin.createPrice > 0 ? (coin.price / coin.createPrice - 1) * 100 : 0;
      if (upPct < minUp || upPct > CFG.maxUpPct) continue;
      if (batch.slot - coin.lastTradeSlot > 3) continue;
      candidates.push(coin);
    }
    candidates.sort((a, b) => this.score(b, batch.slot) - this.score(a, batch.slot));

    const orders: OrderInput[] = [];
    const slotsFree = CFG.maxPositions - openCount;
    for (const coin of candidates) {
      if (orders.length >= Math.min(slotsFree, 3)) break;
      const upNow = coin.createPrice > 0 ? (coin.price / coin.createPrice - 1) * 100 : 0;
      const strict =
        coin.buyers.size >= CFG.minBuyers && upNow >= CFG.minUpPct && coin.realSol >= CFG.minRealSol;
      const wantSol = strict ? CFG.stakeSol * riskScale : CFG.probeSol;
      const capSol = Number(state.maxBuyLamports(coin.mint)) / LAMPORTS;
      const spendSol = Math.min(wantSol, capSol * 0.98);
      if (spendSol < 0.011) continue;
      if (exposure + spendSol > CFG.maxExposureSol + 0.001) continue;
      const quote = BigInt(Math.floor(spendSol * LAMPORTS));
      if (quote > state.freeCashLamports()) continue;
      this.attempted.add(coin.mint);
      exposure += spendSol;
      orders.push({
        side: 'buy',
        mint: coin.mint,
        quote_lamports: quote,
        max_slippage_bps: CFG.buySlippageBps,
      });
    }
    return orders;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.ingest(batch);
    const exits = this.exitOrders(state, batch);
    const entries = this.entryOrders(state, batch, exits.length);
    return [...exits, ...entries].slice(0, 16);
  }
}
