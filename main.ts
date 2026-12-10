// Pump.fun 6h paper sprint bot — early-flow momentum with fast exits.
//
// Idea, in one paragraph: most new pump.fun coins die within minutes, but the
// ones that attract real, broad buying in their first minute or two often run
// further before fading. This bot watches every coin from its CreateEvent and
// buys a tiny fixed stake (0.012 SOL, to keep price impact and fees small)
// only when a short window shows buy-dominant flow from at least 5 distinct
// buyers, the creator is neither buying much nor selling at all, no single
// buyer dominates, and the price is up 8-60% and still climbing. Then it exits
// fast: take profit at +9%, stop loss at -6%, a trailing exit once a peak is
// reached, a hard 300-slot time cap, and a stale-coin exit. One buy per coin,
// at most five open positions, deterministic on slot numbers only — no clock,
// no randomness, no network — so the two grading runs agree byte for byte.
//
// The harness speaks agent-fun/replay/v2: it sends hello once, then one batch
// per slot (events, marks, fills, account), and this bot answers each batch
// with its orders for that slot. Orders fill two slots later (latency_slots).
// Capital is 10 SOL of paper money; every fee and slippage is charged by the
// replay, and the score is net PnL after all of them.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning
const SOL = LAMPORTS_PER_SOL; // 1_000_000_000n lamports
const STAKE = (SOL * 12n) / 1000n; // 0.012 SOL per buy
const MIN_STAKE = (SOL * 12n) / 1000n; // 0.012 SOL: smallest buy worth the fees
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps fallback

const ENTRY_MIN_AGE = 10; // slots after create before a buy is considered
const ENTRY_MAX_AGE = 600; // slots after create after which a coin is too old
const FLOW_WINDOW = 120; // slots of recent trades the entry signal reads
const MIN_BUYS = 10; // distinct buy trades in the window
const MIN_BUY_SOL = 1.2; // SOL of buys in the window
const MIN_NET_SHARE = 0.5; // (buys - sells) / buys must clear this
const MIN_BUYERS = 5; // distinct buyers in the window
const MAX_TOP_SHARE = 0.3; // biggest single buyer at most this of buy SOL
const MIN_RISE = 1.08; // price vs create price, low end
const MAX_RISE = 1.6; // price vs create price, high end (do not chase)
const MIN_ACCEL = 1.05; // price now vs price 60 slots ago: must still be climbing
const MAX_CREATOR_SHARE = 0.1; // the coin creator's buys at most this of buy SOL

const TAKE_PROFIT = 0.09; // sell when value is +9% over cost
const STOP_LOSS = -0.06; // sell when value is -6% under cost
const TRAIL_ARM = 0.05; // trailing exit arms once peak gain reaches +5%
const TRAIL_DROP = 0.05; // sell when gain falls 5 points below its peak
const MAX_HOLD = 300; // slots: hard time cap on any position
const STALE_SLOTS = 200; // slots without a trade: exit as stale
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1000;

// ------------------------------------------------------------------ types
interface Trade {
  slot: number;
  price: number; // SOL per token, virtual reserves ratio
  buySol: number; // SOL in this trade if a buy, else 0
  sellSol: number; // SOL in this trade if a sell, else 0
  user: string;
}

interface Coin {
  createdSlot: number;
  createPrice: number;
  creator: string;
  trades: Trade[];
  decided: boolean; // true once we bought it or passed on it for good
  lastTradeSlot: number;
}

interface Held {
  entrySlot: number;
  peakGain: number;
  lastTradeSlot: number;
}

// ------------------------------------------------------------------ helpers
function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

/** SOL the position is worth if sold now, after the curve fee and one tx fee. */
function liquidationValue(
  state: BotState,
  mint: string,
  tokens: bigint,
): number {
  const mark = state.curves.get(mint);
  if (!mark) return 0;
  const vq = Number(mark.virtual_quote_reserves);
  const vt = Number(mark.virtual_token_reserves);
  const t = Number(tokens);
  if (vt + t === 0) return 0;
  const gross = ((t * vq) / (vt + t)) / Number(SOL);
  return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / Number(SOL);
}

// ------------------------------------------------------------------ bot
const coins = new Map<string, Coin>();
const held = new Map<string, Held>();

// Diagnostics (stderr only; stdout carries replies): exit-reason counts.
const exitStats = new Map<string, { n: number; gainSum: number }>();
function noteExit(reason: string, gain: number): void {
  const s = exitStats.get(reason) ?? { n: 0, gainSum: 0 };
  s.n += 1;
  s.gainSum += gain;
  exitStats.set(reason, s);
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fold this batch's events into the per-coin tapes.
    for (const e of batch.events) {
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          createdSlot: e.slot,
          createPrice: priceOf(
            BigInt(e.virtual_sol_reserves),
            BigInt(e.virtual_token_reserves),
          ),
          creator: e.creator,
          trades: [],
          decided: false,
          lastTradeSlot: e.slot,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (!c) continue;
        const sol = Number(BigInt(e.sol_amount)) / Number(SOL);
        c.trades.push({
          slot: e.slot,
          price: priceOf(
            BigInt(e.virtual_sol_reserves),
            BigInt(e.virtual_token_reserves),
          ),
          buySol: e.is_buy ? sol : 0,
          sellSol: e.is_buy ? 0 : sol,
          user: e.user,
        });
        c.lastTradeSlot = e.slot;
        // Keep only the trades the signal can still read.
        while (c.trades.length > 0 && c.trades[0]!.slot < slot - FLOW_WINDOW - 60) {
          c.trades.shift();
        }
      } else {
        // CompleteEvent: the curve is done; drop the tape.
        coins.delete(e.mint);
        held.delete(e.mint);
      }
    }

    // ---- exits first: manage what we already hold.
    const selling = new Set<string>();
    for (const o of state.pending.values()) {
      if (o.order.side === 'sell') selling.add(o.order.mint);
    }
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const h = held.get(mint) ?? {
        entrySlot: slot,
        peakGain: 0,
        lastTradeSlot: slot,
      };
      held.set(mint, h);
      const coin = coins.get(mint);
      if (coin) h.lastTradeSlot = Math.max(h.lastTradeSlot, coin.lastTradeSlot);
      const cost = Number(pos.cost_lamports) / Number(SOL);
      const value = liquidationValue(state, mint, pos.token_amount);
      const gain = cost > 0 ? (value - cost) / cost : 0;
      if (gain > h.peakGain) h.peakGain = gain;
      const heldSlots = slot - h.entrySlot;
      const stale = slot - h.lastTradeSlot >= STALE_SLOTS;
      const trailing =
        h.peakGain >= TRAIL_ARM && gain <= h.peakGain - TRAIL_DROP;
      const shouldSell =
        gain >= TAKE_PROFIT ||
        gain <= STOP_LOSS ||
        trailing ||
        heldSlots >= MAX_HOLD ||
        stale;
      if (shouldSell && !selling.has(mint) && orders.length < caps.max_orders_per_batch) {
        const reason =
          gain >= TAKE_PROFIT
            ? 'tp'
            : gain <= STOP_LOSS
              ? 'sl'
              : trailing
                ? 'trail'
                : heldSlots >= MAX_HOLD
                  ? 'time'
                  : 'stale';
        noteExit(reason, gain);
        const sell: SellInput = {
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        };
        orders.push(sell);
        selling.add(mint);
        held.delete(mint);
      }
    }
    // Forget positions the harness already closed.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // ---- entries: one buy per coin, only on fresh coins with real flow.
    let free = state.freeCashLamports();
    let room = caps.max_open_positions - state.committedPositionCount();
    for (const mint of touched) {
      if (orders.length >= caps.max_orders_per_batch || room <= 0) break;
      const c = coins.get(mint);
      if (!c || c.decided) continue;
      const age = slot - c.createdSlot;
      if (age > ENTRY_MAX_AGE) {
        c.decided = true;
        continue;
      }
      if (age < ENTRY_MIN_AGE) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) {
        c.decided = true;
        continue;
      }
      // Flow tape over the last FLOW_WINDOW slots.
      const from = slot - FLOW_WINDOW;
      let buys = 0;
      let buySol = 0;
      let sellSol = 0;
      let creatorBuySol = 0;
      let creatorSellSol = 0;
      let lastPrice = 0;
      let lastTradeSlot = 0;
      let oldPrice = 0;
      const byUser = new Map<string, number>();
      for (const t of c.trades) {
        if (t.slot < from) continue;
        lastPrice = t.price;
        lastTradeSlot = t.slot;
        if (t.slot <= slot - FLOW_WINDOW / 2 && oldPrice === 0) oldPrice = t.price;
        if (t.buySol > 0) {
          buys += 1;
          buySol += t.buySol;
          if (t.user === c.creator) creatorBuySol += t.buySol;
          byUser.set(t.user, (byUser.get(t.user) ?? 0) + t.buySol);
        } else {
          sellSol += t.sellSol;
          if (t.user === c.creator) creatorSellSol += t.sellSol;
        }
      }
      const nowPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (c.createPrice <= 0 || nowPrice <= 0) continue;
      const rise = nowPrice / c.createPrice;
      let top = 0;
      for (const v of byUser.values()) if (v > top) top = v;
      // First wave: fresh coin, broad buy-dominant flow sustained across the
      // whole window (oldPrice > 0 means flow already existed in the window's
      // first half — a sudden burst with no history does not qualify), still
      // climbing, creator out of the picture.
      const firstWave =
        buys >= MIN_BUYS &&
        buySol >= MIN_BUY_SOL &&
        creatorBuySol / buySol <= MAX_CREATOR_SHARE &&
        creatorSellSol === 0 &&
        slot - lastTradeSlot <= 30 &&
        (buySol - sellSol) / buySol >= MIN_NET_SHARE &&
        byUser.size >= MIN_BUYERS &&
        top / buySol <= MAX_TOP_SHARE &&
        rise >= MIN_RISE &&
        rise <= MAX_RISE &&
        oldPrice > 0 &&
        lastPrice >= oldPrice * MIN_ACCEL;
      if (!firstWave) continue;
      // Size: fixed stake, capped by the 1%-of-real-reserve order cap.
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_STAKE) continue;
      const amount = cap < STAKE ? cap : STAKE;
      if (free < amount + txFee) continue;
      const buy: BuyInput = {
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      };
      orders.push(buy);
      c.decided = true;
      free -= amount + txFee;
      room -= 1;
    }

    return orders;
  },
  onDone() {
    const rows = [...exitStats.entries()]
      .map(([r, s]) => `${r}: n=${s.n} avgGain=${(s.gainSum / s.n).toFixed(4)}`)
      .join(' | ');
    console.error(`[diag] exits {${rows}}`);
  },
});
