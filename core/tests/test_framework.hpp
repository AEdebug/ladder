// Minimal self-contained test harness (no external dependencies, so the
// project builds offline and under sanitizers with nothing to fetch).
#pragma once

#include <cstdio>
#include <functional>
#include <sstream>
#include <string>
#include <vector>

namespace ladder_test {

struct TestCase {
  const char* name;
  std::function<void()> fn;
};

inline std::vector<TestCase>& registry() {
  static std::vector<TestCase> tests;
  return tests;
}

inline int& failures() {
  static int n = 0;
  return n;
}

inline bool& current_failed() {
  static bool f = false;
  return f;
}

struct Registrar {
  Registrar(const char* name, std::function<void()> fn) { registry().push_back({name, std::move(fn)}); }
};

template <class T>
std::string show(const T& v) {
  std::ostringstream os;
  os << v;
  return os.str();
}

inline void fail(const char* file, int line, const std::string& msg) {
  std::printf("    %s:%d: %s\n", file, line, msg.c_str());
  current_failed() = true;
}

inline int run_all() {
  int passed = 0;
  for (const auto& t : registry()) {
    current_failed() = false;
    t.fn();
    if (current_failed()) {
      ++failures();
      std::printf("FAIL  %s\n", t.name);
    } else {
      ++passed;
      std::printf("ok    %s\n", t.name);
    }
  }
  std::printf("\n%d passed, %d failed\n", passed, failures());
  return failures() == 0 ? 0 : 1;
}

}  // namespace ladder_test

#define LT_CAT2(a, b) a##b
#define LT_CAT(a, b) LT_CAT2(a, b)

#define TEST(name)                                                                     \
  static void name();                                                                  \
  static ::ladder_test::Registrar LT_CAT(registrar_, name)(#name, name);              \
  static void name()

#define CHECK(cond)                                                    \
  do {                                                                 \
    if (!(cond)) {                                                     \
      ::ladder_test::fail(__FILE__, __LINE__, "CHECK(" #cond ")");     \
      return;                                                          \
    }                                                                  \
  } while (0)

#define CHECK_EQ(a, b)                                                                              \
  do {                                                                                              \
    const auto& lt_a = (a);                                                                         \
    const auto& lt_b = (b);                                                                         \
    if (!(lt_a == lt_b)) {                                                                          \
      ::ladder_test::fail(__FILE__, __LINE__,                                                      \
                          "CHECK_EQ(" #a ", " #b ")\n      left:  " + ::ladder_test::show(lt_a) + \
                              "\n      right: " + ::ladder_test::show(lt_b));                       \
      return;                                                                                       \
    }                                                                                               \
  } while (0)
