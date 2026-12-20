// Ladder Core — order ID -> pool slot hash map.
//
// Open addressing with linear probing over one flat, pre-sized array:
//   * no per-entry heap nodes (std::unordered_map allocates on every insert),
//   * probes walk adjacent memory, which is cache friendly,
//   * deletion uses backward-shift instead of tombstones, so lookups never
//     degrade as orders churn.
// Capacity is fixed at construction (at most 50% load), so inserting never
// rehashes or allocates on the order path.
#pragma once

#include <cstdint>
#include <vector>

#include "ladder/types.hpp"

namespace ladder {

class OrderIndex {
 public:
  explicit OrderIndex(std::uint32_t max_entries) {
    std::uint64_t cap = 16;
    while (cap < static_cast<std::uint64_t>(max_entries) * 2) cap <<= 1;
    slots_.assign(cap, Slot{kEmpty, kNil});
    mask_ = cap - 1;
  }

  OrderIndex(const OrderIndex&) = delete;
  OrderIndex& operator=(const OrderIndex&) = delete;

  // Returns the slot index stored for `key`, or kNil.
  std::uint32_t find(OrderId key) const noexcept {
    for (std::uint64_t i = home(key);; i = (i + 1) & mask_) {
      const Slot& s = slots_[i];
      if (s.key == key) return s.value;
      if (s.key == kEmpty) return kNil;
    }
  }

  bool contains(OrderId key) const noexcept { return find(key) != kNil; }

  // Inserts a new key. Returns false if it already exists. `key` must not be
  // kInvalidOrderId (reserved as the empty marker).
  bool insert(OrderId key, std::uint32_t value) noexcept {
    for (std::uint64_t i = home(key);; i = (i + 1) & mask_) {
      Slot& s = slots_[i];
      if (s.key == key) return false;
      if (s.key == kEmpty) {
        s.key = key;
        s.value = value;
        ++size_;
        return true;
      }
    }
  }

  bool erase(OrderId key) noexcept {
    std::uint64_t i = home(key);
    for (;; i = (i + 1) & mask_) {
      if (slots_[i].key == key) break;
      if (slots_[i].key == kEmpty) return false;
    }
    // Backward-shift deletion: pull later entries of the same probe run back
    // into the hole so no tombstone is needed.
    std::uint64_t hole = i;
    for (std::uint64_t j = (i + 1) & mask_;; j = (j + 1) & mask_) {
      const Slot& s = slots_[j];
      if (s.key == kEmpty) break;
      const std::uint64_t h = home(s.key);
      // Entry at j may move into the hole only if its home is not in (hole, j].
      const bool home_in_range = hole <= j ? (hole < h && h <= j) : (hole < h || h <= j);
      if (home_in_range) continue;
      slots_[hole] = s;
      hole = j;
    }
    slots_[hole] = Slot{kEmpty, kNil};
    --size_;
    return true;
  }

  std::uint32_t size() const noexcept { return size_; }
  std::size_t memory_bytes() const noexcept { return slots_.capacity() * sizeof(Slot); }

 private:
  struct Slot {
    OrderId key;
    std::uint32_t value;
  };

  static constexpr OrderId kEmpty = kInvalidOrderId;

  // splitmix64 finaliser: sequential IDs would otherwise cluster in one run.
  std::uint64_t home(OrderId key) const noexcept {
    std::uint64_t x = key + 0x9E3779B97F4A7C15ull;
    x = (x ^ (x >> 30)) * 0xBF58476D1CE4E5B9ull;
    x = (x ^ (x >> 27)) * 0x94D049BB133111EBull;
    x ^= x >> 31;
    return x & mask_;
  }

  std::vector<Slot> slots_;
  std::uint64_t mask_ = 0;
  std::uint32_t size_ = 0;
};

}  // namespace ladder
