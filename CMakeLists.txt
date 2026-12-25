cmake_minimum_required(VERSION 3.21)

if(DEFINED ENV{CMAKE_TOOLCHAIN_FILE} AND NOT DEFINED CMAKE_TOOLCHAIN_FILE)
  set(CMAKE_TOOLCHAIN_FILE "$ENV{CMAKE_TOOLCHAIN_FILE}" CACHE FILEPATH
      "Toolchain file provided by the native build environment.")
endif()

if(DEFINED ENV{VCPKG_TARGET_TRIPLET} AND NOT DEFINED VCPKG_TARGET_TRIPLET)
  set(VCPKG_TARGET_TRIPLET "$ENV{VCPKG_TARGET_TRIPLET}" CACHE STRING
      "vcpkg target triplet provided by the native build environment.")
endif()

if(DEFINED ENV{VCPKG_INSTALLED_DIR} AND NOT DEFINED VCPKG_INSTALLED_DIR)
  set(VCPKG_INSTALLED_DIR "$ENV{VCPKG_INSTALLED_DIR}" CACHE PATH
      "vcpkg installed package directory provided by the native build environment.")
endif()

# Without a target, the compiler requires the macOS version of the build machine.
if(NOT CMAKE_OSX_DEPLOYMENT_TARGET AND NOT DEFINED ENV{MACOSX_DEPLOYMENT_TARGET})
  set(CMAKE_OSX_DEPLOYMENT_TARGET "11.0" CACHE STRING
      "Oldest macOS version that the addon supports." FORCE)
endif()

project(webrtc_node LANGUAGES CXX)

include(FetchContent)
include(src/native/verify-libdatachannel.cmake)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

if(MSVC)
  # Node.js does not ship the Visual C++ runtime, so link it into the addon. The
  # static OpenSSL packages already use it. Dependencies with an older minimum
  # CMake version need the policy default to honor the setting.
  set(CMAKE_POLICY_DEFAULT_CMP0091 NEW)
  set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
endif()

if(DEFINED napi_build_version)
  set(WEBRTC_NODE_NAPI_VERSION "${napi_build_version}")
else()
  set(WEBRTC_NODE_NAPI_VERSION 8)
endif()

set(WEBRTC_NODE_STATIC_OPENSSL OFF CACHE BOOL
    "Prefer static OpenSSL libraries when building release prebuilds.")

if(NOT NODE_API_INCLUDE_DIR OR NOT NODE_ADDON_API_DIR)
  message(FATAL_ERROR "Use npm run build to configure the Node-API headers.")
endif()

# Temporary backports on libdatachannel v0.25.0. See docs/development.md.
set(LIBDATACHANNEL_PINNED_COMMIT "58699c892a30c7184dec77050b640b32ebd8f367" CACHE STRING
    "Audited libdatachannel commit for this binding.")

set(LIBDATACHANNEL_REPOSITORY "https://github.com/webrtc-node/libdatachannel.git" CACHE STRING
    "Repository used when the pinned libdatachannel checkout is not present locally.")

set(LIBDATACHANNEL_SOURCE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/libdatachannel" CACHE PATH
    "Path to the pinned libdatachannel checkout.")

set(LIBDATACHANNEL_VERIFY_PINNED_COMMIT ON CACHE BOOL
    "Verify that a git libdatachannel checkout matches LIBDATACHANNEL_PINNED_COMMIT.")

if(EXISTS "${LIBDATACHANNEL_SOURCE_DIR}/CMakeLists.txt")
  set(LIBDATACHANNEL_RESOLVED_SOURCE_DIR "${LIBDATACHANNEL_SOURCE_DIR}")
else()
  message(STATUS
    "libdatachannel source not found at ${LIBDATACHANNEL_SOURCE_DIR}; "
    "fetching ${LIBDATACHANNEL_REPOSITORY} at ${LIBDATACHANNEL_PINNED_COMMIT}.")
  FetchContent_Declare(
    libdatachannel_pinned
    GIT_REPOSITORY "${LIBDATACHANNEL_REPOSITORY}"
    GIT_TAG "${LIBDATACHANNEL_PINNED_COMMIT}"
    GIT_SHALLOW FALSE
    GIT_SUBMODULES ${LIBDATACHANNEL_REQUIRED_SUBMODULES}
    GIT_SUBMODULES_RECURSE TRUE
    # Fetch only. Verify the pins and configure the build options before add_subdirectory.
    SOURCE_SUBDIR webrtc-node-fetch-only
  )
  FetchContent_MakeAvailable(libdatachannel_pinned)
  set(LIBDATACHANNEL_RESOLVED_SOURCE_DIR "${libdatachannel_pinned_SOURCE_DIR}")
endif()

if(LIBDATACHANNEL_VERIFY_PINNED_COMMIT)
  verify_libdatachannel_pin("${LIBDATACHANNEL_RESOLVED_SOURCE_DIR}")
endif()

set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(BUILD_SHARED_DEPS_LIBS OFF CACHE BOOL "" FORCE)
set(NO_MEDIA ON CACHE BOOL "" FORCE)
set(NO_WEBSOCKET ON CACHE BOOL "" FORCE)
set(NO_EXAMPLES ON CACHE BOOL "" FORCE)
set(NO_TESTS ON CACHE BOOL "" FORCE)
set(PREFER_SYSTEM_LIB OFF CACHE BOOL "" FORCE)

if(WEBRTC_NODE_STATIC_OPENSSL)
  set(OPENSSL_USE_STATIC_LIBS TRUE)
endif()

add_subdirectory("${LIBDATACHANNEL_RESOLVED_SOURCE_DIR}" "${CMAKE_BINARY_DIR}/libdatachannel" EXCLUDE_FROM_ALL)

find_package(OpenSSL REQUIRED)

add_library(webrtc_node_certificate STATIC
  src/native/certificate.cc
)

target_link_libraries(webrtc_node_certificate PRIVATE
  OpenSSL::Crypto
)

add_library(${PROJECT_NAME} SHARED src/native/addon.cc)

set_target_properties(${PROJECT_NAME} PROPERTIES
  PREFIX ""
  SUFFIX ".node"
  LIBRARY_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/$<CONFIG>"
)

target_include_directories(${PROJECT_NAME} PRIVATE
  "${NODE_API_INCLUDE_DIR}"
  "${NODE_ADDON_API_DIR}"
)

target_compile_definitions(${PROJECT_NAME} PRIVATE
  NAPI_VERSION=${WEBRTC_NODE_NAPI_VERSION}
  # Worker termination can interrupt a callback while JavaScript is disabled.
  NODE_API_SWALLOW_UNTHROWABLE_EXCEPTIONS
  RTC_STATIC
)

target_link_libraries(${PROJECT_NAME} PRIVATE
  LibDataChannel::LibDataChannelStatic
  webrtc_node_certificate
  ${CMAKE_DL_LIBS}
)

if(UNIX AND NOT APPLE)
  target_compile_options(${PROJECT_NAME} PRIVATE
    -fvisibility=hidden
    -fvisibility-inlines-hidden
  )
  target_link_options(${PROJECT_NAME} PRIVATE
    "LINKER:--exclude-libs,ALL"
  )
  if(WEBRTC_NODE_STATIC_OPENSSL)
    # Alpine's static OpenSSL carries debug information that triples the addon
    # size. Keep the symbol table for readable native stack traces.
    target_link_options(${PROJECT_NAME} PRIVATE "LINKER:--strip-debug")
  endif()
endif()

if(MSVC)
  # Build the import library from the same Node-API definitions as the headers.
  set(node_lib "${CMAKE_BINARY_DIR}/node-api.lib")
  execute_process(
    COMMAND "${CMAKE_AR}" /NOLOGO "/DEF:${NODE_API_DEF}" "/OUT:${node_lib}"
            "/MACHINE:${MSVC_CXX_ARCHITECTURE_ID}"
    COMMAND_ERROR_IS_FATAL ANY
  )
  target_sources(${PROJECT_NAME} PRIVATE src/native/win_delay_load.cc)
  target_link_libraries(${PROJECT_NAME} PRIVATE "${node_lib}" delayimp)
  target_link_options(${PROJECT_NAME} PRIVATE /DELAYLOAD:NODE.EXE)
  target_compile_options(${PROJECT_NAME} PRIVATE /EHsc /bigobj)
else()
  if(APPLE)
    target_link_options(${PROJECT_NAME} PRIVATE "LINKER:-undefined,dynamic_lookup")
  endif()
  target_compile_options(${PROJECT_NAME} PRIVATE -Wall -Wextra -Wpedantic)
endif()

if(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/test/native-send-queue.cc")
  find_package(Threads REQUIRED)
  add_executable(webrtc_node_send_queue_test EXCLUDE_FROM_ALL test/native-send-queue.cc)
  target_include_directories(webrtc_node_send_queue_test PRIVATE src/native)
  target_link_libraries(webrtc_node_send_queue_test PRIVATE Threads::Threads)
endif()
