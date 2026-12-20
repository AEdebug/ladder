// WebAssembly bindings for the Ladder C++ core (built with Emscripten).
//
// A deliberately small C ABI: JS calls one function per order operation, and
// the engine's events are appended to a flat buffer of doubles in linear memory
// that JS reads in one pass afterwards (public/js/engine/wasm-engine.js). This
// avoids a JS<->WASM call per event. IDs, prices and quantities cross the
// boundary as doubles, which represent every integer below 2^53 exactly.
#include <cmath>
#include <cstdint>
#include <memory>
#include <vector>

#include "ladder/order_book.hpp"

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define LADDER_EXPORT extern "C" EMSCRIPTEN_KEEPALIVE
#else
#define LADDER_EXPORT extern "C"
#endif

using namespace ladder;

namespace {

// Each event is 8 doubles: [kind, a, b, c, d, e, f, g]
//   1 accept: id, side, type, price, qty, owner
//   2 reject: id, reason
//   3 trade:  taker, maker, price, qty, takerSide, takerOwner, makerOwner
//   4 cancel: id, remaining, reason
//   5 modify: id, price, qty, kept
constexpr int kStride = 8;

struct BufferListener {
  std::vector<double> buf;

  void push(double k, double a, double b = 0, double c = 0, double d = 0, double e = 0, double f = 0, double g = 0) {
    const double v[kStride] = {k, a, b, c, d, e, f, g};
    buf.insert(buf.end(), v, v + kStride);
  }
  void on_accept(OrderId id, Side s, OrderType t, Price p, Qty q, OwnerId o) {
    push(1, static_cast<double>(id), side_index(s), static_cast<double>(t), static_cast<double>(p),
         static_cast<double>(q), o);
  }
  void on_reject(OrderId id, RejectReason r) { push(2, static_cast<double>(id), static_cast<double>(r)); }
  void on_trade(const Trade& t) {
    push(3, static_cast<double>(t.taker_id), static_cast<double>(t.maker_id), static_cast<double>(t.price),
         static_cast<double>(t.qty), side_index(t.taker_side), t.taker_owner, t.maker_owner);
  }
  void on_cancel(OrderId id, Qty q, CancelReason r) {
    push(4, static_cast<double>(id), static_cast<double>(q), static_cast<double>(r));
  }
  void on_modify(OrderId id, Price p, Qty q, bool kept) {
    push(5, static_cast<double>(id), static_cast<double>(p), static_cast<double>(q), kept ? 1 : 0);
  }
};

BufferListener g_listener;
std::unique_ptr<OrderBook<BufferListener>> g_book;
std::vector<double> g_depth;

// Converting a NaN, infinite or out-of-range double to an integer is undefined
// behaviour in C++, so values from JS are checked first. Like the JS engine
// (Number.isSafeInteger), only whole numbers below 2^53 are accepted: bad IDs
// map to kInvalidOrderId and bad prices/quantities to -1, which the book rejects.
constexpr double kMaxExact = 9007199254740992.0;  // 2^53
inline bool is_safe_integer(double v) { return v > -kMaxExact && v < kMaxExact && std::trunc(v) == v; }
inline OrderId id_of(double v) {
  return (v >= 0 && is_safe_integer(v)) ? static_cast<OrderId>(v) : kInvalidOrderId;
}
inline std::int64_t int_of(double v) { return is_safe_integer(v) ? static_cast<std::int64_t>(v) : -1; }
inline Side side_of(int v) { return v == 0 ? Side::Buy : Side::Sell; }

}  // namespace

// (Re)create the book. Returns 1 on success.
LADDER_EXPORT int ldr_init(std::uint32_t max_orders, int self_match) {
  BookConfig cfg;
  cfg.max_orders = max_orders;
  cfg.reserve_levels_per_side = 1024;
  cfg.self_match = static_cast<SelfMatchPolicy>(self_match);
  g_book.reset();
  g_book = std::make_unique<OrderBook<BufferListener>>(cfg, g_listener);
  g_listener.buf.clear();
  g_listener.buf.reserve(kStride * 4096);
  return 1;
}

LADDER_EXPORT int ldr_add_limit(double id, std::uint32_t owner, int side, double price, double qty, double ts) {
  return g_book->add_limit(id_of(id), owner, side_of(side), int_of(price), int_of(qty), static_cast<Timestamp>(ts));
}

LADDER_EXPORT int ldr_add_market(double id, std::uint32_t owner, int side, double qty, double cap, double ts) {
  return g_book->add_market(id_of(id), owner, side_of(side), int_of(qty), int_of(cap), static_cast<Timestamp>(ts));
}

LADDER_EXPORT int ldr_cancel(double id) { return g_book->cancel(id_of(id)); }

LADDER_EXPORT int ldr_modify(double id, double price, double qty, double ts) {
  return g_book->modify(id_of(id), int_of(price), int_of(qty), static_cast<Timestamp>(ts));
}

LADDER_EXPORT const double* ldr_events_ptr() { return g_listener.buf.data(); }
LADDER_EXPORT std::uint32_t ldr_events_len() { return static_cast<std::uint32_t>(g_listener.buf.size() / kStride); }
LADDER_EXPORT void ldr_events_clear() { g_listener.buf.clear(); }

LADDER_EXPORT double ldr_best_price(int side) { return static_cast<double>(g_book->best_price(side_of(side))); }
LADDER_EXPORT std::uint32_t ldr_order_count() { return g_book->order_count(); }
LADDER_EXPORT std::uint32_t ldr_level_count(int side) {
  return static_cast<std::uint32_t>(g_book->level_count(side_of(side)));
}
LADDER_EXPORT double ldr_queue_ahead(double id) { return static_cast<double>(g_book->queue_ahead(id_of(id))); }

// Order lookup: writes [owner, side, price, qty] to the depth buffer; returns 0 if not resting.
LADDER_EXPORT int ldr_get_order(double id) {
  const Order* o = g_book->find_order(id_of(id));
  if (!o) return 0;
  g_depth.assign({static_cast<double>(o->owner), static_cast<double>(side_index(o->side)),
                  static_cast<double>(o->price), static_cast<double>(o->qty)});
  return 1;
}

// Writes up to n levels as [price, qty, count] triples; returns the count.
LADDER_EXPORT std::uint32_t ldr_depth(int side, std::uint32_t n) {
  std::vector<DepthLevel> levels(std::min<std::size_t>(n, g_book->level_count(side_of(side))));
  const std::size_t k = g_book->depth(side_of(side), levels.size(), levels.data());
  g_depth.resize(k * 3);
  for (std::size_t i = 0; i < k; ++i) {
    g_depth[i * 3] = static_cast<double>(levels[i].price);
    g_depth[i * 3 + 1] = static_cast<double>(levels[i].qty);
    g_depth[i * 3 + 2] = levels[i].count;
  }
  return static_cast<std::uint32_t>(k);
}

LADDER_EXPORT const double* ldr_depth_ptr() { return g_depth.data(); }
