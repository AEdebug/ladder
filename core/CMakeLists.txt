cmake_minimum_required(VERSION 3.20)
project(ladder_core LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
  set(CMAKE_BUILD_TYPE Release CACHE STRING "Build type" FORCE)
endif()

option(LADDER_SANITIZE "Build with AddressSanitizer + UndefinedBehaviorSanitizer" OFF)
option(LADDER_NATIVE "Optimise for the build machine's CPU (-march=native)" OFF)

# Header-only engine library.
add_library(ladder INTERFACE)
target_include_directories(ladder INTERFACE ${CMAKE_CURRENT_SOURCE_DIR}/include)

if(MSVC)
  target_compile_options(ladder INTERFACE /W4 /permissive-)
else()
  target_compile_options(ladder INTERFACE -Wall -Wextra -Wpedantic -Wshadow -Wconversion -Wno-sign-conversion)
  if(LADDER_NATIVE)
    target_compile_options(ladder INTERFACE -march=native)
  endif()
endif()

if(LADDER_SANITIZE)
  if(MSVC)
    target_compile_options(ladder INTERFACE /fsanitize=address)
  else()
    target_compile_options(ladder INTERFACE -fsanitize=address,undefined -fno-omit-frame-pointer -fno-sanitize-recover=all)
    target_link_options(ladder INTERFACE -fsanitize=address,undefined)
  endif()
endif()

add_executable(ladder_replay tools/replay.cpp)
target_link_libraries(ladder_replay PRIVATE ladder)

add_executable(ladder_bench tools/bench.cpp)
target_link_libraries(ladder_bench PRIVATE ladder)
if(WIN32)
  target_link_libraries(ladder_bench PRIVATE psapi)
endif()

enable_testing()
add_executable(ladder_tests tests/test_order_book.cpp)
target_link_libraries(ladder_tests PRIVATE ladder)
add_test(NAME ladder_tests COMMAND ladder_tests)
set_tests_properties(ladder_tests PROPERTIES TIMEOUT 300)
