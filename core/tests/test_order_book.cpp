#include <cstdint>
#include <deque>
#include <map>
#include <random>
#include <string>
#include <unordered_map>
#include <vector>

#include "ladder/listeners.hpp"
#include "ladder/order_book.hpp"
#include "test_framework.hpp"

using namespace ladder;

namespace {

constexpr Side B = Side::Buy;
constexpr Side S = Side::Sell;

// Records every callback as a compact string, including accepts, so tests can
// assert on the exact event sequence.
struct Recorder {
  std::vector<std::string> events;
  std::vector<Trade> trades;

  void on_accept(OrderId id, Side s, OrderType t, Price p, Qty q, OwnerId o) {
    events.push_back("A " + std::to_string(id) + (s == B ? " B " : " S ") + (t == OrderType::Limit ? "L " : "M ") +
                     std::to_string(p) + " " + std::to_string(q) + " " + std::to_string(o));
  }
  void on_reject(OrderId id, RejectReason r) {
    events.push_back("R " + std::to_string(id) + " " + std::to_string(static_cast<int>(r)));
  }
  void on_trade(const Trade& t) {
    trades.push_back(t);
    events.push_back("T " + std::to_string(t.taker_id) + " " + std::to_string(t.maker_id) + " " +
                     std::to_string(t.price) + " " + std::to_string(t.qty) + (t.taker_side == B ? " B" : " S"));
  }
  void on_cancel(OrderId id, Qty left, CancelReason r) {
    events.push_back("C " + std::to_string(id) + " " + std::to_string(left) + " " + std::to_string(static_cast<int>(r)));
  }
  void on_modify(OrderId id, Price p, Qty q, bool kept) {
    events.push_back("M " + std::to_string(id) + " " + std::to_string(p) + " " + std::to_string(q) + (kept ? " 1" : " 0"));
  }
  void clear() {
    events.clear();
    trades.clear();
  }
};

struct Fixture {
  Recorder rec;
  OrderBook<Recorder> book;
  explicit Fixture(BookConfig cfg = small_config()) : book(cfg, rec) {}
  static BookConfig small_config() {
    BookConfig c;
    c.max_orders = 1024;
    c.reserve_levels_per_side = 64;
    return c;
  }
};

std::vector<DepthLevel> depth(const OrderBook<Recorder>& book, Side s) {
  std::vector<DepthLevel> out(book.level_count(s));
  book.depth(s, out.size(), out.data());
  return out;
}

std::string dump(const std::vector<std::string>& v) {
  std::string s;
  for (const auto& e : v) s += "\n        " + e;
  return s;
}

}  // namespace

// ── Basic entry and matching ─────────────────────────────────────────────────

TEST(limit_order_rests_on_empty_book) {
  Fixture f;
  CHECK(f.book.add_limit(1, 0, B, 100, 5, 0));
  CHECK_EQ(f.book.best_bid(), 100);
  CHECK_EQ(f.book.best_ask(), 0);
  CHECK_EQ(f.book.order_count(), 1u);
  CHECK_EQ(f.rec.events.size(), 1u);
}

TEST(market_order_on_empty_book_is_cancelled_unfilled) {
  Fixture f;
  f.book.add_market(1, 0, B, 10, 0, 0);
  CHECK_EQ(dump(f.rec.events), dump({"A 1 B M 0 10 0", "C 1 10 2"}));
  CHECK_EQ(f.book.order_count(), 0u);
}

TEST(partial_fill_leaves_maker_remainder_in_place) {
  Fixture f;
  f.book.add_limit(1, 0, S, 101, 10, 0);
  f.rec.clear();
  f.book.add_limit(2, 0, B, 101, 4, 0);
  CHECK_EQ(dump(f.rec.events), dump({"A 2 B L 101 4 0", "T 2 1 101 4 B"}));
  CHECK_EQ(f.book.best_ask(), 101);
  CHECK_EQ(f.book.best_qty(S), 6);
  CHECK_EQ(f.book.order_count(), 1u);
  CHECK(f.book.empty(B));
}

TEST(aggressive_limit_fills_then_rests_remainder_without_crossing) {
  Fixture f;
  f.book.add_limit(1, 0, S, 101, 3, 0);
  f.book.add_limit(2, 0, S, 102, 3, 0);
  f.rec.clear();
  // Buy 10 @ 101 takes the 101 level only, then rests 7 @ 101.
  f.book.add_limit(3, 0, B, 101, 10, 0);
  CHECK_EQ(dump(f.rec.events), dump({"A 3 B L 101 10 0", "T 3 1 101 3 B"}));
  CHECK_EQ(f.book.best_bid(), 101);
  CHECK_EQ(f.book.best_qty(B), 7);
  CHECK_EQ(f.book.best_ask(), 102);
  CHECK(f.book.best_bid() < f.book.best_ask());  // never crossed after matching
}

TEST(multi_level_sweep_trades_at_each_maker_price) {
  Fixture f;
  f.book.add_limit(1, 0, S, 100, 2, 0);
  f.book.add_limit(2, 0, S, 101, 2, 0);
  f.book.add_limit(3, 0, S, 103, 2, 0);
  f.rec.clear();
  f.book.add_market(9, 0, B, 5, 0, 0);
  CHECK_EQ(dump(f.rec.events), dump({"A 9 B M 0 5 0", "T 9 1 100 2 B", "T 9 2 101 2 B", "T 9 3 103 1 B"}));
  CHECK_EQ(f.book.best_ask(), 103);
  CHECK_EQ(f.book.best_qty(S), 1);
  CHECK_EQ(f.book.level_count(S), 1u);
}

TEST(market_order_price_cap_stops_the_sweep) {
  Fixture f;
  f.book.add_limit(1, 0, B, 100, 2, 0);
  f.book.add_limit(2, 0, B, 99, 2, 0);
  f.book.add_limit(3, 0, B, 98, 2, 0);
  f.rec.clear();
  f.book.add_market(9, 0, S, 10, 99, 0);  // may sell down to 99, not 98
  CHECK_EQ(dump(f.rec.events), dump({"A 9 S M 99 10 0", "T 9 1 100 2 S", "T 9 2 99 2 S", "C 9 6 2"}));
  CHECK_EQ(f.book.best_bid(), 98);
}

TEST(price_time_priority_fills_queue_in_arrival_order) {
  Fixture f;
  f.book.add_limit(1, 0, B, 100, 3, 0);
  f.book.add_limit(2, 0, B, 101, 1, 0);  // better price: fills first
  f.book.add_limit(3, 0, B, 100, 3, 0);
  f.book.add_limit(4, 0, B, 100, 3, 0);
  f.rec.clear();
  f.book.add_market(9, 0, S, 6, 0, 0);
  CHECK_EQ(dump(f.rec.events), dump({"A 9 S M 0 6 0", "T 9 2 101 1 S", "T 9 1 100 3 S", "T 9 3 100 2 S"}));
  CHECK_EQ(f.book.queue_ahead(3), 0);
  CHECK_EQ(f.book.queue_ahead(4), 1);
}

TEST(queue_depletion_promotes_next_order) {
  Fixture f;
  f.book.add_limit(1, 0, S, 50, 1, 0);
  f.book.add_limit(2, 0, S, 50, 1, 0);
  f.book.add_limit(3, 0, S, 50, 1, 0);
  CHECK_EQ(f.book.queue_ahead(3), 2);
  f.book.add_market(10, 0, B, 1, 0, 0);
  CHECK_EQ(f.book.queue_ahead(3), 1);
  f.book.add_market(11, 0, B, 1, 0, 0);
  CHECK_EQ(f.book.queue_ahead(3), 0);
  CHECK(f.book.find_order(1) == nullptr);
  CHECK(f.book.find_order(2) == nullptr);
  CHECK(f.book.find_order(3) != nullptr);
}

// ── Cancels ──────────────────────────────────────────────────────────────────

TEST(cancel_head_middle_and_tail_keeps_queue_intact) {
  Fixture f;
  for (OrderId id = 1; id <= 5; ++id) f.book.add_limit(id, 0, B, 100, 1, 0);
  CHECK(f.book.cancel(3));  // middle
  CHECK(f.book.cancel(1));  // head
  CHECK(f.book.cancel(5));  // tail
  CHECK_EQ(f.book.best_qty(B), 2);
  f.rec.clear();
  f.book.add_market(9, 0, S, 2, 0, 0);
  CHECK_EQ(dump(f.rec.events), dump({"A 9 S M 0 2 0", "T 9 2 100 1 S", "T 9 4 100 1 S"}));
  CHECK(f.book.empty(B));
}

TEST(cancel_removes_empty_level_and_updates_best) {
  Fixture f;
  f.book.add_limit(1, 0, S, 101, 1, 0);
  f.book.add_limit(2, 0, S, 102, 1, 0);
  CHECK(f.book.cancel(1));
  CHECK_EQ(f.book.best_ask(), 102);
  CHECK_EQ(f.book.level_count(S), 1u);
}

TEST(cancel_unknown_or_twice_is_rejected) {
  Fixture f;
  CHECK(!f.book.cancel(42));
  f.book.add_limit(1, 0, B, 100, 1, 0);
  CHECK(f.book.cancel(1));
  CHECK(!f.book.cancel(1));
  CHECK_EQ(f.rec.events.back(), std::string("R 1 5"));
}

TEST(cancel_of_fully_filled_order_is_rejected) {
  Fixture f;
  f.book.add_limit(1, 0, B, 100, 1, 0);
  f.book.add_market(2, 0, S, 1, 0, 0);
  CHECK(!f.book.cancel(1));
}

// ── Validation ───────────────────────────────────────────────────────────────

TEST(duplicate_live_id_is_rejected_but_reuse_after_fill_is_allowed) {
  Fixture f;
  CHECK(f.book.add_limit(7, 0, B, 100, 1, 0));
  CHECK(!f.book.add_limit(7, 0, B, 99, 1, 0));
  CHECK(!f.book.add_market(7, 0, S, 1, 101, 0));  // id 7 is still live
  CHECK_EQ(f.rec.events.back(), std::string("R 7 4"));
  f.book.add_market(8, 0, S, 1, 0, 0);  // fills 7
  CHECK(f.book.add_limit(7, 0, B, 98, 1, 0));
}

TEST(invalid_quantity_price_and_id_are_rejected) {
  Fixture f;
  CHECK(!f.book.add_limit(1, 0, B, 100, 0, 0));
  CHECK(!f.book.add_limit(2, 0, B, 100, -5, 0));
  CHECK(!f.book.add_limit(3, 0, B, 0, 5, 0));
  CHECK(!f.book.add_market(4, 0, B, 0, 0, 0));
  CHECK(!f.book.add_market(5, 0, B, 1, -1, 0));
  CHECK(!f.book.add_limit(kInvalidOrderId, 0, B, 100, 1, 0));
  CHECK_EQ(f.book.order_count(), 0u);
  CHECK_EQ(f.rec.events.size(), 6u);
}

TEST(pool_exhaustion_rejects_before_any_side_effect) {
  BookConfig cfg;
  cfg.max_orders = 2;
  Recorder rec;
  OrderBook<Recorder> book(cfg, rec);
  CHECK(book.add_limit(1, 0, S, 101, 1, 0));
  CHECK(book.add_limit(2, 0, S, 102, 1, 0));
  rec.clear();
  // Would trade with order 1 and then need a slot to rest: rejected up front.
  CHECK(!book.add_limit(3, 0, B, 101, 5, 0));
  CHECK_EQ(dump(rec.events), dump({"R 3 6"}));
  CHECK_EQ(book.best_ask(), 101);
  // Market orders never rest, so they still work at capacity.
  CHECK(book.add_market(4, 0, B, 1, 0, 0));
  CHECK_EQ(book.best_ask(), 102);
}

// ── Modify (cancel/replace) ──────────────────────────────────────────────────

TEST(modify_down_at_same_price_keeps_priority) {
  Fixture f;
  f.book.add_limit(1, 0, B, 100, 5, 0);
  f.book.add_limit(2, 0, B, 100, 5, 0);
  CHECK(f.book.modify(1, 100, 2, 0));
  CHECK_EQ(f.book.best_qty(B), 7);
  CHECK_EQ(f.book.queue_ahead(2), 2);
  f.rec.clear();
  f.book.add_market(9, 0, S, 3, 0, 0);
  CHECK_EQ(dump(f.rec.events), dump({"A 9 S M 0 3 0", "T 9 1 100 2 S", "T 9 2 100 1 S"}));
}

TEST(modify_up_loses_priority) {
  Fixture f;
  f.book.add_limit(1, 0, B, 100, 5, 0);
  f.book.add_limit(2, 0, B, 100, 5, 0);
  CHECK(f.book.modify(1, 100, 6, 0));
  CHECK_EQ(f.rec.events.back(), std::string("M 1 100 6 0"));
  CHECK_EQ(f.book.queue_ahead(1), 5);
  CHECK_EQ(f.book.queue_ahead(2), 0);
  CHECK_EQ(f.book.best_qty(B), 11);
}

TEST(modify_price_moves_level_and_can_cross_the_spread) {
  Fixture f;
  f.book.add_limit(1, 0, S, 105, 4, 0);
  f.book.add_limit(2, 0, B, 100, 6, 0);
  f.rec.clear();
  CHECK(f.book.modify(2, 106, 6, 0));  // now crosses the ask at 105
  CHECK_EQ(dump(f.rec.events), dump({"M 2 106 6 0", "T 2 1 105 4 B"}));
  CHECK_EQ(f.book.best_bid(), 106);
  CHECK_EQ(f.book.best_qty(B), 2);
  CHECK(f.book.empty(S));
  CHECK_EQ(f.book.level_count(B), 1u);  // the old 100 level was removed
}

TEST(modify_unknown_or_invalid_is_rejected_and_order_untouched) {
  Fixture f;
  CHECK(!f.book.modify(1, 100, 1, 0));
  f.book.add_limit(1, 0, B, 100, 5, 0);
  CHECK(!f.book.modify(1, 100, 0, 0));
  CHECK(!f.book.modify(1, 0, 5, 0));
  CHECK_EQ(f.book.best_qty(B), 5);
}

// ── Self-match prevention ────────────────────────────────────────────────────

TEST(self_match_cancel_incoming) {
  BookConfig cfg = Fixture::small_config();
  cfg.self_match = SelfMatchPolicy::CancelIncoming;
  Fixture f(cfg);
  f.book.add_limit(1, 0, S, 100, 2, 0);  // anonymous
  f.book.add_limit(2, 7, S, 100, 2, 0);  // owner 7
  f.book.add_limit(3, 0, S, 100, 2, 0);
  f.rec.clear();
  f.book.add_limit(4, 7, B, 100, 5, 0);  // trades with 1, stops at its own order 2
  CHECK_EQ(dump(f.rec.events), dump({"A 4 B L 100 5 7", "T 4 1 100 2 B", "C 4 3 3"}));
  CHECK(f.book.find_order(2) != nullptr);
  CHECK(f.book.empty(B));
}

TEST(self_match_cancel_resting) {
  BookConfig cfg = Fixture::small_config();
  cfg.self_match = SelfMatchPolicy::CancelResting;
  Fixture f(cfg);
  f.book.add_limit(1, 0, S, 100, 2, 0);
  f.book.add_limit(2, 7, S, 100, 2, 0);
  f.book.add_limit(3, 0, S, 100, 2, 0);
  f.rec.clear();
  f.book.add_market(4, 7, B, 3, 0, 0);
  CHECK_EQ(dump(f.rec.events), dump({"A 4 B M 0 3 7", "T 4 1 100 2 B", "C 2 2 3", "T 4 3 100 1 B"}));
  CHECK_EQ(f.book.best_qty(S), 1);
}

TEST(self_match_does_not_apply_to_anonymous_owner) {
  BookConfig cfg = Fixture::small_config();
  cfg.self_match = SelfMatchPolicy::CancelIncoming;
  Fixture f(cfg);
  f.book.add_limit(1, 0, S, 100, 2, 0);
  f.rec.clear();
  f.book.add_market(2, 0, B, 2, 0, 0);
  CHECK_EQ(dump(f.rec.events), dump({"A 2 B M 0 2 0", "T 2 1 100 2 B"}));
}

// ── Depth & state ────────────────────────────────────────────────────────────

TEST(depth_aggregates_levels_best_first) {
  Fixture f;
  f.book.add_limit(1, 0, B, 99, 1, 0);
  f.book.add_limit(2, 0, B, 100, 2, 0);
  f.book.add_limit(3, 0, B, 100, 3, 0);
  f.book.add_limit(4, 0, B, 98, 4, 0);
  const auto d = depth(f.book, B);
  CHECK_EQ(d.size(), 3u);
  CHECK_EQ(d[0].price, 100);
  CHECK_EQ(d[0].qty, 5);
  CHECK_EQ(d[0].count, 2u);
  CHECK_EQ(d[1].price, 99);
  CHECK_EQ(d[2].price, 98);
}

TEST(many_levels_insert_in_random_order_stay_sorted) {
  BookConfig cfg;
  cfg.max_orders = 4096;
  cfg.reserve_levels_per_side = 4;  // force growth past the reservation
  Recorder rec;
  OrderBook<Recorder> book(cfg, rec);
  std::mt19937 rng(7);
  std::vector<Price> prices;
  for (Price p = 1; p <= 500; ++p) prices.push_back(p);
  std::shuffle(prices.begin(), prices.end(), rng);
  OrderId id = 1;
  for (Price p : prices) book.add_limit(id++, 0, S, 1000 + p, 1, 0);
  for (Price p : prices) book.add_limit(id++, 0, B, p, 1, 0);
  const auto asks = depth(book, S);
  const auto bids = depth(book, B);
  CHECK_EQ(asks.size(), 500u);
  CHECK_EQ(bids.size(), 500u);
  for (std::size_t i = 1; i < asks.size(); ++i) CHECK(asks[i - 1].price < asks[i].price);
  for (std::size_t i = 1; i < bids.size(); ++i) CHECK(bids[i - 1].price > bids[i].price);
}

// ── OrderIndex ───────────────────────────────────────────────────────────────

TEST(order_index_matches_unordered_map_under_churn) {
  OrderIndex idx(5000);
  std::unordered_map<OrderId, std::uint32_t> ref;
  std::mt19937_64 rng(1234);
  for (int i = 0; i < 400000; ++i) {
    const OrderId key = rng() % 8000;  // small key space: heavy collisions and reuse
    const int op = static_cast<int>(rng() % 3);
    if (op == 0 && ref.size() < 5000) {
      const bool inserted = idx.insert(key, static_cast<std::uint32_t>(i));
      CHECK_EQ(inserted, ref.emplace(key, static_cast<std::uint32_t>(i)).second);
    } else if (op == 1) {
      CHECK_EQ(idx.erase(key), ref.erase(key) == 1);
    } else {
      const auto it = ref.find(key);
      CHECK_EQ(idx.find(key), it == ref.end() ? kNil : it->second);
    }
    CHECK_EQ(idx.size(), static_cast<std::uint32_t>(ref.size()));
  }
}

// ── Randomized differential test against a naive reference model ────────────
//
// The reference implements the same rules in the most obvious way possible
// (std::map of std::deque, linear scans everywhere). Both see the same random
// stream of adds, market orders, cancels and modifies — including duplicate
// and unknown IDs — and must produce the identical event sequence and book.

namespace {

struct RefOrder {
  OrderId id;
  OwnerId owner;
  Qty qty;
};

class ReferenceBook {
 public:
  explicit ReferenceBook(SelfMatchPolicy smp, std::size_t cap) : smp_(smp), cap_(cap) {}
  std::vector<std::string> out;

  void add_limit(OrderId id, OwnerId owner, Side side, Price price, Qty qty) {
    if (qty <= 0) return reject(id, RejectReason::InvalidQty);
    if (price <= 0) return reject(id, RejectReason::InvalidPrice);
    if (live_.count(id)) return reject(id, RejectReason::DuplicateId);
    if (live_.size() >= cap_) return reject(id, RejectReason::PoolExhausted);
    out.push_back("A " + std::to_string(id) + (side == B ? " B L " : " S L ") + std::to_string(price) + " " +
                  std::to_string(qty) + " " + std::to_string(owner));
    enter(id, owner, side, price, qty);
  }

  void add_market(OrderId id, OwnerId owner, Side side, Qty qty, Price cap) {
    if (qty <= 0) return reject(id, RejectReason::InvalidQty);
    if (live_.count(id)) return reject(id, RejectReason::DuplicateId);
    out.push_back("A " + std::to_string(id) + (side == B ? " B M " : " S M ") + std::to_string(cap) + " " +
                  std::to_string(qty) + " " + std::to_string(owner));
    bool killed = false;
    const Qty left = match(id, owner, side, cap, qty, killed);
    if (left > 0) cancel_event(id, left, killed ? CancelReason::SelfMatch : CancelReason::Unfilled);
  }

  void cancel(OrderId id) {
    auto it = live_.find(id);
    if (it == live_.end()) return reject(id, RejectReason::UnknownOrder);
    const Qty q = erase(id);
    cancel_event(id, q, CancelReason::User);
  }

  void modify(OrderId id, Price price, Qty qty) {
    auto it = live_.find(id);
    if (it == live_.end()) return reject(id, RejectReason::UnknownOrder);
    if (qty <= 0) return reject(id, RejectReason::InvalidQty);
    if (price <= 0) return reject(id, RejectReason::InvalidPrice);
    const Side side = it->second.first;
    const Price old_price = it->second.second;
    auto& q = book_[side_index(side)][old_price];
    for (auto& o : q) {
      if (o.id != id) continue;
      if (price == old_price && qty <= o.qty) {
        o.qty = qty;
        out.push_back("M " + std::to_string(id) + " " + std::to_string(price) + " " + std::to_string(qty) + " 1");
        return;
      }
      const OwnerId owner = o.owner;
      erase(id);
      out.push_back("M " + std::to_string(id) + " " + std::to_string(price) + " " + std::to_string(qty) + " 0");
      enter(id, owner, side, price, qty);
      return;
    }
  }

  std::vector<std::string> final_book() const {
    std::vector<std::string> v;
    for (auto it = book_[0].rbegin(); it != book_[0].rend(); ++it) v.push_back(level_line('B', it->first, it->second));
    for (auto it = book_[1].begin(); it != book_[1].end(); ++it) v.push_back(level_line('S', it->first, it->second));
    return v;
  }

 private:
  static std::string level_line(char s, Price p, const std::deque<RefOrder>& q) {
    Qty t = 0;
    for (const auto& o : q) t += o.qty;
    return std::string("L ") + s + " " + std::to_string(p) + " " + std::to_string(t) + " " + std::to_string(q.size());
  }

  void reject(OrderId id, RejectReason r) { out.push_back("R " + std::to_string(id) + " " + std::to_string(static_cast<int>(r))); }
  void cancel_event(OrderId id, Qty q, CancelReason r) {
    out.push_back("C " + std::to_string(id) + " " + std::to_string(q) + " " + std::to_string(static_cast<int>(r)));
  }

  void enter(OrderId id, OwnerId owner, Side side, Price price, Qty qty) {
    bool killed = false;
    const Qty left = match(id, owner, side, price, qty, killed);
    if (killed) {
      cancel_event(id, left, CancelReason::SelfMatch);
    } else if (left > 0) {
      book_[side_index(side)][price].push_back(RefOrder{id, owner, left});
      live_[id] = {side, price};
    }
  }

  Qty match(OrderId id, OwnerId owner, Side side, Price limit, Qty qty, bool& killed) {
    auto& opp = book_[side_index(opposite(side))];
    while (qty > 0 && !opp.empty()) {
      auto lvl = side == B ? opp.begin() : std::prev(opp.end());  // best ask = lowest, best bid = highest
      const Price p = lvl->first;
      if (limit != 0 && (side == B ? p > limit : p < limit)) break;
      auto& q = lvl->second;
      while (!q.empty() && qty > 0) {
        RefOrder& m = q.front();
        if (smp_ != SelfMatchPolicy::None && owner != kAnonymousOwner && m.owner == owner) {
          if (smp_ == SelfMatchPolicy::CancelIncoming) {
            killed = true;
            return qty;
          }
          const RefOrder gone = m;
          q.pop_front();
          live_.erase(gone.id);
          cancel_event(gone.id, gone.qty, CancelReason::SelfMatch);
          continue;
        }
        const Qty fill = std::min(qty, m.qty);
        qty -= fill;
        m.qty -= fill;
        out.push_back("T " + std::to_string(id) + " " + std::to_string(m.id) + " " + std::to_string(p) + " " +
                      std::to_string(fill) + (side == B ? " B" : " S"));
        if (m.qty == 0) {
          live_.erase(m.id);
          q.pop_front();
        }
      }
      if (q.empty()) opp.erase(lvl);
    }
    return qty;
  }

  Qty erase(OrderId id) {
    const auto [side, price] = live_.at(id);
    auto& lvls = book_[side_index(side)];
    auto& q = lvls[price];
    Qty left = 0;
    for (auto it = q.begin(); it != q.end(); ++it) {
      if (it->id == id) {
        left = it->qty;
        q.erase(it);
        break;
      }
    }
    if (q.empty()) lvls.erase(price);
    live_.erase(id);
    return left;
  }

  SelfMatchPolicy smp_;
  std::size_t cap_;
  std::map<Price, std::deque<RefOrder>> book_[2];
  std::unordered_map<OrderId, std::pair<Side, Price>> live_;
};

std::vector<std::string> engine_final_book(const OrderBook<Recorder>& book) {
  std::vector<std::string> v;
  for (Side s : {B, S}) {
    std::vector<DepthLevel> d(book.level_count(s));
    book.depth(s, d.size(), d.data());
    for (const auto& l : d) {
      v.push_back(std::string("L ") + (s == B ? 'B' : 'S') + " " + std::to_string(l.price) + " " +
                  std::to_string(l.qty) + " " + std::to_string(l.count));
    }
  }
  return v;
}

void run_differential(std::uint64_t seed, SelfMatchPolicy smp, int ops) {
  BookConfig cfg;
  cfg.max_orders = 300;  // small, so capacity rejection is exercised too
  cfg.reserve_levels_per_side = 8;
  cfg.self_match = smp;
  Recorder rec;
  OrderBook<Recorder> book(cfg, rec);
  ReferenceBook ref(smp, cfg.max_orders);
  std::mt19937_64 rng(seed);
  OrderId next_id = 1;

  for (int i = 0; i < ops; ++i) {
    const int r = static_cast<int>(rng() % 100);
    const Side side = (rng() & 1) ? B : S;
    const Price price = 90 + static_cast<Price>(rng() % 21);  // narrow band: lots of crossing
    const Qty qty = 1 + static_cast<Qty>(rng() % 10);
    const OwnerId owner = static_cast<OwnerId>(rng() % 4);  // 0 = anonymous
    // Occasionally reuse or invent IDs to exercise duplicate/unknown paths.
    const OrderId some_id = next_id > 1 ? 1 + rng() % (next_id + 5) : 1;

    if (r < 50) {
      const OrderId id = (rng() % 50 == 0) ? some_id : next_id++;
      book.add_limit(id, owner, side, price, qty, 0);
      ref.add_limit(id, owner, side, price, qty);
    } else if (r < 58) {
      const OrderId id = next_id++;
      const Price cap = (rng() & 1) ? price : 0;
      book.add_market(id, owner, side, qty * 2, cap, 0);
      ref.add_market(id, owner, side, qty * 2, cap);
    } else if (r < 85) {
      book.cancel(some_id);
      ref.cancel(some_id);
    } else {
      const Price np = (rng() % 3 == 0) ? price : 0;  // 0 = keep price (filled in below)
      const Order* o = book.find_order(some_id);
      const Price use_price = np != 0 ? np : (o ? o->price : price);
      const Qty use_qty = (rng() % 4 == 0) ? 0 : qty;  // sometimes invalid
      book.modify(some_id, use_price, use_qty, 0);
      ref.modify(some_id, use_price, use_qty);
    }

    if (rec.events != ref.out) {
      std::size_t k = 0;
      while (k < rec.events.size() && k < ref.out.size() && rec.events[k] == ref.out[k]) ++k;
      ::ladder_test::fail(__FILE__, __LINE__,
                          "seed " + std::to_string(seed) + " op " + std::to_string(i) + ": event " +
                              std::to_string(k) + " differs\n      engine: " +
                              (k < rec.events.size() ? rec.events[k] : "<none>") +
                              "\n      ref:    " + (k < ref.out.size() ? ref.out[k] : "<none>"));
      return;
    }
    rec.events.clear();
    ref.out.clear();
  }
  CHECK_EQ(dump(engine_final_book(book)), dump(ref.final_book()));
  CHECK(book.empty(B) || book.empty(S) || book.best_bid() < book.best_ask());
}

}  // namespace

TEST(differential_vs_reference_no_smp) {
  for (std::uint64_t seed = 1; seed <= 20; ++seed) run_differential(seed, SelfMatchPolicy::None, 20000);
}

TEST(differential_vs_reference_smp_cancel_incoming) {
  for (std::uint64_t seed = 101; seed <= 110; ++seed) run_differential(seed, SelfMatchPolicy::CancelIncoming, 20000);
}

TEST(differential_vs_reference_smp_cancel_resting) {
  for (std::uint64_t seed = 201; seed <= 210; ++seed) run_differential(seed, SelfMatchPolicy::CancelResting, 20000);
}

int main() { return ::ladder_test::run_all(); }
