if(DEFINED WASI_OPT_FLAGS AND NOT WASI_OPT_FLAGS STREQUAL "")
  include("${CMAKE_CURRENT_LIST_DIR}/s5-wasi-opt-flags.cmake")
endif()

if(NOT CMAKE_CURRENT_SOURCE_DIR STREQUAL CMAKE_SOURCE_DIR)
  return()
endif()

set(toolchain_patch "${CMAKE_CURRENT_LIST_DIR}/../patches/yosys/consteval-missing-y-port.patch")
set(toolchain_patched "${CMAKE_BINARY_DIR}/patched")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS
  "${toolchain_patch}" "${CMAKE_SOURCE_DIR}/kernel/consteval.h")
find_program(toolchain_patch_tool patch REQUIRED)
file(REMOVE_RECURSE "${toolchain_patched}.tmp")
file(COPY "${CMAKE_SOURCE_DIR}/kernel/consteval.h" DESTINATION "${toolchain_patched}.tmp/kernel")
execute_process(
  COMMAND "${toolchain_patch_tool}" --batch --fuzz=0 -p1 -i "${toolchain_patch}"
  WORKING_DIRECTORY "${toolchain_patched}.tmp"
  RESULT_VARIABLE toolchain_patch_status
)
if(NOT toolchain_patch_status EQUAL 0)
  message(FATAL_ERROR "Failed to patch Yosys kernel/consteval.h")
endif()
file(COPY_FILE "${toolchain_patched}.tmp/kernel/consteval.h"
  "${toolchain_patched}.tmp/consteval.h" ONLY_IF_DIFFERENT)
file(MAKE_DIRECTORY "${toolchain_patched}/kernel")
file(COPY_FILE "${toolchain_patched}.tmp/consteval.h"
  "${toolchain_patched}/kernel/consteval.h" ONLY_IF_DIFFERENT)
file(REMOVE_RECURSE "${toolchain_patched}.tmp")
include_directories(BEFORE "${toolchain_patched}")
