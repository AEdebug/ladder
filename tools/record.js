#!/usr/bin/env node
'use strict';

/**
 * Record Ladder's live Binance feed to a binary .ldr file.
 *
 *   node tools/record.js --symbol btcusdt --seconds 300 --out data/btcusdt.ldr
 *
 * The raw depth20@100ms snapshots and trade prints go through the same
 * L2Synthesizer the live demo uses, producing an order-by-order stream (adds,
 * cancels, modifies, market orders). That stream is what gets recorded, so a
 * replay feeds every engine exactly the orders the live book saw. The JS
 * engine runs alongside during recording because the synthesizer needs fill
 * feedback to know which of its orders are still resting.
 *
 * Requires Node 22+ (built-in WebSocket).
 */
const path = require('path');
const { EventWriter } = require('./lib/event-file');
const { MatchingEngine } = require('../public/js/engine/matching-engine.js');
const { L2Synthesizer } = require('../public/js/engine/l2-synthesizer.js');
const { parseFixed } = require('../public/js/engine/fixed-point.js');

const ENDPOINT = 'wss://data-stream.binance.vision/stream?streams=';

function parseArgs(argv) {
  const a = { symbol: 'btcusdt', seconds: 300, out: null };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--symbol') a.symbol = argv[++i].toLowerCase();
    else if (k === '--seconds') a.seconds = Number(argv[++i]);
    else if (k === '--out') a.out = argv[++i];
    else throw new Error(`unknown argument ${k}`);
  }
  a.out = a.out || path.join('data', `${a.symbol}-${new Date().toISOString().replace(/[:.]/g, '-')}.ldr`);
  return a;
}

function main() {
  if (typeof WebSocket !== 'function') {
    console.error('This recorder needs Node 22+ (built-in WebSocket).');
    process.exit(1);
  }
  const { symbol, seconds, out } = parseArgs(process.argv);
  const writer = new EventWriter(out, symbol);
  let synth = null;
  const engine = new MatchingEngine({
    listener: {
      onTrade: (taker, maker, price, qty) => { synth.onFill(maker, qty); synth.onFill(taker, qty); },
    },
  });
  synth = new L2Synthesizer({
    submit: (e) => {
      writer.write(e);
      switch (e.type) {
        case 1: engine.addLimit(e.id, e.owner, e.side, e.price, e.qty, e.ts); break;
        case 2: engine.addMarket(e.id, e.owner, e.side, e.qty, e.price, e.ts); break;
        case 3: engine.cancel(e.id); break;
        case 4: engine.modify(e.id, e.price, e.qty, e.ts); break;
      }
    },
  });

  let depthMsgs = 0, tradeMsgs = 0;
  const ws = new WebSocket(`${ENDPOINT}${symbol}@depth20@100ms/${symbol}@trade`);
  const nowUs = () => Math.round((performance.timeOrigin + performance.now()) * 1000);
  const toLevels = (rows) => rows.map(([p, q]) => [parseFixed(p), parseFixed(q)]).filter(([, q]) => q > 0);

  ws.onopen = () => console.log(`recording ${symbol.toUpperCase()} for ${seconds}s -> ${out}`);
  ws.onmessage = (msg) => {
    const { stream, data } = JSON.parse(msg.data);
    if (stream.includes('@depth')) {
      depthMsgs++;
      synth.applyDepth(toLevels(data.bids), toLevels(data.asks), nowUs());
    } else if (stream.includes('@trade') && depthMsgs > 0) {  // trades only once a book exists
      tradeMsgs++;
      synth.applyTrade(parseFixed(data.p), parseFixed(data.q), data.m ? 1 : 0, nowUs());
    }
  };
  ws.onerror = (e) => console.error('websocket error:', e.message || e.type);

  const progress = setInterval(() => {
    process.stdout.write(`\r  ${depthMsgs} snapshots, ${tradeMsgs} trades, ${writer.count} events`);
  }, 1000);

  const finish = () => {
    clearInterval(progress);
    try { ws.close(); } catch { /* ignore */ }
    writer.close();
    console.log(`\nwrote ${writer.count} events (${depthMsgs} snapshots, ${tradeMsgs} trades) to ${out}`);
    process.exit(0);
  };
  setTimeout(finish, seconds * 1000);
  process.on('SIGINT', finish);
}

main();
