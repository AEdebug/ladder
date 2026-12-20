#!/usr/bin/env node
'use strict';

/**
 * Benchmark the JavaScript engine (or the WASM build) with the same method as
 * core/tools/bench.cpp: preload events, a sizing pass, N untimed-per-event
 * throughput runs (median), then one run timing every event with
 * process.hrtime.bigint(). Peak RSS from process.resourceUsage().maxRSS.
 *
 *   node tools/bench-js.js <file.ldr> [--engine js|wasm] [--runs N] [--json out.json] [--label name]
 */
const fs = require('fs');
const { readEventFile, applyEvent } = require('./lib/event-file');
const { createEngine } = require('./replay');

function counting() {
  const c = { trades: 0 };
  return { c, listener: { onTrade: () => { c.trades++; } } };
}

async function bench(file, { engine: kind = 'js', runs = 5, label = file } = {}) {
  const { events } = readEventFile(file);
  const n = events.length;
  if (n === 0) throw new Error(`no events in ${file}`);

  // Sizing pass (also warms up the JIT).
  let peak = 0;
  let trades;
  {
    const { c, listener } = counting();
    const eng = await createEngine(kind, { maxOrders: n + 16, listener });
    for (let i = 0; i < n; i++) {
      applyEvent(eng, events, i);
      const k = eng.orderCount();
      if (k > peak) peak = k;
    }
    trades = c.trades;
  }
  const maxOrders = Math.max(1024, peak + (peak >> 2));
  // Same rule as the C++ bench: replay short files until >= 1M orders per run.
  const passes = Math.max(1, Math.ceil(1e6 / n));

  // One untimed warm-up run so the JIT has compiled the hot path.
  for (let p = 0; p < passes; p++) {
    const eng = await createEngine(kind, { maxOrders, listener: counting().listener });
    for (let i = 0; i < n; i++) applyEvent(eng, events, i);
  }

  const eps = [];
  for (let r = 0; r < runs; r++) {
    let s = 0;
    for (let p = 0; p < passes; p++) {
      const { c, listener } = counting();
      const eng = await createEngine(kind, { maxOrders, listener });
      const t0 = process.hrtime.bigint();
      for (let i = 0; i < n; i++) applyEvent(eng, events, i);
      s += Number(process.hrtime.bigint() - t0) / 1e9;
      if (c.trades !== trades) throw new Error('non-deterministic replay');
    }
    eps.push((n * passes) / s);
  }
  const median = [...eps].sort((a, b) => a - b)[eps.length >> 1];

  const samples = n * passes;
  const lat = new Float64Array(samples);
  for (let p = 0; p < passes; p++) {
    const { listener } = counting();
    const eng = await createEngine(kind, { maxOrders, listener });
    for (let i = 0; i < n; i++) {
      const t0 = process.hrtime.bigint();
      applyEvent(eng, events, i);
      lat[p * n + i] = Number(process.hrtime.bigint() - t0);
    }
  }
  const overhead = new Float64Array(100000);
  for (let i = 0; i < overhead.length; i++) {
    const t0 = process.hrtime.bigint();
    overhead[i] = Number(process.hrtime.bigint() - t0);
  }
  overhead.sort();
  let sum = 0;
  for (let i = 0; i < samples; i++) sum += lat[i];
  lat.sort();
  const pct = (p) => lat[Math.min(samples - 1, Math.ceil(p * samples) - 1)];

  return {
    engine: kind === 'js' ? 'js' : 'wasm',
    runtime: `node ${process.version}`,
    label,
    events: n,
    passes,
    runs,
    throughput_eps: median,
    throughput_runs: eps,
    latency_ns: { p50: pct(0.5), p99: pct(0.99), p999: pct(0.999), max: lat[samples - 1], mean: sum / samples },
    timer: 'process.hrtime.bigint',
    timer_overhead_ns: overhead[overhead.length >> 1],
    peak_resting_orders: peak,
    peak_rss_bytes: process.resourceUsage().maxRSS * 1024,
    trades,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const opts = {};
  let file = null, json = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--engine') opts.engine = argv[++i];
    else if (a === '--runs') opts.runs = Number(argv[++i]);
    else if (a === '--json') json = argv[++i];
    else if (a === '--label') opts.label = argv[++i];
    else if (!file) file = a;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!file) throw new Error('usage: node tools/bench-js.js <file.ldr> [--engine js|wasm] [--runs N] [--json out.json]');
  const r = await bench(file, opts);
  const L = r.latency_ns;
  console.log(`workload        ${r.label} (${r.events} events)`);
  console.log(`throughput      ${r.throughput_eps.toFixed(0)} events/s (median of ${r.runs} runs, ${r.passes} pass${r.passes === 1 ? '' : 'es'} each)`);
  console.log(`latency         p50 ${L.p50.toFixed(0)} ns | p99 ${L.p99.toFixed(0)} ns | p99.9 ${L.p999.toFixed(0)} ns | max ${L.max.toFixed(0)} ns (overhead ${r.timer_overhead_ns.toFixed(0)} ns)`);
  console.log(`memory          peak RSS ${(r.peak_rss_bytes / 1048576).toFixed(1)} MiB, peak resting ${r.peak_resting_orders} orders`);
  console.log(`trades          ${r.trades}`);
  if (json) fs.writeFileSync(json, JSON.stringify(r, null, 2) + '\n');
}

if (require.main === module) {
  main().catch((err) => { console.error(`error: ${err.message}`); process.exit(1); });
}

module.exports = { bench };
