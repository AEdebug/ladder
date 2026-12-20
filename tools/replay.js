#!/usr/bin/env node
'use strict';

/**
 * Replay a .ldr event file through the JavaScript engine (or the C++ core
 * compiled to WebAssembly).
 *
 *   node tools/replay.js <file.ldr> [--engine js|wasm] [--speed 1|10|max] [--log out.txt]
 *
 * --log writes the canonical event log, byte-compatible with ladder_replay's.
 */
const fs = require('fs');
const path = require('path');
const { readEventFile, applyEvent } = require('./lib/event-file');
const { LogListener } = require('./lib/log-listener');
const { MatchingEngine } = require('../public/js/engine/matching-engine.js');
const { WasmEngine, loadLadderCore } = require('../public/js/engine/wasm-engine.js');

const WASM_PATH = path.join(__dirname, '..', 'public', 'js', 'engine', 'ladder-core.js');

async function createEngine(kind, options) {
  if (kind === 'js') return new MatchingEngine(options);
  if (kind === 'wasm') {
    const mod = await loadLadderCore(WASM_PATH);
    if (!mod) throw new Error(`WASM core not found at ${WASM_PATH} (run: npm run build:wasm)`);
    return new WasmEngine(mod, options);
  }
  throw new Error(`unknown engine "${kind}" (use js or wasm)`);
}

/** Replay a whole file; returns { log, listener, engine, elapsed }. */
async function replay(file, { engine: kind = 'js', speed = 0, maxOrders = 1 << 20 } = {}) {
  const { events } = readEventFile(file);
  const log = new LogListener();
  const engine = await createEngine(kind, { maxOrders, listener: log.handlers });
  const t0 = process.hrtime.bigint();
  const ts0 = events.length ? events.ts[0] : 0;
  for (let i = 0; i < events.length; i++) {
    if (speed > 0) {
      const dueNs = BigInt(Math.round(((events.ts[i] - ts0) / speed) * 1000));
      while (process.hrtime.bigint() - t0 < dueNs) {
        const waitMs = Number((dueNs - (process.hrtime.bigint() - t0)) / 1000000n);
        if (waitMs > 1) await new Promise((r) => setTimeout(r, waitMs - 1));
      }
    }
    applyEvent(engine, events, i);
  }
  const elapsed = Number(process.hrtime.bigint() - t0) / 1e9;
  log.writeFinalBook(engine);
  return { log, engine, elapsed, events: events.length };
}

async function main() {
  const argv = process.argv.slice(2);
  let file = null, logPath = null, speed = 0, kind = 'js';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--log') logPath = argv[++i];
    else if (a === '--speed') { const v = argv[++i]; speed = v === 'max' ? 0 : Number(v); }
    else if (a === '--engine') kind = argv[++i];
    else if (!file && !a.startsWith('-')) file = a;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!file) {
    console.error('usage: node tools/replay.js <file.ldr> [--engine js|wasm] [--speed 1|10|max] [--log out.txt]');
    process.exit(2);
  }
  const r = await replay(file, { engine: kind, speed });
  const l = r.log;
  console.log(`engine     ${r.engine.name}`);
  console.log(`events     ${r.events}`);
  console.log(`trades     ${l.trades}`);
  console.log(`cancels    ${l.cancels}`);
  console.log(`modifies   ${l.modifies}`);
  console.log(`rejects    ${l.rejects}`);
  console.log(`resting    ${r.engine.orderCount()} orders, ${r.engine.levelCount(0)} bid / ${r.engine.levelCount(1)} ask levels`);
  console.log(`best       ${r.engine.bestBid()} / ${r.engine.bestAsk()}`);
  console.log(`elapsed    ${r.elapsed.toFixed(3)} s`);
  if (logPath) fs.writeFileSync(logPath, l.text());
}

if (require.main === module) {
  main().catch((err) => { console.error(`error: ${err.message}`); process.exit(1); });
}

module.exports = { replay, createEngine };
