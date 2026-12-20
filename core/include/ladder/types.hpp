// Ladder Core — basic types shared by the engine, tools and bindings.
#pragma once

#include <cstdint>
#include <limits>

namespace ladder {

// Prices and quantities are fixed-point integers (8 implied decimals by
// default, matching the precision Binance publishes). Integer arithmetic keeps
// every comparison and aggregation exact; no floating point on the order path.
using OrderId   = std::uint64_t;
using Price     = std::int64_t;
using Qty       = std::int64_t;
using OwnerId   = std::uint32_t;
using Timestamp = std::uint64_t;  // microseconds; opaque to the engine

inline constexpr int     kDefaultDecimals = 8;
inline constexpr OrderId kInvalidOrderId  = std::numeric_limits<OrderId>::max();
inline constexpr OwnerId kAnonymousOwner  = 0;  // never subject to self-match prevention
inline constexpr std::uint32_t kNil       = std::numeric_limits<std::uint32_t>::max();

enum class Side : std::uint8_t { Buy = 0, Sell = 1 };

constexpr Side opposite(Side s) noexcept { return s == Side::Buy ? Side::Sell : Side::Buy; }
constexpr int  side_index(Side s) noexcept { return static_cast<int>(s); }

enum class OrderType : std::uint8_t { Limit = 0, Market = 1 };

enum class RejectReason : std::uint8_t {
  InvalidId     = 1,
  InvalidQty    = 2,
  InvalidPrice  = 3,
  DuplicateId   = 4,
  UnknownOrder  = 5,
  PoolExhausted = 6,
};

enum class CancelReason : std::uint8_t {
  User      = 1,  // explicit cancel request
  Unfilled  = 2,  // market order remainder with no liquidity left (IOC semantics)
  SelfMatch = 3,  // removed by self-match prevention
};

enum class SelfMatchPolicy : std::uint8_t {
  None           = 0,  // owners may trade with themselves
  CancelIncoming = 1,  // the aggressor's remaining quantity is cancelled
  CancelResting  = 2,  // the resting order is cancelled and matching continues
};

// One fill. The maker is always the resting order and sets the price.
struct Trade {
  OrderId   taker_id;
  OrderId   maker_id;
  OwnerId   taker_owner;
  OwnerId   maker_owner;
  Price     price;
  Qty       qty;
  Side      taker_side;
  Timestamp ts;
};

}  // namespace ladder
