'use strict';

/**
 * Reader/writer for Ladder's binary order-event files (.ldr).
 * Format is defined in core/include/ladder/event_file.hpp:
 *   32-byte header ("LADR", u16 version, u16 flags, u8 price decimals,
 *   u8 qty decimals, 6 reserved, char[16] symbol), then 40-byte records:
 *   u64 ts_us, u64 id, i64 price, i64 qty, u32 owner, u8 type, u8 side, u16 reserved.
 */

const fs = require('fs');

const HEADER_SIZE = 32;
const RECORD_SIZE = 40;
const EventType = Object.freeze({ Limit: 1, Market: 2, Cancel: 3, Modify: 4 });

function encodeHeader(symbol, decimals = 8) {
  const b = Buffer.alloc(HEADER_SIZE);
  b.write('LADR', 0, 'ascii');
  b.writeUInt16LE(1, 4);
  b.writeUInt16LE(0, 6);
  b.writeUInt8(decimals, 8);
  b.writeUInt8(decimals, 9);
  b.write(String(symbol).toUpperCase().slice(0, 16), 16, 'ascii');
  return b;
}

function encodeEvent(b, offset, e) {
  b.writeBigUInt64LE(BigInt(Math.round(e.ts || 0)), offset);
  b.writeBigUInt64LE(BigInt(e.id), offset + 8);
  b.writeBigInt64LE(BigInt(e.price || 0), offset + 16);
  b.writeBigInt64LE(BigInt(e.qty || 0), offset + 24);
  b.writeUInt32LE(e.owner || 0, offset + 32);
  b.writeUInt8(e.type, offset + 36);
  b.writeUInt8(e.side || 0, offset + 37);
  b.writeUInt16LE(0, offset + 38);
}

/** Buffered, synchronous writer (fast enough for millions of events). */
class EventWriter {
  constructor(path, symbol) {
    this.fd = fs.openSync(path, 'w');
    fs.writeSync(this.fd, encodeHeader(symbol));
    this.buf = Buffer.alloc(RECORD_SIZE * 8192);
    this.used = 0;
    this.count = 0;
  }

  write(e) {
    if (this.used === this.buf.length) this.flush();
    encodeEvent(this.buf, this.used, e);
    this.used += RECORD_SIZE;
    this.count++;
  }

  flush() {
    if (this.used > 0) fs.writeSync(this.fd, this.buf, 0, this.used);
    this.used = 0;
  }

  close() {
    this.flush();
    fs.closeSync(this.fd);
  }
}

/**
 * Read a whole file into columnar typed arrays (compact, and cheap to iterate
 * in the benchmark). All values fit in doubles exactly (< 2^53).
 */
function readEventFile(path) {
  const data = fs.readFileSync(path);
  if (data.length < HEADER_SIZE || data.toString('ascii', 0, 4) !== 'LADR') {
    throw new Error(`${path} is not a Ladder event file`);
  }
  const version = data.readUInt16LE(4);
  if (version !== 1) throw new Error(`unsupported event file version ${version}`);
  const body = data.length - HEADER_SIZE;
  if (body % RECORD_SIZE !== 0) throw new Error(`${path} is truncated`);
  const n = body / RECORD_SIZE;
  const header = {
    priceDecimals: data.readUInt8(8),
    qtyDecimals: data.readUInt8(9),
    symbol: data.toString('ascii', 16, 32).replace(/\0+$/, ''),
  };
  const ev = {
    length: n,
    ts: new Float64Array(n),
    id: new Float64Array(n),
    price: new Float64Array(n),
    qty: new Float64Array(n),
    owner: new Uint32Array(n),
    type: new Uint8Array(n),
    side: new Uint8Array(n),
  };
  for (let i = 0, o = HEADER_SIZE; i < n; i++, o += RECORD_SIZE) {
    ev.ts[i] = Number(data.readBigUInt64LE(o));
    ev.id[i] = Number(data.readBigUInt64LE(o + 8));
    ev.price[i] = Number(data.readBigInt64LE(o + 16));
    ev.qty[i] = Number(data.readBigInt64LE(o + 24));
    ev.owner[i] = data.readUInt32LE(o + 32);
    ev.type[i] = data.readUInt8(o + 36);
    ev.side[i] = data.readUInt8(o + 37);
  }
  return { header, events: ev };
}

/** Feed event i to an engine with the MatchingEngine interface. */
function applyEvent(engine, ev, i) {
  switch (ev.type[i]) {
    case EventType.Limit: engine.addLimit(ev.id[i], ev.owner[i], ev.side[i], ev.price[i], ev.qty[i], ev.ts[i]); break;
    case EventType.Market: engine.addMarket(ev.id[i], ev.owner[i], ev.side[i], ev.qty[i], ev.price[i], ev.ts[i]); break;
    case EventType.Cancel: engine.cancel(ev.id[i]); break;
    case EventType.Modify: engine.modify(ev.id[i], ev.price[i], ev.qty[i], ev.ts[i]); break;
    default: throw new Error(`unknown event type ${ev.type[i]} at record ${i}`);
  }
}

module.exports = { HEADER_SIZE, RECORD_SIZE, EventType, EventWriter, readEventFile, applyEvent, encodeHeader, encodeEvent };
