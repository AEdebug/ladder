/**
 * L2Synthesizer — turns Binance's aggregated (L2) market data into an
 * order-by-order (L3) event stream that a real matching engine can consume.
 *
 * Binance publishes only the total quantity at each price, not individual
 * orders, so we synthesize the orders behind it:
 *   - a level that grows gets a new limit order for the difference (it joins
 *     the back of the queue, like real new liquidity);
 *   - a level that shrinks without a trade loses its newest orders first
 *     (cancelled outright, or reduced with a priority-keeping modify), on the
 *     assumption that recently placed liquidity is the most likely to be pulled;
 *   - a level that disappears from the top-20 window is cancelled;
 *   - each trade print becomes a market order on the aggressor's side, capped
 *     at the print price so it can't sweep further than the real trade did.
 * Reductions are applied before additions in each snapshot, so the synthesized
 * book never crosses itself.
 *
 * The synthesizer needs to know when its orders are filled, so the owner must
 * forward engine fills to onFill(). It never touches other owners' orders: a
 * user's simulated order keeps its real queue position and fills only when
 * market orders actually reach it.
 *
 * Events are { type, id, side, price, qty, owner, ts } with the same type codes
 * as .ldr files: 1 limit, 2 market, 3 cancel, 4 modify.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const EventType = Object.freeze({ Limit: 1, Market: 2, Cancel: 3, Modify: 4 });

  class L2Synthesizer {
    /**
     * @param {object} opts
     * @param {(event) => void} opts.submit  applies an event to the engine (synchronously)
     * @param {number} [opts.owner=0]        owner ID for synthesized orders
     * @param {number} [opts.firstId=1]      first order ID to use
     */
    constructor({ submit, owner = 0, firstId = 1 }) {
      this.submit = submit;
      this.owner = owner;
      this.nextId = firstId;
      this.levels = [new Map(), new Map()]; // side -> price -> { total, orders: [{ id, qty }] } (oldest first)
      this.byId = new Map();                 // id -> { side, price, order }
    }

    /** Apply a depth snapshot. bids/asks: [[price, qty], ...] as fixed-point integers. */
    applyDepth(bids, asks, ts = 0) {
      const books = [bids, asks];
      const targets = [new Map(bids), new Map(asks)];

      // 1. Shrink or remove levels (both sides) before adding anything.
      for (let side = 0; side < 2; side++) {
        const target = targets[side];
        for (const [price, lvl] of this.levels[side]) {
          let excess = lvl.total - (target.get(price) || 0);
          while (excess > 0) {
            const o = lvl.orders[lvl.orders.length - 1];
            if (o.qty <= excess) {
              excess -= o.qty;
              this._forget(o.id);
              this.submit({ type: EventType.Cancel, id: o.id, side, price, qty: 0, owner: this.owner, ts });
            } else {
              const newQty = o.qty - excess;
              lvl.total -= excess;
              o.qty = newQty;
              excess = 0;
              this.submit({ type: EventType.Modify, id: o.id, side, price, qty: newQty, owner: this.owner, ts });
            }
          }
        }
      }

      // 2. Grow or create levels, best price first.
      for (let side = 0; side < 2; side++) {
        for (const [price, want] of books[side]) {
          const lvl = this.levels[side].get(price);
          const have = lvl ? lvl.total : 0;
          if (want > have) this._add(side, price, want - have, ts);
        }
      }
    }

    /** A trade print: aggressorSide 0 = buyer lifted the offer, 1 = seller hit the bid. */
    applyTrade(price, qty, aggressorSide, ts = 0) {
      const id = this.nextId++;
      this.submit({ type: EventType.Market, id, side: aggressorSide, price, qty, owner: this.owner, ts });
    }

    /** Forward every engine fill here (maker or taker); unknown IDs are ignored. */
    onFill(orderId, qty) {
      const rec = this.byId.get(orderId);
      if (!rec) return;
      const lvl = this.levels[rec.side].get(rec.price);
      rec.order.qty -= qty;
      lvl.total -= qty;
      if (rec.order.qty <= 0) this._forget(orderId);
    }

    /** Synthesized liquidity currently resting at a price (for diagnostics/tests). */
    levelQty(side, price) {
      const lvl = this.levels[side].get(price);
      return lvl ? lvl.total : 0;
    }

    _add(side, price, qty, ts) {
      const id = this.nextId++;
      let lvl = this.levels[side].get(price);
      if (!lvl) {
        lvl = { total: 0, orders: [] };
        this.levels[side].set(price, lvl);
      }
      const order = { id, qty };
      lvl.orders.push(order);
      lvl.total += qty;
      this.byId.set(id, { side, price, order });
      // Tracked before submitting: if it crosses a resting user order and fills
      // immediately, onFill() will find it.
      this.submit({ type: EventType.Limit, id, side, price, qty, owner: this.owner, ts });
    }

    _forget(id) {
      const rec = this.byId.get(id);
      if (!rec) return;
      this.byId.delete(id);
      const lvl = this.levels[rec.side].get(rec.price);
      const i = lvl.orders.indexOf(rec.order);
      if (i !== -1) {
        lvl.total -= rec.order.qty > 0 ? rec.order.qty : 0;
        lvl.orders.splice(i, 1);
      }
      if (lvl.orders.length === 0) this.levels[rec.side].delete(rec.price);
    }
  }

  return { L2Synthesizer, EventType };
});
