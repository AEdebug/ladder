/**
 * OrderPanel — Simulated order placement UI
 * 
 * Allows users to:
 *   - Place limit and market orders (buy/sell)
 *   - View active simulated orders
 *   - See fill notifications
 *   - Track simple P&L from simulated trades
 */

class OrderPanel {
  constructor(socket) {
    this.socket = socket;
    this.activeOrders = new Map();
    this.fills = [];
    this.totalPnL = 0;
    this.netPosition = 0; // Net crypto exposure
    this.cashBalance = 100000; // Starting simulated capital
    this.startBalance = 100000;
    this.currentMidPrice = 0;

    // DOM references
    this.panel = document.getElementById('order-panel');
    if (!this.panel) return;

    this.sideButtons = this.panel.querySelectorAll('.side-btn');
    this.typeButtons = this.panel.querySelectorAll('.type-btn');
    this.priceInput = document.getElementById('order-price');
    this.qtyInput = document.getElementById('order-qty');
    this.priceGroup = document.getElementById('price-group');
    this.submitBtn = document.getElementById('submit-order');
    this.ordersContainer = document.getElementById('active-orders');
    this.fillsContainer = document.getElementById('recent-fills');
    this.pnlDisplay = document.getElementById('pnl-display');

    this.selectedSide = 'buy';
    this.selectedType = 'limit';

    this._setupEvents();
    this._setupSocketEvents();
  }

  _setupEvents() {
    if (!this.panel) return;

    // Side toggle (buy/sell)
    this.sideButtons.forEach(btn => {
      btn.addEventListener('click', () => {
        this.sideButtons.forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this.selectedSide = btn.dataset.side;
        this._updateSubmitButton();
      });
    });

    // Type toggle (limit/market)
    this.typeButtons.forEach(btn => {
      btn.addEventListener('click', () => {
        this.typeButtons.forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this.selectedType = btn.dataset.type;
        // Hide price input for market orders
        this.priceGroup.style.display = this.selectedType === 'market' ? 'none' : 'flex';
        this._updateSubmitButton();
      });
    });

    // Submit order
    this.submitBtn.addEventListener('click', () => this._submitOrder());

    // Enter key to submit
    this.qtyInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this._submitOrder();
    });
    this.priceInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this._submitOrder();
    });
  }

  _setupSocketEvents() {
    // Order result from server
    this.socket.on('order-result', (result) => {
      if (result.success) {
        this._onOrderPlaced(result.order, result.fills);
      } else {
        this._showNotification('Order failed: ' + result.error, 'error');
      }
    });

    // Order cancelled (by the user, or by self-match prevention)
    this.socket.on('order-cancelled', (result) => {
      if (result.success) {
        this.activeOrders.delete(result.orderId);
        this._renderActiveOrders();
        const why = result.reason === 3 ? ' (self-match prevented)' : '';
        this._showNotification(`Order #${this._shortId(result.orderId)} cancelled${why}`, 'info');
      }
    });

    // Every fill of one of our orders, immediate or later, drives position and P&L.
    this.socket.on('fill', (fill) => this.onFill(fill));

    // Engine switched or symbol changed: the book was rebuilt and our orders are gone.
    this.socket.on('orders-reset', () => {
      if (this.activeOrders.size > 0) {
        const n = this.activeOrders.size;
        this._showNotification(`${n} open order${n === 1 ? '' : 's'} cancelled: the book was rebuilt`, 'info');
      }
      this.activeOrders.clear();
      this._renderActiveOrders();
    });

    // A position in the old coin can't be valued at the new coin's price, and
    // the old price must not be submitted on the new symbol (a 46,000 limit
    // buy on DOGE would sweep the whole ask side). Close the position at the
    // last mid of the old symbol, keeping its P&L, and clear the price.
    this.socket.on('symbol-changed', () => {
      if (this.netPosition !== 0 && this.currentMidPrice > 0) {
        this.cashBalance += this.netPosition * this.currentMidPrice;
        this._showNotification('Open position closed at the last mid price; P&L carried over', 'info');
      }
      this.netPosition = 0;
      this.currentMidPrice = 0;
      this.fills = [];  // fills don't record their coin; don't mix them
      this._renderFills();
      if (this.priceInput) this.priceInput.value = '';
      this._updatePnLDisplay();
    });
  }

  _shortId(id) {
    return String(id - 1e12 + 1);
  }

  onFill(fill) {
    this.fills.unshift(fill);
    if (this.fills.length > 20) this.fills.length = 20;
    const value = fill.price * fill.quantity;
    if (fill.side === 'buy') {
      this.netPosition += fill.quantity;
      this.cashBalance -= value;
    } else {
      this.netPosition -= fill.quantity;
      this.cashBalance += value;
    }
    if (fill.resting) {
      this._showNotification(
        `Order #${this._shortId(fill.orderId)}: ${fill.side.toUpperCase()} ${Utils.formatQty(fill.quantity)} filled @ ${Utils.formatPrice(fill.price)}`,
        fill.side === 'buy' ? 'success-buy' : 'success-sell'
      );
    }
    this._updatePnLDisplay();
    this._renderFills();
  }

  updateMidPrice(midPrice) {
    this.currentMidPrice = midPrice;
    
    // Auto-fill price input if empty
    if (this.priceInput && !this.priceInput.value) {
      this.priceInput.value = Utils.formatPrice(midPrice).replace(/,/g, '');
    }

    // Update real-time Mark-to-Market P&L
    this._updatePnLDisplay();
  }

  _updatePnLDisplay() {
    if (!this.pnlDisplay) return;
    
    // MTM Value = Cash + (Net Position * Current Market Price)
    const mtmValue = this.cashBalance + (this.netPosition * this.currentMidPrice);
    this.totalPnL = mtmValue - this.startBalance;

    // Round before choosing the sign, so -0.004 shows as $0.00, not "-$0.00".
    const cents = Math.round(this.totalPnL * 100);
    this.pnlDisplay.textContent = (cents > 0 ? '+$' : cents < 0 ? '-$' : '$') + (Math.abs(cents) / 100).toFixed(2);
    this.pnlDisplay.style.color = cents > 0 ? 'var(--green)'
      : cents < 0 ? 'var(--red)'
      : 'var(--text-secondary)';
  }

  _submitOrder() {
    const qty = parseFloat(this.qtyInput.value);
    if (!qty || qty <= 0) {
      this._showNotification('Enter a valid quantity', 'error');
      return;
    }

    const orderData = {
      side: this.selectedSide,
      type: this.selectedType,
      quantity: qty
    };

    if (this.selectedType === 'limit') {
      let price = parseFloat(this.priceInput.value);
      if (!price || price <= 0) {
        this._showNotification('Enter a valid price', 'error');
        return;
      }
      // The engine works in exact 8-decimal fixed point, so any price the
      // exchange could quote (0.01 for BTC, 0.00001 for DOGE) is accepted as-is.
      orderData.price = price;
    }

    this.socket.emit('place-order', orderData);

    // Visual feedback
    this.submitBtn.textContent = 'Sending...';
    setTimeout(() => this._updateSubmitButton(), 500);
  }

  _onOrderPlaced(order, fills) {
    // Position and P&L are updated from the 'fill' events; this only reports.
    const n = this._shortId(order.id);
    const avg = fills.length
      ? fills.reduce((s, f) => s + f.price * f.quantity, 0) / fills.reduce((s, f) => s + f.quantity, 0)
      : null;
    const kind = order.side === 'buy' ? 'success-buy' : 'success-sell';
    if (order.selfMatch) {
      this._showNotification(`Order #${n} cancelled: it would have traded with your own order`, 'info');
    } else if (order.status === 'filled') {
      this._showNotification(`${order.side.toUpperCase()} ${order.quantity} filled @ ${Utils.formatPrice(avg)} avg`, kind);
    } else if (order.status === 'partial') {
      this.activeOrders.set(order.id, order);
      this._showNotification(`Order #${n} partially filled, rest is queued`, 'info');
    } else if (order.status === 'partial-cancelled') {
      this._showNotification(`Market order filled ${Utils.formatQty(order.quantity - order.remainingQty)} @ ${Utils.formatPrice(avg)}; book ran out`, kind);
    } else if (order.status === 'cancelled') {
      this._showNotification('Market order found no liquidity', 'error');
    } else {
      this.activeOrders.set(order.id, order);
      this._showNotification(`Order #${n} queued in the book`, 'info');
    }

    this._renderActiveOrders();
    this.qtyInput.value = '';
  }

  _renderActiveOrders() {
    if (!this.ordersContainer) return;

    const orders = Array.from(this.activeOrders.values())
      .filter(o => o.status === 'open' || o.status === 'partial');

    if (orders.length === 0) {
      this.ordersContainer.innerHTML = '<div class="empty-state">No active orders</div>';
      return;
    }

    this.ordersContainer.innerHTML = orders.map(o => `
      <div class="active-order ${o.side}">
        <span class="order-side">${o.side.toUpperCase()}</span>
        <span class="order-detail">${Utils.formatQty(o.remainingQty)} @ ${Utils.formatPrice(o.price)}${
          o.queueAhead !== null && o.queueAhead !== undefined
            ? `<span class="order-queue" title="Quantity queued ahead of this order at its price">${Utils.formatQty(o.queueAhead)} ahead</span>`
            : ''}</span>
        <button class="cancel-btn" data-id="${o.id}" aria-label="Cancel order">
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M1 1L9 9M9 1L1 9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
        </button>
      </div>
    `).join('');

    // Attach cancel handlers
    this.ordersContainer.querySelectorAll('.cancel-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        this.socket.emit('cancel-order', { orderId: parseInt(btn.dataset.id) });
      });
    });
  }

  _renderFills() {
    if (!this.fillsContainer) return;

    if (this.fills.length === 0) {
      this.fillsContainer.innerHTML = '<div class="empty-state">No fills yet</div>';
      return;
    }

    this.fillsContainer.innerHTML = this.fills.slice(0, 8).map(f => `
      <div class="fill-row ${f.side}">
        <span class="fill-side">${f.side.toUpperCase()}</span>
        <span class="fill-price">${Utils.formatPrice(f.price)}</span>
        <span class="fill-qty">${Utils.formatQty(f.quantity)}</span>
        <span class="fill-time">${Utils.formatTime(f.timestamp)}</span>
      </div>
    `).join('');
  }

  _updateSubmitButton() {
    if (!this.submitBtn) return;
    const isBuy = this.selectedSide === 'buy';
    const label = this.selectedType === 'market' ? 'Market' : 'Limit';
    this.submitBtn.textContent = `${isBuy ? 'BUY' : 'SELL'} ${label}`;
    this.submitBtn.className = `submit-btn ${this.selectedSide}`;
  }

  _showNotification(message, type) {
    // Create floating notification
    const notif = document.createElement('div');
    notif.className = `order-notification ${type}`;
    notif.textContent = message;
    document.body.appendChild(notif);

    // Auto-remove
    setTimeout(() => {
      notif.classList.add('fade-out');
      setTimeout(() => notif.remove(), 300);
    }, 2500);
  }

  /**
   * Update from order book snapshot (track simulated orders)
   */
  updateFromSnapshot(data) {
    if (data.simulatedOrders) {
      this.activeOrders.clear();
      for (const o of data.simulatedOrders) {
        this.activeOrders.set(o.id, o);
      }
      this._renderActiveOrders();
    }
  }
}
