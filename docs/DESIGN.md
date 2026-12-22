# Ladder Core: design notes

This document covers how the matching engine works, why it is built this way, what that costs, and the bugs found along the way.

## Matching semantics

| Situation | Behaviour |
|---|---|
| Priority | Price first, then arrival time (FIFO within a level). |
| Limit order | Matches against the opposite side at its price or better. Any remainder rests in the book. |
| Market order | Immediate-or-cancel. Sweeps as many levels as needed. An optional price cap stops the sweep at a protection price. Any unfilled remainder is cancelled with reason `Unfilled`. |
| Trade price | Always the resting (maker) order's price. |
| Modify | Reducing quantity at the same price keeps the order's place in the queue, as on most exchanges. Any other change (new price or larger quantity) moves it to the back of the queue. A new price that crosses the spread trades immediately. The `on_modify` event reports which of the two happened. |
| Self-match prevention | `None`; `CancelIncoming`, where the aggressor's remainder is cancelled; or `CancelResting`, where the resting order is cancelled and matching continues. Owner 0 is anonymous and exempt. The demo gives market liquidity owner 0 and the user owner 1, so only the user's own orders are checked against each other. |
| Rejections | Each has a reason: invalid ID, quantity or price; duplicate ID; unknown order; pool exhausted. |
| Capacity | The engine checks for a free pool slot *before* matching starts, so an order never half-executes and then fails because it has nowhere to rest. A modify frees its slot before re-entering, so it can always rest. |

## Data structures

```
OrderBook
 ├── levels_[Buy]   std::vector<Level>   sorted worst → best (best at back)
 ├── levels_[Sell]  std::vector<Level>   sorted worst → best (best at back)
 │     Level { price, total, count, head, tail }   head/tail = pool indices
 ├── OrderPool      std::vector<Order> + free list   (fixed capacity)
 │     Order { id, price, qty, ts, prev, next, owner, side }   prev/next = u32
 └── OrderIndex     open addressing, linear probing, ≤ 50% load
       OrderId → pool slot
```

**Flat sorted vector per side, best price at the back.** Order flow clusters near the best price. With the best price at the back of the array:
- Matching takes from the back, which is O(1).
- A new level near the best price shifts only a few elements.
- `find_pos` scans the last 8 levels linearly before falling back to binary search, so the common lookup stays within one or two cache lines.

A `std::map` would make every step of a search a pointer chase into a separately allocated node.

*Trade-off:* adding or removing a level deep in the book shifts every level between it and the best price, which is O(levels). With a few hundred levels per side that is a short `memmove`. A book with tens of thousands of active levels would need a different structure, such as a bitmap over price ticks with a direct index.

**Intrusive FIFO with 32-bit indices.** Each level's orders form a doubly linked list threaded through the pool, so linking and unlinking are O(1) and allocation-free. Links are 32-bit pool indices rather than pointers. This keeps `Order` small, and the links stay valid if the pool is ever moved.

*Trade-off:* walking a level's queue jumps around in memory. Only matching and `queue_ahead` do that walk, and matching stops at the first order with quantity left.

**Object pool.** All `Order` slots are allocated when the book is constructed, and a free list recycles them. Adding, matching and cancelling never touch the heap.

*Trade-off:* capacity is fixed. A full book rejects new orders with `PoolExhausted` instead of growing. The benchmark harness measures peak resting orders in a sizing pass and allocates 125% of that.

**Open-addressing hash index.** Cancel and modify look up the order by ID in O(1).
- `std::unordered_map` allocates a node on every insert. This index is one flat array at no more than 50% load.
- Keys are hashed with splitmix64, so sequential IDs spread out instead of piling into one run of slots.
- Deletion uses backward-shift instead of tombstones, so lookups don't slow down as orders churn.

*Trade-off:* the table uses twice the memory it needs for its entries. A churn test checks it against `std::unordered_map` operation by operation.

**Listener as a template parameter.** Events are delivered through a statically bound listener: no virtual calls, no `std::function`, and no event objects. `NullListener` compiles away entirely, which is how the throughput benchmark runs. A listener must not call back into the book.

**Fixed-point integers.**
- C++ stores prices and quantities as `int64` with 8 decimals.
- JS uses `Number` with the same scale. It is exact up to 2^53, about 90 million units of price or quantity, which is far above any crypto price or order size.
- Decimal strings from the feed are parsed directly into integers (`parseFixed`) and never go through `parseFloat`.
- The engine never multiplies price by quantity, so overflow can't happen inside it.

## WebAssembly bridge

`core/wasm/ladder_wasm.cpp` is a small C ABI around `OrderBook`, compiled with Emscripten. The output is a single JS file with the `.wasm` embedded, about 36 KiB.
- **64-bit integers cross the boundary as `double`.** Every value is below 2^53, so this is exact, and it avoids BigInt (slow) and legalization shims.
- **One boundary crossing per order.** Events are written to a flat buffer of 8 doubles per event inside WASM memory. `WasmEngine` reads the buffer after each call and passes the events to the JS listener, so an order that produces 10 fills still costs one call into WASM.
- **The JS heap view is re-read on every call.** WASM memory can grow, and growing it detaches any earlier view of the buffer. Caching the view would eventually read freed memory.

*Trade-off, measured:* every order still makes one call from JS into WASM and back. On a deep book, where matching does real work, WASM is about 1.5× faster than the JS engine. On the shallow recorded book, matching takes about 60 ns and the fixed cost of the call dominates, so WASM comes out about 10% slower. Batching several orders into one call would remove most of that cost. The demo doesn't need it: a snapshot holds a few dozen orders and arrives every 100 ms.

## L2 → L3 synthesis

Binance publishes total size per price level (L2). The engine needs individual orders (L3). `L2Synthesizer` holds the orders it has sent to the engine and compares each 20-level snapshot against them:
1. **Reductions first.** At a level that shrank, the newest orders are cancelled, or reduced, until the totals match. Taking from the back of the queue keeps the orders ahead of the user's order ahead of it.
2. **Additions, best price first.** At a level that grew, a new limit order joins the back of the queue. Levels that are no longer visible are cancelled.
3. **Trade prints become market orders** capped at the print price. A print at the user's price fills whatever is queued ahead of the user, then the user's order. That is how a resting simulated order gets filled.
4. **The engine reports every fill back** (`onFill`). Without that, the next snapshot would show the traded size as missing and the synthesizer would cancel it a second time.

*Trade-off:* the order count at each level is invented, and any cancel is assumed to remove the newest order. Real queue position also depends on cancels from the middle of the queue, which L2 data can't show.

**Measured: how far the book drifts between snapshots.** Binance's trade and depth streams aren't synchronized, so some prints arrive after a snapshot that already includes them, and replaying them removes that liquidity a second time. I tested an alternative that skips prints priced through our book. Both versions ran side by side on the same live BTCUSDT feed. Each was scored, just before every snapshot, on how far its book was from that snapshot. Over 875 snapshots the error was 14.02% with every print replayed and 14.04% with stale prints skipped. Most of the drift is real orders added and cancelled within the 100 ms gap, which L2 data doesn't show. The stale-print effect is too small to measure, so the simpler rule (replay every print) stayed.

## Record, replay and the cross-check

The recorder saves the **synthesized order stream**, not raw JSON. A replay therefore feeds every engine exactly the orders the live book saw, with no re-synthesis that could drift.

`.ldr` format: little-endian, with `static_assert` on every struct size.

```
header  32 B  "LADR" | u16 version=1 | u16 flags | u8 price_dp | u8 qty_dp | 6 B reserved | char[16] symbol
record  40 B  u64 ts_us | u64 id | i64 price | i64 qty | u32 owner | u8 type | u8 side | u16 reserved
              type: 1 limit, 2 market, 3 cancel, 4 modify
```

Fixed-size records keep both the C++ reader and the JS reader trivial. The JS reader decodes into typed arrays. The cost is about 2× the size of a varint encoding, 2.5 MB for the recorded 10-minute BTCUSDT session (63k events).

**The cross-check** replays a file through the native C++, WebAssembly and JS engines. Each engine writes a canonical text log:
- every trade: taker, maker, price, quantity, side
- every cancel and reject, with its reason
- every modify, and whether it kept priority
- the final book at every level

All three logs must match byte for byte. CI runs this on the recorded session and a 200k-order synthetic workload. The Pages deploy also refuses to ship a WASM build whose log differs from the JS engine's.

## Testing

- **Scenario tests:** partial fills, multi-level sweeps, crossed books, cancels, queue depletion, empty book, duplicate IDs, every self-match policy, modify semantics, capacity limits, invalid input.
- **Randomized differential test:** 40 seeds × 20,000 operations (800,000 in total) spread across the three self-match policies, compared event by event against `ReferenceBook`. `ReferenceBook` is a `std::map` of `std::deque`s, written for clarity rather than speed.
- **Hash index churn test** against `std::unordered_map`.
- **Sanitizers:** CI runs the suite, and a replay of the recorded session, under AddressSanitizer and UndefinedBehaviorSanitizer.
- **Compilers:** CI builds with GCC, Clang and MSVC, with `-Wall -Wextra -Wpedantic -Wshadow -Wconversion` (or `/W4`).

**Checking that the tests catch bugs.** I planted three bugs, one at a time, and reverted each:

| Planted bug | Result |
|---|---|
| Off-by-one in hash-index backward-shift deletion | Caught: 4 tests failed (churn test and differential tests) |
| Same-price, same-quantity modify loses queue priority | Caught: 3 differential tests failed |
| Level search mishandles ties | The suite **hung** in an infinite loop instead of failing. Fix: the CTest target now has a 300 s timeout, so a hang fails CI instead of blocking it. |

## Bugs found and fixed

1. **Queue position counted the wrong trades.** In the original JS engine, a resting simulated order's queue position also went down when trades hit the *same* side of the book. Orders could fill before reaching the front. Fixed in `307262c`, with a regression test. The rewrite removes the estimate altogether: the user's order now sits in a real queue in the engine.
2. **Simulated fills didn't consume liquidity.** A simulated market order priced its fill against the displayed snapshot but didn't remove that size. Two orders within one 100 ms tick could both fill against the same displayed size. Now both orders go through the engine, and the second one sees the book the first one left.
3. **Floating-point prices.** Prices were parsed with `parseFloat` and compared and summed as doubles, a known limitation of v1: aggregated level sizes could drift and equal prices could compare unequal after arithmetic. Every engine now uses 8-decimal fixed-point integers parsed directly from the feed's decimal strings.
4. **P&L missed fills of resting orders.** The order panel updated position and P&L only from fills returned when an order was placed. A limit order that filled later never reached P&L. The engine now emits a `fill` event for every user fill, and P&L is computed from those events.
5. **Geo-blocked feed.** `stream.binance.com` refuses connections from most cloud regions, so the hosted demo got no data. The demo switched to Binance's market-data-only endpoint, `data-stream.binance.vision`, with `stream.binance.us` as a fallback.
6. **The benchmark measured a nearly empty book.** The first synthetic generator added and removed orders at random rates, and the book settled at about 74 resting orders. Every operation then hit an L1-resident structure, so the throughput figure was flattering and meaningless. The generator now tracks how many of its orders are resting, using fills reported by the engine, and adjusts its add/cancel mix to hold about 20,000 resting orders over a few hundred levels per side.
7. **A hanging test suite.** See the planted level-search bug above: an infinite loop must fail a CI run, not stall it.
8. **The WASM and JS engines disagreed on bad input.** The JS engine accepts only safe integers. The C ABI cast JS doubles straight to C++ integers, which is undefined behaviour for NaN and out-of-range values and silently truncates fractions. A NaN ID, a quantity of 1.5 or a price of 2.5 were all accepted by WASM and rejected by JS. The bindings now apply the same check as JS, and both engines reject the same inputs with the same reasons.
9. **Rolling volatility drifted.** The sliding-window update removed the oldest return using the already-decremented count: `(n·mean − x)/n` instead of `((n+1)·mean − x)/n`. The mean, and with it the variance, stopped matching the window after the first eviction. A test now compares the result against a direct computation at every step.
10. **The depth chart's bid curve was one level off.** Both sides were drawn with the same step shape, but the bid volume at a price is the total of the levels at or above it, so bid steps must drop just after each level, not just before the next one. Bids are now drawn that way.
11. **"0.00 bps" for BTC.** A one-tick spread on BTC is about 0.002 bps, which two fixed decimals rounded to zero. The Spread History chart also autoscaled the tiny drift caused by price moves into a full-height staircase. Values below 1 bps now show two significant digits, and the chart's axis starts at zero.

## Not done (deliberately)

- **Multiple threads, or a network gateway in front of the engine.** The engine is a single-threaded state machine, which is how most exchange matching engines work: sequencing happens upstream. The measured latency is for matching only.
- **Stop orders, iceberg orders, time-in-force variants beyond IOC market orders, auctions.** Each is a layer above this core.
- **Full-depth book from the diff stream with sequence numbers.** The demo needs only the top 20 levels.
