// Ladder Core — binary order-event files (".ldr").
//
// Layout (little-endian):
//   32-byte header: "LADR", u16 version, u16 flags, u8 price decimals,
//                   u8 qty decimals, 6 reserved bytes, char[16] symbol
//   then N 40-byte records (see Event).
// The recorder (tools/record.js) and the synthetic generator write this format;
// the C++ and JavaScript replayers both read it, so every engine is driven by
// exactly the same byte stream.
#pragma once

#include <bit>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "ladder/types.hpp"

namespace ladder {

static_assert(std::endian::native == std::endian::little, "event files are little-endian");

enum class EventType : std::uint8_t { AddLimit = 1, AddMarket = 2, Cancel = 3, Modify = 4 };

#pragma pack(push, 1)
struct FileHeader {
  char          magic[4];  // "LADR"
  std::uint16_t version;   // 1
  std::uint16_t flags;
  std::uint8_t  price_decimals;
  std::uint8_t  qty_decimals;
  std::uint8_t  reserved[6];
  char          symbol[16];
};

struct Event {
  std::uint64_t ts_us;  // wall-clock microseconds (used only for paced replay)
  std::uint64_t id;
  std::int64_t  price;  // limit price; market: protection price (0 = none); modify: new price
  std::int64_t  qty;    // order quantity; modify: new quantity
  std::uint32_t owner;
  std::uint8_t  type;   // EventType
  std::uint8_t  side;   // Side (unused for cancel/modify)
  std::uint16_t reserved;
};
#pragma pack(pop)

static_assert(sizeof(FileHeader) == 32);
static_assert(sizeof(Event) == 40);

inline bool read_event_file(const std::string& path, FileHeader& header, std::vector<Event>& events,
                            std::string& error) {
  std::FILE* f = std::fopen(path.c_str(), "rb");
  if (!f) {
    error = "cannot open " + path;
    return false;
  }
  bool ok = std::fread(&header, sizeof header, 1, f) == 1 && std::memcmp(header.magic, "LADR", 4) == 0;
  if (!ok) {
    error = path + " is not a Ladder event file";
  } else if (header.version != 1) {
    ok = false;
    error = "unsupported event file version " + std::to_string(header.version);
  } else {
    std::fseek(f, 0, SEEK_END);
    const long size = std::ftell(f);
    std::fseek(f, sizeof header, SEEK_SET);
    const long body = size - static_cast<long>(sizeof header);
    if (body < 0 || body % static_cast<long>(sizeof(Event)) != 0) {
      ok = false;
      error = path + " is truncated";
    } else {
      events.resize(static_cast<std::size_t>(body) / sizeof(Event));
      ok = events.empty() || std::fread(events.data(), sizeof(Event), events.size(), f) == events.size();
      if (!ok) error = "short read from " + path;
    }
  }
  std::fclose(f);
  return ok;
}

// Feed one event to a book. Works with any OrderBook<Listener>.
template <class Book>
inline void apply_event(Book& book, const Event& e) {
  switch (static_cast<EventType>(e.type)) {
    case EventType::AddLimit:
      book.add_limit(e.id, e.owner, static_cast<Side>(e.side), e.price, e.qty, e.ts_us);
      break;
    case EventType::AddMarket:
      book.add_market(e.id, e.owner, static_cast<Side>(e.side), e.qty, e.price, e.ts_us);
      break;
    case EventType::Cancel:
      book.cancel(e.id);
      break;
    case EventType::Modify:
      book.modify(e.id, e.price, e.qty, e.ts_us);
      break;
  }
}

}  // namespace ladder
