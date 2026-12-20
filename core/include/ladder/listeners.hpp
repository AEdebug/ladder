// Ladder Core — reusable listeners.
#pragma once

#include <cinttypes>
#include <cstdint>
#include <cstdio>
#include <string>
#include <vector>

#include "ladder/order_book.hpp"
#include "ladder/types.hpp"

namespace ladder {

// Does nothing; every call inlines away. Used to measure the raw engine.
struct NullListener {
  void on_accept(OrderId, Side, OrderType, Price, Qty, OwnerId) noexcept {}
  void on_reject(OrderId, RejectReason) noexcept {}
  void on_trade(const Trade&) noexcept {}
  void on_cancel(OrderId, Qty, CancelReason) noexcept {}
  void on_modify(OrderId, Price, Qty, bool) noexcept {}
};

// Counts events. Cheap enough to leave on in benchmarks so the compiler can't
// discard the matching work.
struct CountingListener {
  std::uint64_t accepts = 0, rejects = 0, trades = 0, cancels = 0, modifies = 0;
  Qty traded_qty = 0;
  void on_accept(OrderId, Side, OrderType, Price, Qty, OwnerId) noexcept { ++accepts; }
  void on_reject(OrderId, RejectReason) noexcept { ++rejects; }
  void on_trade(const Trade& t) noexcept {
    ++trades;
    traded_qty += t.qty;
  }
  void on_cancel(OrderId, Qty, CancelReason) noexcept { ++cancels; }
  void on_modify(OrderId, Price, Qty, bool) noexcept { ++modifies; }
};

// Writes the canonical text log used to cross-check engines. The JavaScript
// engine (public/js/engine/matching-engine.js) emits byte-identical output for
// the same input; tools/cross-check.js compares the two.
//
//   T <taker> <maker> <price> <qty> <B|S>    trade (taker side)
//   C <id> <remaining> <reason>               cancel
//   R <id> <reason>                           reject
//   M <id> <price> <qty> <kept 1|0>           modify
//   L <B|S> <price> <qty> <count>             final book, best -> worst
//   E orders=<n>                              final resting order count
class LogListener : public CountingListener {
 public:
  void on_reject(OrderId id, RejectReason r) {
    CountingListener::on_reject(id, r);
    line("R %" PRIu64 " %d\n", id, static_cast<int>(r));
  }
  void on_trade(const Trade& t) {
    CountingListener::on_trade(t);
    line("T %" PRIu64 " %" PRIu64 " %" PRId64 " %" PRId64 " %c\n", t.taker_id, t.maker_id, t.price, t.qty,
         t.taker_side == Side::Buy ? 'B' : 'S');
  }
  void on_cancel(OrderId id, Qty remaining, CancelReason r) {
    CountingListener::on_cancel(id, remaining, r);
    line("C %" PRIu64 " %" PRId64 " %d\n", id, remaining, static_cast<int>(r));
  }
  void on_modify(OrderId id, Price p, Qty q, bool kept) {
    CountingListener::on_modify(id, p, q, kept);
    line("M %" PRIu64 " %" PRId64 " %" PRId64 " %d\n", id, p, q, kept ? 1 : 0);
  }

  template <class Book>
  void write_final_book(const Book& book) {
    std::vector<DepthLevel> levels;
    for (Side s : {Side::Buy, Side::Sell}) {
      levels.resize(book.level_count(s));
      const std::size_t n = book.depth(s, levels.size(), levels.data());
      for (std::size_t i = 0; i < n; ++i) {
        line("L %c %" PRId64 " %" PRId64 " %u\n", s == Side::Buy ? 'B' : 'S', levels[i].price, levels[i].qty,
             levels[i].count);
      }
    }
    line("E orders=%u\n", book.order_count());
  }

  const std::string& text() const noexcept { return out_; }

 private:
  template <class... Args>
  void line(const char* fmt, Args... args) {
    char buf[128];
    const int n = std::snprintf(buf, sizeof buf, fmt, args...);
    if (n > 0) out_.append(buf, static_cast<std::size_t>(n));
  }

  std::string out_;
};

}  // namespace ladder
