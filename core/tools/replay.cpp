// ladder_replay — feed a recorded .ldr event file through the C++ engine.
//
//   ladder_replay <file.ldr> [--speed 1|10|max] [--log out.txt] [--max-orders N]
//
// --speed paces events by their recorded timestamps (1x = real time, 10x =
// ten times faster, max = as fast as possible). --log writes the canonical
// event log used by tools/cross-check.js.
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <thread>
#include <vector>

#include "ladder/event_file.hpp"
#include "ladder/listeners.hpp"
#include "ladder/order_book.hpp"

using namespace ladder;

int main(int argc, char** argv) {
  std::string path, log_path;
  double speed = 0;  // 0 = max
  std::uint32_t max_orders = 1u << 20;

  for (int i = 1; i < argc; ++i) {
    const std::string a = argv[i];
    if (a == "--speed" && i + 1 < argc) {
      const std::string v = argv[++i];
      speed = v == "max" ? 0 : std::atof(v.c_str());
    } else if (a == "--log" && i + 1 < argc) {
      log_path = argv[++i];
    } else if (a == "--max-orders" && i + 1 < argc) {
      max_orders = static_cast<std::uint32_t>(std::strtoul(argv[++i], nullptr, 10));
    } else if (path.empty() && a[0] != '-') {
      path = a;
    } else {
      std::fprintf(stderr, "usage: ladder_replay <file.ldr> [--speed 1|10|max] [--log out.txt] [--max-orders N]\n");
      return 2;
    }
  }
  if (path.empty()) {
    std::fprintf(stderr, "usage: ladder_replay <file.ldr> [--speed 1|10|max] [--log out.txt]\n");
    return 2;
  }

  FileHeader header{};
  std::vector<Event> events;
  std::string error;
  if (!read_event_file(path, header, events, error)) {
    std::fprintf(stderr, "error: %s\n", error.c_str());
    return 1;
  }

  LogListener listener;
  BookConfig config;
  config.max_orders = max_orders;
  OrderBook<LogListener> book(config, listener);

  const auto wall_start = std::chrono::steady_clock::now();
  const std::uint64_t ts0 = events.empty() ? 0 : events.front().ts_us;

  for (const Event& e : events) {
    if (speed > 0) {
      const auto due = wall_start + std::chrono::microseconds(
                                        static_cast<std::int64_t>(static_cast<double>(e.ts_us - ts0) / speed));
      std::this_thread::sleep_until(due);
    }
    apply_event(book, e);
  }
  const double elapsed =
      std::chrono::duration<double>(std::chrono::steady_clock::now() - wall_start).count();

  listener.write_final_book(book);

  char symbol[17] = {};
  std::memcpy(symbol, header.symbol, 16);
  std::printf("symbol     %s\n", symbol);
  std::printf("events     %zu\n", events.size());
  std::printf("trades     %llu\n", static_cast<unsigned long long>(listener.trades));
  std::printf("cancels    %llu\n", static_cast<unsigned long long>(listener.cancels));
  std::printf("modifies   %llu\n", static_cast<unsigned long long>(listener.modifies));
  std::printf("rejects    %llu\n", static_cast<unsigned long long>(listener.rejects));
  std::printf("resting    %u orders, %zu bid / %zu ask levels\n", book.order_count(),
              book.level_count(Side::Buy), book.level_count(Side::Sell));
  std::printf("best       %lld / %lld\n", static_cast<long long>(book.best_bid()),
              static_cast<long long>(book.best_ask()));
  std::printf("elapsed    %.3f s\n", elapsed);

  if (!log_path.empty()) {
    std::FILE* f = std::fopen(log_path.c_str(), "wb");
    if (!f) {
      std::fprintf(stderr, "error: cannot write %s\n", log_path.c_str());
      return 1;
    }
    std::fwrite(listener.text().data(), 1, listener.text().size(), f);
    std::fclose(f);
  }
  return 0;
}
