#!/usr/bin/env node
'use strict';

/**
 * Deterministic synthetic order flow for benchmarks and cross-checks.
 *
 *   node tools/gen-synthetic.js --events 2000000 --seed 42 --out data/synthetic-2m.ldr
 *
 * Shape (roughly what an exchange's order entry looks like):
 *   new limit orders vs cancels self-balance around ~20,000 resting orders;
 *        limits are mostly passive (geometric distance from mid), ~5% cross;
 *   ~8% modifies (half reduce-in-place, half reprice);
 *   ~7% market orders.
 *   The mid price random-walks so the book keeps moving.
 * The generator runs the JS engine alongside so it only cancels/modifies orders
 * that are actually still resting, like a real participant would.
 */
const path = require('path');
const { EventWriter, EventType } = require('./lib/event-file');
const { MatchingEngine } = require(path.join(__dirname, '..', 'public', 'js', 'engine', 'matching-engine.js'));

function parseArgs(argv) {
  const a = { events: 1000000, seed: 42, out: null, symbol: 'SYNTH' };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--events') a.events = Number(argv[++i]);
    else if (k === '--seed') a.seed = Number(argv[++i]);
    else if (k === '--out') a.out = argv[++i];
    else if (k === '--symbol') a.symbol = argv[++i];
    else throw new Error(`unknown argument ${k}`);
  }
  if (!a.out) throw new Error('usage: gen-synthetic.js --events N --seed S --out file.ldr');
  return a;
}

// Small, fast, seedable PRNG (mulberry32) so output is identical everywhere.
function rng(seed) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6D2B79F5) >>> 0;
    let x = Math.imul(t ^ (t >>> 15), 1 | t);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function generate({ events, seed, out, symbol }) {
  const rand = rng(seed);
  const TICK = 1000000;          // 0.01 in 1e8 fixed point
  const LOT = 100000;            // 0.001
  let mid = 10000000 * TICK;     // 100,000.00
  const TARGET = 20000;          // steady-state resting orders
  const live = [];               // live order IDs (swap-remove)
  const pos = new Map();         // id -> index in live
  const forget = (id) => {
    const i = pos.get(id);
    if (i === undefined) return;
    const last = live.pop();
    if (last !== id) { live[i] = last; pos.set(last, i); }
    pos.delete(id);
  };
  const engine = new MatchingEngine({
    maxOrders: events + 16,
    listener: {
      onTrade: (taker, maker) => { if (!engine.orders.has(maker)) forget(maker); },
      onCancel: (id) => forget(id),
    },
  });
  const w = new EventWriter(out, symbol);
  let nextId = 1;
  let ts = 1_700_000_000_000_000;
  const geometric = (p) => Math.floor(Math.log(1 - rand()) / Math.log(1 - p));
  const lots = () => (1 + geometric(0.25)) * LOT;

  for (let n = 0; n < events; n++) {
    ts += 1 + Math.floor(rand() * 200);
    if (rand() < 0.02) mid += (rand() < 0.5 ? -1 : 1) * TICK * (1 + geometric(0.5));
    const r = rand();
    // Adds vs cancels self-balance around TARGET resting orders, so the book
    // stays realistically deep (hundreds of levels) for the whole run.
    const addShare = live.length < TARGET ? 0.80 : 0.40;
    let e;
    if (r < 0.85 * addShare || live.length < 50) {
      const side = rand() < 0.5 ? 0 : 1;
      const aggressive = rand() < 0.05;
      const dist = (aggressive ? -(1 + geometric(0.6)) : 1 + geometric(0.03)) * TICK;
      const price = side === 0 ? mid - dist : mid + dist;
      e = { type: EventType.Limit, id: nextId++, side, price, qty: lots(), owner: 0 };
    } else if (r < 0.85) {
      const id = live[Math.floor(rand() * live.length)];
      e = { type: EventType.Cancel, id, side: 0, price: 0, qty: 0, owner: 0 };
    } else if (r < 0.93) {
      const id = live[Math.floor(rand() * live.length)];
      const o = engine.getOrder(id);
      const reprice = rand() < 0.5;
      const price = reprice ? o.price + (rand() < 0.5 ? -1 : 1) * TICK * (1 + geometric(0.5)) : o.price;
      const qty = reprice ? lots() : Math.max(LOT, o.qty - LOT * (1 + geometric(0.5)));
      e = { type: EventType.Modify, id, side: o.side, price: price > 0 ? price : o.price, qty, owner: 0 };
    } else {
      const side = rand() < 0.5 ? 0 : 1;
      e = { type: EventType.Market, id: nextId++, side, price: 0, qty: lots() * 2, owner: 0 };
    }
    e.ts = ts;

    w.write(e);
    switch (e.type) {
      case EventType.Limit:
        engine.addLimit(e.id, 0, e.side, e.price, e.qty, ts);
        if (engine.orders.has(e.id)) { pos.set(e.id, live.length); live.push(e.id); }
        break;
      case EventType.Market: engine.addMarket(e.id, 0, e.side, e.qty, 0, ts); break;
      case EventType.Cancel: engine.cancel(e.id); break;
      case EventType.Modify:
        engine.modify(e.id, e.price, e.qty, ts);
        if (!engine.orders.has(e.id)) forget(e.id);
        break;
    }
  }
  w.close();
  return { events: w.count, resting: engine.orderCount() };
}

if (require.main === module) {
  const args = parseArgs(process.argv);
  const t0 = Date.now();
  const r = generate(args);
  console.log(`wrote ${r.events} events to ${args.out} (${r.resting} resting at end) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

module.exports = { generate };
