/**
 * Local development server.
 *
 * Ladder runs entirely in the browser: it connects straight to Binance's public
 * market-data WebSocket and runs the matching engine client-side (the C++ core
 * compiled to WebAssembly, or the JavaScript engine). This server only serves
 * the static files, exactly like GitHub Pages does in production.
 */
'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const app = express();

app.use(express.static(path.join(__dirname, '..', 'public')));

app.listen(PORT, () => {
  console.log(`Ladder running at http://localhost:${PORT}`);
  if (!fs.existsSync(path.join(__dirname, '..', 'public', 'js', 'engine', 'ladder-core.js'))) {
    console.log('Tip: run `npm run build:wasm` (needs emsdk) to enable the C++ engine in the browser.');
  }
});
