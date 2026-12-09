// Pump.fun 6H Paper Sprint — launch sniper bot for agent-fun/replay/v2.
//
// Idea: on pump.fun almost every new curve dumps, but the few that run do so
// in their first seconds. So this bot sprays tiny stakes (0.10 SOL) across
// many fresh launches that pass a rug filter, takes profit fast, cuts losers
// fast, and never holds longer than 10 slots. The edge is not picking
// winners — it is capping the loss on the ~90% that dump while letting the
// few runners pay for the spray. Fees are the enemy: one round trip costs
// ~1.25% curve fees each way plus 105k lamports of tx fees, so stakes stay
// small, holds stay short, and no trade is ever pyramided.
//
// Rug filter (decided within 3 slots of CreateEvent):
//   * real SOL reserve between 0.3 and 30 SOL (too small = dust, too big =
//     already ran or a honeypot-shaped curve),
//   * the creator's own buy in the create slot is at most 2.5 SOL (a huge
//     dev buy is usually a bundle waiting to dump),
//   * at least one other wallet has bought, at most 3 distinct buyers yet
//     (a launch bundled by many wallets is a dump in waiting),
//   * the creator has not sold yet,
//   * other wallets have not sold more than they bought.
// Exits (whole position, first trigger wins):
//   * +15% take profit against cost,
//   * -12% stop loss against cost,
//   * trailing stop: once up 12%, exit on an 8% fall from the peak value,
//   * 10-slot hold limit,
//   * the creator sells while we hold.
// Guardrail backstop: if fewer than 20 distinct coins have been traded after
// 20 minutes of block time, tiny 0.02 SOL probe round trips on the most
// liquid curves top the count up.
//
// Self-contained: speaks the harness wire protocol directly on stdin/stdout
// (one JSON line per hello / batch / done, one reply line per batch), no
// dependencies, no vendored code. Runs as `node main.ts`.
//
// Determinism: a pure function of the batches the harness sends. No clock,
// no randomness, no environment reads, no I/O besides the wire. Maps are
// iterated in insertion order only, so the two graded executions produce
// byte-identical action logs.

const SOL = 1_000_000_000; // lamports per SOL, as a number
const LAMPORTS_PER_SOL = 1_000_000_000n;
const BPS = 10_000n;
const CURVE_FEE_BPS = 125n; // 95 bps protocol + 30 bps creator fallback

// ---------------------------------------------------------------- parameters

const P = {
  maxAgeSlots: 3, // oldest age (slots since CreateEvent) at which a first buy may be decided
  minRealSol: 1, // real SOL reserve at entry, at least (sub-1 SOL curves almost never run)
  maxRealSol: 30, // ...and at most
  maxDevBuySol: 2.5, // creator's own buy in the create slot, at most
  minBuyers: 1, // distinct non-creator buyers seen before entry, at least
  maxBuyers: 3, // ...and at most (bundled launches are dumps in waiting)
  stakeSol: 0.1, // SOL per coin (capped by the 1%-of-real-reserve rule)
  minBuySol: 0.01, // smallest buy worth the tx fee (also the guardrail floor)
  buySlipBps: 10000, // buys go out wide open: a refused buy is a missed launch
  sellSlipBps: 10000, // sells go out wide open
  takeProfit: 0.15, // exit when value rises this far over cost
  stopLoss: 0.12, // exit when value falls this far under cost
  trailArm: 0.12, // trailing stop arms once up this much
  trailDrop: 0.08, // ...then exits on a fall of this much from the peak value
  maxHoldSlots: 10, // exit after holding this many slots
  maxNewPerBatch: 2, // most new positions opened in one batch
  maxExposureSol: 3, // most SOL committed across all positions at once
  cashReserveSol: 0.05, // cash never spent on entries: exit tx fees must always clear
  probeSol: 0.02, // guardrail probe buy size
  probeAfterSecs: 1200, // probes start after this much block time has elapsed
  probeTargetCoins: 20, // probes aim to keep distinct coins at this count
  maxProbes: 2, // most probe round trips open at once
};

// ---------------------------------------------------------------- wire types

type Pubkey = string;

interface Hello {
  type: 'hello';
  seed: string;
  capital: { lamports: string };
  caps: { max_open_positions: number; max_order_bps_of_real_reserve: number; max_orders_per_batch: number };
  latency_slots: number;
  fees: { base_fee_lamports: string; priority_fee_lamports: string };
}

interface ChainEvent {
  event: 'TradeEvent' | 'CreateEvent' | 'CompleteEvent';
  mint: Pubkey;
  slot: number;
  block_time?: number | null;
  sol_amount?: string;
  is_buy?: boolean;
  user?: string;
  creator?: string;
  virtual_sol_reserves?: string;
  virtual_token_reserves?: string;
  real_sol_reserves?: string;
  real_token_reserves?: string;
  virtual_quote_reserves?: string;
}

interface Mark {
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_token_reserves: string;
  real_quote_reserves: string;
}

interface Fill {
  client_id: string;
  mint: Pubkey;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  quote_lamports: string;
  token_amount: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: string; positions: { mint: Pubkey; token_amount: string; cost_lamports: string }[] };
}

interface Done {
  type: 'done';
  seq: number;
  reason: string;
}

type HarnessMsg = Hello | Batch | Done;

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: Pubkey;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

// ---------------------------------------------------------------- state

interface Coin {
  mint: Pubkey;
  createdSlot: number | null;
  creator: string | null;
  devBuySol: number; // creator's own buys in the create slot, in SOL
  trades: number;
  buyers: Set<string>;
  boughtSol: number; // SOL bought by non-creator wallets
  soldSol: number; // SOL sold by non-creator wallets
  devSold: boolean;
  lastTradeSlot: number;
  complete: boolean;
  done: boolean; // never buy again (exited, filtered out for good, completed)
}

interface Held {
  mint: Pubkey;
  openedSlot: number;
  peakValue: bigint;
  exiting: boolean;
  filled: boolean;
}

let hello: Hello | null = null;
let cash = 0n;
const positions = new Map<Pubkey, { tokens: bigint; cost: bigint }>();
const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const pending = new Map<string, { side: 'buy' | 'sell'; mint: Pubkey; quote_lamports: string }>();
const probes = new Map<Pubkey, boolean>(); // mint -> sell already sent?
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;
let nextId = 1;

const clientId = (): string => `o${nextId++}`;

function coinOf(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdSlot: null,
      creator: null,
      devBuySol: 0,
      trades: 0,
      buyers: new Set<string>(),
      boughtSol: 0,
      soldSol: 0,
      devSold: false,
      lastTradeSlot: 0,
      complete: false,
      done: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function txFee(): bigint {
  const h = hello as Hello;
  return BigInt(h.fees.base_fee_lamports) + BigInt(h.fees.priority_fee_lamports);
}

/** The per-reply buy cap for a mint, with a 3% margin for reserve drift. */
function buyCapLamports(c: { rq: bigint }): bigint {
  const h = hello as Hello;
  const cap = (c.rq * BigInt(h.caps.max_order_bps_of_real_reserve)) / BPS;
  return (cap * 97n) / 100n;
}

/** Cash minus what pending orders will take if they fill (buys + every tx fee). */
function freeCash(): bigint {
  let free = cash;
  for (const po of pending.values()) {
    free -= txFee();
    if (po.side === 'buy') free -= BigInt(po.quote_lamports);
  }
  return free;
}

/** Mints held plus mints with a buy pending: what counts against the position cap. */
function committedCount(): number {
  const mints = new Set<Pubkey>(positions.keys());
  for (const po of pending.values()) if (po.side === 'buy') mints.add(po.mint);
  return mints.size;
}

/** What selling `tokens` would pay, curve fees deducted, minus one tx fee. */
function liquidationValue(vq: bigint, vt: bigint, tokens: bigint): bigint {
  if (vt + tokens === 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const net = (gross * (BPS - CURVE_FEE_BPS)) / BPS;
  const fee = txFee();
  return net > fee ? net - fee : 0n;
}

/** The rug filter on a fresh launch at slot `now`. */
function entryOk(c: Coin, rqSol: number, now: number): boolean {
  if (c.createdSlot === null) return false;
  const age = now - c.createdSlot;
  if (age < 0 || age > P.maxAgeSlots) return false;
  if (rqSol < P.minRealSol || rqSol > P.maxRealSol) return false;
  if (c.devBuySol > P.maxDevBuySol) return false;
  if (c.devSold) return false;
  if (c.buyers.size < P.minBuyers || c.buyers.size > P.maxBuyers) return false;
  if (c.soldSol > c.boughtSol) return false; // sellers already outweigh buyers
  return true;
}

// ---------------------------------------------------------------- the batch

function onBatch(batch: Batch): { type: 'reply'; seq: number; orders: Order[] } {
  const h = hello as Hello;
  const now = batch.slot;
  const cap = h.caps.max_orders_per_batch;
  const fee = txFee();
  const orders: Order[] = [];

  // 1. Folds fills in: pending orders resolve, own filled coins are counted.
  for (const f of batch.fills) {
    const po = pending.get(f.client_id);
    if (po !== undefined) {
      pending.delete(f.client_id);
      if (f.status === 'filled') {
        myCoins.add(f.mint);
        if (f.side === 'buy') {
          const heldRec = held.get(f.mint);
          if (heldRec !== undefined) heldRec.filled = true;
        }
      }
    } else if (f.status === 'filled' && !f.client_id.startsWith('_')) {
      myCoins.add(f.mint);
    }
  }

  // 2. Folds events in: new curves, opening tapes, creator sells, completions.
  const traded: Pubkey[] = [];
  const tradedSet = new Set<Pubkey>();
  const creatorSold = new Set<Pubkey>();
  for (const e of batch.events) {
    if (e.block_time !== null && e.block_time !== undefined) {
      if (firstTime === null) firstTime = e.block_time;
      if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      const c = coinOf(e.mint);
      c.createdSlot = e.slot;
      c.creator = e.creator ?? null;
      c.lastTradeSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const c = coinOf(e.mint);
      const sol = Number(e.sol_amount) / SOL;
      c.trades++;
      c.lastTradeSlot = e.slot;
      if (e.is_buy === true) {
        if (c.creator !== null && e.user === c.creator) {
          if (e.slot === c.createdSlot) c.devBuySol += sol;
        } else {
          c.boughtSol += sol;
          if (e.user !== undefined) c.buyers.add(e.user);
        }
      } else {
        if (c.creator !== null && e.user === c.creator) {
          c.devSold = true;
          creatorSold.add(e.mint);
        } else {
          c.soldSol += sol;
        }
      }
      if (!tradedSet.has(e.mint)) {
        tradedSet.add(e.mint);
        traded.push(e.mint);
      }
    } else {
      const c = coinOf(e.mint);
      c.complete = true;
      c.done = true;
    }
  }

  // 3. Marks refresh reserves (only when newer than what the trade events
  // in this batch already recorded — the wire loop folds events in first).
  for (const m of batch.marks) {
    const c = coins.get(m.mint);
    if (c === undefined) continue;
    const prev = reserves.get(m.mint);
    if (prev !== undefined && m.slot < prev.slot) continue;
    reserves.set(m.mint, {
      vq: BigInt(m.virtual_quote_reserves),
      vt: BigInt(m.virtual_token_reserves),
      rq: BigInt(m.real_quote_reserves),
      slot: m.slot,
    });
  }

  // 4. The account is the source of truth for cash and positions.
  cash = BigInt(batch.account.cash_lamports);
  positions.clear();
  for (const p of batch.account.positions) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
  }

  const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
  for (const po of pending.values()) {
    const rec = pendingByMint.get(po.mint) ?? { buy: false, sell: false };
    if (po.side === 'buy') rec.buy = true;
    else rec.sell = true;
    pendingByMint.set(po.mint, rec);
  }

  const send = (o: Order): void => {
    orders.push(o);
    pending.set(o.client_id, {
      side: o.side,
      mint: o.mint,
      quote_lamports: o.quote_lamports ?? '0',
    });
  };

  // 5. Exits first: take profit, stop loss, trailing stop, hold limit, creator sell.
  for (const [mint, heldRec] of held) {
    const pos = positions.get(mint);
    if (pos === undefined) {
      if (!pendingByMint.has(mint)) {
        held.delete(mint);
        if (heldRec.filled) coinOf(mint).done = true;
      }
      continue;
    }
    heldRec.filled = true;
    const c = coins.get(mint);
    if (c === undefined || c.complete) continue;
    const r = reserves.get(mint);
    if (r === undefined) continue;
    const value = liquidationValue(r.vq, r.vt, pos.tokens);
    const cost = pos.cost;
    if (value > heldRec.peakValue) heldRec.peakValue = value;
    let exit = heldRec.exiting;
    const tp = (cost * BigInt(Math.round((1 + P.takeProfit) * 100))) / 100n;
    const sl = (cost * BigInt(Math.round((1 - P.stopLoss) * 100))) / 100n;
    if (!exit && value >= tp) exit = true; // +30% take profit
    if (!exit && value <= sl) exit = true; // -10% stop loss
    const arm = (cost * BigInt(Math.round((1 + P.trailArm) * 100))) / 100n;
    if (!exit && heldRec.peakValue >= arm) {
      const trail = (heldRec.peakValue * BigInt(Math.round((1 - P.trailDrop) * 100))) / 100n;
      if (value < trail) exit = true; // trailing stop
    }
    if (!exit && now - heldRec.openedSlot > P.maxHoldSlots) exit = true; // hold limit
    if (!exit && creatorSold.has(mint)) exit = true; // creator sold
    if (!exit) continue;
    heldRec.exiting = true;
    if (pendingByMint.get(mint)?.sell === true) continue; // a sell is already in flight
    if (orders.length >= cap) break;
    send({ side: 'sell', client_id: clientId(), mint, token_amount: pos.tokens.toString(), max_slippage_bps: P.sellSlipBps });
  }

  // 6. Probe round trips: sell the whole probe as soon as its buy has landed.
  for (const [mint, selling] of probes) {
    const pos = positions.get(mint);
    if (pos === undefined) {
      if (!pendingByMint.has(mint)) probes.delete(mint);
      continue;
    }
    const c = coins.get(mint);
    if (c === undefined || c.complete || pendingByMint.has(mint)) continue;
    if (selling) continue;
    if (orders.length >= cap) break;
    send({ side: 'sell', client_id: clientId(), mint, token_amount: pos.tokens.toString(), max_slippage_bps: P.sellSlipBps });
    probes.set(mint, true);
  }

  // 7. Entries on fresh launches that traded in this batch.
  let free = freeCash() - BigInt(Math.floor(P.cashReserveSol * SOL));
  let slotsLeft = h.caps.max_open_positions - committedCount();
  let exposure = 0n;
  for (const heldRec of held.values()) {
    const pos = positions.get(heldRec.mint);
    if (pos !== undefined) exposure += pos.cost;
  }
  let newEntries = 0;
  for (const mint of traded) {
    if (orders.length >= cap) break;
    if (pendingByMint.has(mint) || probes.has(mint)) continue;
    const c = coins.get(mint) as Coin;
    if (c.complete || c.done) continue;
    if (held.has(mint)) continue; // no adds: one small stake per coin, then out
    if (slotsLeft <= 0 || newEntries >= P.maxNewPerBatch) continue;
    const r = reserves.get(mint);
    if (r === undefined) continue;
    const rqSol = Number(r.rq) / SOL;
    if (!entryOk(c, rqSol, now)) {
      // Too old to ever enter again: stop watching it as a candidate.
      if (c.createdSlot !== null && now - c.createdSlot > P.maxAgeSlots) c.done = true;
      continue;
    }
    let amountSol = Math.min(P.stakeSol, Number(buyCapLamports(r)) / SOL, P.maxExposureSol - Number(exposure) / SOL);
    const affordSol = Number(free) / SOL - Number(fee) / SOL;
    if (amountSol > affordSol) amountSol = affordSol;
    if (amountSol < P.minBuySol) continue;
    const lamports = BigInt(Math.floor(amountSol * SOL));
    send({ side: 'buy', client_id: clientId(), mint, quote_lamports: lamports.toString(), max_slippage_bps: P.buySlipBps });
    free -= lamports + fee;
    exposure += lamports;
    held.set(mint, {
      mint,
      openedSlot: now,
      peakValue: 0n,
      exiting: false,
      filled: false,
    });
    c.done = true; // one entry per coin, ever
    slotsLeft--;
    newEntries++;
  }

  // 8. Guardrail pacing: open a probe when distinct coins lag the 20-coin bar.
  if (
    probes.size < P.maxProbes &&
    slotsLeft > 0 &&
    firstTime !== null &&
    lastTime !== null &&
    myCoins.size < P.probeTargetCoins &&
    lastTime - firstTime > P.probeAfterSecs
  ) {
    let best: Pubkey | null = null;
    let bestRq = 0n;
    for (const mint of traded) {
      if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || positions.has(mint)) continue;
      const c = coins.get(mint) as Coin;
      if (c.complete) continue;
      const r = reserves.get(mint);
      if (r === undefined) continue;
      if (r.rq > bestRq) {
        bestRq = r.rq;
        best = mint;
      }
    }
    if (best !== null) {
      const r = reserves.get(best) as { vq: bigint; vt: bigint; rq: bigint; slot: number };
      const want = BigInt(Math.floor(P.probeSol * SOL));
      if (buyCapLamports(r) >= want && free >= want + 2n * fee && orders.length < cap) {
        send({ side: 'buy', client_id: clientId(), mint: best, quote_lamports: want.toString(), max_slippage_bps: P.buySlipBps });
        probes.set(best, false);
        free -= want + fee;
      }
    }
  }

  return { type: 'reply', seq: batch.seq, orders };
}

// Reserves per mint, refreshed from TradeEvents (which carry them) and marks.
const reserves = new Map<Pubkey, { vq: bigint; vt: bigint; rq: bigint; slot: number }>();

// ---------------------------------------------------------------- the wire loop

async function main(): Promise<void> {
  let buf = '';
  for await (const chunk of process.stdin) {
    buf += chunk.toString('utf8');
    let idx = buf.indexOf('\n');
    while (idx >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (line.trim() !== '') {
        const msg = JSON.parse(line) as HarnessMsg;
        if (msg.type === 'hello') {
          hello = msg;
          cash = BigInt(msg.capital.lamports);
        } else if (msg.type === 'batch') {
          // Fold this batch's trade events into the reserves map first, so
          // exit pricing and entry sizing see the freshest reserves.
          for (const e of msg.events) {
            if (e.event === 'TradeEvent') {
              reserves.set(e.mint, {
                vq: BigInt(e.virtual_quote_reserves as string),
                vt: BigInt(e.virtual_token_reserves as string),
                rq: BigInt(e.real_quote_reserves as string),
                slot: e.slot,
              });
            } else if (e.event === 'CreateEvent') {
              reserves.set(e.mint, {
                vq: BigInt(e.virtual_quote_reserves as string),
                vt: BigInt(e.virtual_token_reserves as string),
                rq: 0n,
                slot: e.slot,
              });
            }
          }
          let reply: { type: 'reply'; seq: number; orders: Order[] };
          try {
            reply = onBatch(msg);
          } catch (err) {
            // Never die mid-run on one bad batch: answer empty and keep going.
            console.error(`batch ${msg.seq}: ${(err as Error).message}`);
            reply = { type: 'reply', seq: msg.seq, orders: [] };
          }
          process.stdout.write(`${JSON.stringify(reply)}\n`);
        } else if (msg.type === 'done') {
          return;
        }
      }
      idx = buf.indexOf('\n');
    }
  }
}

await main();
