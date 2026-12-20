// ladder_bench — throughput, per-order latency and memory of the C++ engine.
//
//   ladder_bench <file.ldr> [--runs N] [--json out.json] [--label name]
//
// Method (mirrored by tools/bench-js.js for the Node engine):
//   1. Load every event into memory first; file I/O is never timed.
//   2. Sizing pass: replay once to find the peak number of resting orders and
//      size the pool/index to 125% of it (what a deployment would do).
//   3. Throughput: N full replays on a fresh book, no per-event timing; report
//      the median events/second.
//   4. Latency: one more replay timing every event individually; report
//      p50 / p99 / p99.9 / max. On x86-64 this uses the TSC (rdtsc, calibrated
//      against steady_clock); elsewhere steady_clock. The timer's own overhead
//      is measured and reported, not subtracted.
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <thread>
#include <vector>

#include "ladder/event_file.hpp"
#include "ladder/listeners.hpp"
#include "ladder/order_book.hpp"

#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <psapi.h>
#else
#include <sys/resource.h>
#endif

#if defined(__x86_64__) || defined(_M_X64)
#if defined(_MSC_VER)
#include <intrin.h>
#else
#include <x86intrin.h>
#endif
#define LADDER_HAS_TSC 1
#endif

using namespace ladder;

namespace {

#ifdef LADDER_HAS_TSC
inline std::uint64_t now_ticks() noexcept {
  _mm_lfence();
  const std::uint64_t t = __rdtsc();
  _mm_lfence();
  return t;
}
const char* kTimerName = "rdtsc";
#else
inline std::uint64_t now_ticks() noexcept {
  return static_cast<std::uint64_t>(std::chrono::duration_cast<std::chrono::nanoseconds>(
                                        std::chrono::steady_clock::now().time_since_epoch())
                                        .count());
}
const char* kTimerName = "steady_clock";
#endif

double ticks_per_ns() {
#ifdef LADDER_HAS_TSC
  const auto c0 = std::chrono::steady_clock::now();
  const std::uint64_t t0 = now_ticks();
  std::this_thread::sleep_for(std::chrono::milliseconds(200));
  const std::uint64_t t1 = now_ticks();
  const auto c1 = std::chrono::steady_clock::now();
  return static_cast<double>(t1 - t0) / std::chrono::duration<double, std::nano>(c1 - c0).count();
#else
  return 1.0;
#endif
}

std::uint64_t peak_rss_bytes() {
#if defined(_WIN32)
  PROCESS_MEMORY_COUNTERS pmc{};
  if (GetProcessMemoryInfo(GetCurrentProcess(), &pmc, sizeof pmc)) return pmc.PeakWorkingSetSize;
  return 0;
#else
  rusage ru{};
  getrusage(RUSAGE_SELF, &ru);
#if defined(__APPLE__)
  return static_cast<std::uint64_t>(ru.ru_maxrss);
#else
  return static_cast<std::uint64_t>(ru.ru_maxrss) * 1024;
#endif
#endif
}

std::string compiler_name() {
#if defined(__clang__)
  return std::string("clang ") + __clang_version__;
#elif defined(__GNUC__)
  return std::string("gcc ") + __VERSION__;
#elif defined(_MSC_VER)
  return "msvc " + std::to_string(_MSC_VER);
#else
  return "unknown";
#endif
}

std::string json_escape(const std::string& s) {
  std::string out;
  for (char c : s) {
    if (c == '"' || c == '\\') out += '\\';
    out += c;
  }
  return out;
}

}  // namespace

int main(int argc, char** argv) {
  std::string path, json_path, label;
  int runs = 5;
  for (int i = 1; i < argc; ++i) {
    const std::string a = argv[i];
    if (a == "--runs" && i + 1 < argc) runs = std::max(1, std::atoi(argv[++i]));
    else if (a == "--json" && i + 1 < argc) json_path = argv[++i];
    else if (a == "--label" && i + 1 < argc) label = argv[++i];
    else if (path.empty() && a[0] != '-') path = a;
    else {
      std::fprintf(stderr, "usage: ladder_bench <file.ldr> [--runs N] [--json out.json] [--label name]\n");
      return 2;
    }
  }
  if (path.empty()) {
    std::fprintf(stderr, "usage: ladder_bench <file.ldr> [--runs N] [--json out.json] [--label name]\n");
    return 2;
  }
  if (label.empty()) label = path;

  FileHeader header{};
  std::vector<Event> events;
  std::string error;
  if (!read_event_file(path, header, events, error)) {
    std::fprintf(stderr, "error: %s\n", error.c_str());
    return 1;
  }
  const std::size_t n = events.size();
  if (n == 0) {
    std::fprintf(stderr, "error: no events in %s\n", path.c_str());
    return 1;
  }

  // ── Sizing pass ──
  std::uint32_t peak_resting = 0;
  std::uint64_t trades = 0;
  {
    CountingListener l;
    BookConfig cfg;
    cfg.max_orders = static_cast<std::uint32_t>(std::min<std::size_t>(n + 16, 1u << 26));
    OrderBook<CountingListener> book(cfg, l);
    for (const Event& e : events) {
      apply_event(book, e);
      peak_resting = std::max(peak_resting, book.order_count());
    }
    trades = l.trades;
  }
  BookConfig cfg;
  cfg.max_orders = std::max<std::uint32_t>(1024, peak_resting + peak_resting / 4);

  // Short recordings finish in a few milliseconds, which is too little to
  // time reliably, so each run replays the file (on a fresh book each pass)
  // until at least kMinEvents orders have been processed.
  constexpr std::size_t kMinEvents = 1'000'000;
  const std::size_t passes = std::max<std::size_t>(1, (kMinEvents + n - 1) / n);

  // ── Throughput ──
  std::vector<double> eps;
  std::size_t book_bytes = 0;
  for (int r = 0; r < runs; ++r) {
    double s = 0;
    for (std::size_t p = 0; p < passes; ++p) {
      CountingListener l;
      OrderBook<CountingListener> book(cfg, l);
      book_bytes = book.memory_bytes();
      const auto t0 = std::chrono::steady_clock::now();
      for (const Event& e : events) apply_event(book, e);
      s += std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
      if (l.trades != trades) {
        std::fprintf(stderr, "error: non-deterministic replay (%llu vs %llu trades)\n",
                     static_cast<unsigned long long>(l.trades), static_cast<unsigned long long>(trades));
        return 1;
      }
    }
    eps.push_back(static_cast<double>(n * passes) / s);
  }
  std::vector<double> sorted_eps = eps;
  std::sort(sorted_eps.begin(), sorted_eps.end());
  const double median_eps = sorted_eps[sorted_eps.size() / 2];

  // ── Latency ──
  const double tpn = ticks_per_ns();
  const std::size_t samples = n * passes;
  std::vector<std::uint32_t> lat_ticks(samples);
  for (std::size_t p = 0; p < passes; ++p) {
    CountingListener l;
    OrderBook<CountingListener> book(cfg, l);
    std::uint32_t* out = lat_ticks.data() + p * n;
    for (std::size_t i = 0; i < n; ++i) {
      const std::uint64_t t0 = now_ticks();
      apply_event(book, events[i]);
      const std::uint64_t t1 = now_ticks();
      out[i] = static_cast<std::uint32_t>(std::min<std::uint64_t>(t1 - t0, 0xFFFFFFFFu));
    }
  }
  std::vector<std::uint32_t> overhead(100000);
  for (auto& o : overhead) {
    const std::uint64_t t0 = now_ticks();
    const std::uint64_t t1 = now_ticks();
    o = static_cast<std::uint32_t>(t1 - t0);
  }
  std::sort(overhead.begin(), overhead.end());
  const double overhead_ns = overhead[overhead.size() / 2] / tpn;

  double sum = 0;
  for (auto t : lat_ticks) sum += t;
  std::sort(lat_ticks.begin(), lat_ticks.end());
  auto pct = [&](double p) {
    const std::size_t i = std::min(samples - 1, static_cast<std::size_t>(std::ceil(p * static_cast<double>(samples))) - 1);
    return lat_ticks[i] / tpn;
  };
  const double p50 = pct(0.50), p99 = pct(0.99), p999 = pct(0.999), pmax = lat_ticks.back() / tpn;
  const double mean = sum / static_cast<double>(samples) / tpn;
  const std::uint64_t rss = peak_rss_bytes();

  std::printf("workload        %s (%zu events)\n", label.c_str(), n);
  std::printf("throughput      %.0f events/s (median of %d runs, %zu pass%s each)\n", median_eps, runs, passes, passes == 1 ? "" : "es");
  std::printf("latency         p50 %.0f ns | p99 %.0f ns | p99.9 %.0f ns | max %.0f ns (%s, overhead %.0f ns)\n",
              p50, p99, p999, pmax, kTimerName, overhead_ns);
  std::printf("memory          book %.1f MiB reserved, peak RSS %.1f MiB, peak resting %u orders\n",
              static_cast<double>(book_bytes) / 1048576.0, static_cast<double>(rss) / 1048576.0, peak_resting);
  std::printf("trades          %llu\n", static_cast<unsigned long long>(trades));

  if (!json_path.empty()) {
    std::FILE* f = std::fopen(json_path.c_str(), "wb");
    if (!f) {
      std::fprintf(stderr, "error: cannot write %s\n", json_path.c_str());
      return 1;
    }
    std::fprintf(f, "{\n  \"engine\": \"cpp\",\n  \"runtime\": \"%s\",\n  \"label\": \"%s\",\n",
                 json_escape(compiler_name()).c_str(), json_escape(label).c_str());
    std::fprintf(f, "  \"events\": %zu,\n  \"passes\": %zu,\n  \"runs\": %d,\n  \"throughput_eps\": %.1f,\n  \"throughput_runs\": [", n, passes, runs,
                 median_eps);
    for (std::size_t i = 0; i < eps.size(); ++i) std::fprintf(f, "%s%.1f", i ? ", " : "", eps[i]);
    std::fprintf(f, "],\n  \"latency_ns\": { \"p50\": %.1f, \"p99\": %.1f, \"p999\": %.1f, \"max\": %.1f, \"mean\": %.1f },\n",
                 p50, p99, p999, pmax, mean);
    std::fprintf(f, "  \"timer\": \"%s\",\n  \"timer_overhead_ns\": %.1f,\n", kTimerName, overhead_ns);
    std::fprintf(f, "  \"peak_resting_orders\": %u,\n  \"book_bytes\": %zu,\n  \"peak_rss_bytes\": %llu,\n  \"trades\": %llu\n}\n",
                 peak_resting, book_bytes, static_cast<unsigned long long>(rss), static_cast<unsigned long long>(trades));
    std::fclose(f);
  }
  return 0;
}
