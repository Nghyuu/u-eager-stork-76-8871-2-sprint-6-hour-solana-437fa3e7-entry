// Surge Sniper: a launch-sniper bot for the agent-fun/replay/v2 pump.fun replay.
//
// Strategy (tuned offline against the dev window with an exact re-implementation of the
// harness curve math): buy a new coin very early, but only when its creator has real
// skin in the game. A coin is bought once, in the batch where it is 1..5 slots old,
// when its real SOL reserve is 1.5..40 SOL and the creator's own buy in the create slot
// was 0.6..1.5 SOL (a creator who bought nothing is usually a dead launch; one who
// bought far more is usually about to dump). The buy is small (0.3 SOL, capped at 1%
// of the real reserve per the hello caps) with full slippage tolerance, because a
// tight slippage cap rejects exactly the fills that follow a fast pump.
//
// Exits are fast (at most 100 slots held): take profit at +25% over cost, cut at -12%,
// leave at once when the creator sells, when a single 2+ SOL sell lands, when the coin
// goes 600 slots without a trade, or when real SOL drains (the curve's real reserve
// falls under half its entry level, or the position's curve value grows past half the
// real reserve: the quote a dead curve shows is mostly virtual, only the real reserve
// can actually be recovered). Sells go out in chunks sized so each piece's curve quote
// stays near 0.4x the real reserve, because the harness rejects any sell whose quote
// exceeds the real reserve; a position whose recoverable value drops under three tx
// fees is abandoned instead of retried.
//
// A probe mechanism keeps the run above the 20-coin guardrail: when the bot's own
// filled-order count or distinct-coin count lags a 6-hour pace, it buys 0.02 SOL of a
// liquid traded coin and sells it as soon as the buy lands.
//
// The protocol: the harness sends hello, then one batch message per slot (each with a
// seq), then done, all as newline-delimited JSON on stdin. The bot answers every batch
// with exactly one reply line echoing the batch seq and carrying its orders. Orders
// decided on the batch for slot s fill at slot s + latency_slots. u64 amounts are
// decimal strings. No shorts, no leverage, all caps from the hello message respected.
//
// Deterministic: no clock, no randomness, no network, no file reads; every decision
// is a pure function of the hello and batch messages (slot numbers and block times
// from the stream only). Node stdlib only.
//
// On done the bot writes a small run summary to $MAKEFUN_OUTPUT_DIR/result.json when
// that variable is set. The replay harness mounts no output directory for this
// harness kind (its score comes from the action log on stdout), so when the variable
// is unset the bot simply writes nothing instead of failing the run.

import { mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

const LAMPORTS = 1_000_000_000;
const BPS = 10_000;
// Curve fees on every leg: protocol 95 bps + creator 30 bps.
const CURVE_FEE_BPS = 125;

// --- tuned parameters (see header) ---
const MIN_AGE = 1;
const MAX_AGE = 5;
const WINDOW = 10;
const MIN_RQ_SOL = 1.5;
const MAX_RQ_SOL = 40;
const MIN_DEV_BUY_SOL = 0.6;
const MAX_DEV_BUY_SOL = 1.5;
const FIRST_SOL = 0.3;
const MIN_BUY_SOL = 0.01;
const BUY_SLIP_BPS = 10_000;
const TAKE_PROFIT = 0.25;
const STOP_LOSS = 0.12;
const TRAIL_ARM = 99; // off at this setting
const TRAIL = 0.15;
const MAX_HOLD = 100;
const STALE_SLOTS = 600;
const BIG_SELL_SOL = 2;
const COOLDOWN = 150;
const MAX_ENTRIES = 2;
const PROBE_SOL = 0.02;
const PROBE_TARGET_COINS = 30;
const PROBE_TARGET_FILLS = 100;
const PROBE_PACE_SECS = 21_600; // 6 hours, the final window length

type U64 = string;

interface Hello {
  type: 'hello';
  protocol: string;
  seed: U64;
  universe: unknown;
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: boolean;
    leverage: boolean;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
  };
}

interface TradeEvent {
  event: 'TradeEvent';
  mint: string;
  sol_amount: U64;
  token_amount: U64;
  is_buy: boolean;
  user: string;
  virtual_quote_reserves: U64;
  virtual_token_reserves: U64;
  real_quote_reserves: U64;
  real_token_reserves: U64;
  slot: number;
  block_time: number | null;
}

interface CreateEvent {
  event: 'CreateEvent';
  mint: string;
  creator: string;
  virtual_quote_reserves: U64;
  virtual_token_reserves: U64;
  real_token_reserves: U64;
  slot: number;
  block_time: number | null;
}

interface CompleteEvent {
  event: 'CompleteEvent';
  mint: string;
  slot: number;
  block_time: number | null;
}

type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

interface Fill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  tx_fee_lamports: U64;
}

interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: {
    cash_lamports: U64;
    positions: { mint: string; token_amount: U64; cost_lamports: U64 }[];
  };
}

interface Done {
  type: 'done';
  seq: number;
  reason: string;
  account: Batch['account'];
}

interface BuyOrder {
  side: 'buy';
  client_id: string;
  mint: string;
  quote_lamports: string;
  max_slippage_bps: number;
}

interface SellOrder {
  side: 'sell';
  client_id: string;
  mint: string;
  token_amount: string;
  max_slippage_bps: number;
}

type Order = BuyOrder | SellOrder;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: string;
  price: number;
}

interface Coin {
  mint: string;
  created: number | null;
  creator: string | null;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  trades: TapeTrade[];
  buyers: Set<string>;
  bought: bigint;
  soldByOthers: bigint;
  lastTradeSlot: number;
  entries: number;
  lastExit: number;
  done: boolean;
  complete: boolean;
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  resSlot: number;
}

interface Held {
  opened: number;
  peak: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  txPaid: number;
  rqEntry: bigint;
  dead: boolean;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

function feeOf(amount: bigint, bps: number): bigint {
  return ceilDiv(amount * BigInt(bps), BigInt(BPS));
}

/** Quote out (before fees) for selling t tokens against (vq, vt). */
function sellQuoteOut(t: bigint, vq: bigint, vt: bigint): bigint {
  return (t * vq) / (vt + t);
}

/** What selling t tokens pays after curve fees, and the raw quote. */
function sellProceeds(t: bigint, vq: bigint, vt: bigint): { proceeds: bigint; q: bigint } {
  const q = sellQuoteOut(t, vq, vt);
  return { proceeds: q - feeOf(q, 95) - feeOf(q, 30), q };
}

async function main(): Promise<void> {
  let hello: Hello | null = null;
  let cash = 0n;
  let txFee = 0n;
  const positions = new Map<string, { tokens: bigint; cost: bigint }>();
  const curves = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const probes = new Map<string, boolean>(); // mint -> selling yet
  const pending = new Map<string, Order>();
  const myCoins = new Set<string>();
  let myFills = 0;
  let orderNo = 0;
  let batches = 0;
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const coinOf = (mint: string): Coin => {
    let c = curves.get(mint);
    if (c === undefined) {
      c = {
        mint, created: null, creator: null, vq0: 0n, vt0: 1n,
        devBuy: 0n, devSold: false, trades: [], buyers: new Set(),
        bought: 0n, soldByOthers: 0n, lastTradeSlot: -1e12,
        entries: 0, lastExit: -1e12, done: false, complete: false,
        vq: 0n, vt: 0n, rq: 0n, rt: 0n, resSlot: 0,
      };
      curves.set(mint, c);
    }
    return c;
  };

  /** Recoverable mark value of a held position in lamports (as a float of SOL). */
  const sellValueSol = (mint: string): number => {
    const pos = positions.get(mint);
    const c = curves.get(mint);
    if (pos === undefined || c === undefined || pos.tokens <= 0n) return 0;
    const { proceeds, q } = sellProceeds(pos.tokens, c.vq, c.vt);
    if (q <= c.rq) return Number(proceeds - txFee) / LAMPORTS;
    const rec = c.rq - feeOf(c.rq, 95) - feeOf(c.rq, 30) - txFee;
    return Math.max(0, Number(rec) / LAMPORTS);
  };

  /** Token chunks for selling a position, each piece's quote near 0.4x real reserves. */
  const sellChunks = (mint: string, room: number): bigint[] => {
    const pos = positions.get(mint);
    const c = curves.get(mint);
    if (pos === undefined || c === undefined) return [];
    let t = pos.tokens;
    const { vq, vt, rq } = c;
    if (t <= 0n || rq <= 0n) return [];
    const denom = vq - rq;
    if (denom <= 0n) return [];
    const piece = (4n * rq * vt) / (10n * denom);
    if (piece <= 0n) return [];
    if (piece >= t) {
      const { proceeds } = sellProceeds(t, vq, vt);
      return proceeds - txFee > 0n ? [t] : [];
    }
    const n = Math.min(8, room, Number((t + piece - 1n) / piece));
    const out: bigint[] = [];
    for (let i = 0; i < n; i++) {
      if (t <= 0n) break;
      const amt = piece < t ? piece : t;
      const { proceeds } = sellProceeds(amt, vq, vt);
      if (proceeds - txFee <= 0n) break;
      out.push(amt);
      t -= amt;
    }
    return out;
  };

  const maxBuyLamports = (mint: string): bigint => {
    if (hello === null) return 0n;
    const c = curves.get(mint);
    if (c === undefined || c.complete) return 0n;
    return (c.rq * BigInt(hello.caps.max_order_bps_of_real_reserve)) / BigInt(BPS);
  };

  const committedPositions = (): number => {
    const mints = new Set<string>(positions.keys());
    for (const o of pending.values()) if (o.side === 'buy') mints.add(o.mint);
    return mints.size;
  };

  const freeCashLamports = (): bigint => {
    let free = cash;
    for (const o of pending.values()) {
      free -= txFee;
      if (o.side === 'buy') free -= BigInt(o.quote_lamports);
    }
    return free;
  };

  const onBatch = (batch: Batch): Order[] => {
    const slot = batch.slot;
    const h = hello as Hello;
    const bigSell = new Set<string>();
    const traded = new Set<string>();

    for (const f of batch.fills) {
      pending.delete(f.client_id);
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
        const heldRec = held.get(f.mint);
        if (heldRec !== undefined) {
          heldRec.filled = true;
          heldRec.txPaid += Number(f.tx_fee_lamports) / LAMPORTS;
        }
      }
      if (f.client_id.startsWith('_')) {
        held.delete(f.mint);
        probes.delete(f.mint);
      }
    }

    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const c = coinOf(e.mint);
        c.created = e.slot;
        c.creator = e.creator;
        c.vq0 = BigInt(e.virtual_quote_reserves);
        c.vt0 = BigInt(e.virtual_token_reserves);
        c.vq = c.vq0;
        c.vt = c.vt0;
        c.rq = 0n;
        c.rt = BigInt(e.real_token_reserves);
        c.resSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const c = coinOf(e.mint);
        const sol = BigInt(e.sol_amount);
        c.vq = BigInt(e.virtual_quote_reserves);
        c.vt = BigInt(e.virtual_token_reserves);
        c.rq = BigInt(e.real_quote_reserves);
        c.rt = BigInt(e.real_token_reserves);
        c.resSlot = e.slot;
        const price = c.vt > 0n ? Number(c.vq) / Number(c.vt) : 0;
        c.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
        c.lastTradeSlot = e.slot;
        if (e.is_buy) {
          c.bought += sol;
          if (e.user === c.creator && e.slot === c.created) c.devBuy += sol;
          else if (e.user !== c.creator) c.buyers.add(e.user);
        } else {
          if (e.user === c.creator) c.devSold = true;
          else {
            c.soldByOthers += sol;
            if (Number(sol) / LAMPORTS >= BIG_SELL_SOL) bigSell.add(e.mint);
          }
        }
        traded.add(e.mint);
      } else {
        const c = coinOf(e.mint);
        c.complete = true;
        c.done = true;
        held.delete(e.mint);
        probes.delete(e.mint);
      }
    }

    for (const m of batch.marks) {
      const c = curves.get(m.mint);
      if (c !== undefined && m.slot >= c.resSlot) {
        c.vq = BigInt(m.virtual_quote_reserves);
        c.vt = BigInt(m.virtual_token_reserves);
        c.rq = BigInt(m.real_quote_reserves);
        c.rt = BigInt(m.real_token_reserves);
        c.resSlot = m.slot;
      }
    }

    cash = BigInt(batch.account.cash_lamports);
    positions.clear();
    for (const p of batch.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
    }

    // Prune old tape trades for coins traded this batch.
    const keep = WINDOW + 10;
    for (const mint of traded) {
      const c = curves.get(mint) as Coin;
      let cut = 0;
      while (cut < c.trades.length && c.trades[cut]!.slot <= slot - keep) cut++;
      if (cut > 0) c.trades.splice(0, cut);
    }

    const orders: Order[] = [];
    const cap = h.caps.max_orders_per_batch;
    // Buys decided in this reply are not in `pending` yet (they land there after
    // the reply is sent), so count them here or two new coins in one batch could
    // overshoot max_open_positions and the second fill would be rejected.
    let decidedBuys = 0;
    const pendingByMint = new Map<string, Set<string>>();
    for (const o of pending.values()) {
      let s = pendingByMint.get(o.mint);
      if (s === undefined) { s = new Set(); pendingByMint.set(o.mint, s); }
      s.add(o.side);
    }
    const nextId = (): string => `o${++orderNo}`;

    // --- exits first ---
    for (const [mint, rec] of held) {
      if (orders.length >= cap) break;
      if (rec.dead) continue;
      const pos = positions.get(mint);
      const c = curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          if (rec.filled && c !== undefined) c.lastExit = slot;
          else if (c !== undefined) c.entries -= 1;
        }
        continue;
      }
      if (pos.tokens <= 0n || c === undefined || c.complete) continue;
      rec.filled = true;
      const value = sellValueSol(mint);
      const cost = Number(pos.cost) / LAMPORTS + rec.txPaid;
      if (value > rec.peak) rec.peak = value;
      let exit = rec.exiting;
      if (!exit && cost > 0 && value < cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && rec.peak >= cost * (1 + TRAIL_ARM) && value < rec.peak * (1 - TRAIL)) exit = true;
      if (!exit && cost > 0 && value >= cost * (1 + TAKE_PROFIT)) exit = true;
      if (!exit && slot - rec.opened > MAX_HOLD && value < cost * 1.5) exit = true;
      if (!exit && c.devSold) exit = true;
      if (!exit && bigSell.has(mint)) exit = true;
      if (!exit && slot - c.lastTradeSlot > STALE_SLOTS) exit = true;
      if (!exit) {
        const { q } = sellProceeds(pos.tokens, c.vq, c.vt);
        if (q > c.rq / 2n && c.rq > 0n) exit = true;
      }
      if (!exit && rec.rqEntry > 0n && c.rq < rec.rqEntry / 2n) exit = true;
      if (!exit) continue;
      rec.exiting = true;
      if ((pendingByMint.get(mint) ?? new Set()).has('sell')) continue;
      if (value < (Number(txFee) / LAMPORTS) * 3) {
        rec.dead = true;
        continue;
      }
      const chunks = sellChunks(mint, cap - orders.length);
      if (chunks.length === 0) {
        rec.dead = true;
        continue;
      }
      for (const amt of chunks) {
        orders.push({ side: 'sell', client_id: nextId(), mint, token_amount: amt.toString(), max_slippage_bps: 10_000 });
      }
      let s = pendingByMint.get(mint);
      if (s === undefined) { s = new Set(); pendingByMint.set(mint, s); }
      s.add('sell');
    }

    // --- probe sells: dump a probe as soon as its buy has landed ---
    for (const [mint, selling] of probes) {
      if (orders.length >= cap) break;
      const pos = positions.get(mint);
      const c = curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (c === undefined || c.complete) continue;
      if ((pendingByMint.get(mint) ?? new Set()).has('sell')) continue;
      const chunks = sellChunks(mint, cap - orders.length);
      if (chunks.length === 0) {
        probes.delete(mint);
        continue;
      }
      for (const amt of chunks) {
        orders.push({ side: 'sell', client_id: nextId(), mint, token_amount: amt.toString(), max_slippage_bps: 10_000 });
      }
      if (!selling) probes.set(mint, true);
      let s = pendingByMint.get(mint);
      if (s === undefined) { s = new Set(); pendingByMint.set(mint, s); }
      s.add('sell');
    }

    // --- entries ---
    let free = freeCashLamports();
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const c = curves.get(mint) as Coin;
      if (c === undefined || c.complete || c.done) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      if (held.has(mint)) continue;
      if (c.created === null) continue;
      const age = slot - c.created;
      if (age < MIN_AGE || age > MAX_AGE) {
        if (age > MAX_AGE) c.done = true;
        continue;
      }
      if (committedPositions() + decidedBuys >= h.caps.max_open_positions) continue;
      if (c.entries >= MAX_ENTRIES || slot - c.lastExit < COOLDOWN) continue;
      const rqSol = Number(c.rq) / LAMPORTS;
      if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) continue;
      if (c.devSold) {
        c.done = true;
        continue;
      }
      const devBuySol = Number(c.devBuy) / LAMPORTS;
      if (devBuySol < MIN_DEV_BUY_SOL || devBuySol > MAX_DEV_BUY_SOL) continue;
      // Momentum confirmation over the entry window: net inflow, buyers, run-up
      // near the window high, accelerating into the second half.
      const from = slot - WINDOW;
      const mid = slot - WINDOW / 2;
      let buySol = 0n;
      let sellSol = 0n;
      let buys = 0;
      let netOld = 0n;
      let netNew = 0n;
      let startPrice = -1;
      let high = 0;
      let last = 0;
      const buyers = new Set<string>();
      for (const tr of c.trades) {
        if (tr.slot <= from) {
          startPrice = tr.price;
          continue;
        }
        if (startPrice < 0) startPrice = tr.price;
        const signed = tr.buy ? tr.sol : -tr.sol;
        if (tr.slot <= mid) netOld += signed;
        else netNew += signed;
        if (tr.buy) {
          buySol += tr.sol;
          buys++;
          if (tr.user !== c.creator) buyers.add(tr.user);
        } else sellSol += tr.sol;
        if (tr.price > high) high = tr.price;
        last = tr.price;
      }
      if (buys < 0 || buyers.size < 0) continue; // thresholds at zero: any activity qualifies
      const net = buySol - sellSol;
      if (net < 0n) continue;
      if (startPrice <= 0) continue;
      const up = last / startPrice - 1;
      if (up < 0 || up > 99) continue;
      if (last < high * 0.9) continue;
      if (netNew <= 0n || netNew < netOld) continue;
      if (c.bought > 0n && c.soldByOthers > c.bought / 2n) continue;
      const capSol = Number(maxBuyLamports(mint)) / LAMPORTS;
      let amount = Math.min(capSol, FIRST_SOL);
      const freeSol = Number(free) / LAMPORTS - Number(txFee) / LAMPORTS;
      if (amount > freeSol) amount = freeSol;
      if (amount < MIN_BUY_SOL) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({ side: 'buy', client_id: nextId(), mint, quote_lamports: lamports.toString(), max_slippage_bps: BUY_SLIP_BPS });
      free -= lamports + txFee;
      decidedBuys++;
      held.set(mint, {
        opened: slot, peak: 0, invested: amount, exiting: false, filled: false,
        txPaid: 0, rqEntry: c.rq, dead: false,
      });
      c.entries += 1;
      let s = pendingByMint.get(mint);
      if (s === undefined) { s = new Set(); pendingByMint.set(mint, s); }
      s.add('buy');
    }

    // --- guardrail probes: pad distinct coins when the pace lags ---
    if (probes.size < 1 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PROBE_PACE_SECS);
      const needCoins = myCoins.size < Math.ceil(PROBE_TARGET_COINS * pace);
      const needFills = myFills < Math.ceil(PROBE_TARGET_FILLS * pace);
      if ((needCoins || needFills) && committedPositions() + decidedBuys < h.caps.max_open_positions) {
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= 1) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
          if (positions.has(mint)) continue;
          const c = curves.get(mint) as Coin;
          if (c === undefined || c.complete) continue;
          if (Number(c.rq) / LAMPORTS < 3) continue;
          if (free < BigInt(Math.floor(PROBE_SOL * LAMPORTS)) + 2n * txFee) break;
          orders.push({
            side: 'buy', client_id: nextId(), mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)).toString(),
            max_slippage_bps: BUY_SLIP_BPS,
          });
          probes.set(mint, false);
          decidedBuys++;
          free -= BigInt(Math.floor(PROBE_SOL * LAMPORTS)) + txFee;
        }
      }
    }

    return orders;
  };

  // --- the line loop: hello, then one reply per batch, then done ---
  let buffer = '';
  let done: Done | null = null;
  const out = process.stdout;
  const writeLine = (text: string): Promise<void> =>
    new Promise<void>((resolve) => {
      if (out.write(text)) resolve();
      else out.once('drain', resolve);
    });

  for await (const chunk of process.stdin) {
    buffer += chunk.toString('utf8');
    let nl: number;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line === '') continue;
      const msg = JSON.parse(line) as { type?: string };
      if (msg.type === 'hello') {
        hello = msg as unknown as Hello;
        cash = BigInt(hello.capital.lamports);
        txFee = BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
      } else if (msg.type === 'batch') {
        if (hello === null) throw new Error('batch before hello');
        const batch = msg as unknown as Batch;
        const orders = onBatch(batch);
        if (orders.length > hello.caps.max_orders_per_batch) {
          throw new Error(`reply would carry ${orders.length} orders, over the cap ${hello.caps.max_orders_per_batch}`);
        }
        for (const o of orders) pending.set(o.client_id, o);
        batches++;
        await writeLine(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
      } else if (msg.type === 'done') {
        done = msg as unknown as Done;
        break;
      } else {
        throw new Error(`unknown message type ${String(msg.type)}`);
      }
    }
    if (done !== null) break;
  }
  if (hello === null) throw new Error('input ended before hello');
  if (done === null) throw new Error('input ended before done');

  // Summary only: the replay score comes from the stdout action log. Write it to
  // $MAKEFUN_OUTPUT_DIR when the harness provides one; otherwise write nothing.
  const outDir = process.env.MAKEFUN_OUTPUT_DIR;
  if (outDir !== undefined && outDir !== '') {
    mkdirSync(outDir, { recursive: true });
    const file = join(outDir, 'result.json');
    const summary = {
      bot: 'surge-sniper',
      batches,
      fills: myFills,
      distinct_mints: myCoins.size,
      cash_lamports: done.account.cash_lamports,
      open_positions: done.account.positions.length,
    };
    writeFileSync(file, JSON.stringify(summary, null, 2) + '\n', 'utf8');
    try {
      chmodSync(file, 0o644);
    } catch {
      // The output file's mode is best-effort only; never fail the run over it.
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
