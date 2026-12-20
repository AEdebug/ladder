// Ladder Core — fixed-capacity object pool for resting orders.
//
// Every order slot is allocated once, up front, when the book is constructed.
// Adding or removing an order only pushes/pops an index on an intrusive free
// list, so the order path never touches the heap. Orders refer to each other by
// 32-bit slot index rather than pointer: smaller links, and the pool's backing
// vector could be relocated without breaking them.
#pragma once

#include <cstdint>
#include <vector>

#include "ladder/types.hpp"

namespace ladder {

struct Order {
  OrderId       id;
  Price         price;
  Qty           qty;    // remaining quantity
  Timestamp     ts;     // time it joined the queue (priority time)
  std::uint32_t prev;   // neighbour towards the front of the queue (older)
  std::uint32_t next;   // neighbour towards the back of the queue (newer); free-list link when unused
  OwnerId       owner;
  Side          side;
};

class OrderPool {
 public:
  explicit OrderPool(std::uint32_t capacity) : slots_(capacity) {
    for (std::uint32_t i = 0; i < capacity; ++i) slots_[i].next = i + 1;
    if (capacity > 0) slots_[capacity - 1].next = kNil;
    free_head_ = capacity > 0 ? 0 : kNil;
  }

  OrderPool(const OrderPool&) = delete;
  OrderPool& operator=(const OrderPool&) = delete;

  // Caller must check full() first.
  std::uint32_t alloc() noexcept {
    const std::uint32_t i = free_head_;
    free_head_ = slots_[i].next;
    ++used_;
    return i;
  }

  void release(std::uint32_t i) noexcept {
    slots_[i].next = free_head_;
    free_head_ = i;
    --used_;
  }

  bool full() const noexcept { return free_head_ == kNil; }
  std::uint32_t used() const noexcept { return used_; }
  std::uint32_t capacity() const noexcept { return static_cast<std::uint32_t>(slots_.size()); }
  std::size_t memory_bytes() const noexcept { return slots_.capacity() * sizeof(Order); }

  Order&       operator[](std::uint32_t i) noexcept { return slots_[i]; }
  const Order& operator[](std::uint32_t i) const noexcept { return slots_[i]; }

 private:
  std::vector<Order> slots_;
  std::uint32_t free_head_ = kNil;
  std::uint32_t used_ = 0;
};

}  // namespace ladder
