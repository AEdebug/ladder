'use strict';

const { MatchingEngine, SelfMatchPolicy, RejectReason, CancelReason, BUY, SELL } = require('../public/js/engine/matching-engine.js');

/** Engine whose events are recorded as compact strings (same format as the C++ tests). */
function setup(options = {}) {
  const events = [];
  const engine = new MatchingEngine({
    maxOrders: 1024,
    ...options,
    listener: {
      onAccept: (id, side, type, price, qty, owner) => events.push(`A ${id} ${side ? 'S' : 'B'} ${type ? 'M' : 'L'} ${price} ${qty} ${owner}`),
      onReject: (id, r) => events.push(`R ${id} ${r}`),
      onTrade: (t, m, p, q, side) => events.push(`T ${t} ${m} ${p} ${q} ${side ? 'S' : 'B'}`),
      onCancel: (id, left, r) => events.push(`C ${id} ${left} ${r}`),
      onModify: (id, p, q, kept) => events.push(`M ${id} ${p} ${q} ${kept ? 1 : 0}`),
    },
  });
  return { engine, events, clear: () => { events.length = 0; } };
}

describe('MatchingEngine — entry and matching', () => {
  test('limit order rests on an empty book', () => {
    const { engine } = setup();
    expect(engine.addLimit(1, 0, BUY, 100, 5)).toBe(true);
    expect(engine.bestBid()).toBe(100);
    expect(engine.bestAsk()).toBe(0);
    expect(engine.orderCount()).toBe(1);
  });

  test('market order on an empty book is cancelled unfilled', () => {
    const { engine, events } = setup();
    engine.addMarket(1, 0, BUY, 10);
    expect(events).toEqual(['A 1 B M 0 10 0', `C 1 10 ${CancelReason.Unfilled}`]);
  });

  test('aggressive limit fills what it can, then rests without crossing', () => {
    const { engine, events, clear } = setup();
    engine.addLimit(1, 0, SELL, 101, 3);
    engine.addLimit(2, 0, SELL, 102, 3);
    clear();
    engine.addLimit(3, 0, BUY, 101, 10);
    expect(events).toEqual(['A 3 B L 101 10 0', 'T 3 1 101 3 B']);
    expect(engine.bestBid()).toBe(101);
    expect(engine.depth(BUY, 1)[0].qty).toBe(7);
    expect(engine.bestBid()).toBeLessThan(engine.bestAsk());
  });

  test('market order sweeps several levels at each maker price', () => {
    const { engine, events, clear } = setup();
    engine.addLimit(1, 0, SELL, 100, 2);
    engine.addLimit(2, 0, SELL, 101, 2);
    engine.addLimit(3, 0, SELL, 103, 2);
    clear();
    engine.addMarket(9, 0, BUY, 5);
    expect(events).toEqual(['A 9 B M 0 5 0', 'T 9 1 100 2 B', 'T 9 2 101 2 B', 'T 9 3 103 1 B']);
    expect(engine.depth(SELL, 5)).toEqual([{ price: 103, qty: 1, count: 1 }]);
  });

  test('market order price cap stops the sweep', () => {
    const { engine, events, clear } = setup();
    engine.addLimit(1, 0, BUY, 100, 2);
    engine.addLimit(2, 0, BUY, 99, 2);
    engine.addLimit(3, 0, BUY, 98, 2);
    clear();
    engine.addMarket(9, 0, SELL, 10, 99);
    expect(events).toEqual(['A 9 S M 99 10 0', 'T 9 1 100 2 S', 'T 9 2 99 2 S', 'C 9 6 2']);
  });

  test('price-time priority and queue position', () => {
    const { engine, events, clear } = setup();
    engine.addLimit(1, 0, BUY, 100, 3);
    engine.addLimit(2, 0, BUY, 101, 1);
    engine.addLimit(3, 0, BUY, 100, 3);
    engine.addLimit(4, 0, BUY, 100, 3);
    expect(engine.queueAhead(4)).toBe(6);
    clear();
    engine.addMarket(9, 0, SELL, 6);
    expect(events).toEqual(['A 9 S M 0 6 0', 'T 9 2 101 1 S', 'T 9 1 100 3 S', 'T 9 3 100 2 S']);
    expect(engine.queueAhead(3)).toBe(0);
    expect(engine.queueAhead(4)).toBe(1);
    expect(engine.queueAhead(1)).toBe(-1);
  });
});

describe('MatchingEngine — cancels, validation, capacity', () => {
  test('cancel head, middle and tail keeps the queue linked', () => {
    const { engine, events, clear } = setup();
    for (let id = 1; id <= 5; id++) engine.addLimit(id, 0, BUY, 100, 1);
    expect(engine.cancel(3)).toBe(true);
    expect(engine.cancel(1)).toBe(true);
    expect(engine.cancel(5)).toBe(true);
    clear();
    engine.addMarket(9, 0, SELL, 2);
    expect(events).toEqual(['A 9 S M 0 2 0', 'T 9 2 100 1 S', 'T 9 4 100 1 S']);
    expect(engine.levelCount(BUY)).toBe(0);
  });

  test('cancel of unknown or already-cancelled order is rejected', () => {
    const { engine, events } = setup();
    expect(engine.cancel(42)).toBe(false);
    engine.addLimit(1, 0, BUY, 100, 1);
    engine.cancel(1);
    expect(engine.cancel(1)).toBe(false);
    expect(events[events.length - 1]).toBe(`R 1 ${RejectReason.UnknownOrder}`);
  });

  test('duplicate live IDs are rejected; reuse after a fill is allowed', () => {
    const { engine } = setup();
    engine.addLimit(7, 0, BUY, 100, 1);
    expect(engine.addLimit(7, 0, BUY, 99, 1)).toBe(false);
    expect(engine.addMarket(7, 0, SELL, 1, 101)).toBe(false);
    engine.addMarket(8, 0, SELL, 1);
    expect(engine.addLimit(7, 0, BUY, 98, 1)).toBe(true);
  });

  test('invalid quantities, prices and IDs are rejected', () => {
    const { engine, events } = setup();
    expect(engine.addLimit(1, 0, BUY, 100, 0)).toBe(false);
    expect(engine.addLimit(2, 0, BUY, 100, 1.5)).toBe(false); // fixed-point quantities are integers
    expect(engine.addLimit(3, 0, BUY, 0, 5)).toBe(false);
    expect(engine.addLimit(-1, 0, BUY, 100, 5)).toBe(false);
    expect(engine.addMarket(4, 0, BUY, 1, -1)).toBe(false);
    expect(engine.orderCount()).toBe(0);
    expect(events.every((e) => e.startsWith('R '))).toBe(true);
  });

  test('capacity is checked before matching', () => {
    const { engine, events, clear } = setup({ maxOrders: 2 });
    engine.addLimit(1, 0, SELL, 101, 1);
    engine.addLimit(2, 0, SELL, 102, 1);
    clear();
    expect(engine.addLimit(3, 0, BUY, 101, 5)).toBe(false);
    expect(events).toEqual([`R 3 ${RejectReason.PoolExhausted}`]);
    expect(engine.addMarket(4, 0, BUY, 1)).toBe(true);
  });
});

describe('MatchingEngine — modify and self-match prevention', () => {
  test('reducing quantity at the same price keeps priority', () => {
    const { engine, events, clear } = setup();
    engine.addLimit(1, 0, BUY, 100, 5);
    engine.addLimit(2, 0, BUY, 100, 5);
    engine.modify(1, 100, 2);
    expect(engine.queueAhead(2)).toBe(2);
    clear();
    engine.addMarket(9, 0, SELL, 3);
    expect(events).toEqual(['A 9 S M 0 3 0', 'T 9 1 100 2 S', 'T 9 2 100 1 S']);
  });

  test('increasing quantity loses priority', () => {
    const { engine } = setup();
    engine.addLimit(1, 0, BUY, 100, 5);
    engine.addLimit(2, 0, BUY, 100, 5);
    engine.modify(1, 100, 6);
    expect(engine.queueAhead(1)).toBe(5);
    expect(engine.queueAhead(2)).toBe(0);
  });

  test('repricing across the spread trades immediately', () => {
    const { engine, events, clear } = setup();
    engine.addLimit(1, 0, SELL, 105, 4);
    engine.addLimit(2, 0, BUY, 100, 6);
    clear();
    engine.modify(2, 106, 6);
    expect(events).toEqual(['M 2 106 6 0', 'T 2 1 105 4 B']);
    expect(engine.depth(BUY, 5)).toEqual([{ price: 106, qty: 2, count: 1 }]);
  });

  test('self-match prevention: cancel incoming', () => {
    const { engine, events, clear } = setup({ selfMatch: SelfMatchPolicy.CancelIncoming });
    engine.addLimit(1, 0, SELL, 100, 2);
    engine.addLimit(2, 7, SELL, 100, 2);
    clear();
    engine.addLimit(4, 7, BUY, 100, 5);
    expect(events).toEqual(['A 4 B L 100 5 7', 'T 4 1 100 2 B', `C 4 3 ${CancelReason.SelfMatch}`]);
    expect(engine.getOrder(2)).not.toBeNull();
  });

  test('self-match prevention: cancel resting', () => {
    const { engine, events, clear } = setup({ selfMatch: SelfMatchPolicy.CancelResting });
    engine.addLimit(1, 0, SELL, 100, 2);
    engine.addLimit(2, 7, SELL, 100, 2);
    engine.addLimit(3, 0, SELL, 100, 2);
    clear();
    engine.addMarket(4, 7, BUY, 3);
    expect(events).toEqual(['A 4 B M 0 3 7', 'T 4 1 100 2 B', `C 2 2 ${CancelReason.SelfMatch}`, 'T 4 3 100 1 B']);
  });
});
