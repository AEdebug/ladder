// Ladder Core — price-time-priority limit order book and matching engine.
//
// Data layout
//   * Each side is a flat std::vector<Level>, sorted worst -> best, so the best
//     price is always at the back: matching pops from the back in O(1), and
//     most adds/cancels (which cluster near the touch) shift only a few
//     elements. Lookups scan the last few levels, then binary-search.
//   * Each Level is the head/tail of an intrusive doubly linked FIFO of orders
//     living in the OrderPool. Linking/unlinking is O(1) and allocation free.
//   * OrderIndex maps order ID -> pool slot for O(1) cancel/modify lookup.
//
// Events are delivered synchronously to a Listener supplied as a template
// parameter (static dispatch: no virtual calls, and an empty listener compiles
// away entirely). A listener must not call back into the book.
//
//   struct Listener {
//     void on_accept(OrderId, Side, OrderType, Price, Qty, OwnerId);
//     void on_reject(OrderId, RejectReason);
//     void on_trade(const Trade&);
//     void on_cancel(OrderId, Qty remaining, CancelReason);
//     void on_modify(OrderId, Price, Qty, bool kept_priority);
//   };
#pragma once

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <vector>

#include "ladder/order_index.hpp"
#include "ladder/order_pool.hpp"
#include "ladder/types.hpp"

namespace ladder {

struct Level {
  Price         price;
  Qty           total;  // sum of remaining quantity of every order in the queue
  std::uint32_t head;   // front of the queue: oldest, fills first
  std::uint32_t tail;   // back of the queue: newest
  std::uint32_t count;  // orders in the queue
};

struct DepthLevel {
  Price         price;
  Qty           qty;
  std::uint32_t count;
};

struct BookConfig {
  std::uint32_t   max_orders = 1u << 20;           // resting-order capacity (pool + index)
  std::uint32_t   reserve_levels_per_side = 4096;  // pre-reserved; grows only beyond this
  SelfMatchPolicy self_match = SelfMatchPolicy::None;
};

template <class Listener>
class OrderBook {
 public:
  OrderBook(const BookConfig& config, Listener& listener)
      : config_(config), pool_(config.max_orders), index_(config.max_orders), listener_(listener) {
    levels_[0].reserve(config.reserve_levels_per_side);
    levels_[1].reserve(config.reserve_levels_per_side);
  }

  OrderBook(const OrderBook&) = delete;
  OrderBook& operator=(const OrderBook&) = delete;

  // ── Order entry ─────────────────────────────────────────────────────────

  // Limit order: matches anything at `price` or better, rests the remainder.
  bool add_limit(OrderId id, OwnerId owner, Side side, Price price, Qty qty, Timestamp ts) {
    if (id == kInvalidOrderId) return reject(id, RejectReason::InvalidId);
    if (qty <= 0) return reject(id, RejectReason::InvalidQty);
    if (price <= 0) return reject(id, RejectReason::InvalidPrice);
    if (index_.contains(id)) return reject(id, RejectReason::DuplicateId);
    // Check capacity before matching so an order is never half-executed and
    // then unable to rest.
    if (pool_.full()) return reject(id, RejectReason::PoolExhausted);

    listener_.on_accept(id, side, OrderType::Limit, price, qty, owner);
    enter(id, owner, side, price, qty, ts);
    return true;
  }

  // Market order: sweeps the opposite side; any remainder is cancelled (IOC).
  // `price_cap` > 0 limits how far it may sweep (a protection price); 0 = none.
  bool add_market(OrderId id, OwnerId owner, Side side, Qty qty, Price price_cap, Timestamp ts) {
    if (id == kInvalidOrderId) return reject(id, RejectReason::InvalidId);
    if (qty <= 0) return reject(id, RejectReason::InvalidQty);
    if (price_cap < 0) return reject(id, RejectReason::InvalidPrice);
    if (index_.contains(id)) return reject(id, RejectReason::DuplicateId);

    listener_.on_accept(id, side, OrderType::Market, price_cap, qty, owner);
    bool killed = false;
    const Qty left = match(id, owner, side, price_cap, qty, ts, killed);
    if (left > 0) listener_.on_cancel(id, left, killed ? CancelReason::SelfMatch : CancelReason::Unfilled);
    return true;
  }

  bool cancel(OrderId id) {
    const std::uint32_t slot = index_.find(id);
    if (slot == kNil) return reject(id, RejectReason::UnknownOrder);
    const Qty remaining = pool_[slot].qty;
    remove_resting(slot);
    listener_.on_cancel(id, remaining, CancelReason::User);
    return true;
  }

  // Cancel/replace. Reducing quantity at the same price keeps queue priority
  // (as on most exchanges); any other change re-queues the order at the back,
  // and a new price that crosses the spread trades immediately.
  bool modify(OrderId id, Price new_price, Qty new_qty, Timestamp ts) {
    const std::uint32_t slot = index_.find(id);
    if (slot == kNil) return reject(id, RejectReason::UnknownOrder);
    if (new_qty <= 0) return reject(id, RejectReason::InvalidQty);
    if (new_price <= 0) return reject(id, RejectReason::InvalidPrice);

    Order& o = pool_[slot];
    if (new_price == o.price && new_qty <= o.qty) {
      Level& lvl = levels_[side_index(o.side)][find_pos(o.side, o.price)];
      lvl.total -= o.qty - new_qty;
      o.qty = new_qty;
      listener_.on_modify(id, new_price, new_qty, true);
      return true;
    }

    const OwnerId owner = o.owner;
    const Side side = o.side;
    remove_resting(slot);  // frees a pool slot, so the re-entry below can always rest
    listener_.on_modify(id, new_price, new_qty, false);
    enter(id, owner, side, new_price, new_qty, ts);
    return true;
  }

  // ── Book state ──────────────────────────────────────────────────────────

  bool  empty(Side s) const noexcept { return levels_[side_index(s)].empty(); }
  Price best_price(Side s) const noexcept { return empty(s) ? 0 : levels_[side_index(s)].back().price; }
  Price best_bid() const noexcept { return best_price(Side::Buy); }
  Price best_ask() const noexcept { return best_price(Side::Sell); }
  Qty   best_qty(Side s) const noexcept { return empty(s) ? 0 : levels_[side_index(s)].back().total; }

  // Up to `n` levels from the best price outwards. Returns how many were written.
  std::size_t depth(Side s, std::size_t n, DepthLevel* out) const noexcept {
    const auto& v = levels_[side_index(s)];
    const std::size_t k = std::min(n, v.size());
    for (std::size_t i = 0; i < k; ++i) {
      const Level& l = v[v.size() - 1 - i];
      out[i] = DepthLevel{l.price, l.total, l.count};
    }
    return k;
  }

  std::size_t   level_count(Side s) const noexcept { return levels_[side_index(s)].size(); }
  std::uint32_t order_count() const noexcept { return index_.size(); }

  const Order* find_order(OrderId id) const noexcept {
    const std::uint32_t slot = index_.find(id);
    return slot == kNil ? nullptr : &pool_[slot];
  }

  // Quantity queued ahead of a resting order at its price, or -1 if unknown.
  Qty queue_ahead(OrderId id) const noexcept {
    const std::uint32_t slot = index_.find(id);
    if (slot == kNil) return -1;
    Qty ahead = 0;
    for (std::uint32_t i = pool_[slot].prev; i != kNil; i = pool_[i].prev) ahead += pool_[i].qty;
    return ahead;
  }

  // Bytes reserved up front by the book's data structures.
  std::size_t memory_bytes() const noexcept {
    return pool_.memory_bytes() + index_.memory_bytes() +
           (levels_[0].capacity() + levels_[1].capacity()) * sizeof(Level);
  }

  const BookConfig& config() const noexcept { return config_; }

 private:
  // A price is "worse" than another if it would be further from the touch.
  static bool worse(Side s, Price a, Price b) noexcept { return s == Side::Buy ? a < b : a > b; }

  // Would an aggressor on `side` with limit `limit` trade against `resting`?
  static bool crosses(Side side, Price limit, Price resting) noexcept {
    return side == Side::Buy ? resting <= limit : resting >= limit;
  }

  // Index of the first level whose price is not worse than `p` (i.e. where a
  // level at `p` is, or would be inserted). Levels are sorted worst -> best.
  std::size_t find_pos(Side s, Price p) const noexcept {
    const auto& v = levels_[side_index(s)];
    std::size_t i = v.size();
    const std::size_t stop = i > kLinearScan ? i - kLinearScan : 0;
    while (i > stop) {
      if (worse(s, v[i - 1].price, p)) return i;
      --i;
    }
    if (i == 0) return 0;
    std::size_t lo = 0, hi = i;  // v[i..] are all not-worse; search [0, i)
    while (lo < hi) {
      const std::size_t mid = lo + (hi - lo) / 2;
      if (worse(s, v[mid].price, p)) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  bool reject(OrderId id, RejectReason reason) {
    listener_.on_reject(id, reason);
    return false;
  }

  // Shared tail of add_limit and modify: match, then rest whatever is left.
  void enter(OrderId id, OwnerId owner, Side side, Price price, Qty qty, Timestamp ts) {
    bool killed = false;
    const Qty left = match(id, owner, side, price, qty, ts, killed);
    if (killed) {
      listener_.on_cancel(id, left, CancelReason::SelfMatch);
    } else if (left > 0) {
      rest(id, owner, side, price, left, ts);
    }
  }

  // Match an aggressor against the opposite side. Returns unfilled quantity.
  // `limit` == 0 means no price limit. Sets `killed` if self-match prevention
  // cancelled the aggressor.
  Qty match(OrderId id, OwnerId owner, Side side, Price limit, Qty qty, Timestamp ts, bool& killed) {
    auto& opp = levels_[side_index(opposite(side))];
    const bool smp = config_.self_match != SelfMatchPolicy::None && owner != kAnonymousOwner;

    while (qty > 0 && !opp.empty()) {
      Level& lvl = opp.back();
      if (limit != 0 && !crosses(side, limit, lvl.price)) break;

      std::uint32_t slot = lvl.head;
      while (slot != kNil && qty > 0) {
        Order& maker = pool_[slot];
        const std::uint32_t next = maker.next;

        if (smp && maker.owner == owner) {
          if (config_.self_match == SelfMatchPolicy::CancelIncoming) {
            killed = true;
            return qty;
          }
          const OrderId maker_id = maker.id;
          const Qty maker_left = maker.qty;
          lvl.total -= maker_left;
          unlink(lvl, slot);
          index_.erase(maker_id);
          pool_.release(slot);
          listener_.on_cancel(maker_id, maker_left, CancelReason::SelfMatch);
          slot = next;
          continue;
        }

        const Qty fill = std::min(qty, maker.qty);
        const Trade trade{id, maker.id, owner, maker.owner, lvl.price, fill, side, ts};
        qty -= fill;
        maker.qty -= fill;
        lvl.total -= fill;
        if (maker.qty == 0) {
          unlink(lvl, slot);
          index_.erase(trade.maker_id);
          pool_.release(slot);
        }
        listener_.on_trade(trade);
        slot = next;
      }

      if (lvl.count == 0) opp.pop_back();
    }
    return qty;
  }

  void rest(OrderId id, OwnerId owner, Side side, Price price, Qty qty, Timestamp ts) {
    auto& v = levels_[side_index(side)];
    const std::size_t pos = find_pos(side, price);
    if (pos == v.size() || v[pos].price != price) {
      v.insert(v.begin() + static_cast<std::ptrdiff_t>(pos), Level{price, 0, kNil, kNil, 0});
    }
    Level& lvl = v[pos];

    const std::uint32_t slot = pool_.alloc();
    Order& o = pool_[slot];
    o.id = id;
    o.price = price;
    o.qty = qty;
    o.ts = ts;
    o.owner = owner;
    o.side = side;
    o.next = kNil;
    o.prev = lvl.tail;
    if (lvl.tail != kNil) pool_[lvl.tail].next = slot; else lvl.head = slot;
    lvl.tail = slot;
    lvl.total += qty;
    ++lvl.count;
    index_.insert(id, slot);
  }

  void remove_resting(std::uint32_t slot) {
    const Order& o = pool_[slot];
    auto& v = levels_[side_index(o.side)];
    const std::size_t pos = find_pos(o.side, o.price);
    Level& lvl = v[pos];
    lvl.total -= o.qty;
    unlink(lvl, slot);
    if (lvl.count == 0) v.erase(v.begin() + static_cast<std::ptrdiff_t>(pos));
    index_.erase(o.id);
    pool_.release(slot);
  }

  void unlink(Level& lvl, std::uint32_t slot) noexcept {
    const Order& o = pool_[slot];
    if (o.prev != kNil) pool_[o.prev].next = o.next; else lvl.head = o.next;
    if (o.next != kNil) pool_[o.next].prev = o.prev; else lvl.tail = o.prev;
    --lvl.count;
  }

  static constexpr std::size_t kLinearScan = 8;

  BookConfig          config_;
  OrderPool           pool_;
  OrderIndex          index_;
  std::vector<Level>  levels_[2];  // [0] bids (ascending), [1] asks (descending): best at back
  Listener&           listener_;
};

}  // namespace ladder
