'use strict';

const { MatchingEngine, BUY, SELL } = require('../public/js/engine/matching-engine.js');
const { L2Synthesizer, EventType } = require('../public/js/engine/l2-synthesizer.js');
const { parseFixed, toNumber, fromNumber } = require('../public/js/engine/fixed-point.js');

/** Synthesizer wired to a real engine, the way the demo and recorder use it. */
function pipeline() {
  const userFills = [];
  const submitted = [];
  let synth;
  const engine = new MatchingEngine({
    listener: {
      onTrade: (taker, maker, price, qty, side, takerOwner, makerOwner) => {
        synth.onFill(maker, qty);
        synth.onFill(taker, qty);
        if (makerOwner === 1) userFills.push({ id: maker, price, qty });
        if (takerOwner === 1) userFills.push({ id: taker, price, qty });
      },
    },
  });
  synth = new L2Synthesizer({
    submit: (e) => {
      submitted.push(e);
      if (e.type === EventType.Limit) engine.addLimit(e.id, e.owner, e.side, e.price, e.qty, e.ts);
      else if (e.type === EventType.Market) engine.addMarket(e.id, e.owner, e.side, e.qty, e.price, e.ts);
      else if (e.type === EventType.Cancel) engine.cancel(e.id);
      else engine.modify(e.id, e.price, e.qty, e.ts);
    },
  });
  return { engine, synth, userFills, submitted };
}

const levels = (engine, side) => engine.depth(side, 100).map((l) => [l.price, l.qty]);

describe('fixed-point', () => {
  test('parses Binance decimal strings exactly', () => {
    expect(parseFixed('67012.34000000')).toBe(6701234000000);
    expect(parseFixed('0.00012000')).toBe(12000);
    expect(parseFixed('5')).toBe(500000000);
    expect(parseFixed('-1.5')).toBe(-150000000);
    expect(parseFixed('0.123456789')).toBe(12345678); // truncated to 8 decimals
    expect(toNumber(parseFixed('0.1'))).toBe(0.1);
    expect(fromNumber(0.1 + 0.2)).toBe(30000000);    // the float error is rounded away
  });

  test('rejects garbage', () => {
    expect(() => parseFixed('abc')).toThrow();
    expect(() => parseFixed('')).toThrow();
  });
});

describe('L2Synthesizer', () => {
  test('mirrors each depth snapshot exactly', () => {
    const { engine, synth } = pipeline();
    synth.applyDepth([[100, 5], [99, 3]], [[101, 4], [102, 6]]);
    expect(levels(engine, BUY)).toEqual([[100, 5], [99, 3]]);
    expect(levels(engine, SELL)).toEqual([[101, 4], [102, 6]]);

    synth.applyDepth([[100, 8], [98, 2]], [[101, 1], [103, 7]]);
    expect(levels(engine, BUY)).toEqual([[100, 8], [98, 2]]);
    expect(levels(engine, SELL)).toEqual([[101, 1], [103, 7]]);
  });

  test('a shrinking level loses its newest liquidity first', () => {
    const { engine, synth, submitted } = pipeline();
    synth.applyDepth([[100, 5]], []);
    synth.applyDepth([[100, 8]], []);  // second order (qty 3) joins the back
    submitted.length = 0;
    synth.applyDepth([[100, 6]], []);  // shrink by 2: modify the newest order 3 -> 1
    expect(submitted).toEqual([expect.objectContaining({ type: EventType.Modify, qty: 1 })]);
    expect(engine.depth(BUY, 1)[0]).toEqual({ price: 100, qty: 6, count: 2 });
  });

  test('a moving market never crosses the synthesized book', () => {
    const { engine, synth } = pipeline();
    synth.applyDepth([[100, 5]], [[101, 5]]);
    // Price jumps up: old ask at 101 must go before the new bid at 101 arrives.
    synth.applyDepth([[101, 5], [100, 2]], [[102, 5]]);
    expect(levels(engine, BUY)).toEqual([[101, 5], [100, 2]]);
    expect(levels(engine, SELL)).toEqual([[102, 5]]);
  });

  test('trade prints consume liquidity from the front of the queue', () => {
    const { engine, synth } = pipeline();
    synth.applyDepth([[100, 5]], [[101, 5]]);
    synth.applyTrade(100, 2, SELL);  // a seller hit the bid
    expect(levels(engine, BUY)).toEqual([[100, 3]]);
    expect(synth.levelQty(BUY, 100)).toBe(3);
  });

  test("a user's order keeps its queue position and fills only when reached", () => {
    const { engine, synth, userFills } = pipeline();
    synth.applyDepth([[100, 5]], [[101, 5]]);
    engine.addLimit(1e12, 1, BUY, 100, 2);  // user joins behind 5
    expect(engine.queueAhead(1e12)).toBe(5);

    synth.applyDepth([[100, 9]], [[101, 5]]);  // new liquidity queues behind the user
    expect(engine.queueAhead(1e12)).toBe(5);

    synth.applyTrade(100, 4, SELL);
    expect(userFills).toEqual([]);
    expect(engine.queueAhead(1e12)).toBe(1);

    synth.applyTrade(100, 2, SELL);  // reaches the user: 1 ahead, then 1 of ours
    expect(userFills).toEqual([{ id: 1e12, price: 100, qty: 1 }]);
    expect(engine.getOrder(1e12).qty).toBe(1);
  });

  test('cancels in the snapshot never touch user orders', () => {
    const { engine, synth } = pipeline();
    synth.applyDepth([[100, 5]], []);
    engine.addLimit(1e12, 1, BUY, 100, 2);
    synth.applyDepth([], [[105, 1]]);  // the 100 level vanished from the market
    expect(levels(engine, BUY)).toEqual([[100, 2]]);  // only the user's order is left
  });

  test('the market trading through a user order fills it', () => {
    const { engine, synth, userFills } = pipeline();
    synth.applyDepth([[99, 5]], [[101, 5]]);
    engine.addLimit(1e12, 1, BUY, 100, 2);  // user bids above the market bid
    synth.applyDepth([[99, 5]], [[100, 3], [101, 5]]);  // offers drop to the user's price
    expect(userFills).toEqual([{ id: 1e12, price: 100, qty: 2 }]);
    expect(levels(engine, SELL)).toEqual([[100, 1], [101, 5]]);
  });
});
