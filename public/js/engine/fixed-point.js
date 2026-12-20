/**
 * Fixed-point helpers. Prices and quantities are integers with 8 implied
 * decimals (Binance's precision), so all matching arithmetic is exact. Values
 * stay below 2^53, so plain JS numbers hold them without loss.
 *
 * Loads as a browser <script> (globals) or a Node module.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DECIMALS = 8;
  const SCALE = 1e8;

  /** "67012.34000000" -> 6701234000000. Extra digits beyond 8 decimals are truncated. */
  function parseFixed(input) {
    let s = String(input).trim();
    if (/e/i.test(s)) s = Number(s).toFixed(DECIMALS);  // exponent notation from a JS number
    let neg = false;
    if (s[0] === '-') { neg = true; s = s.slice(1); } else if (s[0] === '+') { s = s.slice(1); }
    if (!/^\d*(\.\d*)?$/.test(s) || s === '' || s === '.') throw new RangeError(`not a decimal: ${input}`);
    const dot = s.indexOf('.');
    const whole = dot === -1 ? s : s.slice(0, dot);
    const frac = dot === -1 ? '' : s.slice(dot + 1);
    const v = Number(whole || '0') * SCALE + Number((frac + '00000000').slice(0, DECIMALS));
    if (!Number.isSafeInteger(v)) throw new RangeError(`out of range: ${input}`);
    return neg ? -v : v;
  }

  /** Fixed-point integer -> JS number (for display and charts only). */
  function toNumber(v) {
    return v / SCALE;
  }

  /** JS number (e.g. from an <input>) -> fixed-point integer, rounded to 8 decimals. */
  function fromNumber(x) {
    return parseFixed(Number(x).toFixed(DECIMALS));
  }

  return { FIXED_DECIMALS: DECIMALS, FIXED_SCALE: SCALE, parseFixed, toNumber, fromNumber };
});
