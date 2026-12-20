/**
 * WasmEngine — the C++ core compiled to WebAssembly, behind the same interface
 * as the JavaScript MatchingEngine, so the demo and tools can swap engines.
 *
 * Usage:
 *   const module = await loadLadderCore();          // null if the .wasm build is absent
 *   const engine = new WasmEngine(module, { maxOrders, selfMatch, listener });
 *
 * The module holds one global book; creating a WasmEngine resets it.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  const STRIDE = 8;
  const noop = () => {};

  /**
   * Load the Emscripten module. In the browser it expects js/engine/ladder-core.js
   * to have been loaded (defines the global LadderCore factory); in Node pass the
   * path to ladder-core.js. Resolves to null if unavailable.
   */
  async function loadLadderCore(nodePath) {
    try {
      let factory = root.LadderCore;
      if (!factory && nodePath && typeof require === 'function') factory = require(nodePath);
      if (typeof factory !== 'function') return null;
      return await factory();
    } catch (err) {
      if (typeof console !== 'undefined') console.warn('[WasmEngine] C++ core unavailable:', err && err.message);
      return null;
    }
  }

  class WasmEngine {
    constructor(mod, options = {}) {
      this.m = mod;
      const l = options.listener || {};
      this._onAccept = l.onAccept || noop;
      this._onReject = l.onReject || noop;
      this._onTrade = l.onTrade || noop;
      this._onCancel = l.onCancel || noop;
      this._onModify = l.onModify || noop;
      mod._ldr_init(options.maxOrders || (1 << 20), options.selfMatch || 0);
    }

    get name() { return 'C++ (WebAssembly)'; }

    addLimit(id, owner, side, price, qty, ts = 0) { return this._call(this.m._ldr_add_limit(id, owner, side, price, qty, ts)); }
    addMarket(id, owner, side, qty, priceCap = 0, ts = 0) { return this._call(this.m._ldr_add_market(id, owner, side, qty, priceCap, ts)); }
    cancel(id) { return this._call(this.m._ldr_cancel(id)); }
    modify(id, price, qty, ts = 0) { return this._call(this.m._ldr_modify(id, price, qty, ts)); }

    bestPrice(side) { return this.m._ldr_best_price(side); }
    bestBid() { return this.bestPrice(0); }
    bestAsk() { return this.bestPrice(1); }
    levelCount(side) { return this.m._ldr_level_count(side); }
    orderCount() { return this.m._ldr_order_count(); }
    queueAhead(id) { return this.m._ldr_queue_ahead(id); }

    depth(side, n) {
      const want = Number.isFinite(n) ? n : this.levelCount(side);
      const k = this.m._ldr_depth(side, want);
      const base = this.m._ldr_depth_ptr() >> 3;
      const heap = this.m.HEAPF64;
      const out = new Array(k);
      for (let i = 0; i < k; i++) out[i] = { price: heap[base + i * 3], qty: heap[base + i * 3 + 1], count: heap[base + i * 3 + 2] };
      return out;
    }

    getOrder(id) {
      if (!this.m._ldr_get_order(id)) return null;
      const base = this.m._ldr_depth_ptr() >> 3;
      const h = this.m.HEAPF64;
      return { id, owner: h[base], side: h[base + 1], price: h[base + 2], qty: h[base + 3] };
    }

    dispose() {}

    // Drain the event buffer and dispatch to the listener in order.
    _call(ok) {
      const n = this.m._ldr_events_len();
      if (n > 0) {
        // Read HEAPF64 after the call: memory growth replaces the view.
        const heap = this.m.HEAPF64;
        let p = this.m._ldr_events_ptr() >> 3;
        for (let i = 0; i < n; i++, p += STRIDE) {
          switch (heap[p]) {
            case 1: this._onAccept(heap[p + 1], heap[p + 2], heap[p + 3], heap[p + 4], heap[p + 5], heap[p + 6]); break;
            case 2: this._onReject(heap[p + 1], heap[p + 2]); break;
            case 3: this._onTrade(heap[p + 1], heap[p + 2], heap[p + 3], heap[p + 4], heap[p + 5], heap[p + 6], heap[p + 7]); break;
            case 4: this._onCancel(heap[p + 1], heap[p + 2], heap[p + 3]); break;
            case 5: this._onModify(heap[p + 1], heap[p + 2], heap[p + 3], heap[p + 4] === 1); break;
          }
        }
        this.m._ldr_events_clear();
      }
      return ok === 1;
    }
  }

  return { WasmEngine, loadLadderCore };
});
