/**
 * LocalBackend — the whole Ladder pipeline, running in the browser.
 *
 *   Binance WebSocket (depth20@100ms + trades)
 *     -> L2Synthesizer (aggregated levels -> individual orders)
 *     -> matching engine: C++ core compiled to WebAssembly, or the JS engine
 *     -> UI (book, depth chart, metrics, the user's simulated orders)
 *
 * The user's orders go into the same engine as the synthesized market
 * liquidity, so they get a real queue position, trade against real resting
 * size and fill when real trade prints reach them.
 *
 * Exposes a small Socket.IO-style on/emit API so the UI modules stay decoupled.
 */

class LocalBackend {
  constructor(options = {}) {
    this.symbol = (options.symbol || 'btcusdt').toLowerCase();
    this.updateIntervalMs = options.updateIntervalMs || 200;
    this.endpoints = options.endpoints || ['wss://data-stream.binance.vision', 'wss://stream.binance.us:9443'];
    this.endpointIndex = 0;
    this.supportedSymbols = ['btcusdt', 'ethusdt', 'bnbusdt', 'solusdt', 'xrpusdt', 'adausdt', 'dogeusdt', 'avaxusdt', 'dotusdt', 'linkusdt'];

    this.USER = 1;              // owner ID of the person using the demo
    this.nextUserId = 1e12;     // user order IDs live in their own range

    this._handlers = {};
    this.ws = null;
    this.isConnected = false;
    this.reconnectAttempts = 0;
    this._reconnectTimer = null;
    this._receivedOnThisSocket = false;

    this.wasm = null;
    this.engineKind = null;
    this.metrics = new MetricsEngine({ historySize: 600 });
    this.recentTrades = [];
    this.updateCount = 0;

    setTimeout(() => this._start(), 0);  // let the UI attach handlers first
  }

  // ── Socket.IO-style API ──────────────────────────────────

  on(event, handler) {
    (this._handlers[event] = this._handlers[event] || []).push(handler);
    return this;
  }

  emit(event, data) {
    switch (event) {
      case 'place-order': return this._placeOrder(data);
      case 'cancel-order': return this._cancelOrder(data);
      case 'change-symbol': return this._changeSymbol(data);
      case 'change-engine': return this._changeEngine(data);
    }
  }

  _fire(event, payload) {
    for (const h of this._handlers[event] || []) {
      try { h(payload); } catch (err) { console.error(`[LocalBackend] ${event} handler failed:`, err); }
    }
  }

  // ── Startup and engine selection ─────────────────────────

  async _start() {
    this._fire('connect');
    this.wasm = await loadLadderCore();
    this._buildPipeline(this.wasm ? 'wasm' : 'js');
    this._connectFeed();
    setInterval(() => this._pushUpdate(), this.updateIntervalMs);
  }

  /** (Re)create engine + synthesizer. The book refills from the next snapshot (~100 ms). */
  _buildPipeline(kind) {
    if (kind === 'wasm' && !this.wasm) kind = 'js';
    this.engineKind = kind;
    this.userOrders = new Map();
    this.engineTrades = 0;
    this._latWindow = null;  // restart the latency average for the new engine
    this._pendingFills = null;
    // The new book is empty until the next depth snapshot (~100 ms); until then
    // don't publish it, replay trade prints into it, or accept orders.
    this._synced = false;

    const listener = {
      onTrade: (taker, maker, price, qty, takerSide, takerOwner, makerOwner) => {
        this.engineTrades++;
        this.synth.onFill(maker, qty);
        this.synth.onFill(taker, qty);
        if (makerOwner === this.USER) this._userFill(maker, takerSide ^ 1, price, qty);
        if (takerOwner === this.USER) this._userFill(taker, takerSide, price, qty);
      },
      onCancel: (id, remaining, reason) => {
        if (!this.userOrders.has(id)) return;
        this.userOrders.delete(id);
        this._fire('order-cancelled', { success: true, orderId: id, reason });
      },
    };
    const options = { maxOrders: 1 << 16, selfMatch: SelfMatchPolicy.CancelIncoming, listener };
    this.engine = kind === 'wasm' ? new WasmEngine(this.wasm, options) : new MatchingEngine(options);

    this.synth = new L2Synthesizer({
      submit: (e) => {
        switch (e.type) {
          case 1: this.engine.addLimit(e.id, e.owner, e.side, e.price, e.qty, e.ts); break;
          case 2: this.engine.addMarket(e.id, e.owner, e.side, e.qty, e.price, e.ts); break;
          case 3: this.engine.cancel(e.id); break;
          case 4: this.engine.modify(e.id, e.price, e.qty, e.ts); break;
        }
      },
    });

    this._fire('engine-info', { active: kind, name: this.engine.name, wasmAvailable: !!this.wasm });
    this._fire('orders-reset');
  }

  _changeEngine(data) {
    const kind = data && data.engine === 'wasm' ? 'wasm' : 'js';
    if (kind === this.engineKind) return;
    this._buildPipeline(kind);
  }

  // ── Binance feed ─────────────────────────────────────────

  _connectFeed() {
    const base = this.endpoints[this.endpointIndex];
    const ws = new WebSocket(`${base}/stream?streams=${this.symbol}@depth20@100ms/${this.symbol}@trade`);
    this.ws = ws;
    this._receivedOnThisSocket = false;

    ws.onopen = () => {
      if (ws !== this.ws) return;
      this.isConnected = true;
      this.reconnectAttempts = 0;
      this._fire('feed-status', { connected: true, symbol: this.symbol });
    };
    ws.onmessage = (event) => {
      if (ws !== this.ws) return;
      this._receivedOnThisSocket = true;
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (!msg || !msg.stream || !msg.data) return;
      if (msg.stream.includes('@depth')) this._onDepth(msg.data);
      else if (msg.stream.includes('@trade')) this._onTrade(msg.data);
    };
    ws.onclose = () => {
      if (ws !== this.ws) return;
      this.isConnected = false;
      if (!this._receivedOnThisSocket) this.endpointIndex = (this.endpointIndex + 1) % this.endpoints.length;
      this._fire('feed-status', { connected: false, symbol: this.symbol, error: 'Reconnecting…' });
      clearTimeout(this._reconnectTimer);
      this.reconnectAttempts++;
      this._reconnectTimer = setTimeout(() => this._connectFeed(), Math.min(1000 * 2 ** (this.reconnectAttempts - 1), 30000));
    };
    ws.onerror = () => {};
  }

  _closeFeed() {
    clearTimeout(this._reconnectTimer);
    const ws = this.ws;
    this.ws = null;
    this.isConnected = false;
    if (ws) { try { ws.close(); } catch { /* ignore */ } }
  }

  _onDepth(data) {
    const toLevels = (rows) => (rows || []).map(([p, q]) => [parseFixed(p), parseFixed(q)]).filter(([, q]) => q > 0);
    const bids = toLevels(data.bids);
    const asks = toLevels(data.asks);
    const ts = Date.now() * 1000;
    const t0 = performance.now();
    this.synth.applyDepth(bids, asks, ts);
    const us = (performance.now() - t0) * 1000;
    this.updateCount++;
    this._synced = true;
    this.metrics.recordSnapshot(this._bookStats());
    this.metrics.recordLatency(this._averageLatency(us));
  }

  /**
   * Browsers round performance.now() (to 100 µs in Chromium without
   * cross-origin isolation), so a single ~15 µs measurement reads as 0 or 100.
   * The rounding is unbiased over many samples, so report a rolling mean.
   */
  _averageLatency(us) {
    const w = this._latWindow || (this._latWindow = { buf: new Float64Array(128), i: 0, n: 0, sum: 0 });
    if (w.n === w.buf.length) w.sum -= w.buf[w.i]; else w.n++;
    w.buf[w.i] = us;
    w.sum += us;
    w.i = (w.i + 1) % w.buf.length;
    return w.sum / w.n;
  }

  _onTrade(data) {
    const side = data.m ? 'sell' : 'buy';
    const price = parseFloat(data.p);
    const quantity = parseFloat(data.q);
    const trade = { price, quantity, side, timestamp: data.T || Date.now() };

    this.recentTrades.unshift(trade);
    if (this.recentTrades.length > 50) this.recentTrades.length = 50;
    this.metrics.recordTrade({ price, quantity, side });
    this._fire('trade', trade);

    // The print becomes a market order in our engine (it may fill the user's order).
    // Skip it while the book is still empty after a reset.
    if (this._synced) this.synth.applyTrade(parseFixed(data.p), parseFixed(data.q), data.m ? 1 : 0, Date.now() * 1000);
  }

  // ── Snapshots for the UI ─────────────────────────────────

  _bookStats() {
    const bid = this.engine.bestBid();
    const ask = this.engine.bestAsk();
    const bestBid = bid ? toNumber(bid) : null;
    const bestAsk = ask ? toNumber(ask) : null;
    const spread = bestBid !== null && bestAsk !== null ? bestAsk - bestBid : null;
    const midPrice = spread !== null ? (bestBid + bestAsk) / 2 : null;
    const top = (side) => this.engine.depth(side, 5).reduce((s, l) => s + l.qty, 0);
    const b5 = top(0), a5 = top(1);
    return {
      bestBid, bestAsk, spread, midPrice,
      spreadBps: spread !== null && midPrice ? (spread / midPrice) * 10000 : null,
      imbalance: b5 + a5 > 0 ? (b5 - a5) / (b5 + a5) : null,
    };
  }

  _side(side) {
    let cum = 0;
    return this.engine.depth(side, 20).map((l) => {
      const quantity = toNumber(l.qty);
      cum += quantity;
      return { price: toNumber(l.price), quantity, total: cum, count: l.count };
    });
  }

  _pushUpdate() {
    if (document.hidden || !this.engine || !this._synced) return;
    const simulatedOrders = [];
    for (const o of this.userOrders.values()) {
      const ahead = this.engine.queueAhead(o.id);
      simulatedOrders.push({
        id: o.id, side: o.side, type: o.type, price: toNumber(o.price),
        quantity: toNumber(o.qty), remainingQty: toNumber(o.remaining), filledQty: toNumber(o.qty - o.remaining),
        status: o.remaining < o.qty ? 'partial' : 'open', queueAhead: ahead >= 0 ? toNumber(ahead) : null,
        timestamp: o.timestamp,
      });
    }
    this._fire('orderbook-update', {
      symbol: this.symbol.toUpperCase(),
      ...this._bookStats(),
      bids: this._side(0),
      asks: this._side(1),
      updateCount: this.updateCount,
      recentTrades: this.recentTrades,
      simulatedOrders,
      engine: {
        kind: this.engineKind, name: this.engine.name,
        orders: this.engine.orderCount(), levels: this.engine.levelCount(0) + this.engine.levelCount(1),
        trades: this.engineTrades,
      },
      metrics: this.metrics.getLatestMetrics(),
      metricsHistory: this.metrics.getAllHistory(200),
    });
  }

  // ── The user's simulated orders ──────────────────────────

  _userFill(id, side, price, qty) {
    const fill = { orderId: id, side: side === 0 ? 'buy' : 'sell', price: toNumber(price), quantity: toNumber(qty), timestamp: Date.now() };
    const o = this.userOrders.get(id);
    if (o) {
      o.remaining -= qty;
      if (o.remaining <= 0) this.userOrders.delete(id);
    }
    if (this._pendingFills) this._pendingFills.push(fill);
    this._fire('fill', { ...fill, resting: !this._pendingFills });
  }

  _placeOrder(data) {
    const fail = (error) => this._fire('order-result', { success: false, error });
    if (!this.engine || !this._synced) return fail('Waiting for market data');
    const side = data && data.side === 'sell' ? 1 : data && data.side === 'buy' ? 0 : -1;
    const type = data && data.type;
    if (side < 0) return fail('Invalid side');
    if (type !== 'market' && type !== 'limit') return fail('Invalid order type');
    let qty, price = 0;
    try {
      qty = fromNumber(data.quantity);
      if (type === 'limit') price = fromNumber(data.price);
    } catch { return fail('Invalid number'); }
    if (!(qty > 0)) return fail('Quantity must be positive');
    if (type === 'limit' && !(price > 0)) return fail('Price must be positive');

    const id = this.nextUserId++;
    const ts = Date.now() * 1000;
    if (type === 'limit') {
      // Registered first so fills during matching find it.
      this.userOrders.set(id, { id, side: side === 0 ? 'buy' : 'sell', type, price, qty, remaining: qty, timestamp: Date.now() });
    }
    this._pendingFills = [];
    let ok;
    let cancelledReason = null;
    const onCancel = (e) => { if (e.orderId === id) cancelledReason = e.reason; };
    this.on('order-cancelled', onCancel);
    ok = type === 'limit'
      ? this.engine.addLimit(id, this.USER, side, price, qty, ts)
      : this.engine.addMarket(id, this.USER, side, qty, 0, ts);
    this._handlers['order-cancelled'] = this._handlers['order-cancelled'].filter((h) => h !== onCancel);
    const fills = this._pendingFills;
    this._pendingFills = null;

    if (!ok) {
      this.userOrders.delete(id);
      return fail('Rejected by engine');
    }
    const filled = fills.reduce((s, f) => s + fromNumber(f.quantity), 0);
    const resting = this.userOrders.has(id);
    const status = filled >= qty ? 'filled' : resting ? (filled > 0 ? 'partial' : 'open') : (filled > 0 ? 'partial-cancelled' : 'cancelled');
    this._fire('order-result', {
      success: true,
      order: {
        id, side: side === 0 ? 'buy' : 'sell', type, status,
        price: type === 'limit' ? toNumber(price) : (fills[0] ? fills[0].price : null),
        quantity: toNumber(qty), remainingQty: toNumber(qty - filled),
        selfMatch: cancelledReason === CancelReason.SelfMatch,
      },
      fills,
    });
  }

  _cancelOrder(data) {
    const id = Number(data && data.orderId);
    if (!this.userOrders.has(id)) {
      this._fire('order-cancelled', { success: false, orderId: id });
      return;
    }
    this.engine.cancel(id);  // onCancel fires 'order-cancelled'
  }

  _changeSymbol(data) {
    const next = data && typeof data.symbol === 'string' ? data.symbol.toLowerCase() : null;
    if (!next || !this.supportedSymbols.includes(next)) {
      this._fire('error', { message: `Unsupported symbol: ${next || '(none provided)'}` });
      return;
    }
    this._closeFeed();
    this.symbol = next;
    this.reconnectAttempts = 0;
    this.updateCount = 0;
    this.recentTrades = [];
    this.metrics = new MetricsEngine({ historySize: 600 });
    this._buildPipeline(this.engineKind);
    this._connectFeed();
    this._fire('symbol-changed', { symbol: next });
  }
}
