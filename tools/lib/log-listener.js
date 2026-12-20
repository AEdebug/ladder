'use strict';

/**
 * Canonical event log, byte-identical to the C++ LogListener
 * (core/include/ladder/listeners.hpp). Used by the cross-check.
 */
class LogListener {
  constructor() {
    this.chunks = [];
    this.lines = [];
    this.trades = 0;
    this.cancels = 0;
    this.modifies = 0;
    this.rejects = 0;
  }

  _push(s) {
    this.lines.push(s);
    if (this.lines.length >= 65536) {
      this.chunks.push(this.lines.join(''));
      this.lines = [];
    }
  }

  get handlers() {
    return {
      onReject: (id, reason) => { this.rejects++; this._push(`R ${id} ${reason}\n`); },
      onTrade: (taker, maker, price, qty, side) => { this.trades++; this._push(`T ${taker} ${maker} ${price} ${qty} ${side === 0 ? 'B' : 'S'}\n`); },
      onCancel: (id, left, reason) => { this.cancels++; this._push(`C ${id} ${left} ${reason}\n`); },
      onModify: (id, price, qty, kept) => { this.modifies++; this._push(`M ${id} ${price} ${qty} ${kept ? 1 : 0}\n`); },
    };
  }

  writeFinalBook(engine) {
    for (const side of [0, 1]) {
      for (const l of engine.depth(side, Infinity)) this._push(`L ${side === 0 ? 'B' : 'S'} ${l.price} ${l.qty} ${l.count}\n`);
    }
    this._push(`E orders=${engine.orderCount()}\n`);
  }

  text() {
    return this.chunks.join('') + this.lines.join('');
  }
}

module.exports = { LogListener };
