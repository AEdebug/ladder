'use strict';

const { MetricsEngine } = require('../public/js/engine/metrics');

// Sample standard deviation of the last `window` returns, computed directly.
function directVolatility(mids, window) {
  const rets = [];
  for (let i = 1; i < mids.length; i++) rets.push((mids[i] - mids[i - 1]) / mids[i - 1]);
  const w = rets.slice(-window);
  const mean = w.reduce((s, r) => s + r, 0) / w.length;
  const ss = w.reduce((s, r) => s + (r - mean) ** 2, 0);
  return Math.sqrt(ss / (w.length - 1));
}

function midSeries(n, seed = 1) {
  let x = seed >>> 0;
  const rand = () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const mids = [100];
  for (let i = 1; i < n; i++) mids.push(mids[i - 1] * (1 + (rand() - 0.5) * 0.002));
  return mids;
}

describe('MetricsEngine rolling volatility', () => {
  test('matches a direct computation once the window is full and sliding', () => {
    const window = 20;
    const m = new MetricsEngine({ volatilityWindow: window, historySize: 1000 });
    const mids = midSeries(300, 7);
    mids.forEach((mid, i) => {
      m.recordSnapshot({ midPrice: mid, spread: 0.01, spreadBps: 1, imbalance: 0 });
      if (i >= window + 1) {
        expect(m.getLatestMetrics().volatility).toBeCloseTo(directVolatility(mids.slice(0, i + 1), window), 12);
      }
    });
  });

  test('a trending series has near-zero volatility once the window slides past the noise', () => {
    const m = new MetricsEngine({ volatilityWindow: 10 });
    const mids = [...midSeries(30, 3)];
    for (let i = 0; i < 40; i++) mids.push(mids[mids.length - 1] * 1.001); // constant return
    for (const mid of mids) m.recordSnapshot({ midPrice: mid, spread: 0.01, spreadBps: 1, imbalance: 0 });
    // ~6e-4 while the noisy returns are in the window; what's left is rounding residue.
    expect(m.getLatestMetrics().volatility).toBeLessThan(1e-9);
  });
});
