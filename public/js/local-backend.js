/**
 * LocalBackend — runs the whole Ladder backend inside the browser.
 *
 * Used when the dashboard is served as a static site (e.g. GitHub Pages)
 * with no Node server behind it. It connects straight to Binance's public
 * market-data WebSocket, feeds the same OrderBookEngine and MetricsEngine the
 * server uses, and exposes a tiny Socket.IO-compatible `on` / `emit` API so the
 * UI modules don't need to know which backend they're talking to.
 *
 * Each visitor gets their own feed, book and simulated orders, so one person
 * switching symbols or placing orders never affects anyone else.
 */

class LocalBackend {
  constructor(options = {}) {
    this.symbol = (options.symbol || 'btcusdt').toLowerCase();
    this.updateIntervalMs = options.updateIntervalMs || 200;

    // Binance's market-data-only endpoint first; Binance.US as a fallback for
    // visitors in regions where the global endpoint is blocked.
    this.endpoints = options.endpoints || [
      'wss://data-stream.binance.vision',
      'wss://stream.binance.us:9443'
    ];
    this.endpointIndex = 0;

    this.supportedSymbols = [
      'btcusdt', 'ethusdt', 'bnbusdt', 'solusdt', 'xrpusdt',
      'adausdt', 'dogeusdt', 'avaxusdt', 'dotusdt', 'linkusdt'
    ];

    this._handlers = {};
    this.ws = null;
    this.isConnected = false;
    this.reconnectAttempts = 0;
    this._receivedOnThisSocket = false;
    this._reconnectTimer = null;

    this.orderBook = new OrderBookEngine(this.symbol.toUpperCase());
    this.metrics = new MetricsEngine({ historySize: 600 });

    // Let the caller attach handlers before anything fires.
    setTimeout(() => {
      this._fire('connect');
      this._connectFeed();
      this._startUpdateLoop();
    }, 0);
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
    }
  }

  _fire(event, payload) {
    for (const h of this._handlers[event] || []) {
      try { h(payload); } catch (err) { console.error(`[LocalBackend] ${event} handler failed:`, err); }
    }
  }

  // ── Binance feed ─────────────────────────────────────────

  _connectFeed() {
    const base = this.endpoints[this.endpointIndex];
    const streams = `${this.symbol}@depth20@100ms/${this.symbol}@trade`;
    const ws = new WebSocket(`${base}/stream?streams=${streams}`);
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
      if (ws !== this.ws) return; // superseded by a symbol switch
      this.isConnected = false;
      // Never got data from this endpoint? Try the next one.
      if (!this._receivedOnThisSocket) {
        this.endpointIndex = (this.endpointIndex + 1) % this.endpoints.length;
      }
      this._fire('feed-status', { connected: false, symbol: this.symbol, error: 'Reconnecting…' });
      this._scheduleReconnect();
    };

    ws.onerror = () => { /* onclose follows and handles reconnect */ };
  }

  _scheduleReconnect() {
    clearTimeout(this._reconnectTimer);
    this.reconnectAttempts++;
    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts - 1), 30000);
    this._reconnectTimer = setTimeout(() => this._connectFeed(), delay);
  }

  _closeFeed() {
    clearTimeout(this._reconnectTimer);
    const ws = this.ws;
    this.ws = null;
    this.isConnected = false;
    if (ws) { try { ws.close(); } catch { /* ignore */ } }
  }

  _onDepth(data) {
    const start = performance.now();
    this.orderBook.updateFromBinance(data.bids || [], data.asks || []);
    this.metrics.recordSnapshot(this.orderBook.getSnapshot());
    this.metrics.recordLatency((performance.now() - start) * 1000); // ms → µs
  }

  _onTrade(data) {
    const trade = {
      tradeId: data.t,
      price: data.p,
      quantity: data.q,
      isBuyerMaker: data.m,
      timestamp: data.T || Date.now()
    };
    const side = trade.isBuyerMaker ? 'sell' : 'buy';

    this.orderBook.recordTrade(trade);
    this.metrics.recordTrade({ price: trade.price, quantity: trade.quantity, side });

    this._fire('trade', {
      price: parseFloat(trade.price),
      quantity: parseFloat(trade.quantity),
      side,
      timestamp: trade.timestamp
    });
  }

  // ── Throttled UI updates (5 fps) ─────────────────────────

  _startUpdateLoop() {
    setInterval(() => {
      if (document.hidden) return; // don't burn CPU in background tabs
      this._fire('orderbook-update', {
        ...this.orderBook.getSnapshot(),
        metrics: this.metrics.getLatestMetrics(),
        metricsHistory: this.metrics.getAllHistory(200)
      });
    }, this.updateIntervalMs);
  }

  // ── Simulated orders ─────────────────────────────────────

  _placeOrder(data) {
    try {
      const side = data && data.side;
      const type = data && data.type;
      const quantity = Number(data && data.quantity);

      if (side !== 'buy' && side !== 'sell') throw new Error('Invalid order side: must be "buy" or "sell"');
      if (type !== 'market' && type !== 'limit') throw new Error('Invalid order type: must be "market" or "limit"');
      if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('Invalid quantity: must be a positive number');

      let result;
      if (type === 'market') {
        result = this.orderBook.placeMarketOrder(side, quantity);
      } else {
        const price = Number(data.price);
        if (!Number.isFinite(price) || price <= 0) throw new Error('Invalid price: must be a positive number');
        result = this.orderBook.placeLimitOrder(side, price, quantity);
      }

      const o = result.order;
      this._fire('order-result', {
        success: true,
        order: {
          id: o.id, side: o.side, price: o.price, quantity: o.quantity,
          remainingQty: o.remainingQty, status: o.status, type: o.type
        },
        fills: result.fills
      });
    } catch (err) {
      this._fire('order-result', { success: false, error: err.message });
    }
  }

  _cancelOrder(data) {
    const orderId = Number(data && data.orderId);
    const order = Number.isFinite(orderId) ? this.orderBook.cancelOrder(orderId) : null;
    this._fire('order-cancelled', { success: !!order, orderId });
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
    this.orderBook = new OrderBookEngine(next.toUpperCase());
    this.metrics = new MetricsEngine({ historySize: 600 });
    this._connectFeed();
    this._fire('symbol-changed', { symbol: next });
  }
}
