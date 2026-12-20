#!/usr/bin/env node
'use strict';

/**
 * Compile the C++ core to WebAssembly with Emscripten.
 *   node tools/build-wasm.js            -> public/js/engine/ladder-core.js
 * Requires em++ on PATH (activate emsdk first) or $EMSDK set.
 */
const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const root = path.resolve(__dirname, '..');
const out = path.join(root, 'public', 'js', 'engine', 'ladder-core.js');

const exported = [
  'ldr_init', 'ldr_add_limit', 'ldr_add_market', 'ldr_cancel', 'ldr_modify',
  'ldr_events_ptr', 'ldr_events_len', 'ldr_events_clear',
  'ldr_best_price', 'ldr_order_count', 'ldr_level_count', 'ldr_queue_ahead',
  'ldr_get_order', 'ldr_depth', 'ldr_depth_ptr',
].map((f) => '_' + f).join(',');

const args = [
  '-O3', '-std=c++20', '-fno-exceptions', '-fno-rtti',
  '-I', path.join(root, 'core', 'include'),
  path.join(root, 'core', 'wasm', 'ladder_wasm.cpp'),
  '-o', out,
  '-sMODULARIZE=1',
  '-sEXPORT_NAME=LadderCore',
  '-sSINGLE_FILE=1',            // embed the .wasm in the .js: one file to serve, no MIME/path issues
  '-sENVIRONMENT=web,worker,node',
  '-sALLOW_MEMORY_GROWTH=1',
  '-sINITIAL_MEMORY=33554432',
  '-sFILESYSTEM=0',
  `-sEXPORTED_FUNCTIONS=${exported}`,
  '-sEXPORTED_RUNTIME_METHODS=HEAPF64',
];

function findEmxx() {
  // Newer Windows releases ship em++.exe, older ones em++.bat.
  const names = process.platform === 'win32' ? ['em++.exe', 'em++.bat'] : ['em++'];
  if (process.env.EMSDK) {
    for (const n of names) {
      const p = path.join(process.env.EMSDK, 'upstream', 'emscripten', n);
      if (fs.existsSync(p)) return p;
    }
  }
  return 'em++';  // rely on PATH (PATHEXT resolves the extension on Windows)
}

// em++ runs on Python (and Node). emsdk's activation script points it at the
// copies emsdk bundles; when only $EMSDK is set, do the same here so the build
// doesn't fall back to a missing system Python.
function useBundledTools() {
  if (!process.env.EMSDK) return;
  const pick = (dir, ...rel) => {
    const base = path.join(process.env.EMSDK, dir);
    if (!fs.existsSync(base)) return null;
    for (const v of fs.readdirSync(base).sort().reverse()) {
      const p = path.join(base, v, ...rel);
      if (fs.existsSync(p)) return p;
    }
    return null;
  };
  const exe = process.platform === 'win32' ? '.exe' : '';
  if (!process.env.EMSDK_PYTHON) {
    const py = pick('python', `python${exe}`) || pick('python', 'bin', 'python3');
    if (py) process.env.EMSDK_PYTHON = py;
  }
  if (!process.env.EMSDK_NODE) {
    const node = pick('node', 'bin', `node${exe}`);
    if (node) process.env.EMSDK_NODE = node;
  }
}

useBundledTools();
const emxx = findEmxx();
console.log(`> ${emxx} ${args.join(' ')}`);
// A .bat (or bare name resolved through PATHEXT) needs a shell on Windows; a real .exe doesn't.
const needsShell = process.platform === 'win32' && !emxx.toLowerCase().endsWith('.exe');
const r = spawnSync(emxx, args, { stdio: 'inherit', shell: needsShell });
if (r.status !== 0) {
  console.error('\nWASM build failed. Is emsdk installed and activated? (https://emscripten.org/docs/getting_started/)');
  process.exit(r.status || 1);
}
console.log(`\nwrote ${path.relative(root, out)} (${(fs.statSync(out).size / 1024).toFixed(1)} KiB)`);
