#!/usr/bin/env node
'use strict';

/**
 * Cross-check: the C++ engine, the JavaScript engine and (if built) the C++
 * core compiled to WebAssembly must produce byte-identical event logs — every
 * trade, cancel, modify and reject, plus the final book — for the same input.
 *
 *   node tools/cross-check.js [files...] [--cpp path/to/ladder_replay] [--wasm]
 *
 * With no files it checks the committed recording and a freshly generated
 * synthetic workload. Exits non-zero on any difference.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { replay } = require('./replay');
const { generate } = require('./gen-synthetic');

const root = path.resolve(__dirname, '..');
const exe = process.platform === 'win32' ? '.exe' : '';

function defaultCpp() {
  for (const p of [path.join(root, 'core', 'build', `ladder_replay${exe}`), path.join(root, 'core', 'build', 'Release', `ladder_replay${exe}`)]) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function sha(s) {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
}

function firstDiff(a, b) {
  const la = a.split('\n');
  const lb = b.split('\n');
  for (let i = 0; i < Math.max(la.length, lb.length); i++) {
    if (la[i] !== lb[i]) return `line ${i + 1}:\n    first:  ${la[i]}\n    second: ${lb[i]}`;
  }
  return 'lengths differ';
}

async function main() {
  const argv = process.argv.slice(2);
  let cpp = null, wasm = false;
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--cpp') cpp = argv[++i];
    else if (argv[i] === '--wasm') wasm = true;
    else files.push(argv[i]);
  }
  cpp = cpp || defaultCpp();
  if (!cpp) throw new Error('ladder_replay not found; build core/ first or pass --cpp <path>');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ladder-xcheck-'));
  if (files.length === 0) {
    const sample = path.join(root, 'data', 'btcusdt-sample.ldr');
    if (fs.existsSync(sample)) files.push(sample);
    const synth = path.join(tmp, 'synthetic-200k.ldr');
    generate({ events: 200000, seed: 7, out: synth, symbol: 'SYNTH' });
    files.push(synth);
  }

  let failed = false;
  for (const file of files) {
    const cppLog = path.join(tmp, 'cpp.log');
    const r = spawnSync(cpp, [file, '--log', cppLog], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`ladder_replay failed on ${file}:\n${r.stderr}`);
    const cppText = fs.readFileSync(cppLog, 'utf8');

    const results = [['C++', cppText]];
    results.push(['JavaScript', (await replay(file, { engine: 'js' })).log.text()]);
    if (wasm) results.push(['WebAssembly', (await replay(file, { engine: 'wasm' })).log.text()]);

    const lines = cppText.split('\n').length - 1;
    const trades = (cppText.match(/^T /gm) || []).length;
    console.log(`\n${path.basename(file)}: ${lines} log lines, ${trades} trades`);
    for (const [name, text] of results) {
      const same = text === cppText;
      console.log(`  ${same ? 'match' : 'DIFF '}  ${name.padEnd(12)} sha256 ${sha(text)}`);
      if (!same) {
        failed = true;
        console.log(`    vs C++, ${firstDiff(cppText, text)}`);
      }
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  if (failed) {
    console.error('\ncross-check FAILED');
    process.exit(1);
  }
  console.log('\ncross-check passed: all engines produced identical fills and final books');
}

main().catch((err) => { console.error(`error: ${err.message}`); process.exit(1); });
