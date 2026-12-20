# Shared by the source build and npm run native:check.
cmake_minimum_required(VERSION 3.21)

# The data-channel build disables examples (json) and media (libsrtp).
set(LIBDATACHANNEL_REQUIRED_SUBMODULES deps/libjuice deps/plog deps/usrsctp)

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

  # Read gitlinks from the pinned commit, even if the index has staged changes.
  foreach(module IN LISTS LIBDATACHANNEL_REQUIRED_SUBMODULES)
    execute_process(
      COMMAND "${GIT_EXECUTABLE}" -C "${source_dir}" rev-parse --verify "${actual}:${module}"
      OUTPUT_VARIABLE expected
      OUTPUT_STRIP_TRAILING_WHITESPACE
      COMMAND_ERROR_IS_FATAL ANY
    )
    set(checkout "uninitialized")
    if(EXISTS "${source_dir}/${module}/.git")
      execute_process(
        COMMAND "${GIT_EXECUTABLE}" -C "${source_dir}/${module}" rev-parse --verify HEAD
        OUTPUT_VARIABLE checkout
        OUTPUT_STRIP_TRAILING_WHITESPACE
        COMMAND_ERROR_IS_FATAL ANY
      )
    endif()
    if(NOT checkout STREQUAL expected)
      message(FATAL_ERROR
        "${module} checkout is ${checkout}, expected ${expected}. "
        "Run git submodule update --init --recursive -- ${module} in ${source_dir}.")
    endif()
  endforeach()
endfunction()

if(CMAKE_SCRIPT_MODE_FILE)
  verify_libdatachannel_pin("${LIBDATACHANNEL_RESOLVED_SOURCE_DIR}")
endif()
