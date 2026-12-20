/**
 * MatchingEngine — JavaScript reference implementation of Ladder's matching
 * engine. It implements exactly the same rules as the C++ core
 * (core/include/ladder/order_book.hpp) and emits the same events in the same
 * order; tools/cross-check.js verifies that byte for byte on recorded and
 * synthetic workloads.
 *
 * It is written the way you would naturally write it in JavaScript (an object
 * per order, a Map for the ID index, arrays of level objects) rather than as a
 * port of the C++ memory layout, which is what makes the C++/JS benchmark a
 * like-for-like comparison of idiomatic implementations.
 *
 * Prices and quantities are fixed-point integers (see fixed-point.js).
 * Side: 0 = buy, 1 = sell. Owner 0 = anonymous (exempt from self-match prevention).
 *
 * Listener (all optional):
 *   onAccept(id, side, type, price, qty, owner)   type: 0 limit, 1 market
 *   onReject(id, reason)
 *   onTrade(takerId, makerId, price, qty, takerSide, takerOwner, makerOwner)
 *   onCancel(id, remaining, reason)
 *   onModify(id, price, qty, keptPriority)
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const BUY = 0;
  const SELL = 1;
  const RejectReason = Object.freeze({ InvalidId: 1, InvalidQty: 2, InvalidPrice: 3, DuplicateId: 4, UnknownOrder: 5, PoolExhausted: 6 });
  const CancelReason = Object.freeze({ User: 1, Unfilled: 2, SelfMatch: 3 });
  const SelfMatchPolicy = Object.freeze({ None: 0, CancelIncoming: 1, CancelResting: 2 });
  const LINEAR_SCAN = 8;
  const noop = () => {};

  const isPosInt = (x) => Number.isSafeInteger(x) && x > 0;

  class MatchingEngine {
    constructor(options = {}) {
      this.maxOrders = options.maxOrders || (1 << 20);
      this.selfMatch = options.selfMatch || SelfMatchPolicy.None;
      const l = options.listener || {};
      this._onAccept = l.onAccept || noop;
      this._onReject = l.onReject || noop;
      this._onTrade = l.onTrade || noop;
      this._onCancel = l.onCancel || noop;
      this._onModify = l.onModify || noop;
      this.levels = [[], []];  // [bids, asks], each sorted worst -> best (best at the end)
      this.orders = new Map(); // id -> order
    }

    get name() { return 'JavaScript'; }

    // ── Order entry ──────────────────────────────────────────

    addLimit(id, owner, side, price, qty, ts = 0) {
      if (!Number.isSafeInteger(id) || id < 0) return this._reject(id, RejectReason.InvalidId);
      if (!isPosInt(qty)) return this._reject(id, RejectReason.InvalidQty);
      if (!isPosInt(price)) return this._reject(id, RejectReason.InvalidPrice);
      if (this.orders.has(id)) return this._reject(id, RejectReason.DuplicateId);
      if (this.orders.size >= this.maxOrders) return this._reject(id, RejectReason.PoolExhausted);
      this._onAccept(id, side, 0, price, qty, owner);
      this._enter(id, owner, side, price, qty, ts);
      return true;
    }

    addMarket(id, owner, side, qty, priceCap = 0, ts = 0) {
      if (!Number.isSafeInteger(id) || id < 0) return this._reject(id, RejectReason.InvalidId);
      if (!isPosInt(qty)) return this._reject(id, RejectReason.InvalidQty);
      if (!Number.isSafeInteger(priceCap) || priceCap < 0) return this._reject(id, RejectReason.InvalidPrice);
      if (this.orders.has(id)) return this._reject(id, RejectReason.DuplicateId);
      this._onAccept(id, side, 1, priceCap, qty, owner);
      const r = this._match(id, owner, side, priceCap, qty, ts);
      if (r.left > 0) this._onCancel(id, r.left, r.killed ? CancelReason.SelfMatch : CancelReason.Unfilled);
      return true;
    }

    cancel(id) {
      const o = this.orders.get(id);
      if (!o) return this._reject(id, RejectReason.UnknownOrder);
      const remaining = o.qty;
      this._removeResting(o);
      this._onCancel(id, remaining, CancelReason.User);
      return true;
    }

    modify(id, price, qty, ts = 0) {
      const o = this.orders.get(id);
      if (!o) return this._reject(id, RejectReason.UnknownOrder);
      if (!isPosInt(qty)) return this._reject(id, RejectReason.InvalidQty);
      if (!isPosInt(price)) return this._reject(id, RejectReason.InvalidPrice);
      if (price === o.price && qty <= o.qty) {
        o.level.total -= o.qty - qty;
        o.qty = qty;
        this._onModify(id, price, qty, true);
        return true;
      }
      this._removeResting(o);
      this._onModify(id, price, qty, false);
      this._enter(id, o.owner, o.side, price, qty, ts);
      return true;
    }

    // ── Book state ───────────────────────────────────────────

    bestPrice(side) { const v = this.levels[side]; return v.length ? v[v.length - 1].price : 0; }
    bestBid() { return this.bestPrice(BUY); }
    bestAsk() { return this.bestPrice(SELL); }
    levelCount(side) { return this.levels[side].length; }
    orderCount() { return this.orders.size; }

    /** Up to n levels from the best price outwards: [{ price, qty, count }]. */
    depth(side, n) {
      const v = this.levels[side];
      const out = [];
      for (let i = v.length - 1; i >= 0 && out.length < n; i--) out.push({ price: v[i].price, qty: v[i].total, count: v[i].count });
      return out;
    }

    /** Quantity queued ahead of a resting order, or -1 if it is not resting. */
    queueAhead(id) {
      const o = this.orders.get(id);
      if (!o) return -1;
      let ahead = 0;
      for (let p = o.prev; p; p = p.prev) ahead += p.qty;
      return ahead;
    }

    getOrder(id) {
      const o = this.orders.get(id);
      return o ? { id: o.id, owner: o.owner, side: o.side, price: o.price, qty: o.qty } : null;
    }

    dispose() {}

    // ── Internals ────────────────────────────────────────────

    _reject(id, reason) {
      this._onReject(id, reason);
      return false;
    }

    _enter(id, owner, side, price, qty, ts) {
      const r = this._match(id, owner, side, price, qty, ts);
      if (r.killed) this._onCancel(id, r.left, CancelReason.SelfMatch);
      else if (r.left > 0) this._rest(id, owner, side, price, r.left, ts);
    }

    _match(id, owner, side, limit, qty, ts) {
      const opp = this.levels[side ^ 1];
      const smp = this.selfMatch !== SelfMatchPolicy.None && owner !== 0;
      while (qty > 0 && opp.length > 0) {
        const lvl = opp[opp.length - 1];
        if (limit !== 0 && (side === BUY ? lvl.price > limit : lvl.price < limit)) break;
        let m = lvl.head;
        while (m && qty > 0) {
          const next = m.next;
          if (smp && m.owner === owner) {
            if (this.selfMatch === SelfMatchPolicy.CancelIncoming) return { left: qty, killed: true };
            const left = m.qty;
            lvl.total -= left;
            this._unlink(lvl, m);
            this.orders.delete(m.id);
            this._onCancel(m.id, left, CancelReason.SelfMatch);
            m = next;
            continue;
          }
          const fill = qty < m.qty ? qty : m.qty;
          qty -= fill;
          m.qty -= fill;
          lvl.total -= fill;
          if (m.qty === 0) {
            this._unlink(lvl, m);
            this.orders.delete(m.id);
          }
          this._onTrade(id, m.id, lvl.price, fill, side, owner, m.owner);
          m = next;
        }
        if (lvl.count === 0) opp.pop();
      }
      return { left: qty, killed: false };
    }

    _rest(id, owner, side, price, qty, ts) {
      const v = this.levels[side];
      const pos = this._findPos(side, price);
      let lvl = v[pos];
      if (!lvl || lvl.price !== price) {
        lvl = { price, total: 0, head: null, tail: null, count: 0 };
        v.splice(pos, 0, lvl);
      }
      const o = { id, owner, side, price, qty, ts, prev: lvl.tail, next: null, level: lvl };
      if (lvl.tail) lvl.tail.next = o; else lvl.head = o;
      lvl.tail = o;
      lvl.total += qty;
      lvl.count++;
      this.orders.set(id, o);
    }

    _removeResting(o) {
      const lvl = o.level;
      lvl.total -= o.qty;
      this._unlink(lvl, o);
      if (lvl.count === 0) this.levels[o.side].splice(this._findPos(o.side, o.price), 1);
      this.orders.delete(o.id);
    }

    _unlink(lvl, o) {
      if (o.prev) o.prev.next = o.next; else lvl.head = o.next;
      if (o.next) o.next.prev = o.prev; else lvl.tail = o.prev;
      o.prev = o.next = null;
      lvl.count--;
    }

    // First index whose level price is not worse than `price` (see C++ find_pos).
    _findPos(side, price) {
      const v = this.levels[side];
      // "a is worse than b" <=> sgn*a < sgn*b (higher is better for bids, lower for asks).
      const sgn = side === BUY ? 1 : -1;
      const key = sgn * price;
      let i = v.length;
      const stop = i > LINEAR_SCAN ? i - LINEAR_SCAN : 0;
      while (i > stop) {
        if (sgn * v[i - 1].price < key) return i;
        i--;
      }
      if (i === 0) return 0;
      let lo = 0, hi = i;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (sgn * v[mid].price < key) lo = mid + 1; else hi = mid;
      }
      return lo;
    }
  }

  return { MatchingEngine, RejectReason, CancelReason, SelfMatchPolicy, BUY, SELL };
});
