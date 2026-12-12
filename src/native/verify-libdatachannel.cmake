# Shared by the source build and npm run native:check.
cmake_minimum_required(VERSION 3.21)

function(verify_libdatachannel_pin source_dir)
  if(NOT EXISTS "${source_dir}/.git")
    message(WARNING "Cannot verify libdatachannel pins in a source archive without Git metadata.")
    return()
  endif()
  find_package(Git REQUIRED)
  execute_process(
    COMMAND "${GIT_EXECUTABLE}" -C "${source_dir}" rev-parse --verify HEAD
    OUTPUT_VARIABLE actual
    OUTPUT_STRIP_TRAILING_WHITESPACE
    COMMAND_ERROR_IS_FATAL ANY
  )
  if(NOT actual STREQUAL LIBDATACHANNEL_PINNED_COMMIT)
    message(FATAL_ERROR
      "libdatachannel checkout at ${source_dir} is ${actual}, expected ${LIBDATACHANNEL_PINNED_COMMIT}. "
      "Update the checkout or configure LIBDATACHANNEL_VERIFY_PINNED_COMMIT=OFF intentionally.")
  endif()

  # The parent commit can match even when the nested checkout is stale.
  execute_process(
    COMMAND "${GIT_EXECUTABLE}" -C "${source_dir}" rev-parse --verify HEAD:deps/libjuice
    OUTPUT_VARIABLE expected_juice
    OUTPUT_STRIP_TRAILING_WHITESPACE
    COMMAND_ERROR_IS_FATAL ANY
  )
  set(actual_juice "uninitialized")
  if(EXISTS "${source_dir}/deps/libjuice/.git")
    execute_process(
      COMMAND "${GIT_EXECUTABLE}" -C "${source_dir}/deps/libjuice" rev-parse --verify HEAD
      OUTPUT_VARIABLE actual_juice
      OUTPUT_STRIP_TRAILING_WHITESPACE
      COMMAND_ERROR_IS_FATAL ANY
    )
  endif()
  if(NOT actual_juice STREQUAL expected_juice)
    message(FATAL_ERROR
      "libjuice checkout is ${actual_juice}, expected ${expected_juice}. "
      "Run git submodule update --init --recursive in ${source_dir}.")
  endif()
endfunction()

verify_libdatachannel_pin("${LIBDATACHANNEL_RESOLVED_SOURCE_DIR}")
